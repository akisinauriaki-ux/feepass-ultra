import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  defineChain,
  encodeFunctionData,
  fallback,
  getAddress,
  hashDomain,
  hashTypedData,
  http,
  keccak256,
  parseSignature,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  CALM_PUBLIC_FEE_PIPS,
  CHAINLINK_AGGREGATOR_ABI,
  CONTRACTS,
  FEE_PASS_HOOK_ABI,
  FEE_PASS_SUBREGISTRY_ABI,
  HONESTY_BOND_VAULT_ABI,
  MAX_NOTIONAL_0,
  MAX_NOTIONAL_1,
  MAX_SLOTS,
  PASS_TICKET_EIP712_TYPES,
  STATE_VIEW_ABI,
  VIP_FEE_PIPS,
  VIP_ROLE,
  WINDOW_DURATION_SEC,
  ZERO_ADDRESS,
} from "../constants";
import type {
  EnsLookupResult,
  HcsMessageItem,
  LedgerResponse,
  OnChainSnapshot,
  PassIssuedResponse,
  PaymentRequired402Body,
  QuoteResponse,
  SignedPassTicket,
  SimulateCheatProofResult,
} from "../types";
import { hashSlotLabelHex, hashSlotLabelUint256, sqrtPriceX96ToEthUsd } from "./math";

export const hederaTestnet = defineChain({
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: {
    default: { http: [CONTRACTS.hederaRpcUrl] },
  },
  blockExplorers: {
    default: { name: "HashScan Testnet", url: "https://hashscan.io/testnet" },
  },
  testnet: true,
});

// Multi-RPC ranked fallback transport prevents single public RPC outage [go_relayer_viem_wagmi-p2-007 | p.28]
export const sepoliaClient = createPublicClient({
  chain: sepolia,
  transport: fallback(
    [
      http(CONTRACTS.sepoliaRpcUrl, { timeout: 10_000, retryCount: 1 }),
      ...CONTRACTS.sepoliaFallbackRpcUrls.map((url) =>
        http(url, { timeout: 10_000, retryCount: 0 }),
      ),
    ],
    { rank: true },
  ),
});

export const hederaClient = createPublicClient({
  chain: hederaTestnet,
  transport: http(CONTRACTS.hederaRpcUrl, { timeout: 10_000, retryCount: 1 }),
});

export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
  isMetaMask?: boolean;
  isRabby?: boolean;
  isCoinbaseWallet?: boolean;
  providers?: Eip1193Provider[];
}

interface Eip6963AnnounceEvent extends Event {
  detail?: {
    info?: { uuid?: string; name?: string; rdns?: string };
    provider?: Eip1193Provider;
  };
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

const discoveredEip6963Providers: Array<{ name: string; rdns: string; provider: Eip1193Provider }> = [];
let eip6963Initialized = false;

export function initEip6963Discovery(): void {
  if (eip6963Initialized || typeof window === "undefined") return;
  eip6963Initialized = true;
  window.addEventListener("eip6963:announceProvider", (ev: Event) => {
    const detail = (ev as Eip6963AnnounceEvent).detail;
    const provider = detail?.provider;
    if (!provider) return;
    if (discoveredEip6963Providers.some((p) => p.provider === provider)) return;
    discoveredEip6963Providers.push({
      name: detail?.info?.name ?? "Wallet",
      rdns: detail?.info?.rdns ?? "",
      provider,
    });
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

export function getInjectedProvider(): Eip1193Provider | null {
  if (typeof window === "undefined") return null;
  initEip6963Discovery();
  if (discoveredEip6963Providers.length > 0) {
    const preferred =
      discoveredEip6963Providers.find((p) => p.rdns.includes("metamask") || p.provider.isMetaMask) ??
      discoveredEip6963Providers.find((p) => p.rdns.includes("rabby") || p.provider.isRabby) ??
      discoveredEip6963Providers[0]!;
    return preferred.provider;
  }
  const eth = window.ethereum;
  if (!eth) return null;
  if (Array.isArray(eth.providers) && eth.providers.length > 0) {
    return (
      eth.providers.find((p) => p.isMetaMask && !p.isRabby) ??
      eth.providers.find((p) => p.isRabby) ??
      eth.providers[0]!
    );
  }
  return eth;
}

/**
 * Formats EIP-1193 plain-object wallet errors (`{ code, message }`) and viem errors into
 * actionable guidance instead of collapsing them into generic "Wallet connection failed".
 */
export function formatWalletError(err: unknown): string {
  const obj = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : null;
  const cause =
    obj && typeof obj.cause === "object" && obj.cause !== null
      ? (obj.cause as Record<string, unknown>)
      : null;
  const rawCode = obj?.code ?? cause?.code;
  const code = typeof rawCode === "number" ? rawCode : undefined;
  const rawMsg =
    (typeof obj?.shortMessage === "string" && obj.shortMessage) ||
    (typeof obj?.message === "string" && obj.message) ||
    (typeof cause?.message === "string" && cause.message) ||
    (err instanceof Error ? err.message : "");
  const lower = rawMsg.toLowerCase();

  if (code === 4001 || lower.includes("user rejected") || lower.includes("user denied")) {
    return "Connection cancelled in wallet — click Connect Wallet anytime to try again.";
  }
  if (
    code === -32002 ||
    lower.includes("already pending") ||
    lower.includes("request of type 'wallet_requestpermissions'")
  ) {
    return "Wallet approval popup is already pending — click your MetaMask / wallet extension icon in the browser toolbar to approve or dismiss it, then retry.";
  }
  if (lower.includes("locked")) {
    return "Your wallet extension is locked — unlock it and click Connect Wallet again.";
  }
  if (rawMsg) {
    return code !== undefined ? `${rawMsg} (code ${code})` : rawMsg;
  }
  return "Wallet did not respond. Check your browser wallet extension icon or paste a 0x… Sepolia address manually.";
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Validates and normalizes an agent endpoint URL.
 * Requires HTTPS for all remote hosts; plaintext HTTP is allowed strictly for local loopback.
 */
export function normalizeAgentUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return "";
    if (parsed.protocol === "https:") {
      return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
    }
    if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
      return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
    }
    return "";
  } catch {
    return "";
  }
}

export function getDefaultBuildAgentUrl(): string {
  const fromEnv = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_AGENT_URL;
  return fromEnv ? normalizeAgentUrl(fromEnv) : "";
}

/**
 * Resolves initial agent URL WITHOUT silently persisting untrusted `?agent=` query strings
 * into localStorage (blocks persistent endpoint poisoning via shared phishing links).
 */
export function resolveInitialAgentUrlState(): { url: string; fromQueryParam: boolean } {
  const defaultEnvUrl = getDefaultBuildAgentUrl();
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("agent");
    if (fromQuery !== null) {
      const normalized = normalizeAgentUrl(fromQuery);
      if (normalized) {
        return {
          url: normalized,
          fromQueryParam: normalized !== defaultEnvUrl,
        };
      }
    }
    try {
      const saved = window.localStorage.getItem("feepass_agent_url");
      if (saved) {
        const normalized = normalizeAgentUrl(saved);
        if (normalized) return { url: normalized, fromQueryParam: false };
      }
    } catch {
      // ignore storage errors
    }
  }
  return { url: defaultEnvUrl, fromQueryParam: false };
}

export function resolveInitialAgentUrl(): string {
  return resolveInitialAgentUrlState().url;
}

/**
 * Verifies a server- or browser-returned equivocation slash proof before displaying or
 * submitting to MetaMask/Rabby. Pins target vault, chainId, ABI selector, poolId, slot/window
 * collision, and canonical cross-chain EIP-712 DOMAIN_SEPARATOR.
 */
export function validateSlashProof(proof: SimulateCheatProofResult): void {
  if (proof.hederaChainId !== CONTRACTS.hederaChainId) {
    throw new Error(`Security check failed: unexpected slash chainId ${String(proof.hederaChainId)}`);
  }
  if (getAddress(proof.vaultAddress) !== getAddress(CONTRACTS.hederaHonestyVault)) {
    throw new Error(
      `Security check failed: vaultAddress ${proof.vaultAddress} does not match pinned HonestyBondVault ${CONTRACTS.hederaHonestyVault}`,
    );
  }
  if (proof.functionName !== "slashEquivocation") {
    throw new Error(`Security check failed: unsupported slash function ${proof.functionName}`);
  }
  const expectedDomain = CONTRACTS.expectedDomainSeparator.toLowerCase();
  if (
    proof.ticketA?.domainSeparator?.toLowerCase() !== expectedDomain ||
    proof.ticketB?.domainSeparator?.toLowerCase() !== expectedDomain
  ) {
    throw new Error("Security check failed: proof DOMAIN_SEPARATOR does not match canonical FeePassHook");
  }

  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({
      abi: HONESTY_BOND_VAULT_ABI,
      data: proof.calldata,
    });
  } catch {
    throw new Error("Security check failed: calldata is not a valid HonestyBondVault invocation");
  }
  if (decoded.functionName !== "slashEquivocation" || !decoded.args || decoded.args.length !== 4) {
    throw new Error(`Security check failed: unexpected calldata selector for ${decoded.functionName}`);
  }

  const tA = decoded.args[0] as { poolId: Hex; windowId: bigint; slotId: number; holder: Address };
  const tB = decoded.args[2] as { poolId: Hex; windowId: bigint; slotId: number; holder: Address };
  if (
    tA.poolId.toLowerCase() !== CONTRACTS.sepoliaPoolId.toLowerCase() ||
    tB.poolId.toLowerCase() !== CONTRACTS.sepoliaPoolId.toLowerCase()
  ) {
    throw new Error("Security check failed: decoded slash calldata poolId mismatch");
  }
  if (tA.windowId !== tB.windowId || Number(tA.slotId) !== Number(tB.slotId)) {
    throw new Error("Security check failed: decoded slash tickets do not collide on (windowId, slotId)");
  }
  if (proof.ticketA.digest.toLowerCase() === proof.ticketB.digest.toLowerCase()) {
    throw new Error("Security check failed: ticketA and ticketB digests must be distinct");
  }
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 12_000,
): Promise<{ status: number; headers: Headers; data: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let data: unknown = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text.slice(0, 240) };
      }
    }
    return { status: res.status, headers: res.headers, data: data as T };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchAgentSnapshot(agentUrl: string): Promise<{
  quote: QuoteResponse | null;
  quoteError: string | null;
  ledger: LedgerResponse;
}> {
  const base = normalizeAgentUrl(agentUrl);
  if (!base) {
    throw new Error("No agent URL configured");
  }
  const [ledgerRes, quoteRes] = await Promise.all([
    fetchJsonWithTimeout<LedgerResponse>(`${base}/v1/ledger`, { cache: "no-store" }, 10_000),
    fetchJsonWithTimeout<QuoteResponse | { error?: string }>(`${base}/v1/quote`, { cache: "no-store" }, 10_000),
  ]);
  if (ledgerRes.status !== 200) {
    throw new Error(`Agent /v1/ledger returned HTTP ${ledgerRes.status}`);
  }
  if (quoteRes.status === 200) {
    return { quote: quoteRes.data as QuoteResponse, quoteError: null, ledger: ledgerRes.data };
  }
  const errMsg = (quoteRes.data as { error?: string })?.error ?? `HTTP ${quoteRes.status}`;
  return { quote: null, quoteError: errMsg, ledger: ledgerRes.data };
}

export type PutPassOutcome =
  | { kind: "ISSUED"; status: 200; data: PassIssuedResponse; paymentResponseHeader: string | null }
  | { kind: "PAYMENT_REQUIRED"; status: 402; data: PaymentRequired402Body }
  | { kind: "ERROR"; status: number; message: string; retryAfterSec?: number; body?: unknown };

export async function putAgentPass(params: {
  agentUrl: string;
  clientNonce: string;
  holder: Address;
  paymentSignature?: string;
}): Promise<PutPassOutcome> {
  const base = normalizeAgentUrl(params.agentUrl);
  if (!base) {
    return { kind: "ERROR", status: 0, message: "Agent HTTPS URL not configured" };
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Pass-Holder": params.holder,
  };
  if (params.paymentSignature?.trim()) {
    headers["PAYMENT-SIGNATURE"] = params.paymentSignature.trim();
  }

  const res = await fetchJsonWithTimeout<unknown>(
    `${base}/v1/passes/${encodeURIComponent(params.clientNonce)}`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ holder: params.holder }),
      cache: "no-store",
    },
    32_000,
  );

  if (res.status === 200) {
    return {
      kind: "ISSUED",
      status: 200,
      data: res.data as PassIssuedResponse,
      paymentResponseHeader: res.headers.get("PAYMENT-RESPONSE"),
    };
  }
  if (res.status === 402) {
    const body = (res.data ?? {}) as PaymentRequired402Body;
    if (body.payTo && body.payTo !== CONTRACTS.hederaAgentAccountId) {
      return {
        kind: "ERROR",
        status: 402,
        message: `Security check failed: 402 invoice payTo (${body.payTo}) does not match pinned FeePass agent account (${CONTRACTS.hederaAgentAccountId})`,
      };
    }
    if (body.network && body.network !== "hedera:testnet") {
      return {
        kind: "ERROR",
        status: 402,
        message: `Security check failed: unexpected x402 network (${body.network})`,
      };
    }
    return {
      kind: "PAYMENT_REQUIRED",
      status: 402,
      data: {
        ...body,
        paymentRequiredHeader: res.headers.get("PAYMENT-REQUIRED") ?? undefined,
      },
    };
  }
  const errObj = res.data as { error?: string; detail?: string; retryAfterSec?: number };
  const retryHeader = res.headers.get("Retry-After");
  return {
    kind: "ERROR",
    status: res.status,
    message: errObj?.error ?? errObj?.detail ?? `Agent responded with HTTP ${res.status}`,
    retryAfterSec: errObj?.retryAfterSec ?? (retryHeader ? Number(retryHeader) : undefined),
    body: res.data,
  };
}

export async function requestAgentSimulateCheat(params: {
  agentUrl: string;
  holderA?: Address;
  holderB?: Address;
  demoToken?: string;
}): Promise<SimulateCheatProofResult> {
  const base = normalizeAgentUrl(params.agentUrl);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (params.demoToken?.trim()) {
    headers["X-Demo-Token"] = params.demoToken.trim();
  }
  const res = await fetchJsonWithTimeout<SimulateCheatProofResult | { error?: string }>(
    `${base}/v1/demo/simulate-cheat`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        holderA: params.holderA,
        holderB: params.holderB,
      }),
      cache: "no-store",
    },
    12_000,
  );
  if (res.status !== 200) {
    const err = (res.data as { error?: string })?.error ?? `HTTP ${res.status}`;
    throw new Error(err);
  }
  const proof: SimulateCheatProofResult = {
    ...(res.data as SimulateCheatProofResult),
    source: "AGENT",
  };
  validateSlashProof(proof);
  return proof;
}

/**
 * Deterministic non-production showcase signer matching agent/src/eip712.ts.
 * Used when demonstrating real cross-chain EIP-712 equivocation proof & calldata encoding
 * in Direct RPC mode without exposing any live bond signer key.
 */
const SAFE_SHOWCASE_SIGNER_KEY: Hex = keccak256(toBytes("feepass-ultra-safe-demo-showcase-signer-v1"));

export async function buildBrowserShowcaseCheatProof(params?: {
  holderA?: Address;
  holderB?: Address;
}): Promise<SimulateCheatProofResult> {
  const account = privateKeyToAccount(SAFE_SHOWCASE_SIGNER_KEY);
  const nowSec = Math.floor(Date.now() / 1000);
  const windowId = BigInt(Math.floor(nowSec / WINDOW_DURATION_SEC));
  const slotId = 4;
  const slotLabelHash = hashSlotLabelHex("vip-4");
  const holderA = params?.holderA ?? getAddress("0x1111111111111111111111111111111111111111");
  const holderB =
    params?.holderB && params.holderB.toLowerCase() !== holderA.toLowerCase()
      ? params.holderB
      : getAddress("0x2222222222222222222222222222222222222222");

  const domain = {
    name: "FeePassUltra",
    version: "1",
    chainId: CONTRACTS.sepoliaChainId,
    verifyingContract: CONTRACTS.sepoliaHook,
  } as const;
  const domainSeparator = hashDomain({
    domain: { ...domain, chainId: BigInt(domain.chainId) },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
    },
  });

  const makeSigned = async (holder: Address, issuedOffset: number): Promise<SignedPassTicket> => {
    const raw = {
      poolId: CONTRACTS.sepoliaPoolId,
      windowId,
      slotId,
      slotLabelHash,
      holder,
      maxNotional0: MAX_NOTIONAL_0,
      maxNotional1: MAX_NOTIONAL_1,
      issuedAt: BigInt(nowSec + issuedOffset),
      expiry: BigInt(nowSec + 300),
      feeBps: VIP_FEE_PIPS,
    };
    const signature = await account.signTypedData({
      domain,
      types: PASS_TICKET_EIP712_TYPES,
      primaryType: "PassTicket",
      message: raw,
    });
    const parsed = parseSignature(signature);
    const digest = hashTypedData({
      domain,
      types: PASS_TICKET_EIP712_TYPES,
      primaryType: "PassTicket",
      message: raw,
    });
    return {
      ticket: {
        poolId: raw.poolId,
        windowId: raw.windowId.toString(),
        slotId: raw.slotId,
        slotLabelHash: raw.slotLabelHash,
        holder: raw.holder,
        maxNotional0: raw.maxNotional0.toString(),
        maxNotional1: raw.maxNotional1.toString(),
        issuedAt: raw.issuedAt.toString(),
        expiry: raw.expiry.toString(),
        feeBps: raw.feeBps,
      },
      signature,
      agentR: parsed.r,
      agentS: parsed.s,
      agentV: Number(parsed.v ?? (parsed.yParity === 0 ? 27 : 28)),
      digest,
      signer: account.address,
      domainSeparator,
    };
  };

  const ticketA = await makeSigned(holderA, 0);
  const ticketB = await makeSigned(holderB, 1);

  // Canonical tuple encoding matching HonestyBondVault.slashEquivocation
  const toTuple = (t: SignedPassTicket["ticket"]) => ({
    poolId: t.poolId,
    windowId: BigInt(t.windowId),
    slotId: t.slotId,
    slotLabelHash: t.slotLabelHash,
    holder: t.holder,
    maxNotional0: BigInt(t.maxNotional0),
    maxNotional1: BigInt(t.maxNotional1),
    issuedAt: BigInt(t.issuedAt),
    expiry: BigInt(t.expiry),
    feeBps: t.feeBps,
  });

  const calldata = encodeFunctionData({
    abi: HONESTY_BOND_VAULT_ABI,
    functionName: "slashEquivocation",
    args: [toTuple(ticketA.ticket), ticketA.signature, toTuple(ticketB.ticket), ticketB.signature],
  });

  return {
    demoOnly: true,
    liveSlashArmed: false,
    signerAddress: account.address,
    crime: "EQUIVOCATION_DOUBLE_SIGN_SLOT_4",
    hederaChainId: 296,
    vaultAddress: CONTRACTS.hederaHonestyVault,
    functionName: "slashEquivocation",
    calldata,
    ticketA,
    ticketB,
    note: "Safe showcase proof signed locally with non-production key (same shared Sepolia EIP-712 DOMAIN_SEPARATOR). Live 5 HBAR bond stays protected unless the operator arms ALLOW_LIVE_BOND_SLASH_DEMO=true on the agent.",
    source: "BROWSER_SHOWCASE",
  };
}

function decodeBase64Utf8(b64: string): string {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return b64;
  }
}

export async function fetchDirectOnChainSnapshot(): Promise<OnChainSnapshot> {
  const nowSec = Math.floor(Date.now() / 1000);

  const sepoliaPromise = Promise.allSettled([
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaHook,
      abi: FEE_PASS_HOOK_ABI,
      functionName: "publicDynamicFee",
    }),
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaHook,
      abi: FEE_PASS_HOOK_ABI,
      functionName: "VIP_FEE",
    }),
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaHook,
      abi: FEE_PASS_HOOK_ABI,
      functionName: "poolLocked",
    }),
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaHook,
      abi: FEE_PASS_HOOK_ABI,
      functionName: "PASS_SIGNER",
    }),
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaHook,
      abi: FEE_PASS_HOOK_ABI,
      functionName: "DOMAIN_SEPARATOR",
    }),
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaStateView,
      abi: STATE_VIEW_ABI,
      functionName: "getSlot0",
      args: [CONTRACTS.sepoliaPoolId],
    }),
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaStateView,
      abi: STATE_VIEW_ABI,
      functionName: "getLiquidity",
      args: [CONTRACTS.sepoliaPoolId],
    }),
    sepoliaClient.multicall({
      allowFailure: true,
      contracts: Array.from({ length: MAX_SLOTS }, (_, i) => {
        const id = hashSlotLabelUint256(`vip-${i + 1}`);
        return [
          {
            address: CONTRACTS.sepoliaSubregistry,
            abi: FEE_PASS_SUBREGISTRY_ABI,
            functionName: "getOwner" as const,
            args: [id],
          },
          {
            address: CONTRACTS.sepoliaSubregistry,
            abi: FEE_PASS_SUBREGISTRY_ABI,
            functionName: "getExpiry" as const,
            args: [id],
          },
        ];
      }).flat(),
    }),
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaChainlinkEthUsd,
      abi: CHAINLINK_AGGREGATOR_ABI,
      functionName: "latestRoundData",
    }),
  ]);

  const hederaPromise = Promise.allSettled([
    hederaClient.readContract({
      address: CONTRACTS.hederaHonestyVault,
      abi: HONESTY_BOND_VAULT_ABI,
      functionName: "activeBond",
    }),
    hederaClient.readContract({
      address: CONTRACTS.hederaHonestyVault,
      abi: HONESTY_BOND_VAULT_ABI,
      functionName: "totalPermanentlyBurned",
    }),
    hederaClient.readContract({
      address: CONTRACTS.hederaHonestyVault,
      abi: HONESTY_BOND_VAULT_ABI,
      functionName: "TARGET_DOMAIN_SEPARATOR",
    }),
  ]);

  const mirrorPromise = Promise.allSettled([
    fetchJsonWithTimeout<{
      current_rate?: { cent_equivalent: number; hbar_equivalent: number };
    }>(`${CONTRACTS.hederaMirrorUrl}/api/v1/network/exchangerate`, {}, 8_000),
    fetchJsonWithTimeout<{
      balance?: { balance?: number };
    }>(`${CONTRACTS.hederaMirrorUrl}/api/v1/accounts/${CONTRACTS.hederaAgentAccountId}?transactions=false`, {}, 8_000),
    fetchJsonWithTimeout<{
      transactions?: Array<{
        transaction_id: string;
        result: string;
        name: string;
        transfers?: Array<{ account: string; amount: number }>;
      }>;
    }>(
      `${CONTRACTS.hederaMirrorUrl}/api/v1/transactions?account.id=${CONTRACTS.hederaAgentAccountId}&limit=50&order=desc`,
      {},
      8_000,
    ),
    fetchJsonWithTimeout<{
      messages?: Array<{
        sequence_number: number;
        consensus_timestamp: string;
        message: string;
      }>;
    }>(
      `${CONTRACTS.hederaMirrorUrl}/api/v1/topics/${CONTRACTS.hederaHcsTopicId}/messages?limit=6&order=desc`,
      {},
      8_000,
    ),
  ]);

  const [sep, hed, mir] = await Promise.all([sepoliaPromise, hederaPromise, mirrorPromise]);

  const pubFeeRes = sep[0];
  const vipFeeRes = sep[1];
  const lockedRes = sep[2];
  const signerRes = sep[3];
  const hookDomRes = sep[4];
  const slot0Res = sep[5];
  const liqRes = sep[6];
  const slotsMcRes = sep[7];
  const chainlinkRes = sep[8];

  let chainlinkEthUsd: number | null = null;
  let chainlinkUpdatedAt: number | null = null;
  if (chainlinkRes.status === "fulfilled") {
    const [roundId, answer, , updatedAt, answeredInRound] = chainlinkRes.value as readonly [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
    ];
    if (answer > 0n && updatedAt > 0n && answeredInRound >= roundId) {
      const price = Number(answer) / 1e8;
      if (Number.isFinite(price) && price > 10 && price < 1_000_000) {
        chainlinkEthUsd = price;
        chainlinkUpdatedAt = Number(updatedAt);
      }
    }
  }

  const publicDynamicFee = pubFeeRes.status === "fulfilled" ? Number(pubFeeRes.value) : CALM_PUBLIC_FEE_PIPS;
  const vipFee = vipFeeRes.status === "fulfilled" ? Number(vipFeeRes.value) : VIP_FEE_PIPS;
  const poolLocked = lockedRes.status === "fulfilled" ? Boolean(lockedRes.value) : true;
  const passSigner = signerRes.status === "fulfilled" ? (signerRes.value as Address) : null;
  const hookDomainSeparator = hookDomRes.status === "fulfilled" ? (hookDomRes.value as Hex) : null;

  let poolSqrtPriceX96: bigint | null = null;
  let poolTick: number | null = null;
  let ethUsdPrice: number | null = null;
  if (slot0Res.status === "fulfilled") {
    const tuple = slot0Res.value as readonly [bigint, number, number, number];
    poolSqrtPriceX96 = tuple[0];
    poolTick = Number(tuple[1]);
    ethUsdPrice = sqrtPriceX96ToEthUsd(tuple[0]);
  }
  const poolLiquidity = liqRes.status === "fulfilled" ? (liqRes.value as bigint) : null;

  const onChainSlots: OnChainSnapshot["onChainSlots"] = [];
  for (let i = 0; i < MAX_SLOTS; i += 1) {
    let owner: Address | null = null;
    let expiry = 0;
    if (slotsMcRes.status === "fulfilled") {
      const o = slotsMcRes.value[i * 2];
      const e = slotsMcRes.value[i * 2 + 1];
      if (o?.status === "success" && typeof o.result === "string" && o.result.toLowerCase() !== ZERO_ADDRESS) {
        owner = o.result as Address;
      }
      if (e?.status === "success" && (typeof e.result === "bigint" || typeof e.result === "number")) {
        expiry = Number(e.result);
      }
    }
    onChainSlots.push({
      slotId: i + 1,
      label: `vip-${i + 1}`,
      owner,
      expiry,
      active: owner !== null && expiry > nowSec,
    });
  }

  const activeBondTinybar = hed[0].status === "fulfilled" ? (hed[0].value as bigint) : null;
  const burnedTinybar = hed[1].status === "fulfilled" ? (hed[1].value as bigint) : null;
  const vaultDomainSeparator = hed[2].status === "fulfilled" ? (hed[2].value as Hex) : null;

  const domainParityOk =
    hookDomainSeparator !== null &&
    vaultDomainSeparator !== null &&
    hookDomainSeparator.toLowerCase() === vaultDomainSeparator.toLowerCase() &&
    hookDomainSeparator.toLowerCase() === CONTRACTS.expectedDomainSeparator.toLowerCase();

  let hbarUsdRate: number | null = null;
  if (mir[0].status === "fulfilled" && mir[0].value.status === 200) {
    const cr = mir[0].value.data.current_rate;
    if (cr && cr.hbar_equivalent > 0) {
      hbarUsdRate = cr.cent_equivalent / cr.hbar_equivalent / 100;
    }
  }

  let agentBalanceTinybar: bigint | null = null;
  if (mir[1].status === "fulfilled" && mir[1].value.status === 200) {
    const bal = mir[1].value.data.balance?.balance;
    if (typeof bal === "number") agentBalanceTinybar = BigInt(bal);
  }

  let mirrorInTinybar = 0;
  let mirrorOutTinybar = 0;
  let externalTxCount = 0;
  const counterpartySet = new Set<string>();
  const systemAccounts = new Set(["0.0.98", "0.0.800", "0.0.801"]);

  if (mir[2].status === "fulfilled" && mir[2].value.status === 200) {
    for (const tx of mir[2].value.data.transactions ?? []) {
      if (tx.result !== "SUCCESS") continue;
      const transfers = tx.transfers ?? [];
      const selfDelta = transfers
        .filter((t) => t.account === CONTRACTS.hederaAgentAccountId)
        .reduce((acc, t) => acc + t.amount, 0);
      if (selfDelta > 0 && tx.name === "CRYPTOTRANSFER") {
        // Ignore giant faucet top-ups (>= 100 HBAR) when summarizing x402 revenue
        if (selfDelta < 10_000_000_000) {
          mirrorInTinybar += selfDelta;
          externalTxCount += 1;
          for (const t of transfers) {
            if (
              t.amount < 0 &&
              t.account !== CONTRACTS.hederaAgentAccountId &&
              !systemAccounts.has(t.account)
            ) {
              counterpartySet.add(t.account);
            }
          }
        }
      } else if (selfDelta < 0 && (tx.name === "CONSENSUSSUBMITMESSAGE" || tx.name === "CONSENSUSCREATETOPIC")) {
        mirrorOutTinybar += Math.abs(selfDelta);
      }
    }
  }

  const hcsMessages: HcsMessageItem[] = [];
  if (mir[3].status === "fulfilled" && mir[3].value.status === 200) {
    for (const m of mir[3].value.data.messages ?? []) {
      const rawText = decodeBase64Utf8(m.message);
      let parsed: Record<string, unknown> | null = null;
      try {
        const p = JSON.parse(rawText);
        if (p && typeof p === "object" && !Array.isArray(p)) {
          parsed = p as Record<string, unknown>;
        }
      } catch {
        // non-JSON HCS message
      }
      hcsMessages.push({
        sequenceNumber: m.sequence_number,
        consensusTimestamp: m.consensus_timestamp,
        rawText,
        parsed,
      });
    }
  }

  return {
    fetchedAtMs: Date.now(),
    sepoliaOk: pubFeeRes.status === "fulfilled",
    hederaOk: hed[0].status === "fulfilled",
    mirrorOk: mir[0].status === "fulfilled" && mir[0].value.status === 200,
    publicDynamicFee,
    vipFee,
    poolLocked,
    passSigner,
    hookDomainSeparator,
    vaultDomainSeparator,
    domainParityOk,
    poolSqrtPriceX96,
    poolLiquidity,
    poolTick,
    ethUsdPrice,
    chainlinkEthUsd,
    chainlinkUpdatedAt,
    activeBondTinybar,
    burnedTinybar,
    hbarUsdRate,
    agentBalanceTinybar,
    externalTxCount,
    externalCounterparties: counterpartySet.size,
    mirrorInTinybar,
    mirrorOutTinybar,
    hcsMessages,
    onChainSlots,
  };
}

export async function lookupEnsSlotOnChain(
  label: string,
  account?: Address | null,
): Promise<EnsLookupResult> {
  const cleanLabel = label.trim().toLowerCase().replace(/\.feepass\.eth$/, "");
  const labelHash = hashSlotLabelHex(cleanLabel);
  const labelId = BigInt(labelHash);

  const [owner, expiryRaw, hasRoleRaw] = await Promise.all([
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaSubregistry,
      abi: FEE_PASS_SUBREGISTRY_ABI,
      functionName: "getOwner",
      args: [labelId],
    }),
    sepoliaClient.readContract({
      address: CONTRACTS.sepoliaSubregistry,
      abi: FEE_PASS_SUBREGISTRY_ABI,
      functionName: "getExpiry",
      args: [labelId],
    }),
    account
      ? sepoliaClient.readContract({
          address: CONTRACTS.sepoliaSubregistry,
          abi: FEE_PASS_SUBREGISTRY_ABI,
          functionName: "hasRoles",
          args: [labelId, VIP_ROLE, account],
        })
      : Promise.resolve(null),
  ]);

  const expiry = Number(expiryRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    label: cleanLabel,
    ensName: `${cleanLabel}.feepass.eth`,
    labelHash,
    queriedAccount: account ?? null,
    hasVipRole: hasRoleRaw,
    owner: owner as Address,
    expiry,
    isExpired: expiry === 0 || expiry <= nowSec,
    checkedAtMs: Date.now(),
  };
}

let inFlightConnect: Promise<{ address: Address; chainId: number }> | null = null;

async function readChainId(provider: Eip1193Provider): Promise<number> {
  const chainHex = (await provider.request({ method: "eth_chainId" })) as string;
  const parsed = parseInt(chainHex, 16);
  return Number.isFinite(parsed) ? parsed : CONTRACTS.sepoliaChainId;
}

export async function getAlreadyConnectedWallet(): Promise<{ address: Address; chainId: number } | null> {
  const provider = getInjectedProvider();
  if (!provider) return null;
  try {
    const existing = (await provider.request({ method: "eth_accounts" })) as string[];
    const first = existing?.[0];
    if (!first) return null;
    return { address: getAddress(first), chainId: await readChainId(provider) };
  } catch {
    return null;
  }
}

export async function connectInjectedWallet(): Promise<{ address: Address; chainId: number }> {
  if (inFlightConnect) return inFlightConnect;

  const work = (async () => {
    const provider = getInjectedProvider();
    if (!provider) {
      throw new Error(
        "No EVM wallet detected in this browser tab. Open this URL in Chrome/Brave with MetaMask or Rabby, or paste any 0x… Sepolia address manually.",
      );
    }

    // 1. Check already-authorized accounts first (avoids duplicate popup / -32002 error)
    try {
      const existing = (await provider.request({ method: "eth_accounts" })) as string[];
      if (existing?.[0]) {
        return { address: getAddress(existing[0]), chainId: await readChainId(provider) };
      }
    } catch {
      // Fall through to eth_requestAccounts
    }

    // 2. Request accounts with 45s safety timeout so dismissed/stuck extension prompts never lock the button forever
    const reqPromise = provider.request({ method: "eth_requestAccounts" }) as Promise<string[]>;
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              "Wallet prompt timed out — open your MetaMask / wallet extension icon in the browser toolbar to approve or dismiss any pending request, then retry.",
            ),
          ),
        45_000,
      ),
    );
    const accounts = await Promise.race([reqPromise, timeoutPromise]);
    const first = accounts?.[0];
    if (!first) {
      throw new Error("Wallet returned no active account. Select an account in your wallet and retry.");
    }
    return { address: getAddress(first), chainId: await readChainId(provider) };
  })();

  inFlightConnect = work;
  try {
    return await work;
  } finally {
    inFlightConnect = null;
  }
}

export async function ensureHederaTestnetChain(): Promise<void> {
  const provider = getInjectedProvider();
  if (!provider) {
    throw new Error("No EVM wallet detected.");
  }
  const targetHex = "0x128"; // 296
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: targetHex }],
    });
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    if (code === 4902) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: targetHex,
            chainName: "Hedera Testnet",
            nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
            rpcUrls: [CONTRACTS.hederaRpcUrl],
            blockExplorerUrls: ["https://hashscan.io/testnet"],
          },
        ],
      });
      return;
    }
    throw new Error(formatWalletError(err));
  }
}

export async function sendHederaSlashTransaction(proof: SimulateCheatProofResult): Promise<Hex> {
  // Always validate proof and pin transaction target to canonical HonestyBondVault
  validateSlashProof(proof);
  const provider = getInjectedProvider();
  if (!provider) {
    throw new Error("No EVM wallet detected. Connect MetaMask/Rabby to submit on Hedera Testnet (296).");
  }
  const { address } = await connectInjectedWallet();
  await ensureHederaTestnetChain();
  const walletClient = createWalletClient({
    account: address,
    chain: hederaTestnet,
    transport: custom(provider),
  });
  return walletClient.sendTransaction({
    account: address,
    to: CONTRACTS.hederaHonestyVault,
    data: proof.calldata,
    chain: hederaTestnet,
  });
}
