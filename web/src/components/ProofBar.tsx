import { useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Flame,
  Loader2,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import {
  CONTRACTS,
  ZERO_ADDRESS,
  hashscanAccountUrl,
  hashscanContractUrl,
  hashscanTopicUrl,
  hashscanTxUrl,
  sepoliaBlockscoutAddressUrl,
  sepoliaEtherscanAddressUrl,
  sepoliaEtherscanTxUrl,
} from "../constants";
import type {
  EnsLookupResult,
  LedgerResponse,
  OnChainSnapshot,
  SimulateCheatProofResult,
} from "../types";
import {
  SLOT_CURVE,
  formatTinybarsToHbar,
  formatUsd,
  shortenHex,
} from "../lib/math";
import { LiveCountdown } from "./LiveCountdown";
import {
  buildBrowserShowcaseCheatProof,
  formatWalletError,
  lookupEnsSlotOnChain,
  requestAgentSimulateCheat,
  sendHederaSlashTransaction,
} from "../lib/clients";

interface ProofBarProps {
  agentUrl: string;
  agentConnected: boolean;
  ledger: LedgerResponse | null;
  onChain: OnChainSnapshot | null;
  selectedSlotLabel: string;
  selectedSlotHolder: string | null;
  connectedAddress: Address | null;
  onRefresh: () => void;
}

type DrawerTab = "slash" | "hcs" | "contracts" | "curve";

export function ProofBar({
  agentUrl,
  agentConnected,
  ledger,
  onChain,
  selectedSlotLabel,
  selectedSlotHolder,
  connectedAddress,
  onRefresh,
}: ProofBarProps) {
  // ENSv2 live resolver state
  const [ensLabel, setEnsLabel] = useState(selectedSlotLabel || "vip-1");
  const [ensAccountInput, setEnsAccountInput] = useState(selectedSlotHolder || "");
  const [ensLoading, setEnsLoading] = useState(false);
  const [ensResult, setEnsResult] = useState<EnsLookupResult | null>(null);
  const [ensError, setEnsError] = useState<string | null>(null);
  // Monotonic sequence guard prevents stale RPC responses overwriting newer slot clicks [makarevich_advanced_react:templates:17]
  const ensLookupSeqRef = useRef(0);

  // Slash proof & drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("contracts");
  const [demoToken, setDemoToken] = useState("");
  const [slashLoading, setSlashLoading] = useState(false);
  const [slashProof, setSlashProof] = useState<SimulateCheatProofResult | null>(null);
  const [slashError, setSlashError] = useState<string | null>(null);
  const [slashTxHash, setSlashTxHash] = useState<Hex | null>(null);
  const [sendingTx, setSendingTx] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setEnsLabel(selectedSlotLabel);
    if (selectedSlotHolder) {
      setEnsAccountInput(selectedSlotHolder);
    }
  }, [selectedSlotLabel, selectedSlotHolder]);

  const runEnsLookup = async (labelToCheck = ensLabel, acctRaw = ensAccountInput) => {
    const seq = ++ensLookupSeqRef.current;
    setEnsLoading(true);
    setEnsError(null);
    try {
      const candidate = acctRaw.trim() || connectedAddress || "";
      const acct: Address | null = candidate && isAddress(candidate) ? getAddress(candidate) : null;
      const res = await lookupEnsSlotOnChain(labelToCheck, acct);
      if (seq !== ensLookupSeqRef.current) return;
      setEnsResult(res);
    } catch (err) {
      if (seq !== ensLookupSeqRef.current) return;
      setEnsError(err instanceof Error ? err.message : "Sepolia RPC lookup failed");
    } finally {
      if (seq === ensLookupSeqRef.current) {
        setEnsLoading(false);
      }
    }
  };

  useEffect(() => {
    void runEnsLookup(selectedSlotLabel, selectedSlotHolder ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSlotLabel]);

  const handleSimulateSlash = async () => {
    setSlashLoading(true);
    setSlashError(null);
    setSlashTxHash(null);
    setDrawerOpen(true);
    setDrawerTab("slash");
    try {
      const holderA = connectedAddress ?? undefined;
      let proof: SimulateCheatProofResult;
      if (agentConnected && agentUrl) {
        proof = await requestAgentSimulateCheat({
          agentUrl,
          holderA,
          demoToken: demoToken.trim() || undefined,
        });
      } else {
        proof = await buildBrowserShowcaseCheatProof({ holderA });
      }
      setSlashProof(proof);
    } catch (err) {
      setSlashError(err instanceof Error ? err.message : "Could not generate equivocation proof");
    } finally {
      setSlashLoading(false);
    }
  };

  const handleSendSlashTx = async () => {
    if (!slashProof || sendingTx) return;
    setSendingTx(true);
    setSlashError(null);
    try {
      const hash = await sendHederaSlashTransaction(slashProof);
      setSlashTxHash(hash);
      onRefresh();
    } catch (err) {
      setSlashError(formatWalletError(err));
    } finally {
      setSendingTx(false);
    }
  };

  const copyText = async (key: string, val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      // clipboard denied
    }
  };

  // Compute displayed P&L from live Agent ledger if connected, otherwise Hedera Mirror Node live reads
  const totalInTiny = ledger ? ledger.totalInTinybar : (onChain?.mirrorInTinybar ?? 0);
  const totalOutTiny = ledger ? ledger.totalOutTinybar : (onChain?.mirrorOutTinybar ?? 0);
  const netTiny = totalInTiny - totalOutTiny;
  const marginPct = ledger
    ? ledger.marginPct
    : totalInTiny > 0
      ? Math.round((netTiny / totalInTiny) * 1000) / 10
      : 0;
  const treasuryZone = ledger?.treasuryZone ?? (netTiny >= 0 ? "GREEN" : "RED");

  const activeBondHbar = ledger
    ? formatTinybarsToHbar(ledger.activeBondTinybar, 4)
    : onChain?.activeBondTinybar !== null && onChain?.activeBondTinybar !== undefined
      ? formatTinybarsToHbar(onChain.activeBondTinybar, 4)
      : "—";
  const burnedHbar = ledger
    ? formatTinybarsToHbar(ledger.burnedTinybar, 4)
    : onChain?.burnedTinybar !== null && onChain?.burnedTinybar !== undefined
      ? formatTinybarsToHbar(onChain.burnedTinybar, 4)
      : "—";

  const domainParityOk = onChain ? onChain.domainParityOk : Boolean(ledger);
  const hcsMessages = onChain?.hcsMessages ?? [];

  const openDrawer = (tab: DrawerTab) => {
    if (drawerOpen && drawerTab === tab) {
      setDrawerOpen(false);
    } else {
      setDrawerTab(tab);
      setDrawerOpen(true);
    }
  };

  return (
    <section className="card-surface rounded-xl p-3.5" aria-label="Live on-chain proofs">
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {/* Col 1: Live HashScan Books */}
        <div className="flex flex-col justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                <BookOpen className="h-3.5 w-3.5 text-emerald-400" />
                HashScan Books
              </span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                  treasuryZone === "GREEN"
                    ? "bg-emerald-500/15 text-emerald-300"
                    : treasuryZone === "YELLOW"
                      ? "bg-amber-500/15 text-amber-300"
                      : "bg-rose-500/15 text-rose-300"
                }`}
              >
                {treasuryZone} · {marginPct.toFixed(1)}%
              </span>
            </div>

            <div className="mt-2 grid grid-cols-3 gap-1.5 font-mono text-[11px] tabular-nums">
              <div className="rounded border border-slate-800/80 bg-slate-900/50 px-2 py-1.5">
                <div className="text-[10px] font-medium text-slate-400">REV IN</div>
                <div className="font-semibold text-emerald-300">
                  {formatTinybarsToHbar(totalInTiny, 2)}
                </div>
              </div>
              <div className="rounded border border-slate-800/80 bg-slate-900/50 px-2 py-1.5">
                <div className="text-[10px] font-medium text-slate-400">SPEND OUT</div>
                <div className="font-semibold text-slate-200">
                  {formatTinybarsToHbar(totalOutTiny, 2)}
                </div>
              </div>
              <div className="rounded border border-slate-800/80 bg-slate-900/50 px-2 py-1.5">
                <div className="text-[10px] font-medium text-slate-400">NET HBAR</div>
                <div className={`font-semibold ${netTiny >= 0 ? "text-white" : "text-rose-300"}`}>
                  {netTiny > 0 ? "+" : ""}
                  {formatTinybarsToHbar(netTiny, 2)}
                </div>
              </div>
            </div>

            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[10px] text-slate-400 font-mono tabular-nums">
              <span>
                Bal:{" "}
                <strong className="text-slate-200">
                  {onChain?.agentBalanceTinybar !== null && onChain?.agentBalanceTinybar !== undefined
                    ? `${formatTinybarsToHbar(onChain.agentBalanceTinybar, 2)} HBAR`
                    : "…"}
                </strong>
              </span>
              <span>
                Ext wallets:{" "}
                <strong className="text-slate-200">{onChain?.externalCounterparties ?? "—"}</strong> (
                {onChain?.externalTxCount ?? 0} txs)
              </span>
            </div>
          </div>

          <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 pt-1.5 border-t border-slate-800/70 text-[10px]">
            <div className="flex items-center gap-2">
              <a
                href={hashscanAccountUrl(CONTRACTS.hederaAgentAccountId)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-0.5 font-mono text-emerald-300 hover:underline"
              >
                {CONTRACTS.hederaAgentAccountId} <ExternalLink className="h-2.5 w-2.5" />
              </a>
              <a
                href={hashscanTopicUrl(CONTRACTS.hederaHcsTopicId)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-0.5 font-mono text-slate-300 hover:underline"
              >
                HCS ({hcsMessages[0]?.sequenceNumber ?? 0}) <ExternalLink className="h-2.5 w-2.5" />
              </a>
            </div>
            <button
              type="button"
              aria-expanded={drawerOpen && drawerTab === "hcs"}
              aria-controls="proof-drawer-panel"
              onClick={() => openDrawer("hcs")}
              className="font-mono text-slate-300 hover:text-white cursor-pointer"
            >
              Feed {drawerOpen && drawerTab === "hcs" ? "▴" : "▾"}
            </button>
          </div>
        </div>

        {/* Col 2: Live ENSv2 Role Resolution */}
        <div className="flex flex-col justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                <Search className="h-3.5 w-3.5 text-blue-400" />
                ENSv2 Resolution
              </span>
              <span className="font-mono text-[10px] text-slate-400">VIP_ROLE = 1&lt;&lt;64</span>
            </div>

            <div className="mt-2 flex items-center gap-1.5">
              <select
                value={ensLabel}
                onChange={(e) => {
                  setEnsLabel(e.target.value);
                  void runEnsLookup(e.target.value, ensAccountInput);
                }}
                aria-label="Select ENSv2 VIP subname"
                className="rounded border border-slate-700 bg-slate-900 px-1.5 py-1 font-mono text-[11px] text-slate-100"
              >
                {SLOT_CURVE.map((r) => (
                  <option key={r.slotId} value={r.label}>
                    {r.label}.feepass.eth
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={ensAccountInput}
                onChange={(e) => setEnsAccountInput(e.target.value)}
                placeholder="0x… check role"
                aria-label="Account address for ENSv2 hasRoles lookup"
                className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[10px] text-slate-100 placeholder:text-slate-400"
              />
              <button
                type="button"
                onClick={() => void runEnsLookup()}
                disabled={ensLoading}
                className="rounded border border-blue-500/40 bg-blue-500/15 px-2 py-1 text-[10px] font-semibold text-blue-200 hover:bg-blue-500/25 disabled:opacity-50 cursor-pointer"
              >
                {ensLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : "Verify"}
              </button>
            </div>

            <div className="mt-2 rounded border border-slate-800/80 bg-slate-900/50 px-2.5 py-1.5 font-mono text-[10px]">
              {ensError ? (
                <span className="text-rose-300">{ensError}</span>
              ) : ensResult ? (
                <div className="flex flex-wrap items-center justify-between gap-1 tabular-nums">
                  <span className="inline-flex items-center gap-1">
                    {ensResult.hasVipRole === true ? (
                      <>
                        <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                        <span className="text-emerald-300 font-semibold">hasRoles = true</span>
                      </>
                    ) : ensResult.hasVipRole === false ? (
                      <>
                        <XCircle className="h-3 w-3 text-slate-400" />
                        <span className="text-slate-300">hasRoles = false</span>
                      </>
                    ) : ensResult.owner.toLowerCase() !== ZERO_ADDRESS && !ensResult.isExpired ? (
                      <>
                        <CheckCircle2 className="h-3 w-3 text-blue-400" />
                        <span className="text-blue-300">
                          owner {shortenHex(ensResult.owner, 6, 4)}
                        </span>
                      </>
                    ) : (
                      <span className="text-slate-400">slot unowned / pruned</span>
                    )}
                  </span>
                  <span className="text-slate-400">
                    {ensResult.isExpired ? (
                      "expired/0"
                    ) : (
                      <>
                        TTL <LiveCountdown targetUnixSec={ensResult.expiry} expiredLabel="expired" />
                      </>
                    )}
                  </span>
                </div>
              ) : (
                <span className="text-slate-400">Reading Sepolia Subregistry…</span>
              )}
            </div>
          </div>

          <div className="mt-2 flex items-center justify-between pt-1.5 border-t border-slate-800/70 text-[10px]">
            <a
              href={sepoliaBlockscoutAddressUrl(CONTRACTS.sepoliaSubregistry)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-0.5 font-mono text-blue-300 hover:underline"
            >
              Subregistry {shortenHex(CONTRACTS.sepoliaSubregistry, 6, 4)}{" "}
              <ExternalLink className="h-2.5 w-2.5" />
            </a>
            <span className="font-mono text-slate-400">Sepolia 11155111</span>
          </div>
        </div>

        {/* Col 3: Bridge-Free Honesty Bond & Slash Trigger */}
        <div className="flex flex-col justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                <Flame className="h-3.5 w-3.5 text-rose-400" />
                Honesty Bond Vault
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  domainParityOk
                    ? "bg-emerald-500/15 text-emerald-300"
                    : "bg-slate-800 text-slate-300"
                }`}
                title="Byte-identical cross-chain EIP-712 DOMAIN_SEPARATOR verified on Sepolia & Hedera"
              >
                <ShieldCheck className="h-2.5 w-2.5" aria-hidden="true" />
                {domainParityOk ? "EIP-712 MATCH" : "CHECKING"}
              </span>
            </div>

            <div className="mt-2 grid grid-cols-2 gap-1.5 font-mono text-[11px] tabular-nums">
              <div className="rounded border border-slate-800/80 bg-slate-900/50 px-2 py-1.5">
                <div className="text-[10px] font-medium text-slate-400">ACTIVE BOND</div>
                <div className="font-semibold text-white">{activeBondHbar} HBAR</div>
              </div>
              <div className="rounded border border-slate-800/80 bg-slate-900/50 px-2 py-1.5">
                <div className="text-[10px] font-medium text-slate-400">BURNED (80%)</div>
                <div className="font-semibold text-rose-300">{burnedHbar} HBAR</div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleSimulateSlash()}
              disabled={slashLoading}
              className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-rose-500/50 bg-rose-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-rose-200 transition-colors hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
            >
              {slashLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5" />
              )}
              Simulate Double-Sign &amp; Slash Bond
            </button>
          </div>

          <div className="mt-2 flex items-center justify-between pt-1.5 border-t border-slate-800/70 text-[10px]">
            <a
              href={hashscanContractUrl(CONTRACTS.hederaHonestyVault)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-0.5 font-mono text-rose-300 hover:underline"
            >
              Vault {shortenHex(CONTRACTS.hederaHonestyVault, 6, 4)}{" "}
              <ExternalLink className="h-2.5 w-2.5" />
            </a>
            <span className="font-mono text-slate-400">80% burn · 20% bounty</span>
          </div>
        </div>
      </div>

      {/* Progressive Disclosure Toggle Bar [13_inclusive_components:failures:17] */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/70 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "slash", label: "Slash Proof & Calldata" },
              { id: "hcs", label: `HCS Consensus Log (${hcsMessages.length})` },
              { id: "contracts", label: "Verified Contracts" },
              { id: "curve", label: "10-Slot Price Curve" },
            ] as const
          ).map((t) => {
            const active = drawerOpen && drawerTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                aria-expanded={active}
                aria-pressed={active}
                aria-controls="proof-drawer-panel"
                onClick={() => openDrawer(t.id)}
                className={`rounded-md border px-2 py-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "border-slate-500 bg-slate-800 text-white"
                    : "border-slate-800 bg-slate-900/60 text-slate-300 hover:border-slate-600 hover:text-white"
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          aria-expanded={drawerOpen}
          aria-controls="proof-drawer-panel"
          onClick={() => setDrawerOpen((v) => !v)}
          className="inline-flex items-center gap-1 text-[10px] text-slate-300 hover:text-white cursor-pointer"
        >
          {drawerOpen ? (
            <>
              Collapse details <ChevronUp className="h-3 w-3" aria-hidden="true" />
            </>
          ) : (
            <>
              Inspect proofs <ChevronDown className="h-3 w-3" aria-hidden="true" />
            </>
          )}
        </button>
      </div>

      {/* Expandable Progressive Disclosure Drawer */}
      {drawerOpen && (
        <div
          id="proof-drawer-panel"
          className="mt-2.5 rounded-lg border border-slate-800 bg-slate-950/90 p-3 text-xs"
        >
          {drawerTab === "slash" && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] text-slate-300">
                  <strong>Bridge-Free Equivocation Slashing:</strong> Two conflicting Sepolia EIP-712
                  signatures for the same <code className="text-slate-100">(windowId, slotId)</code>{" "}
                  are verified directly on Hedera Testnet (<code className="text-slate-100">296</code>)
                  with zero bridge or oracle.
                </div>
                {agentConnected && (
                  <input
                    type="password"
                    value={demoToken}
                    onChange={(e) => setDemoToken(e.target.value)}
                    aria-label="Optional X-Demo-Token for armed live bond slash"
                    placeholder="Optional X-Demo-Token (if armed)"
                    className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[10px] text-slate-200 placeholder:text-slate-400"
                  />
                )}
              </div>

              {slashError && (
                <div
                  role="alert"
                  className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200"
                >
                  {slashError}
                </div>
              )}

              {slashProof ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                      <span
                        className={`rounded px-1.5 py-0.5 font-bold ${
                          slashProof.liveSlashArmed
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-amber-500/20 text-amber-200"
                        }`}
                      >
                        {slashProof.liveSlashArmed ? "LIVE BOND ARMED" : "SAFE SHOWCASE SIGNER"}
                      </span>
                      <span className="text-slate-400">
                        crime: <code className="text-slate-200">{slashProof.crime}</code>
                      </span>
                      <span className="text-slate-400">
                        signer: <code className="text-slate-200">{shortenHex(slashProof.signerAddress, 8, 6)}</code>
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void copyText("calldata", slashProof.calldata)}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[10px] text-slate-200 hover:bg-slate-800 cursor-pointer"
                      >
                        {copiedKey === "calldata" ? (
                          <Check className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedKey === "calldata" ? "Copied Calldata" : "Copy Calldata"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSendSlashTx()}
                        disabled={sendingTx}
                        className="inline-flex items-center gap-1 rounded bg-rose-500 px-2.5 py-1 text-[10px] font-bold text-slate-950 hover:bg-rose-400 disabled:opacity-50 cursor-pointer"
                        title={
                          slashProof.liveSlashArmed
                            ? "Submit live slashEquivocation transaction to Hedera Testnet (296)"
                            : "Safe showcase proof reverts on-chain with InvalidAgentSignature so public bots cannot drain the 5 HBAR bond before judges test"
                        }
                      >
                        {sendingTx ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Send className="h-3 w-3" />
                        )}
                        Send via Wallet (Hedera 296)
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 font-mono text-[10px]">
                    <div className="rounded border border-slate-800 bg-slate-900/70 p-2">
                      <div className="font-semibold text-blue-300">
                        Ticket A · Slot #{slashProof.ticketA.ticket.slotId} (Win {slashProof.ticketA.ticket.windowId})
                      </div>
                      <div className="mt-1 text-slate-400">
                        holder: <span className="text-slate-200">{shortenHex(slashProof.ticketA.ticket.holder, 10, 6)}</span>
                      </div>
                      <div className="text-slate-400">
                        digest: <span className="text-slate-200">{shortenHex(slashProof.ticketA.digest, 12, 10)}</span>
                      </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-900/70 p-2">
                      <div className="font-semibold text-rose-300">
                        Ticket B · Slot #{slashProof.ticketB.ticket.slotId} (Win {slashProof.ticketB.ticket.windowId})
                      </div>
                      <div className="mt-1 text-slate-400">
                        holder: <span className="text-slate-200">{shortenHex(slashProof.ticketB.ticket.holder, 10, 6)}</span>
                      </div>
                      <div className="text-slate-400">
                        digest: <span className="text-slate-200">{shortenHex(slashProof.ticketB.digest, 12, 10)}</span>
                      </div>
                    </div>
                  </div>

                  <p className="text-[10px] text-slate-400">{slashProof.note}</p>

                  <div className="max-h-20 overflow-auto rounded border border-slate-800 bg-slate-900 p-2 font-mono text-[10px] text-slate-300 break-all">
                    {slashProof.calldata}
                  </div>

                  {slashTxHash && (
                    <div
                      role="status"
                      aria-live="polite"
                      className="flex items-center gap-2 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 font-mono text-[10px] text-emerald-200"
                    >
                      <span>Submitted to Hedera Testnet:</span>
                      <a
                        href={hashscanTxUrl(slashTxHash)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 underline"
                      >
                        {shortenHex(slashTxHash, 10, 8)} <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-[11px] text-slate-400">
                  Click <strong>Simulate Double-Sign &amp; Slash Bond</strong> above to sign two conflicting
                  Sepolia EIP-712 tickets and encode live <code className="text-slate-200">slashEquivocation(...)</code>{" "}
                  calldata for Hedera Testnet (<code className="text-slate-200">296</code>).
                </div>
              )}
            </div>
          )}

          {drawerTab === "hcs" && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  Latest immutable audit events on Hedera Consensus Service topic{" "}
                  <code className="text-slate-200">{CONTRACTS.hederaHcsTopicId}</code>
                </span>
                <a
                  href={hashscanTopicUrl(CONTRACTS.hederaHcsTopicId)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-emerald-300 hover:underline"
                >
                  Open HashScan <ExternalLink className="h-2.5 w-2.5" />
                </a>
              </div>
              {hcsMessages.length === 0 ? (
                <div className="rounded border border-slate-800 bg-slate-900/50 p-2.5 font-mono text-[10px] text-slate-400">
                  No HCS messages loaded yet from Mirror Node.
                </div>
              ) : (
                <div className="max-h-40 space-y-1 overflow-auto">
                  {hcsMessages.map((m) => (
                    <div
                      key={m.sequenceNumber}
                      className="rounded border border-slate-800 bg-slate-900/60 px-2.5 py-1.5 font-mono text-[10px]"
                    >
                      <div className="flex items-center justify-between text-slate-400">
                        <span className="text-emerald-300 font-semibold">
                          Seq #{m.sequenceNumber}{" "}
                          {typeof m.parsed?.type === "string" ? `· ${m.parsed.type}` : ""}
                        </span>
                        <span>{m.consensusTimestamp}</span>
                      </div>
                      <div className="mt-0.5 truncate text-slate-300">{m.rawText}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {drawerTab === "contracts" && (
            <div className="overflow-x-auto">
              <table className="w-full text-left font-mono text-[10px]">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-1 pr-3">Chain</th>
                    <th className="py-1 pr-3">Contract / Artifact</th>
                    <th className="py-1 pr-3">Address / ID</th>
                    <th className="py-1 text-right">Proof</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 text-slate-300">
                  <tr>
                    <td className="py-1.5 pr-3">Sepolia (11155111)</td>
                    <td className="py-1.5 pr-3 font-semibold text-white">FeePassHook (v4)</td>
                    <td className="py-1.5 pr-3">{CONTRACTS.sepoliaHook}</td>
                    <td className="py-1.5 text-right">
                      <a
                        href={sepoliaEtherscanAddressUrl(CONTRACTS.sepoliaHook)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-emerald-300 hover:underline"
                      >
                        Etherscan ↗
                      </a>
                    </td>
                  </tr>
                  <tr>
                    <td className="py-1.5 pr-3">Sepolia (11155111)</td>
                    <td className="py-1.5 pr-3 font-semibold text-white">FeePassSubregistry (ENSv2)</td>
                    <td className="py-1.5 pr-3">{CONTRACTS.sepoliaSubregistry}</td>
                    <td className="py-1.5 text-right">
                      <a
                        href={sepoliaBlockscoutAddressUrl(CONTRACTS.sepoliaSubregistry)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-blue-300 hover:underline"
                      >
                        Blockscout ↗
                      </a>
                    </td>
                  </tr>
                  <tr>
                    <td className="py-1.5 pr-3">Sepolia (11155111)</td>
                    <td className="py-1.5 pr-3 font-semibold text-white">ETH/USDC Pool + LP #{CONTRACTS.sepoliaLpTokenId}</td>
                    <td className="py-1.5 pr-3">{shortenHex(CONTRACTS.sepoliaPoolId, 16, 12)}</td>
                    <td className="py-1.5 text-right">
                      <a
                        href={sepoliaEtherscanTxUrl(CONTRACTS.sepoliaLpSeedTx)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-emerald-300 hover:underline"
                      >
                        Seed TX ↗
                      </a>
                    </td>
                  </tr>
                  <tr>
                    <td className="py-1.5 pr-3">Hedera Testnet (296)</td>
                    <td className="py-1.5 pr-3 font-semibold text-white">HonestyBondVault</td>
                    <td className="py-1.5 pr-3">{CONTRACTS.hederaHonestyVault}</td>
                    <td className="py-1.5 text-right">
                      <a
                        href={hashscanContractUrl(CONTRACTS.hederaHonestyVault)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-rose-300 hover:underline"
                      >
                        HashScan ↗
                      </a>
                    </td>
                  </tr>
                  <tr>
                    <td className="py-1.5 pr-3">Cross-Chain EIP-712</td>
                    <td className="py-1.5 pr-3 font-semibold text-white">Shared DOMAIN_SEPARATOR</td>
                    <td className="py-1.5 pr-3">{CONTRACTS.expectedDomainSeparator}</td>
                    <td className="py-1.5 text-right text-emerald-300">
                      {domainParityOk ? "BYTE-IDENTICAL ✓" : "LIVE CHECK"}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {drawerTab === "curve" && (
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5 lg:grid-cols-10 font-mono text-[10px] tabular-nums">
              {SLOT_CURVE.map((row) => (
                <div
                  key={row.slotId}
                  className="rounded border border-slate-800 bg-slate-900/60 p-2 text-center"
                >
                  <div className="font-semibold text-slate-200">{row.label}</div>
                  <div className="mt-0.5 text-emerald-300">{formatUsd(row.calmUsd)} calm</div>
                  <div className="text-amber-300">{formatUsd(row.surgeUsd)} surge</div>
                  <div className="mt-0.5 text-[10px] text-slate-400">
                    {row.calmTtlSec}s / {row.surgeTtlSec}s
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
