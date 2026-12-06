import { keccak256, toBytes, type Hex } from "viem";
import type { MarketRegime } from "../types";

export const FEE_DENOMINATOR = 1_000_000n;
export const TINYBARS_PER_HBAR = 100_000_000n;

export interface SlotCurveRow {
  slotId: number;
  label: string;
  calmUsd: number;
  surgeUsd: number;
  calmTtlSec: number;
  surgeTtlSec: number;
}

export const SLOT_CURVE: readonly SlotCurveRow[] = [
  { slotId: 1, label: "vip-1", calmUsd: 0.05, surgeUsd: 0.15, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 2, label: "vip-2", calmUsd: 0.06, surgeUsd: 0.18, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 3, label: "vip-3", calmUsd: 0.07, surgeUsd: 0.21, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 4, label: "vip-4", calmUsd: 0.08, surgeUsd: 0.24, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 5, label: "vip-5", calmUsd: 0.10, surgeUsd: 0.28, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 6, label: "vip-6", calmUsd: 0.12, surgeUsd: 0.32, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 7, label: "vip-7", calmUsd: 0.15, surgeUsd: 0.36, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 8, label: "vip-8", calmUsd: 0.18, surgeUsd: 0.40, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 9, label: "vip-9", calmUsd: 0.21, surgeUsd: 0.45, calmTtlSec: 585, surgeTtlSec: 120 },
  { slotId: 10, label: "vip-10", calmUsd: 0.25, surgeUsd: 0.50, calmTtlSec: 585, surgeTtlSec: 120 },
] as const;

export function getSlotCurvePriceUsd(slotId: number, regime: MarketRegime): number {
  const row = SLOT_CURVE[Math.max(0, Math.min(SLOT_CURVE.length - 1, slotId - 1))]!;
  return regime === "SURGE" ? row.surgeUsd : row.calmUsd;
}

export function usdToTinybars(usd: number, hbarUsdRate: number): number {
  if (!Number.isFinite(usd) || !Number.isFinite(hbarUsdRate) || hbarUsdRate <= 0) {
    return 0;
  }
  return Math.max(1, Math.ceil((usd / hbarUsdRate) * 100_000_000));
}

/**
 * Formats Uniswap v4 lpFee hundredths of a bip (pips: 1_000_000 = 100%, 3000 = 0.30%, 500 = 0.05%).
 */
export function formatFeePct(feePips: number): string {
  return `${(feePips / 10_000).toFixed(2)}%`;
}

export function formatTinybarsToHbar(tinybars: bigint | number, decimals = 4): string {
  const value = typeof tinybars === "bigint" ? tinybars : BigInt(Math.round(tinybars));
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / TINYBARS_PER_HBAR;
  const fracRaw = (abs % TINYBARS_PER_HBAR).toString().padStart(8, "0");
  const frac = fracRaw.slice(0, decimals);
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

export function formatCountdown(targetUnixSec: number, nowUnixSec: number): string {
  const diff = Math.max(0, Math.floor(targetUnixSec - nowUnixSec));
  const mins = Math.floor(diff / 60);
  const secs = diff % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function shortenHex(hex: string, head = 6, tail = 4): string {
  if (hex.length <= head + tail + 2) return hex;
  return `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function hashSlotLabelHex(label: string): Hex {
  return keccak256(toBytes(label));
}

export function hashSlotLabelUint256(label: string): bigint {
  return BigInt(hashSlotLabelHex(label));
}

/**
 * Converts Uniswap v4 sqrtPriceX96 for ETH (currency0, 18 dec) / USDC (currency1, 6 dec)
 * to USD per 1 ETH using BigInt scaling to avoid overflow.
 */
export function sqrtPriceX96ToEthUsd(sqrtPriceX96: bigint): number | null {
  if (sqrtPriceX96 <= 0n) return null;
  // price_token1_per_token0_raw = sqrtPriceX96^2 / 2^192
  // USD per ETH = raw * 10^(18 - 6) = raw * 10^12
  // Multiply by 10^18 before shifting right 192 bits -> 6 decimal places of USD precision
  const scaled = (sqrtPriceX96 * sqrtPriceX96 * 1_000_000_000_000_000_000n) >> 192n;
  const usd = Number(scaled) / 1_000_000;
  if (!Number.isFinite(usd) || usd <= 0 || usd > 1_000_000) return null;
  return usd;
}

export interface SwapComparison {
  amountUsdc: number;
  amountMicroUsdc: bigint;
  publicFeeMicro: bigint;
  vipFeeMicro: bigint;
  grossSavedMicro: bigint;
  passCostMicro: bigint;
  netProfitMicro: bigint;
  publicFeeUsd: number;
  vipFeeUsd: number;
  grossSavedUsd: number;
  netProfitUsd: number;
  publicOutUsdc: number;
  vipOutUsdc: number;
  publicOutEth: number;
  vipOutEth: number;
  feeMultiple: number;
  breakEvenUsdc: number;
}

/**
 * Pure ceiling-rounded BigInt micro-USDC swap fee comparison matching Uniswap v4 pips denominator (1_000_000).
 */
export function computeSwapComparison(params: {
  amountUsdc: number;
  publicFeePips: number;
  vipFeePips: number;
  passPriceUsd: number;
  ethUsdPrice: number;
}): SwapComparison {
  const safeUsdc = Math.max(0, Math.min(25_000, Number.isFinite(params.amountUsdc) ? params.amountUsdc : 0));
  const amountMicroUsdc = BigInt(Math.round(safeUsdc * 1_000_000));
  const pubPips = BigInt(Math.max(0, Math.round(params.publicFeePips)));
  const vipPips = BigInt(Math.max(0, Math.round(params.vipFeePips)));

  // Ceiling rounding matches PoolManager fee rounding
  const publicFeeMicro =
    amountMicroUsdc === 0n ? 0n : (amountMicroUsdc * pubPips + (FEE_DENOMINATOR - 1n)) / FEE_DENOMINATOR;
  const vipFeeMicro =
    amountMicroUsdc === 0n ? 0n : (amountMicroUsdc * vipPips + (FEE_DENOMINATOR - 1n)) / FEE_DENOMINATOR;
  const grossSavedMicro = publicFeeMicro - vipFeeMicro;
  const passCostMicro = BigInt(Math.round(Math.max(0, params.passPriceUsd) * 1_000_000));
  const netProfitMicro = grossSavedMicro - passCostMicro;

  const publicFeeUsd = Number(publicFeeMicro) / 1_000_000;
  const vipFeeUsd = Number(vipFeeMicro) / 1_000_000;
  const grossSavedUsd = Number(grossSavedMicro) / 1_000_000;
  const netProfitUsd = Number(netProfitMicro) / 1_000_000;

  const publicOutUsdc = Math.max(0, safeUsdc - publicFeeUsd);
  const vipOutUsdc = Math.max(0, safeUsdc - vipFeeUsd);
  const safeEthUsd = params.ethUsdPrice > 0 ? params.ethUsdPrice : 2500;
  const publicOutEth = publicOutUsdc / safeEthUsd;
  const vipOutEth = vipOutUsdc / safeEthUsd;

  const feeMultiple = params.vipFeePips > 0 ? params.publicFeePips / params.vipFeePips : 1;
  const deltaRate = Math.max(0, params.publicFeePips - params.vipFeePips) / 1_000_000;
  const breakEvenUsdc = deltaRate > 0 ? params.passPriceUsd / deltaRate : 0;

  return {
    amountUsdc: safeUsdc,
    amountMicroUsdc,
    publicFeeMicro,
    vipFeeMicro,
    grossSavedMicro,
    passCostMicro,
    netProfitMicro,
    publicFeeUsd,
    vipFeeUsd,
    grossSavedUsd,
    netProfitUsd,
    publicOutUsdc,
    vipOutUsdc,
    publicOutEth,
    vipOutEth,
    feeMultiple,
    breakEvenUsdc,
  };
}

export function formatUsd(amount: number, digits = 2): string {
  const neg = amount < 0;
  const abs = Math.abs(amount);
  return `${neg ? "-" : ""}$${abs.toFixed(digits)}`;
}

export function formatSignedUsd(amount: number, digits = 2): string {
  const sign = amount > 0 ? "+" : amount < 0 ? "-" : "";
  return `${sign}$${Math.abs(amount).toFixed(digits)}`;
}
