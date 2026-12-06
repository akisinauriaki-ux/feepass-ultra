import { Activity, Clock, ShieldCheck, ShieldAlert, Zap } from "lucide-react";
import type { LedgerSlotEntry, MarketRegime } from "../types";
import {
  formatFeePct,
  formatUsd,
  getSlotCurvePriceUsd,
  shortenHex,
} from "../lib/math";
import { LiveCountdown } from "./LiveCountdown";

interface ScarcityBarProps {
  windowId: number;
  windowEndsAt: number;
  regime: MarketRegime;
  publicFeePips: number;
  nextSlotId: number | null;
  nextPriceUsd: number;
  nextPriceHbar: string | null;
  ttlSec: number;
  circuitState: string;
  priceStale: boolean;
  slots: LedgerSlotEntry[];
  selectedSlotLabel: string;
  onSelectSlot: (slotLabel: string, holder: string | null) => void;
}

export function ScarcityBar({
  windowId,
  windowEndsAt,
  regime,
  publicFeePips,
  nextSlotId,
  nextPriceUsd,
  nextPriceHbar,
  ttlSec,
  circuitState,
  priceStale,
  slots,
  selectedSlotLabel,
  onSelectSlot,
}: ScarcityBarProps) {
  const availableCount = slots.filter((s) => s.status === "AVAILABLE").length;
  const activeCount = slots.filter(
    (s) => s.status === "ISSUED" || s.status === "ENS_MINTED" || s.status === "PAID",
  ).length;
  const isSurge = regime === "SURGE";
  const isCircuitClosed = circuitState === "CLOSED" || circuitState === "RPC_OK";

  return (
    <section className="card-surface rounded-xl px-4 py-3" aria-label="Live 10-slot scarcity meter">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-800/80">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            10-Slot ENSv2 Scarcity Meter
          </span>
          <span className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900/90 px-2 py-0.5 text-[11px] font-mono text-slate-300 tabular-nums">
            Win #{windowId}
          </span>
          <span className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900/90 px-2 py-0.5 text-[11px] font-mono text-slate-300 tabular-nums">
            <Clock className="h-3 w-3 text-slate-400" aria-hidden="true" />
            <LiveCountdown targetUnixSec={windowEndsAt} />
          </span>
          <span
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
              isSurge
                ? "border-amber-500/50 bg-amber-500/15 text-amber-300"
                : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
            }`}
          >
            {isSurge ? <Zap className="h-3 w-3" /> : <Activity className="h-3 w-3" />}
            {regime} · Public {formatFeePct(publicFeePips)} · TTL {ttlSec}s
          </span>
          {priceStale && (
            <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
              Vol feed warming
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="text-slate-400 tabular-nums">
            Open:{" "}
            <strong className="text-emerald-300 font-semibold">{availableCount}/10</strong>
            {activeCount > 0 && (
              <>
                {" · "}Active: <strong className="text-blue-300 font-semibold">{activeCount}</strong>
              </>
            )}
          </span>
          <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-950/50 px-2 py-0.5 font-mono text-emerald-200 tabular-nums">
            {nextSlotId !== null ? (
              <>
                Next #{nextSlotId}: <strong>{formatUsd(nextPriceUsd)}</strong>
                {nextPriceHbar ? (
                  <span className="text-emerald-400/80">({nextPriceHbar} HBAR)</span>
                ) : null}
              </>
            ) : (
              <span className="text-amber-300">SOLD OUT</span>
            )}
          </span>
          <span
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] ${
              isCircuitClosed
                ? "border-slate-700 bg-slate-900 text-slate-300"
                : "border-rose-500/50 bg-rose-500/15 text-rose-300"
            }`}
            title="3-state agent circuit breaker (returns HTTP 503 strictly before HTTP 402 if degraded)"
          >
            {isCircuitClosed ? (
              <ShieldCheck className="h-3 w-3 text-emerald-400" />
            ) : (
              <ShieldAlert className="h-3 w-3 text-rose-400" />
            )}
            CB:{circuitState}
          </span>
        </div>
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-1.5 sm:grid-cols-5 lg:grid-cols-10">
        {slots.map((slot) => {
          const isAvailable = slot.status === "AVAILABLE";
          const isActive =
            slot.status === "ISSUED" || slot.status === "ENS_MINTED" || slot.status === "PAID";
          const isPruned = slot.status === "PRUNED";
          const isNext = nextSlotId === slot.slotId && isAvailable;
          const isSelected = selectedSlotLabel === slot.slotLabel;
          const slotPrice = getSlotCurvePriceUsd(slot.slotId, regime);
          const hasExpiry = Boolean(isActive && slot.sepoliaExpiry);

          let toneClass =
            "border-emerald-500/30 bg-emerald-500/[0.06] hover:border-emerald-400/70 hover:bg-emerald-500/[0.12] text-emerald-100";
          let dotClass = "bg-emerald-400";
          let statusLabel = formatUsd(slotPrice);

          if (isActive) {
            toneClass =
              "border-blue-500/50 bg-blue-500/15 hover:border-blue-400 text-blue-100";
            dotClass = "bg-blue-400 motion-safe:animate-pulse";
            statusLabel = slot.holder ? shortenHex(slot.holder, 4, 3) : slot.status;
          } else if (isPruned) {
            toneClass =
              "border-slate-700/80 bg-slate-800/50 hover:border-slate-500 text-slate-300";
            dotClass = "bg-slate-400";
            statusLabel = "PRUNED";
          } else if (slot.status === "FAILED_REFUNDABLE") {
            toneClass =
              "border-rose-500/40 bg-rose-500/10 hover:border-rose-400 text-rose-200";
            dotClass = "bg-rose-400";
            statusLabel = "REFUND";
          }

          return (
            <button
              key={slot.slotId}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectSlot(slot.slotLabel, slot.holder)}
              title={`${slot.ensName} · ${slot.status}${slot.holder ? ` · ${slot.holder}` : ""} — click to verify on Sepolia ENSv2`}
              className={`group relative flex flex-col items-start rounded-lg border px-2 py-1.5 text-left transition-all cursor-pointer ${toneClass} ${
                isSelected ? "ring-1 ring-white/70" : ""
              } ${isNext ? "border-emerald-400/80 shadow-[0_0_12px_-4px_rgba(16,185,129,0.65)]" : ""}`}
            >
              <div className="flex w-full items-center justify-between gap-1">
                <span className="font-mono text-[11px] font-semibold tracking-tight">
                  {slot.slotLabel}
                </span>
                <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} aria-hidden="true" />
              </div>
              <div className="mt-0.5 flex w-full items-center justify-between gap-1 font-mono text-[10px] tabular-nums">
                <span className="truncate">{statusLabel}</span>
                {hasExpiry && slot.sepoliaExpiry ? (
                  <LiveCountdown
                    targetUnixSec={slot.sepoliaExpiry}
                    className="text-[10px] text-blue-200"
                  />
                ) : isNext ? (
                  <span className="rounded bg-emerald-500/25 px-1 text-[10px] font-bold uppercase leading-tight text-emerald-200">
                    NEXT
                  </span>
                ) : null}
              </div>
            </button>
          );
        })}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" /> Available
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-blue-400" aria-hidden="true" /> Active ENSv2 Role
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-slate-400" aria-hidden="true" /> Auto-Pruned
          </span>
        </div>
        <span>Max 1 slot/wallet/window (Seine Net) · Click any pill to verify live ENSv2 role</span>
      </div>
    </section>
  );
}
