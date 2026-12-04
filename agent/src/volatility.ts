import {
  CALM_PUBLIC_FEE_BPS,
  CALM_TTL_SEC,
  MAX_SLOTS,
  SURGE_PUBLIC_FEE_BPS,
  SURGE_TTL_SEC,
} from "./config.js";

export type MarketRegime = "CALM" | "SURGE";

export interface PriceSample {
  timestampSec: number;
  midPrice: number;
}

export interface VolatilitySnapshot {
  regime: MarketRegime;
  publicFeeBps: number;
  ttlSec: number;
  sampleCount: number;
  sigma: number; // fractional per-step volatility (e.g. 0.015 = 1.5%)
  volatilityBps: number; // sigma * 10_000
  cusumPos: number;
  cusumNeg: number;
  lastPrice: number | null;
  lastSampleTimestampSec: number | null;
  stale: boolean;
  calmStreak: number;
  lastFeeSwitchSec: number;
}

export interface SlotQuotePrice {
  slotId: number;
  regime: MarketRegime;
  priceUsd: number;
  priceHbarTiny: number;
  publicFeeBps: number;
  ttlSec: number;
}

// Exact 10-Slot Smooth Scarcity Curve (Spec §6 — Anti-Tax-Inversion)
export const CALM_SLOT_PRICES_USD = [0.05, 0.06, 0.07, 0.08, 0.1, 0.12, 0.15, 0.18, 0.21, 0.25] as const;
export const SURGE_SLOT_PRICES_USD = [0.15, 0.18, 0.21, 0.24, 0.28, 0.32, 0.36, 0.4, 0.45, 0.5] as const;

const RING_CAPACITY = 64;
const COLD_START_MIN_SAMPLES = 5;
const EWMA_LAMBDA = 0.9;
const MAD_NORMAL_SCALE = 1.4826;
const ENTER_SURGE_SIGMA = 0.015; // 1.5%
const EXIT_CALM_SIGMA = 0.008; // 0.8%
const CUSUM_THRESHOLD_H = 0.025; // 2.5% cumulative directional drift [lopez_de_prado_afml-p1-010 | p.51]
const CUSUM_DRIFT_K = 0.002; // 20 bps allowance slack so flat markets decay S+/S- back to 0
const CUSUM_MAX_ABS = 0.25; // hard clamp preventing unbounded drift accumulation
const CALM_EXIT_STREAK_REQUIRED = 3;
const FEE_SWITCH_COOLDOWN_SEC = 60;
const STALE_PRICE_THRESHOLD_SEC = 300;
const TINYBARS_PER_HBAR = 100_000_000;

function percentileSorted(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? loVal;
  if (lo === hi) return loVal;
  return loVal + (hiVal - loVal) * (idx - lo);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return percentileSorted(sorted, 0.5);
}

/**
 * Winsorizes returns at 5th / 95th percentile combined with an IQR fence
 * so 1 single bad wick never causes a false volatility surge (Spec §6).
 */
export function winsorizeReturns(returns: number[]): number[] {
  if (returns.length < 4) return [...returns];
  const sorted = [...returns].sort((a, b) => a - b);
  const p05 = percentileSorted(sorted, 0.05);
  const p95 = percentileSorted(sorted, 0.95);
  const q1 = percentileSorted(sorted, 0.25);
  const q3 = percentileSorted(sorted, 0.75);
  const iqr = q3 - q1;
  const lowerFence = iqr > 0 ? Math.max(p05, q1 - 1.5 * iqr) : p05;
  const upperFence = iqr > 0 ? Math.min(p95, q3 + 1.5 * iqr) : p95;
  return returns.map((r) => Math.min(upperFence, Math.max(lowerFence, r)));
}

/**
 * Computes exact USDC-per-ETH price from Uniswap v4 slot0 sqrtPriceX96 using BigInt fixed-point
 * scaling first so uint160 precision is preserved across wide tick ranges without 53-bit truncation.
 * Pool: currency0 = ETH (18 dec), currency1 = USDC (6 dec).
 * price_usdc_per_eth = (sqrtPriceX96 / 2^96)^2 * 10^(18 - 6)
 */
export function sqrtPriceX96ToEthUsd(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 <= 0n) return 0;
  const SCALE = 1_000_000_000_000n; // 1e12 fixed-point scaling for 12+ digits of precision
  const scaledRatio = (sqrtPriceX96 * SCALE) >> 96n;
  if (scaledRatio <= 0n) return 0;
  // (scaledRatio / 1e12)^2 * 1e12 = (scaledRatio * scaledRatio) / 1e12
  const priceScaled1e6 = (scaledRatio * scaledRatio) / 1_000_000n;
  const price = Number(priceScaled1e6) / 1_000_000;
  return Number.isFinite(price) && price > 0 ? price : 0;
}

/**
 * Converts USD quote to integer Hedera tinybars (1 HBAR = 1e8 tinybars).
 */
export function usdToTinybars(priceUsd: number, hbarUsdRate: number): number {
  const safeRate = Number.isFinite(hbarUsdRate) && hbarUsdRate > 0 ? hbarUsdRate : 0.18;
  const hbarAmount = priceUsd / safeRate;
  const tinybars = Math.ceil(hbarAmount * TINYBARS_PER_HBAR);
  return Math.max(1, tinybars);
}

/**
 * Deterministic Fixed-Capacity Ring Buffer (N=64) [real_time_cpp_3rd_ed-p5-009] +
 * Winsorized MAD/EWMA + Lopez de Prado Symmetric CUSUM [lopez_de_prado_afml-p1-010] +
 * Asymmetric Hysteresis Deadband + Monotonic Timestamp & Staleness Guard.
 */
export class VolatilityEngine {
  private readonly buffer: Array<PriceSample | undefined> = new Array(RING_CAPACITY);
  private writeIndex = 0;
  private count = 0;

  private regime: MarketRegime = "CALM";
  private ewmaVariance = 0;
  private sigma = 0;
  private cusumPos = 0;
  private cusumNeg = 0;
  private calmStreak = 0;
  private lastFeeSwitchSec = 0;
  private lastSampleTimestampSec: number | null = null;

  constructor(initialLastFeeSwitchSec = 0) {
    this.lastFeeSwitchSec = initialLastFeeSwitchSec;
  }

  public getSamples(): PriceSample[] {
    const out: PriceSample[] = [];
    const start = this.count < RING_CAPACITY ? 0 : this.writeIndex;
    for (let i = 0; i < this.count; i += 1) {
      const sample = this.buffer[(start + i) % RING_CAPACITY];
      if (sample) out.push(sample);
    }
    return out;
  }

  public recordOnChainFeeSwitch(timestampSec: number): void {
    this.lastFeeSwitchSec = timestampSec;
  }

  public pushSample(sample: PriceSample): { snapshot: VolatilitySnapshot; shouldSwitchOnChain: boolean } {
    const prevRegime = this.regime;

    // Cold-start & numerical safety guard
    if (!Number.isFinite(sample.midPrice) || sample.midPrice <= 0 || !Number.isFinite(sample.timestampSec)) {
      this.regime = "CALM";
      this.sigma = 0;
      this.calmStreak = 0;
      return { snapshot: this.snapshot(sample.timestampSec), shouldSwitchOnChain: false };
    }

    // Strict timestamp monotonicity guard: ignore duplicate or out-of-order samples
    // so repeated identical polls cannot inject artificial r_t = 0 dilution.
    if (this.lastSampleTimestampSec !== null && sample.timestampSec <= this.lastSampleTimestampSec) {
      return { snapshot: this.snapshot(this.lastSampleTimestampSec), shouldSwitchOnChain: false };
    }
    this.lastSampleTimestampSec = sample.timestampSec;

    this.buffer[this.writeIndex] = sample;
    this.writeIndex = (this.writeIndex + 1) % RING_CAPACITY;
    if (this.count < RING_CAPACITY) {
      this.count += 1;
    }

    if (this.count < COLD_START_MIN_SAMPLES) {
      this.regime = "CALM";
      this.sigma = 0;
      return { snapshot: this.snapshot(sample.timestampSec), shouldSwitchOnChain: false };
    }

    const samples = this.getSamples();
    const rawReturns: number[] = [];
    for (let i = 1; i < samples.length; i += 1) {
      const prev = samples[i - 1]!.midPrice;
      const curr = samples[i]!.midPrice;
      if (prev > 0 && curr > 0) {
        const r = Math.log(curr / prev);
        if (Number.isFinite(r)) rawReturns.push(r);
      }
    }

    if (rawReturns.length < COLD_START_MIN_SAMPLES - 1) {
      this.regime = "CALM";
      this.sigma = 0;
      return { snapshot: this.snapshot(sample.timestampSec), shouldSwitchOnChain: false };
    }

    const winsorized = winsorizeReturns(rawReturns);
    const med = median(winsorized);
    const absDevs = winsorized.map((r) => Math.abs(r - med));
    const sigmaMad = MAD_NORMAL_SCALE * median(absDevs);

    // Update EWMA variance on the latest winsorized return
    const latestReturn = winsorized[winsorized.length - 1] ?? 0;
    if (this.ewmaVariance === 0) {
      this.ewmaVariance = latestReturn * latestReturn;
    } else {
      this.ewmaVariance = EWMA_LAMBDA * this.ewmaVariance + (1 - EWMA_LAMBDA) * (latestReturn * latestReturn);
    }
    const sigmaEwma = Math.sqrt(Math.max(0, this.ewmaVariance));

    // Blend MAD (outlier-proof) + EWMA (regime responsive)
    const blendedSigma = 0.6 * sigmaMad + 0.4 * sigmaEwma;
    if (!Number.isFinite(blendedSigma)) {
      this.regime = "CALM";
      this.sigma = 0;
      return { snapshot: this.snapshot(sample.timestampSec), shouldSwitchOnChain: false };
    }
    this.sigma = blendedSigma;

    // Symmetric CUSUM filter with adaptive median baseline & allowance slack k [lopez_de_prado_afml-p1-010 | p.51]
    const centered = latestReturn - med;
    this.cusumPos = Math.min(CUSUM_MAX_ABS, Math.max(0, this.cusumPos + centered - CUSUM_DRIFT_K));
    this.cusumNeg = Math.max(-CUSUM_MAX_ABS, Math.min(0, this.cusumNeg + centered + CUSUM_DRIFT_K));
    const cusumBreach = this.cusumPos >= CUSUM_THRESHOLD_H || Math.abs(this.cusumNeg) >= CUSUM_THRESHOLD_H;

    let shouldSwitchOnChain = false;
    const elapsedSinceSwitch = sample.timestampSec - this.lastFeeSwitchSec;
    const cooldownReady = this.lastFeeSwitchSec === 0 || elapsedSinceSwitch >= FEE_SWITCH_COOLDOWN_SEC;

    if (this.regime === "CALM") {
      if (this.sigma >= ENTER_SURGE_SIGMA || cusumBreach) {
        this.regime = "SURGE";
        this.calmStreak = 0;
        this.cusumPos = 0;
        this.cusumNeg = 0;
        shouldSwitchOnChain = prevRegime !== this.regime && cooldownReady;
      }
    } else {
      // Currently SURGE: require sigma <= 0.8% for 3 consecutive samples AND >= 60s cooldown
      if (this.sigma <= EXIT_CALM_SIGMA && !cusumBreach) {
        this.calmStreak += 1;
        if (this.calmStreak >= CALM_EXIT_STREAK_REQUIRED && cooldownReady) {
          this.regime = "CALM";
          this.calmStreak = 0;
          shouldSwitchOnChain = prevRegime !== this.regime;
        }
      } else {
        this.calmStreak = 0;
      }
    }

    return { snapshot: this.snapshot(sample.timestampSec), shouldSwitchOnChain };
  }

  public snapshot(referenceNowSec?: number): VolatilitySnapshot {
    const samples = this.getSamples();
    const lastSample = samples.length > 0 ? samples[samples.length - 1]! : null;
    const isSurge = this.regime === "SURGE";
    const nowSec = referenceNowSec ?? Math.floor(Date.now() / 1000);
    const stale =
      lastSample === null ? true : nowSec - lastSample.timestampSec > STALE_PRICE_THRESHOLD_SEC;

    return {
      regime: this.regime,
      publicFeeBps: isSurge ? SURGE_PUBLIC_FEE_BPS : CALM_PUBLIC_FEE_BPS,
      ttlSec: isSurge ? SURGE_TTL_SEC : CALM_TTL_SEC,
      sampleCount: this.count,
      sigma: Number(this.sigma.toFixed(6)),
      volatilityBps: Math.round(this.sigma * 10_000),
      cusumPos: Number(this.cusumPos.toFixed(6)),
      cusumNeg: Number(this.cusumNeg.toFixed(6)),
      lastPrice: lastSample?.midPrice ?? null,
      lastSampleTimestampSec: lastSample?.timestampSec ?? null,
      stale,
      calmStreak: this.calmStreak,
      lastFeeSwitchSec: this.lastFeeSwitchSec,
    };
  }

  public quoteSlot(slotId: number, hbarUsdRate: number): SlotQuotePrice {
    if (slotId < 1 || slotId > MAX_SLOTS) {
      throw new Error(`Invalid slotId ${slotId}; expected 1..${MAX_SLOTS}`);
    }
    const snap = this.snapshot();
    const table = snap.regime === "SURGE" ? SURGE_SLOT_PRICES_USD : CALM_SLOT_PRICES_USD;
    const priceUsd = table[slotId - 1]!;
    return {
      slotId,
      regime: snap.regime,
      priceUsd,
      priceHbarTiny: usdToTinybars(priceUsd, hbarUsdRate),
      publicFeeBps: snap.publicFeeBps,
      ttlSec: snap.ttlSec,
    };
  }
}
