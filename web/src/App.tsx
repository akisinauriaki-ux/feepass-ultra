import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ExternalLink,
  RefreshCw,
  Settings2,
  Wallet,
  X,
} from "lucide-react";
import { getAddress, isAddress, type Address } from "viem";
import {
  CALM_PUBLIC_FEE_PIPS,
  CONTRACTS,
  MAX_SLOTS,
  SURGE_PUBLIC_FEE_PIPS,
  VIP_FEE_PIPS,
  WINDOW_DURATION_SEC,
} from "./constants";
import type {
  LedgerResponse,
  LedgerSlotEntry,
  MarketRegime,
  OnChainSnapshot,
  QuoteResponse,
} from "./types";
import {
  formatTinybarsToHbar,
  getSlotCurvePriceUsd,
  shortenHex,
  usdToTinybars,
} from "./lib/math";
import {
  connectInjectedWallet,
  fetchAgentSnapshot,
  fetchDirectOnChainSnapshot,
  formatWalletError,
  getAlreadyConnectedWallet,
  getInjectedProvider,
  initEip6963Discovery,
  normalizeAgentUrl,
  resolveInitialAgentUrlState,
} from "./lib/clients";
import { ScarcityBar } from "./components/ScarcityBar";
import { SwapProofCard } from "./components/SwapProofCard";
import { ProofBar } from "./components/ProofBar";

const POLL_INTERVAL_MS = 12_000;

export function App() {
  const [initialAgent] = useState(() => resolveInitialAgentUrlState());
  const [agentUrl, setAgentUrl] = useState<string>(initialAgent.url);
  const [agentDraft, setAgentDraft] = useState<string>(initialAgent.url);
  const [untrustedQueryAgent, setUntrustedQueryAgent] = useState<boolean>(
    initialAgent.fromQueryParam,
  );
  const [showSettings, setShowSettings] = useState(false);

  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [ledger, setLedger] = useState<LedgerResponse | null>(null);
  const [agentConnected, setAgentConnected] = useState(false);
  const [agentStatusNote, setAgentStatusNote] = useState<string | null>(null);

  const [onChain, setOnChain] = useState<OnChainSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [fallbackWindowId, setFallbackWindowId] = useState(() =>
    Math.floor(Date.now() / 1000 / WINDOW_DURATION_SEC),
  );

  // Monotonic poll guard drops stale responses when switching agentUrl mid-flight
  const refreshSeqRef = useRef(0);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
  const settingsPopoverRef = useRef<HTMLDivElement | null>(null);

  const [connectedAddress, setConnectedAddress] = useState<Address | null>(null);
  const [walletChainId, setWalletChainId] = useState<number | null>(null);
  const [walletConnecting, setWalletConnecting] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);

  const [selectedSlotLabel, setSelectedSlotLabel] = useState("vip-1");
  const [selectedSlotHolder, setSelectedSlotHolder] = useState<string | null>(null);

  // Escape & outside-click dismissal for Endpoint settings popover with focus return
  useEffect(() => {
    if (!showSettings) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowSettings(false);
        settingsBtnRef.current?.focus();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !settingsPopoverRef.current?.contains(target) &&
        !settingsBtnRef.current?.contains(target)
      ) {
        setShowSettings(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [showSettings]);

  // Discover EIP-6963 wallets, pick up already-authorized accounts silently, and sync changes
  useEffect(() => {
    initEip6963Discovery();
    let mounted = true;
    void getAlreadyConnectedWallet().then((res) => {
      if (mounted && res) {
        setConnectedAddress(res.address);
        setWalletChainId(res.chainId);
      }
    });
    const provider = getInjectedProvider();
    if (!provider?.on || !provider.removeListener) {
      return () => {
        mounted = false;
      };
    }
    const onAccountsChanged = (accounts: unknown) => {
      const list = Array.isArray(accounts) ? accounts : [];
      const first = typeof list[0] === "string" && isAddress(list[0]) ? getAddress(list[0]) : null;
      setConnectedAddress(first);
      if (first) setWalletError(null);
    };
    const onChainChanged = (chainHex: unknown) => {
      if (typeof chainHex === "string") {
        const parsed = parseInt(chainHex, 16);
        if (Number.isFinite(parsed)) setWalletChainId(parsed);
      }
    };
    provider.on("accountsChanged", onAccountsChanged);
    provider.on("chainChanged", onChainChanged);
    return () => {
      mounted = false;
      provider.removeListener?.("accountsChanged", onAccountsChanged);
      provider.removeListener?.("chainChanged", onChainChanged);
    };
  }, []);

  const refreshAll = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    setRefreshing(true);
    setFallbackWindowId(Math.floor(Date.now() / 1000 / WINDOW_DURATION_SEC));
    try {
      const chainPromise = fetchDirectOnChainSnapshot().then((snap) => {
        if (seq !== refreshSeqRef.current) return;
        setOnChain(snap);
      });

      const agentPromise = agentUrl
        ? fetchAgentSnapshot(agentUrl)
            .then((res) => {
              if (seq !== refreshSeqRef.current) return;
              setLedger(res.ledger);
              setQuote(res.quote);
              setAgentConnected(true);
              setAgentStatusNote(res.quoteError);
            })
            .catch((err: unknown) => {
              if (seq !== refreshSeqRef.current) return;
              setAgentConnected(false);
              setLedger(null);
              setQuote(null);
              setAgentStatusNote(err instanceof Error ? err.message : "Agent unreachable");
            })
        : Promise.resolve().then(() => {
            if (seq !== refreshSeqRef.current) return;
            setAgentConnected(false);
            setLedger(null);
            setQuote(null);
            setAgentStatusNote(null);
          });

      await Promise.allSettled([chainPromise, agentPromise]);
    } finally {
      if (seq === refreshSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, [agentUrl]);

  useEffect(() => {
    void refreshAll();
    const timer = setInterval(() => {
      void refreshAll();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refreshAll]);

  const handleConnectWallet = useCallback(async () => {
    if (walletConnecting) return;
    setWalletError(null);
    setWalletConnecting(true);
    try {
      const { address, chainId } = await connectInjectedWallet();
      setConnectedAddress(address);
      setWalletChainId(chainId);
    } catch (err) {
      setWalletError(formatWalletError(err));
    } finally {
      setWalletConnecting(false);
    }
  }, [walletConnecting]);

  const handleSaveAgentUrl = () => {
    const clean = normalizeAgentUrl(agentDraft);
    setAgentUrl(clean);
    setAgentDraft(clean);
    setUntrustedQueryAgent(false);
    try {
      if (clean) {
        window.localStorage.setItem("feepass_agent_url", clean);
      } else {
        window.localStorage.removeItem("feepass_agent_url");
      }
    } catch {
      // ignore storage errors
    }
    setShowSettings(false);
  };

  // Merge live Agent state with direct Sepolia + Hedera RPC reads (zero fake hardcoded telemetry)
  const windowId = quote?.windowId ?? ledger?.windowId ?? fallbackWindowId;
  const windowEndsAt = quote?.windowEndsAt ?? (windowId + 1) * WINDOW_DURATION_SEC;

  const publicFeePips =
    quote?.publicFeeBps ??
    ledger?.publicFeeBps ??
    onChain?.publicDynamicFee ??
    CALM_PUBLIC_FEE_PIPS;
  const vipFeePips = quote?.vipFeeBps ?? ledger?.vipFeeBps ?? onChain?.vipFee ?? VIP_FEE_PIPS;
  const regime: MarketRegime =
    quote?.regime ??
    ledger?.regime ??
    (publicFeePips >= SURGE_PUBLIC_FEE_PIPS ? "SURGE" : "CALM");

  const slots: LedgerSlotEntry[] = useMemo(() => {
    if (ledger?.slots && ledger.slots.length === MAX_SLOTS) {
      return ledger.slots;
    }
    const windowStartSec = windowId * WINDOW_DURATION_SEC;
    return Array.from({ length: MAX_SLOTS }, (_, idx) => {
      const slotId = idx + 1;
      const label = `vip-${slotId}`;
      const oc = onChain?.onChainSlots[idx];
      const active = Boolean(oc?.active && oc.owner);
      // Only mark PRUNED if the slot expired/pruned inside the current 10-min window;
      // slots pruned in earlier windows are open again in the new window.
      const prunedInCurrentWindow = Boolean(oc && !oc.active && oc.expiry >= windowStartSec);
      return {
        slotId,
        slotLabel: label,
        ensName: `${label}.feepass.eth`,
        status: active ? "ISSUED" : prunedInCurrentWindow ? "PRUNED" : "AVAILABLE",
        holder: active && oc ? oc.owner : null,
        sepoliaExpiry: active && oc ? oc.expiry : null,
        ensMintTx: null,
        ensPruneTx: null,
        hederaTxId: null,
        hcsSeqNum: null,
      };
    });
  }, [ledger, onChain, windowId]);

  const nextSlotId = useMemo(() => {
    if (quote) return quote.nextSlotId;
    const firstOpen = slots.find((s) => s.status === "AVAILABLE");
    return firstOpen ? firstOpen.slotId : null;
  }, [quote, slots]);

  const hbarUsdRate = quote?.hbarUsdRate ?? onChain?.hbarUsdRate ?? 0.2;
  const nextPriceUsd = quote?.priceUsd ?? getSlotCurvePriceUsd(nextSlotId ?? 1, regime);
  const nextPriceHbarTiny = quote?.priceHbarTiny ?? usdToTinybars(nextPriceUsd, hbarUsdRate);
  const nextPriceHbar =
    quote || onChain?.hbarUsdRate ? formatTinybarsToHbar(nextPriceHbarTiny, 4) : null;
  const ttlSec = quote?.ttlSec ?? (regime === "SURGE" ? 120 : 585);
  const circuitState =
    quote?.circuitState ??
    ledger?.circuit.state ??
    (onChain?.sepoliaOk && onChain?.hederaOk ? "RPC_OK" : "SYNCING");

  const chainlinkEthUsd = onChain?.chainlinkEthUsd ?? null;
  const poolEthUsd = onChain?.ethUsdPrice ?? null;

  return (
    <div className="bg-grid-subtle min-h-dvh w-full px-3 py-3 sm:px-5 sm:py-4">
      <div className="mx-auto flex max-w-6xl flex-col gap-3">
        {/* Compact Single-Row Header (z-50 so dropdown popover always paints above <main> despite backdrop-blur) */}
        <header className="relative z-50 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800/80 bg-[#0b101c] px-4 py-2.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/15 font-mono text-sm font-black text-emerald-300">
              FP
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-bold tracking-tight text-white sm:text-base">
                  FeePass Ultra
                </h1>
                <span className="hidden rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-300 sm:inline-block">
                  ETHGlobal Agentic Markets
                </span>
              </div>
              <p className="text-[11px] text-slate-300">
                Uniswap v4 Dynamic-Fee Tollbooth · ENSv2 VIP Passes · Hedera x402 Honesty Bond
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {/* Live Telemetry Source Badge */}
            <button
              ref={settingsBtnRef}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={showSettings}
              aria-controls="agent-settings-popover"
              onClick={() => setShowSettings((v) => !v)}
              title={
                agentConnected
                  ? `Connected to live agent: ${agentUrl}`
                  : "Reading live Sepolia + Hedera Testnet RPC & Mirror Node directly. Click to set live Render agent URL."
              }
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-[10px] font-semibold transition-colors cursor-pointer ${
                agentConnected
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                  : "border-blue-500/40 bg-blue-500/10 text-blue-200"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  agentConnected ? "bg-emerald-400 motion-safe:animate-pulse" : "bg-blue-400"
                }`}
              />
              {agentConnected ? "LIVE AGENT" : "DIRECT ON-CHAIN RPC"}
              <Settings2 className="h-3 w-3 opacity-80" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => void refreshAll()}
              disabled={refreshing}
              aria-label="Refresh telemetry"
              className="inline-flex items-center justify-center rounded-lg border border-slate-700/80 bg-slate-900 p-1.5 text-slate-300 hover:border-slate-500 hover:text-white disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
            </button>

            <a
              href={CONTRACTS.githubRepoUrl}
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 hover:border-slate-500 hover:text-white sm:inline-flex"
            >
              GitHub <ExternalLink className="h-3 w-3 opacity-75" aria-hidden="true" />
            </a>

            {/* Secondary ghost button so Buy Slot #N stays the single primary CTA [17a_design_systems:patterns:23] */}
            <button
              type="button"
              disabled={walletConnecting}
              onClick={() => void handleConnectWallet()}
              title={
                connectedAddress
                  ? `Connected: ${connectedAddress} (chain ${walletChainId ?? "?"})`
                  : "Connect MetaMask, Rabby, or any EIP-6963 browser wallet"
              }
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition-colors disabled:opacity-60 cursor-pointer ${
                connectedAddress
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20"
                  : "border-slate-600 bg-slate-900 text-slate-100 hover:border-slate-400 hover:bg-slate-800"
              }`}
            >
              <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
              {walletConnecting ? (
                "Approve in Wallet…"
              ) : connectedAddress ? (
                <span className="font-mono">
                  {shortenHex(connectedAddress, 5, 4)}
                  {walletChainId ? ` (${walletChainId})` : ""}
                </span>
              ) : (
                "Connect Wallet"
              )}
            </button>
          </div>

          {/* Agent URL Config Popover */}
          {showSettings && (
            <div
              ref={settingsPopoverRef}
              id="agent-settings-popover"
              role="dialog"
              aria-label="Configure live x402 agent endpoint"
              className="absolute right-3 top-14 z-50 w-full max-w-md rounded-xl border border-slate-600 bg-[#060b14] p-4 ring-1 ring-white/10 shadow-[0_24px_64px_rgba(0,0,0,0.95)]"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-white">Live x402 Agent Endpoint</span>
                <button
                  type="button"
                  aria-label="Close endpoint settings"
                  onClick={() => {
                    setShowSettings(false);
                    settingsBtnRef.current?.focus();
                  }}
                  className="text-slate-300 hover:text-white cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <p className="mt-1 text-[11px] text-slate-300">
                Enter your deployed Render HTTPS URL (or pass{" "}
                <code className="text-slate-100">?agent=https://…</code> in the link). Leave blank for
                direct Sepolia + Hedera RPC reads.
              </p>
              <div className="mt-2 flex gap-1.5">
                <input
                  type="url"
                  value={agentDraft}
                  onChange={(e) => setAgentDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleSaveAgentUrl();
                  }}
                  aria-label="Agent HTTPS URL"
                  placeholder="https://feepass-ultra-agent.onrender.com"
                  className="flex-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-white placeholder:text-slate-400 focus:border-emerald-400"
                />
                <button
                  type="button"
                  onClick={handleSaveAgentUrl}
                  className="rounded-md bg-emerald-500 px-3 py-1.5 text-[11px] font-bold text-slate-950 hover:bg-emerald-400 cursor-pointer"
                >
                  Save
                </button>
              </div>
              {agentStatusNote && (
                <div className="mt-2 font-mono text-[10px] text-amber-300">
                  Last status: {agentStatusNote}
                </div>
              )}
              <div className="mt-2 flex items-center justify-between text-[10px] text-slate-400">
                <button
                  type="button"
                  onClick={() => setAgentDraft("http://localhost:8787")}
                  className="underline hover:text-white cursor-pointer"
                >
                  Use localhost:8787
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAgentDraft("");
                    setAgentUrl("");
                    setUntrustedQueryAgent(false);
                    try {
                      window.localStorage.removeItem("feepass_agent_url");
                    } catch {
                      // ignore
                    }
                    setShowSettings(false);
                    settingsBtnRef.current?.focus();
                  }}
                  className="underline hover:text-white cursor-pointer"
                >
                  Clear (Direct RPC)
                </button>
              </div>
            </div>
          )}
        </header>

        {untrustedQueryAgent && agentUrl && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200">
            <span>
              Custom agent URL from link (<code className="font-mono text-amber-100">{agentUrl}</code>) — not saved.
              Wallet target &amp; x402 <code className="font-mono">payTo</code> remain pinned to canonical FeePass contracts.
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  try {
                    window.localStorage.setItem("feepass_agent_url", agentUrl);
                  } catch {
                    // ignore storage errors
                  }
                  setUntrustedQueryAgent(false);
                }}
                className="rounded border border-amber-400/50 bg-amber-400/20 px-2 py-0.5 text-[10px] font-semibold text-amber-100 hover:bg-amber-400/30 cursor-pointer"
              >
                Trust &amp; Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setAgentUrl("");
                  setAgentDraft("");
                  setUntrustedQueryAgent(false);
                }}
                className="rounded border border-slate-600 px-2 py-0.5 text-[10px] text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                Use Direct RPC
              </button>
            </div>
          </div>
        )}

        {walletError && (
          <div
            role="alert"
            className="flex items-center justify-between rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200"
          >
            <span>{walletError}</span>
            <button
              type="button"
              aria-label="Dismiss wallet notice"
              onClick={() => setWalletError(null)}
              className="text-amber-300 hover:text-white cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* CARD 1: Top Strip — Live 10-Slot Scarcity Meter & Regime Badge */}
        <main className="flex flex-col gap-3">
          <ScarcityBar
            windowId={windowId}
            windowEndsAt={windowEndsAt}
            regime={regime}
            publicFeePips={publicFeePips}
            nextSlotId={nextSlotId}
            nextPriceUsd={nextPriceUsd}
            nextPriceHbar={nextPriceHbar}
            ttlSec={ttlSec}
            circuitState={circuitState}
            priceStale={Boolean(quote?.priceStale ?? ledger?.priceStale)}
            slots={slots}
            selectedSlotLabel={selectedSlotLabel}
            onSelectSlot={(label, holder) => {
              setSelectedSlotLabel(label);
              setSelectedSlotHolder(holder);
            }}
          />

          {/* CARD 2: Center Split — Side-by-Side Swap Proof ("Feel the Savings Live") */}
          <SwapProofCard
            agentUrl={agentUrl}
            agentConnected={agentConnected}
            windowId={windowId}
            liveRegime={regime}
            livePublicFeePips={publicFeePips}
            vipFeePips={vipFeePips}
            nextSlotId={nextSlotId}
            nextPriceUsd={nextPriceUsd}
            nextPriceHbar={nextPriceHbar}
            nextPriceHbarTiny={nextPriceHbarTiny}
            chainlinkEthUsd={chainlinkEthUsd}
            poolEthUsd={poolEthUsd}
            poolLiquidity={onChain?.poolLiquidity ?? null}
            connectedAddress={connectedAddress}
            onConnectWallet={handleConnectWallet}
            onPassIssued={() => void refreshAll()}
            onOpenEndpointSettings={() => setShowSettings(true)}
          />

          {/* CARD 3: Bottom Proof Bar + Progressive Disclosure Drawer */}
          <ProofBar
            agentUrl={agentUrl}
            agentConnected={agentConnected}
            ledger={ledger}
            onChain={onChain}
            selectedSlotLabel={selectedSlotLabel}
            selectedSlotHolder={selectedSlotHolder}
            connectedAddress={connectedAddress}
            onRefresh={() => void refreshAll()}
          />
        </main>

        <footer className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-slate-400">
          <span>
            Sepolia <code className="text-slate-300">11155111</code> · Hedera Testnet{" "}
            <code className="text-slate-300">296</code> · Zero-bridge EIP-712 slashing · MIT License
          </span>
          <span className="font-mono tabular-nums">
            HBAR/USD ≈ {onChain?.hbarUsdRate || quote?.hbarUsdRate ? `$${hbarUsdRate.toFixed(4)}` : "…"} ·
            Auto-refresh 12s
          </span>
        </footer>
      </div>
    </div>
  );
}
