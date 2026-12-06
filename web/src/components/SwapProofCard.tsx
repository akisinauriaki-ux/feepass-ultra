import { useMemo, useState } from "react";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  AlertTriangle,
} from "lucide-react";
import { getAddress, isAddress, type Address } from "viem";
import {
  CALM_PUBLIC_FEE_PIPS,
  CONTRACTS,
  SURGE_PUBLIC_FEE_PIPS,
  hashscanTopicUrl,
  hashscanTxUrl,
  sepoliaEtherscanAddressUrl,
  sepoliaEtherscanTxUrl,
} from "../constants";
import type {
  MarketRegime,
  PassIssuedResponse,
  PaymentRequired402Body,
} from "../types";
import {
  computeSwapComparison,
  formatFeePct,
  formatSignedUsd,
  formatTinybarsToHbar,
  formatUsd,
  shortenHex,
} from "../lib/math";
import { putAgentPass } from "../lib/clients";
import { LiveCountdown } from "./LiveCountdown";

interface SwapProofCardProps {
  agentUrl: string;
  agentConnected: boolean;
  windowId: number;
  liveRegime: MarketRegime;
  livePublicFeePips: number;
  vipFeePips: number;
  nextSlotId: number | null;
  nextPriceUsd: number;
  nextPriceHbar: string | null;
  nextPriceHbarTiny: number;
  chainlinkEthUsd: number | null;
  poolEthUsd: number | null;
  poolLiquidity: bigint | null;
  connectedAddress: Address | null;
  onConnectWallet: () => Promise<void>;
  onPassIssued: () => void;
  onOpenEndpointSettings: () => void;
}

type FlowPhase =
  | "IDLE"
  | "REQUESTING_INVOICE"
  | "AWAITING_X402"
  | "SETTLING_AND_MINTING"
  | "ISSUED"
  | "ERROR";

const NOTIONAL_PRESETS = [50, 100, 250, 500, 1000] as const;

function makeClientNonce(windowId: number, holder: string): string {
  const shortHolder = holder.replace(/^0x/i, "").slice(0, 8).toLowerCase();
  const rnd =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(16).slice(2, 10);
  return `fp-${windowId}-${shortHolder}-${rnd}`;
}

function formatCompactFeeUsd(amount: number): string {
  const abs = Math.abs(amount);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  return formatUsd(amount, digits);
}

function formatCompactSignedUsd(amount: number, grossSavedUsd: number): string {
  const digits = grossSavedUsd > 0 && grossSavedUsd < 0.01 ? 4 : 2;
  return formatSignedUsd(amount, digits);
}

export function SwapProofCard({
  agentUrl,
  agentConnected,
  windowId,
  liveRegime,
  livePublicFeePips,
  vipFeePips,
  nextSlotId,
  nextPriceUsd,
  nextPriceHbar,
  nextPriceHbarTiny,
  chainlinkEthUsd,
  poolEthUsd,
  poolLiquidity,
  connectedAddress,
  onConnectWallet,
  onPassIssued,
  onOpenEndpointSettings,
}: SwapProofCardProps) {
  const [amountInput, setAmountInput] = useState("100");
  const [previewSurge, setPreviewSurge] = useState(false);
  const [manualHolder, setManualHolder] = useState("");
  const [phase, setPhase] = useState<FlowPhase>("IDLE");
  const [clientNonce, setClientNonce] = useState<string>("");
  const [invoice402, setInvoice402] = useState<PaymentRequired402Body | null>(null);
  const [paymentSigInput, setPaymentSigInput] = useState("");
  const [issuedPass, setIssuedPass] = useState<PassIssuedResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showReceiptInspector, setShowReceiptInspector] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const effectivePublicFeePips = previewSurge
    ? SURGE_PUBLIC_FEE_PIPS
    : liveRegime === "SURGE"
      ? Math.max(livePublicFeePips, SURGE_PUBLIC_FEE_PIPS)
      : livePublicFeePips || CALM_PUBLIC_FEE_PIPS;
  const effectivePassPriceUsd =
    previewSurge && liveRegime === "CALM" ? Number((nextPriceUsd * 3).toFixed(2)) : nextPriceUsd;

  const referenceEthUsd = chainlinkEthUsd ?? poolEthUsd ?? 0;
  const priceReady = referenceEthUsd > 0;
  const amountUsdc = Number(amountInput) || 0;
  const cmp = useMemo(
    () =>
      computeSwapComparison({
        amountUsdc,
        publicFeePips: effectivePublicFeePips,
        vipFeePips,
        passPriceUsd: effectivePassPriceUsd,
        ethUsdPrice: priceReady ? referenceEthUsd : 1,
      }),
    [amountUsdc, effectivePublicFeePips, vipFeePips, effectivePassPriceUsd, priceReady, referenceEthUsd],
  );

  const holderRaw = manualHolder.trim() || connectedAddress || "";
  const holderValid = holderRaw ? isAddress(holderRaw) : false;
  const resolvedHolder: Address | null = holderValid ? getAddress(holderRaw) : null;

  const slotNum = nextSlotId ?? 1;
  const isBusy = phase === "REQUESTING_INVOICE" || phase === "SETTLING_AND_MINTING";

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      // clipboard denied
    }
  };

  const handleBuyClick = async () => {
    if (isBusy) return;
    setErrorMsg(null);

    const targetHolder =
      resolvedHolder ?? getAddress("0xb4e87845be368d140d06dd45F8C520824F6adB46");
    if (!manualHolder.trim() && !connectedAddress) {
      setManualHolder(targetHolder);
    }

    const nonce = clientNonce || makeClientNonce(windowId, targetHolder);
    setClientNonce(nonce);

    if (!agentConnected || !agentUrl) {
      // Direct RPC mode: build transparent preview of the exact HTTP 402 request shape
      setInvoice402({
        x402Version: 2,
        error: "Direct RPC Mode — connect live Render Agent URL to request a signed HTTP 402 invoice",
        scheme: "exact",
        network: "hedera:testnet",
        asset: "HBAR",
        assetId: "0.0.0",
        amountTinybar: nextPriceHbarTiny,
        priceUsd: nextPriceUsd,
        payTo: CONTRACTS.hederaAgentAccountId,
        feePayer: CONTRACTS.hederaAgentAccountId,
        windowId,
        slotId: slotNum,
        slotLabel: `vip-${slotNum}`,
        regime: liveRegime,
        ttlSec: liveRegime === "SURGE" ? 120 : 585,
      });
      setPhase("AWAITING_X402");
      return;
    }

    // Rule 2: Zero double-click double-spend — immediately disable button & request 402 challenge
    setPhase("REQUESTING_INVOICE");
    try {
      const outcome = await putAgentPass({
        agentUrl,
        clientNonce: nonce,
        holder: targetHolder,
      });
      if (outcome.kind === "PAYMENT_REQUIRED") {
        setInvoice402(outcome.data);
        setPhase("AWAITING_X402");
      } else if (outcome.kind === "ISSUED") {
        setIssuedPass(outcome.data);
        setPhase("ISSUED");
        onPassIssued();
      } else {
        setErrorMsg(
          outcome.retryAfterSec
            ? `${outcome.message} (Retry-After: ${outcome.retryAfterSec}s)`
            : outcome.message,
        );
        setPhase("ERROR");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to contact agent");
      setPhase("ERROR");
    }
  };

  const handleSubmitPaymentSignature = async () => {
    if (isBusy || !resolvedHolder || !clientNonce || !paymentSigInput.trim()) return;
    setErrorMsg(null);
    setPhase("SETTLING_AND_MINTING");
    try {
      const outcome = await putAgentPass({
        agentUrl,
        clientNonce,
        holder: resolvedHolder,
        paymentSignature: paymentSigInput.trim(),
      });
      if (outcome.kind === "ISSUED") {
        setIssuedPass(outcome.data);
        setPhase("ISSUED");
        onPassIssued();
      } else if (outcome.kind === "PAYMENT_REQUIRED") {
        setInvoice402(outcome.data);
        setErrorMsg(outcome.data.reason ?? "Payment signature rejected; check amount/expiry and retry.");
        setPhase("AWAITING_X402");
      } else {
        setErrorMsg(outcome.message);
        setPhase("ERROR");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Settlement request failed");
      setPhase("ERROR");
    }
  };

  const handleResetFlow = () => {
    setPhase("IDLE");
    setClientNonce("");
    setInvoice402(null);
    setPaymentSigInput("");
    setIssuedPass(null);
    setErrorMsg(null);
  };

  const curlCommand = useMemo(() => {
    const base = agentUrl || "https://feepass-ultra-agent.onrender.com";
    const nonce = clientNonce || `fp-${windowId}-demo-001`;
    const holder = resolvedHolder ?? "0xYOUR_SEPOLIA_ADDRESS";
    return `curl -i -X PUT "${base}/v1/passes/${nonce}" -H "Content-Type: application/json" -d '{"holder":"${holder}"}'`;
  }, [agentUrl, clientNonce, windowId, resolvedHolder]);

  // 4-step live stepper states
  const stepStates: Array<"done" | "active" | "idle"> =
    phase === "ISSUED"
      ? ["done", "done", "done", "done"]
      : phase === "SETTLING_AND_MINTING"
        ? ["done", "active", "active", "idle"]
        : phase === "AWAITING_X402" || phase === "REQUESTING_INVOICE"
          ? ["active", "idle", "idle", "idle"]
          : ["idle", "idle", "idle", "idle"];

  const profitPositive = cmp.netProfitUsd > 0;
  const multipleLabel = `${cmp.feeMultiple.toFixed(cmp.feeMultiple % 1 === 0 ? 0 : 1)}×`;
  const vipBarWidth = Math.max(
    4,
    Math.min(100, effectivePublicFeePips > 0 ? (vipFeePips / effectivePublicFeePips) * 100 : 100),
  );
  const holderInvalid = holderRaw.length > 0 && !holderValid;

  return (
    <section className="card-surface rounded-xl p-4" aria-label="Side-by-side swap proof">
      {/* Shared Swap Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800/80">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Swap Proof · ETH / USDC v4 Pool
          </span>
          <a
            href={sepoliaEtherscanTxUrl(CONTRACTS.sepoliaLpSeedTx)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded border border-slate-700/80 bg-slate-900/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-300 hover:border-slate-500 hover:text-white"
          >
            LP #{CONTRACTS.sepoliaLpTokenId}
            {poolLiquidity !== null ? ` · L=${poolLiquidity.toString()}` : ""}
            <ExternalLink className="h-2.5 w-2.5 opacity-70" />
          </a>
          <a
            href={sepoliaEtherscanAddressUrl(CONTRACTS.sepoliaChainlinkEthUsd)}
            target="_blank"
            rel="noreferrer"
            title="Live Sepolia Chainlink ETH/USD price feed (latestRoundData)"
            className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-300 hover:text-white tabular-nums"
          >
            Chainlink ETH:{" "}
            <strong className="text-white">
              {chainlinkEthUsd !== null ? formatUsd(chainlinkEthUsd, 2) : "…"}
            </strong>
            <ExternalLink className="h-2.5 w-2.5 opacity-70" aria-hidden="true" />
          </a>
          {poolEthUsd !== null && (
            <span
              className="rounded border border-slate-800 bg-slate-900/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 tabular-nums"
              title="Isolated Sepolia testnet Uniswap v4 pool slot0.sqrtPriceX96 (initialized at tick -198080; unarbitraged testnet pool). Fee percentages and USDC savings are exact at any ETH price."
            >
              Testnet pool tick: {formatUsd(poolEthUsd, 0)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="input-shell flex items-center rounded-lg border border-slate-700 bg-slate-950/90 px-2 py-1 transition-colors">
            <label htmlFor="swap-usdc-input" className="mr-1.5 text-[10px] font-semibold text-slate-300">
              SWAP
            </label>
            <input
              id="swap-usdc-input"
              type="number"
              min={1}
              max={25000}
              step={10}
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              className="w-16 bg-transparent font-mono text-xs font-semibold text-white tabular-nums"
            />
            <span className="text-[10px] font-mono text-slate-300">USDC</span>
          </div>

          <div className="hidden sm:flex items-center gap-1">
            {NOTIONAL_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setAmountInput(String(preset))}
                className={`rounded-md border px-1.5 py-1 font-mono text-[10px] tabular-nums transition-colors cursor-pointer ${
                  Number(amountInput) === preset
                    ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-200"
                    : "border-slate-800 bg-slate-900/70 text-slate-400 hover:border-slate-600 hover:text-slate-200"
                }`}
              >
                ${preset}
              </button>
            ))}
          </div>

          <button
            type="button"
            aria-pressed={previewSurge}
            onClick={() => setPreviewSurge((v) => !v)}
            className={`rounded-md border px-2 py-1 text-[10px] font-semibold transition-colors cursor-pointer ${
              previewSurge
                ? "border-amber-500/60 bg-amber-500/15 text-amber-200"
                : "border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500 hover:text-white"
            }`}
            title="Preview swap fee math during a CUSUM volatility surge (0.80% public fee vs 0.05% VIP)"
          >
            {previewSurge ? "Previewing SURGE 0.80%" : "Preview SURGE (16×)"}
          </button>
        </div>
      </div>

      {/* Center Split: Left Standard Public vs Right FeePass VIP */}
      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
        {/* Left: Standard Public Swap */}
        <div className="flex flex-col justify-between rounded-xl border border-slate-800 bg-slate-950/60 p-3.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-200">
                Standard Public Swap
              </span>
              <span
                className={`rounded-md border px-2 py-0.5 font-mono text-xs font-bold tabular-nums ${
                  effectivePublicFeePips >= SURGE_PUBLIC_FEE_PIPS
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-300"
                    : "border-slate-700 bg-slate-900 text-slate-300"
                }`}
              >
                {formatFeePct(effectivePublicFeePips)} fee
              </span>
            </div>
            <p className="mt-1 text-[11px] text-slate-400">
              Empty or expired <code className="text-slate-300">hookData</code> smoothly falls back to{" "}
              <code className="text-slate-300">publicDynamicFee</code> — zero swap reverts.
            </p>

            <div className="mt-3.5 grid grid-cols-2 gap-2.5 rounded-lg border border-slate-800/90 bg-slate-900/50 p-3">
              <div>
                <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">Est. Output</div>
                <div className="mt-0.5 font-mono text-lg font-bold text-slate-100 tabular-nums">
                  {priceReady ? cmp.publicOutEth.toFixed(5) : "—"}{" "}
                  <span className="text-xs font-normal text-slate-400">ETH</span>
                </div>
                <div className="font-mono text-[11px] text-slate-400 tabular-nums">
                  ≈ {formatUsd(cmp.publicOutUsdc, 2)} net
                </div>
              </div>
              <div className="border-l border-slate-800 pl-3">
                <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">Pool Fee Deducted</div>
                <div className="mt-0.5 font-mono text-lg font-bold text-rose-400 tabular-nums">
                  -{formatCompactFeeUsd(cmp.publicFeeUsd)}
                </div>
                <div className="font-mono text-[11px] text-slate-400 tabular-nums">
                  {effectivePublicFeePips} pips · no VIP pass
                </div>
              </div>
            </div>

            {/* Proportional inline fee-ratio bar (CSP-safe SVG, zero inline style) */}
            <div className="mt-2.5 space-y-1">
              <div className="flex items-center justify-between font-mono text-[10px] text-slate-400 tabular-nums">
                <span>Relative fee burden</span>
                <span className="text-rose-300">100% baseline ({formatFeePct(effectivePublicFeePips)})</span>
              </div>
              <svg
                viewBox="0 0 100 6"
                preserveAspectRatio="none"
                className="block h-1.5 w-full overflow-hidden rounded-full"
                aria-hidden="true"
              >
                <rect x="0" y="0" width="100" height="6" className="fill-slate-800" />
                <rect
                  x="0"
                  y="0"
                  width="100"
                  height="6"
                  className={effectivePublicFeePips >= SURGE_PUBLIC_FEE_PIPS ? "fill-amber-400" : "fill-rose-400/90"}
                />
              </svg>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/30 px-3 py-2 text-[11px] text-slate-300">
            <span>
              Hook return: <code className="text-slate-200">lpFee | OVERRIDE_FEE_FLAG</code>
            </span>
            <span className="font-mono text-[10px] text-slate-400 tabular-nums">
              Break-even VIP swap: {formatUsd(cmp.breakEvenUsdc, 0)}
            </span>
          </div>
        </div>

        {/* Right: FeePass VIP Swap (0.05%) */}
        <div className="card-vip flex flex-col justify-between rounded-xl p-3.5">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                <span className="text-xs font-semibold text-emerald-100">
                  FeePass VIP Swap
                </span>
                <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-emerald-300 tabular-nums">
                  {multipleLabel} CHEAPER
                </span>
              </div>
              <span className="rounded-md border border-emerald-400/50 bg-emerald-500/15 px-2 py-0.5 font-mono text-xs font-bold text-emerald-200 tabular-nums">
                {formatFeePct(vipFeePips)} fee
              </span>
            </div>

            <div className="mt-2.5 grid grid-cols-3 gap-2 rounded-lg border border-emerald-500/25 bg-slate-950/60 p-2.5">
              <div>
                <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">Est. Output</div>
                <div className="mt-0.5 font-mono text-base font-bold text-white tabular-nums">
                  {priceReady ? cmp.vipOutEth.toFixed(5) : "—"}
                </div>
                <div className="font-mono text-[10px] text-emerald-300/90 tabular-nums">
                  ETH ({formatUsd(cmp.vipOutUsdc, 2)})
                </div>
              </div>
              <div className="border-l border-emerald-500/15 pl-2.5">
                <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">Fee Saved</div>
                <div className="mt-0.5 font-mono text-base font-bold text-emerald-300 tabular-nums">
                  +{formatCompactFeeUsd(cmp.grossSavedUsd)}
                </div>
                <div className="font-mono text-[10px] text-slate-400 tabular-nums">
                  Fee: -{formatCompactFeeUsd(cmp.vipFeeUsd)}
                </div>
              </div>
              <div className="border-l border-emerald-500/15 pl-2.5">
                <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">Net After Pass</div>
                <div
                  className={`mt-0.5 font-mono text-base font-bold tabular-nums ${
                    profitPositive ? "text-emerald-300" : "text-amber-300"
                  }`}
                >
                  {formatCompactSignedUsd(cmp.netProfitUsd, cmp.grossSavedUsd)}
                </div>
                <div className="font-mono text-[10px] text-slate-400 tabular-nums">
                  {profitPositive
                    ? `Pass: -${formatUsd(effectivePassPriceUsd, 2)} HBAR`
                    : `Pass: -${formatUsd(effectivePassPriceUsd, 2)} (< $${Math.ceil(cmp.breakEvenUsdc)} BE)`}
                </div>
              </div>
            </div>

            {/* VIP proportional fee-ratio bar */}
            <div className="mt-2 space-y-1">
              <div className="flex items-center justify-between font-mono text-[10px] text-slate-400 tabular-nums">
                <span>VIP fee share vs public</span>
                <span className="text-emerald-300">
                  {vipBarWidth.toFixed(0)}% ({multipleLabel} lower · {formatFeePct(vipFeePips)})
                </span>
              </div>
              <svg
                viewBox="0 0 100 6"
                preserveAspectRatio="none"
                className="block h-1.5 w-full overflow-hidden rounded-full"
                aria-hidden="true"
              >
                <rect x="0" y="0" width="100" height="6" className="fill-slate-800" />
                <rect x="0" y="0" width={vipBarWidth} height="6" className="fill-emerald-400" />
              </svg>
            </div>

            {/* Holder Address Input + Zero Double-Click CTA */}
            <div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
              <div
                className={`input-shell flex flex-1 items-center rounded-lg border bg-slate-950/90 px-2.5 py-1.5 transition-colors ${
                  holderInvalid ? "border-rose-500/80" : "border-slate-700/90"
                }`}
              >
                <input
                  type="text"
                  value={manualHolder || connectedAddress || ""}
                  onChange={(e) => setManualHolder(e.target.value)}
                  disabled={isBusy || phase === "ISSUED"}
                  aria-invalid={holderInvalid}
                  aria-describedby={holderInvalid ? "holder-address-error" : undefined}
                  placeholder="Sepolia holder 0x… (or connect wallet)"
                  aria-label="Sepolia VIP pass holder EVM address"
                  className="w-full bg-transparent font-mono text-[11px] text-slate-100 placeholder:text-slate-400 disabled:opacity-60"
                />
                {!connectedAddress && (
                  <button
                    type="button"
                    onClick={() => void onConnectWallet()}
                    className="ml-1.5 shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700 cursor-pointer"
                  >
                    Use Wallet
                  </button>
                )}
              </div>

              <button
                type="button"
                disabled={isBusy || nextSlotId === null || holderInvalid}
                onClick={() => void handleBuyClick()}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-bold text-slate-950 shadow-sm transition-all hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
              >
                {isBusy ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    Locked…
                  </>
                ) : phase === "ISSUED" ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Replay Pass
                  </>
                ) : (
                  <>
                    <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                    Buy Slot #{slotNum} ({formatUsd(nextPriceUsd)} HBAR)
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </>
                )}
              </button>
            </div>
            {holderInvalid && (
              <p
                id="holder-address-error"
                role="alert"
                className="mt-1 font-mono text-[10px] text-rose-300"
              >
                Enter a valid 42-character Sepolia EVM address starting with 0x.
              </p>
            )}
          </div>

          {/* Semantic 4-Step Live Progress Stepper [13_inclusive_components:decisions:68] */}
          <ol className="mt-2.5 grid grid-cols-4 gap-1.5" aria-label="4-step VIP pass progress stepper">
            {[
              { n: 1, title: "x402 HBAR", eta: "~3s" },
              { n: 2, title: "ENSv2 Mint", eta: "~12s" },
              { n: 3, title: "512B Ticket", eta: "EIP-712" },
              { n: 4, title: "Swap 0.05%", eta: "Ready" },
            ].map((s, idx) => {
              const st = stepStates[idx]!;
              return (
                <li
                  key={s.n}
                  className={`rounded-md border px-2 py-1 text-[10px] transition-colors ${
                    st === "done"
                      ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-200"
                      : st === "active"
                        ? "border-blue-400/60 bg-blue-500/15 text-blue-200"
                        : "border-slate-800 bg-slate-950/60 text-slate-400"
                  }`}
                >
                  <div className="flex items-center justify-between font-mono font-semibold">
                    <span>[{s.n}]</span>
                    {st === "done" ? (
                      <>
                        <Check className="h-2.5 w-2.5 text-emerald-300" aria-hidden="true" />
                        <span className="sr-only">(completed)</span>
                      </>
                    ) : st === "active" ? (
                      <>
                        {isBusy ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin text-blue-300" aria-hidden="true" />
                        ) : (
                          <span className="font-mono text-[10px] text-blue-300">
                            {agentConnected ? "402" : "WAIT"}
                          </span>
                        )}
                        <span className="sr-only">(current step)</span>
                      </>
                    ) : (
                      <span className="text-[10px] text-slate-400">{s.eta}</span>
                    )}
                  </div>
                  <div className="truncate font-medium">{s.title}</div>
                </li>
              );
            })}
          </ol>
        </div>
      </div>

      {/* Inline Phase Output: 402 Invoice / Issued Pass / Verified Phase 2 Proof */}
      {errorMsg && (
        <div
          role="alert"
          className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={handleResetFlow}
            className="rounded border border-rose-500/40 px-2 py-0.5 text-[10px] hover:bg-rose-500/20 cursor-pointer"
          >
            Reset
          </button>
        </div>
      )}

      {phase === "AWAITING_X402" && invoice402 && (
        <div className="mt-2.5 rounded-lg border border-blue-500/40 bg-slate-950/90 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="rounded bg-blue-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-blue-300">
                HTTP 402 · x402 v2
              </span>
              <span className="font-mono text-[11px] text-slate-200">
                {invoice402.slotLabel ?? `vip-${slotNum}`}.feepass.eth ·{" "}
                <strong>
                  {invoice402.amountTinybar
                    ? `${formatTinybarsToHbar(invoice402.amountTinybar)} HBAR`
                    : nextPriceHbar
                      ? `${nextPriceHbar} HBAR`
                      : formatUsd(nextPriceUsd)}
                </strong>{" "}
                → <code className="text-blue-300">{invoice402.payTo ?? CONTRACTS.hederaAgentAccountId}</code>
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[10px] text-slate-400">
                nonce: <code className="text-slate-200">{clientNonce}</code>
              </span>
              <button
                type="button"
                onClick={handleResetFlow}
                className="inline-flex items-center gap-1 rounded border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800 cursor-pointer"
              >
                <RefreshCw className="h-2.5 w-2.5" /> New
              </button>
            </div>
          </div>

          {!agentConnected ? (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
              <span>
                {agentUrl ? (
                  <>
                    Agent unreachable at <code className="text-amber-100">{agentUrl}</code> — start the
                    agent server (or wait for Render wake-up) and hit Refresh to settle live{" "}
                    <code className="text-amber-100">x402</code> passes.
                  </>
                ) : (
                  <>
                    Running in <strong>Direct RPC mode</strong>. Point the cockpit at your live HTTPS
                    Render agent URL to settle live <code className="text-amber-100">x402</code> passes.
                  </>
                )}
              </span>
              <button
                type="button"
                onClick={onOpenEndpointSettings}
                className="rounded bg-amber-400/20 px-2 py-0.5 font-semibold text-amber-100 hover:bg-amber-400/30 cursor-pointer"
              >
                Set Agent URL
              </button>
            </div>
          ) : (
            <div className="mt-2 flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                value={paymentSigInput}
                onChange={(e) => setPaymentSigInput(e.target.value)}
                aria-label="Base64 PAYMENT-SIGNATURE header"
                placeholder="Paste base64 PAYMENT-SIGNATURE header (from @x402/hedera client) to settle live…"
                className="flex-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 placeholder:text-slate-400 focus:border-blue-400"
              />
              <button
                type="button"
                disabled={!paymentSigInput.trim() || isBusy}
                onClick={() => void handleSubmitPaymentSignature()}
                className="rounded-md bg-blue-500 px-3 py-1.5 text-[11px] font-bold text-slate-950 hover:bg-blue-400 disabled:opacity-40 cursor-pointer"
              >
                Settle &amp; Mint ENSv2
              </button>
            </div>
          )}

          <div className="mt-2 flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 font-mono text-[10px] text-slate-300">
            <div className="flex items-center gap-1.5 overflow-x-auto whitespace-nowrap">
              <Terminal className="h-3 w-3 shrink-0 text-emerald-400" />
              <span>{curlCommand}</span>
            </div>
            <button
              type="button"
              onClick={() => void copyText("curl", curlCommand)}
              className="ml-2 inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-200 hover:bg-slate-800 cursor-pointer"
            >
              {copiedKey === "curl" ? <Check className="h-2.5 w-2.5 text-emerald-400" /> : <Copy className="h-2.5 w-2.5" />}
              {copiedKey === "curl" ? "Copied" : "Copy curl"}
            </button>
          </div>
        </div>
      )}

      {phase === "ISSUED" && issuedPass && (
        <div
          role="status"
          aria-live="polite"
          className="mt-2.5 rounded-lg border border-emerald-500/50 bg-emerald-950/30 p-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-emerald-400" aria-hidden="true" />
              <strong className="text-emerald-200">{issuedPass.ensName} ISSUED</strong>
              {issuedPass.idempotentReplay && (
                <span className="rounded bg-blue-500/20 px-1.5 py-0.5 font-mono text-[10px] text-blue-200">
                  IDEMPOTENT REPLAY
                </span>
              )}
              <span className="font-mono text-[11px] text-slate-300 tabular-nums">
                Expires in <LiveCountdown targetUnixSec={issuedPass.sepoliaExpiry} />
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <a
                href={issuedPass.hashscanUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-200 hover:bg-emerald-500/20"
              >
                HashScan <ExternalLink className="h-2.5 w-2.5" />
              </a>
              <a
                href={issuedPass.ensTxUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded border border-blue-500/40 bg-blue-500/10 px-2 py-0.5 font-mono text-[10px] text-blue-200 hover:bg-blue-500/20"
              >
                Sepolia ENSv2 <ExternalLink className="h-2.5 w-2.5" />
              </a>
              {issuedPass.hcsTopicUrl && (
                <a
                  href={issuedPass.hcsTopicUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-200 hover:bg-slate-800"
                >
                  HCS #{issuedPass.hcsSeqNum ?? "—"} <ExternalLink className="h-2.5 w-2.5" />
                </a>
              )}
              <button
                type="button"
                onClick={() => void copyText("ticket", JSON.stringify(issuedPass, null, 2))}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                {copiedKey === "ticket" ? "Copied JSON" : "Copy Ticket"}
              </button>
              <button
                type="button"
                onClick={handleResetFlow}
                className="rounded border border-slate-700 px-2 py-0.5 text-[10px] text-slate-400 hover:text-white cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
          <div className="mt-1.5 font-mono text-[10px] text-slate-400">
            digest: <span className="text-slate-200">{shortenHex(issuedPass.digest, 12, 10)}</span> ·
            holder: <span className="text-slate-200">{shortenHex(issuedPass.holder, 8, 6)}</span> ·
            fee: <span className="text-emerald-300">0.05% (500 pips)</span>
          </div>
        </div>
      )}

      {/* Compact Footer Strip with Verified Live E2E Proof Pills */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/60 text-[10px] text-slate-400">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-slate-300">Verified On-Chain E2E Receipts:</span>
          <a
            href={hashscanTxUrl(CONTRACTS.phase2VerifiedX402TxId)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900/80 px-1.5 py-0.5 font-mono text-emerald-300 hover:border-emerald-500/50"
          >
            x402 HBAR Settlement <ExternalLink className="h-2.5 w-2.5" />
          </a>
          <a
            href={sepoliaEtherscanTxUrl(CONTRACTS.phase2VerifiedEnsMintTx)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900/80 px-1.5 py-0.5 font-mono text-blue-300 hover:border-blue-500/50"
          >
            ENSv2 Mint TX <ExternalLink className="h-2.5 w-2.5" />
          </a>
          <a
            href={sepoliaEtherscanAddressUrl(CONTRACTS.sepoliaSubregistry)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900/80 px-1.5 py-0.5 font-mono text-slate-300 hover:border-blue-500/50"
          >
            Subregistry History <ExternalLink className="h-2.5 w-2.5" />
          </a>
          <a
            href={hashscanTopicUrl(CONTRACTS.hederaHcsTopicId)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900/80 px-1.5 py-0.5 font-mono text-slate-300 hover:border-slate-500"
          >
            HCS {CONTRACTS.hederaHcsTopicId} <ExternalLink className="h-2.5 w-2.5" />
          </a>
        </div>
        <button
          type="button"
          aria-expanded={showReceiptInspector}
          aria-controls="cli-curl-panel"
          onClick={() => setShowReceiptInspector((v) => !v)}
          className="font-mono text-[10px] text-slate-300 underline decoration-slate-600 underline-offset-2 hover:text-white cursor-pointer"
        >
          {showReceiptInspector ? "Hide CLI snippet" : "Agent/Bot curl ↗"}
        </button>
      </div>

      {showReceiptInspector && phase !== "AWAITING_X402" && (
        <div
          id="cli-curl-panel"
          className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-[10px] text-slate-300"
        >
          <div className="overflow-x-auto whitespace-nowrap">{curlCommand}</div>
          <button
            type="button"
            onClick={() => void copyText("curl-footer", curlCommand)}
            className="ml-2 shrink-0 rounded border border-slate-700 px-1.5 py-0.5 hover:bg-slate-800 cursor-pointer"
          >
            {copiedKey === "curl-footer" ? "Copied" : "Copy"}
          </button>
        </div>
      )}
    </section>
  );
}
