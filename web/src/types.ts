import type { Address, Hex } from "viem";

export type MarketRegime = "CALM" | "SURGE";

export type SlotStatus =
  | "AVAILABLE"
  | "PAID"
  | "ENS_MINTED"
  | "ISSUED"
  | "PRUNED"
  | "FAILED_REFUNDABLE";

export interface QuoteResponse {
  windowId: number;
  windowEndsAt: number;
  availableSlots: number;
  nextSlotId: number;
  nextSlotLabel: string;
  priceUsd: number;
  priceHbar: string;
  priceHbarTiny: number;
  hbarUsdRate: number;
  regime: MarketRegime;
  publicFeeBps: number;
  vipFeeBps: number;
  ttlSec: number;
  payTo: string;
  network: string;
  asset: string;
  circuitState: string;
  priceStale: boolean;
}

export interface SerializedPassTicket {
  poolId: Hex;
  windowId: string;
  slotId: number;
  slotLabelHash: Hex;
  holder: Address;
  maxNotional0: string;
  maxNotional1: string;
  issuedAt: string;
  expiry: string;
  feeBps: number;
}

export interface SignedPassTicket {
  ticket: SerializedPassTicket;
  signature: Hex;
  agentR: Hex;
  agentS: Hex;
  agentV: number;
  digest: Hex;
  signer: Address;
  domainSeparator: Hex;
}

export interface PassIssuedResponse {
  idempotentReplay: boolean;
  state: string;
  clientNonce: string;
  windowId: number;
  slotId: number;
  slotLabel: string;
  ensName: string;
  holder: Address;
  priceHbarTiny: number;
  hederaTxId: string;
  hashscanUrl: string;
  ensTx: string;
  ensTxUrl: string;
  hcsTopicId: string | null;
  hcsSeqNum: number | null;
  hcsTopicUrl: string | null;
  sepoliaExpiry: number;
  ticket: SerializedPassTicket;
  signature: Hex;
  agentR: Hex;
  agentS: Hex;
  agentV: number;
  digest: Hex;
  domainSeparator: Hex;
}

export interface PaymentRequired402Body {
  x402Version: number;
  error: string;
  reason?: string;
  scheme?: string;
  network?: string;
  asset?: string;
  assetId?: string;
  amountTinybar?: number;
  priceUsd?: number;
  payTo?: string;
  feePayer?: string;
  windowId?: number;
  slotId?: number;
  slotLabel?: string;
  regime?: MarketRegime;
  ttlSec?: number;
  paymentRequired?: unknown;
  paymentRequiredHeader?: string;
}

export interface LedgerSlotEntry {
  slotId: number;
  slotLabel: string;
  ensName: string;
  status: SlotStatus;
  holder: string | null;
  sepoliaExpiry: number | null;
  ensMintTx: string | null;
  ensPruneTx: string | null;
  hederaTxId: string | null;
  hcsSeqNum: number | null;
}

export interface CircuitSnapshot {
  state: "CLOSED" | "OPEN" | "HALF_OPEN";
  consecutiveFailures: number;
  lastFailureReason: string | null;
  retryAfterSec: number;
}

export interface LedgerResponse {
  windowId: number;
  totalInHbar: string;
  totalOutHbar: string;
  netProfitHbar: string;
  totalInTinybar: number;
  totalOutTinybar: number;
  netProfitTinybar: number;
  marginPct: number;
  activeBondHbar: string;
  burnedHbar: string;
  activeBondTinybar: number;
  burnedTinybar: number;
  slots: LedgerSlotEntry[];
  volatilityBps: number;
  regime: MarketRegime;
  publicFeeBps: number;
  vipFeeBps: number;
  priceStale: boolean;
  treasuryZone: "GREEN" | "YELLOW" | "RED";
  hourlySpend: {
    hourlyInTinybar: number;
    hourlyOutTinybar: number;
    allowedMaxOutTinybar: number;
    remainingBudgetTinybar: number;
  };
  hcsTopicId: string | null;
  hcsTopicUrl: string | null;
  circuit: CircuitSnapshot;
  contracts: {
    sepoliaHook: Address;
    sepoliaSubregistry: Address;
    sepoliaPoolId: Hex;
    hederaHonestyVault: Address;
    hederaAccountId: string;
    passSigner: Address;
    domainSeparator: Hex;
  };
}

export interface SimulateCheatProofResult {
  demoOnly: true;
  liveSlashArmed: boolean;
  signerAddress: Address;
  crime: "EQUIVOCATION_DOUBLE_SIGN_SLOT_4";
  hederaChainId: 296;
  vaultAddress: Address;
  functionName: "slashEquivocation";
  calldata: Hex;
  ticketA: SignedPassTicket;
  ticketB: SignedPassTicket;
  note: string;
  source?: "AGENT" | "BROWSER_SHOWCASE";
}

export interface HcsMessageItem {
  sequenceNumber: number;
  consensusTimestamp: string;
  rawText: string;
  parsed: Record<string, unknown> | null;
}

export interface OnChainSnapshot {
  fetchedAtMs: number;
  sepoliaOk: boolean;
  hederaOk: boolean;
  mirrorOk: boolean;
  publicDynamicFee: number;
  vipFee: number;
  poolLocked: boolean;
  passSigner: Address | null;
  hookDomainSeparator: Hex | null;
  vaultDomainSeparator: Hex | null;
  domainParityOk: boolean;
  poolSqrtPriceX96: bigint | null;
  poolLiquidity: bigint | null;
  poolTick: number | null;
  ethUsdPrice: number | null;
  chainlinkEthUsd: number | null;
  chainlinkUpdatedAt: number | null;
  activeBondTinybar: bigint | null;
  burnedTinybar: bigint | null;
  hbarUsdRate: number | null;
  agentBalanceTinybar: bigint | null;
  externalTxCount: number;
  externalCounterparties: number;
  mirrorInTinybar: number;
  mirrorOutTinybar: number;
  hcsMessages: HcsMessageItem[];
  onChainSlots: Array<{
    slotId: number;
    label: string;
    owner: Address | null;
    expiry: number;
    active: boolean;
  }>;
}

export interface EnsLookupResult {
  label: string;
  ensName: string;
  labelHash: Hex;
  queriedAccount: Address | null;
  hasVipRole: boolean | null;
  owner: Address;
  expiry: number;
  isExpired: boolean;
  checkedAtMs: number;
}
