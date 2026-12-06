import { x402Facilitator } from "@x402/core/facilitator";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import {
  Client,
  HBAR_ASSET_ID,
  HEDERA_TESTNET_CAIP2,
  PrivateKey,
  createHederaClient,
  createHederaPreflightTransfer,
  createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature,
  extractTransactionFromPayload,
  inspectHederaTransaction,
  isCryptoTransferPayload,
  toFacilitatorHederaSigner,
} from "@x402/hedera";
import { ExactHederaScheme as ExactHederaFacilitatorScheme } from "@x402/hedera/exact/facilitator";
import { ExactHederaScheme as ExactHederaServerScheme } from "@x402/hedera/exact/server";
import {
  TopicCreateTransaction,
  TopicId,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";
import { createPublicClient, defineChain, http, type Address, type Hex } from "viem";
import { HONESTY_BOND_VAULT_ABI } from "./abis.js";
import { TIMEOUTS_MS, type AgentConfig } from "./config.js";
import type { AgentDatabase } from "./db.js";
import { TimeoutError, errorMessage, hashscanTxUrl, withTimeout } from "./utils.js";

export const hederaTestnetChain = defineChain({
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } },
  blockExplorers: { default: { name: "HashScan", url: "https://hashscan.io/testnet" } },
});

export function parseHederaPrivateKey(raw: string): PrivateKey {
  const trimmed = raw.trim();
  const noPrefix = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-fA-F]{64}$/.test(noPrefix)) {
    return PrivateKey.fromStringECDSA(noPrefix);
  }
  if (/^302[eE]|^3030/.test(noPrefix)) {
    return PrivateKey.fromStringDer(noPrefix);
  }
  return PrivateKey.fromString(trimmed);
}

export interface X402Challenge {
  paymentRequired: PaymentRequired;
  paymentRequiredHeader: string;
  requirements: PaymentRequirements;
}

export interface X402SettlementResult {
  ok: boolean;
  infraError?: boolean;
  reason?: string;
  transactionId?: string;
  payer?: string;
  hashscanUrl?: string;
  settleResponse?: SettleResponse;
  paymentResponseHeader?: string;
}

export interface HonestyVaultSnapshot {
  activeBondTinybar: number;
  burnedTinybar: number;
  domainSeparator: Hex | null;
}

export interface HederaHealth {
  ok: boolean;
  mirrorNodeReachable: boolean;
  supportedSchemes: number;
  hcsTopicId: string | null;
  error: string | null;
}

export interface HcsLogReceipt {
  topicId: string;
  sequenceNumber: number;
  transactionId: string;
  estimatedFeeTinybar: number;
}

export interface HcsReconciledEvent {
  sequenceNumber: number;
  consensusTimestamp: string;
  type: string;
  windowId?: number;
  slotId?: number;
  slotLabel?: string;
  holder?: string;
  priceHbarTiny?: number;
  hederaTxId?: string;
  ensMintTx?: string;
  ensPruneTx?: string;
  ts?: number;
}

const MAX_PAYMENT_HEADER_BYTES = 16 * 1024;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseSafeJsonObject(raw: string): unknown {
  let foundForbidden = false;
  const parsed = JSON.parse(raw, (key, value) => {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      foundForbidden = true;
      return undefined;
    }
    return value;
  }) as unknown;
  if (foundForbidden) {
    throw new Error("FORBIDDEN_OBJECT_KEY");
  }
  return parsed;
}

/**
 * Distinguishes upstream infrastructure/network outages from client-supplied malformed
 * x402 payloads so crafted bad requests cannot trip the circuit breaker into HTTP 503 DoS.
 */
export function classifySettlementExceptionAsInfra(err: unknown): boolean {
  if (err instanceof TimeoutError) return true;
  const msg = errorMessage(err).toLowerCase();
  const infraPatterns = [
    "timed out",
    "timeout",
    "fetch failed",
    "econnreset",
    "econnrefused",
    "enotfound",
    "etimedout",
    "eai_again",
    "ehostunreach",
    "socket hang up",
    "und_err_",
    "network error",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
    "http 502",
    "http 503",
    "http 504",
    "status 502",
    "status 503",
    "status 504",
    "platform_not_active",
    "platform_transaction_not_created",
    "busy",
  ];
  return infraPatterns.some((p) => msg.includes(p));
}

export interface HederaAdapter {
  readonly payToAccountId: string;
  readonly network: typeof HEDERA_TESTNET_CAIP2;
  readonly asset: typeof HBAR_ASSET_ID;
  getSupported(): ReturnType<x402Facilitator["getSupported"]>;
  buildPaymentRequired(params: {
    amountTinybar: number;
    resourceUrl: string;
    description: string;
  }): X402Challenge;
  extractTransactionIdFromHeader(paymentHeader: string): string | null;
  verifyAndSettlePayment(params: {
    paymentHeader: string;
    expectedRequirements: PaymentRequirements;
    minAmountTinybar: number;
  }): Promise<X402SettlementResult>;
  fetchHbarUsdRate(): Promise<number>;
  readHonestyVaultState(): Promise<HonestyVaultSnapshot>;
  ensureHcsTopic(db: AgentDatabase): Promise<string | null>;
  publishHcsEvent(topicId: string, payload: Record<string, unknown>): Promise<HcsLogReceipt | null>;
  fetchRecentHcsEvents?(topicId: string, limit?: number): Promise<HcsReconciledEvent[]>;
  checkHealth(): Promise<HederaHealth>;
  close(): void;
}

const ESTIMATED_HCS_SUBMIT_TINYBAR = 100_000; // ~0.001 HBAR ($0.0001)
const INFRA_ERROR_REASONS = new Set([
  "unexpected_verify_error",
  "unexpected_settle_error",
  "settlement_pending",
]);

/**
 * Production Hedera x402 + HCS adapter using `@x402/hedera` v2.33.0 and its re-exported Hiero primitives.
 */
export class HederaX402Service implements HederaAdapter {
  public readonly payToAccountId: string;
  public readonly network = HEDERA_TESTNET_CAIP2;
  public readonly asset = HBAR_ASSET_ID;

  private readonly mirrorUrl: string;
  private readonly fallbackHbarUsd: number;
  private readonly vaultAddress: Address;
  private readonly operatorKey: PrivateKey;
  private readonly hederaClient: Client;
  private readonly facilitator: x402Facilitator;
  private readonly serverScheme: ExactHederaServerScheme;
  private readonly evmPublicClient;

  private cachedHbarUsd: { rate: number; fetchedAtMs: number } | null = null;
  private hcsTopicId: string | null;

  constructor(config: AgentConfig) {
    this.payToAccountId = config.HEDERA_ACCOUNT_ID;
    this.mirrorUrl = config.HEDERA_MIRROR_URL.replace(/\/$/, "");
    this.fallbackHbarUsd = config.FALLBACK_HBAR_USD;
    this.vaultAddress = config.HEDERA_HONESTY_VAULT;
    this.hcsTopicId = config.HEDERA_HCS_TOPIC_ID ?? null;

    this.operatorKey = parseHederaPrivateKey(config.HEDERA_DEPLOYER_KEY);
    this.hederaClient = createHederaClient(HEDERA_TESTNET_CAIP2);
    this.hederaClient.setOperator(this.payToAccountId, this.operatorKey);

    const buildClient = (network: string): Client => {
      const client = createHederaClient(network);
      client.setOperator(this.payToAccountId, this.operatorKey);
      return client;
    };

    const facilitatorSigner = toFacilitatorHederaSigner({
      getAddresses: () => [this.payToAccountId],
      signAndSubmitTransaction: createHederaSignAndSubmitTransaction(buildClient, this.operatorKey),
      verifyPayerSignature: createHederaVerifyPayerSignature({ mirrorNodeUrl: this.mirrorUrl }),
      preflightTransfer: createHederaPreflightTransfer({ mirrorNodeUrl: this.mirrorUrl }),
    });

    this.facilitator = new x402Facilitator().register(
      HEDERA_TESTNET_CAIP2,
      new ExactHederaFacilitatorScheme(facilitatorSigner, { aliasPolicy: "allow" }),
    );

    this.serverScheme = new ExactHederaServerScheme({
      defaultAssets: {
        [HEDERA_TESTNET_CAIP2]: { asset: HBAR_ASSET_ID, decimals: 8 },
      },
    });

    this.evmPublicClient = createPublicClient({
      chain: hederaTestnetChain,
      transport: http(config.HEDERA_RPC_URL, { retryCount: 0 }),
    });
  }

  public getSupported(): ReturnType<x402Facilitator["getSupported"]> {
    return this.facilitator.getSupported();
  }

  public buildPaymentRequired(params: {
    amountTinybar: number;
    resourceUrl: string;
    description: string;
  }): X402Challenge {
    const requirements: PaymentRequirements = {
      scheme: this.serverScheme.scheme,
      network: HEDERA_TESTNET_CAIP2,
      asset: HBAR_ASSET_ID,
      amount: String(Math.max(1, Math.round(params.amountTinybar))),
      payTo: this.payToAccountId,
      maxTimeoutSeconds: 60,
      extra: {
        feePayer: this.payToAccountId,
        assetTransferMethod: "cryptoTransfer",
      },
    };

    const paymentRequired: PaymentRequired = {
      x402Version: 2,
      error: "Payment required: settle HBAR via Hedera x402 to mint FeePass VIP slot",
      resource: {
        url: params.resourceUrl,
        description: params.description,
        mimeType: "application/json",
      },
      accepts: [requirements],
    };

    const paymentRequiredHeader = encodePaymentRequiredHeader(paymentRequired);
    return { paymentRequired, paymentRequiredHeader, requirements };
  }

  private decodePayload(paymentHeader: string): PaymentPayload {
    const trimmed = paymentHeader.trim();
    if (Buffer.byteLength(trimmed, "utf8") > MAX_PAYMENT_HEADER_BYTES) {
      throw new Error("PAYMENT_HEADER_TOO_LARGE");
    }
    if (trimmed.startsWith("{")) {
      const parsed = parseSafeJsonObject(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("INVALID_PAYMENT_JSON_OBJECT");
      }
      return parsed as PaymentPayload;
    }
    return decodePaymentSignatureHeader(trimmed);
  }

  public extractTransactionIdFromHeader(paymentHeader: string): string | null {
    try {
      const payload = this.decodePayload(paymentHeader);
      if (isCryptoTransferPayload(payload.payload)) {
        const txBase64 = extractTransactionFromPayload(payload.payload);
        const inspected = inspectHederaTransaction(txBase64);
        return inspected.transactionId || null;
      }
      return null;
    } catch {
      return null;
    }
  }

  public async verifyAndSettlePayment(params: {
    paymentHeader: string;
    expectedRequirements: PaymentRequirements;
    minAmountTinybar: number;
  }): Promise<X402SettlementResult> {
    let paymentPayload: PaymentPayload;
    try {
      paymentPayload = this.decodePayload(params.paymentHeader);
    } catch (err) {
      return { ok: false, infraError: false, reason: `malformed_payment_signature: ${errorMessage(err)}` };
    }

    // Strict (scheme, network, asset, payTo, amount >= quote) validation [aa_eip7702_ai_agents-p4-006]
    const accepted = paymentPayload.accepted;
    if (!accepted) {
      return { ok: false, infraError: false, reason: "missing_accepted_requirements" };
    }
    if (accepted.scheme !== "exact" || accepted.network !== HEDERA_TESTNET_CAIP2) {
      return {
        ok: false,
        infraError: false,
        reason: `unsupported_scheme_or_network: ${accepted.scheme}@${accepted.network}`,
      };
    }
    if (accepted.asset !== HBAR_ASSET_ID) {
      return { ok: false, infraError: false, reason: `unsupported_asset: ${accepted.asset}` };
    }
    if (accepted.payTo !== this.payToAccountId) {
      return { ok: false, infraError: false, reason: `invalid_pay_to: ${accepted.payTo}` };
    }

    let paidAmount: bigint;
    try {
      paidAmount = BigInt(accepted.amount);
    } catch {
      return { ok: false, infraError: false, reason: "invalid_amount_format" };
    }
    if (paidAmount < BigInt(params.minAmountTinybar)) {
      return {
        ok: false,
        infraError: false,
        reason: `insufficient_payment_amount: got ${paidAmount}, required >= ${params.minAmountTinybar}`,
      };
    }

    const effectiveRequirements: PaymentRequirements = {
      ...params.expectedRequirements,
      amount: accepted.amount,
    };

    try {
      return await withTimeout(
        async () => {
          const verifyRes = await this.facilitator.verify(paymentPayload, effectiveRequirements);
          if (!verifyRes.isValid) {
            const reason = verifyRes.invalidReason ?? verifyRes.invalidMessage ?? "verification_failed";
            return {
              ok: false as const,
              infraError: INFRA_ERROR_REASONS.has(reason),
              reason,
            };
          }

          const settleRes = await this.facilitator.settle(paymentPayload, effectiveRequirements);
          if (!settleRes.success || !settleRes.transaction) {
            const reason = settleRes.errorReason ?? settleRes.errorMessage ?? "settlement_failed";
            return {
              ok: false as const,
              infraError: INFRA_ERROR_REASONS.has(reason),
              reason,
            };
          }

          return {
            ok: true as const,
            infraError: false,
            transactionId: settleRes.transaction,
            payer: settleRes.payer ?? verifyRes.payer,
            hashscanUrl: hashscanTxUrl(settleRes.transaction),
            settleResponse: settleRes,
            paymentResponseHeader: encodePaymentResponseHeader(settleRes),
          };
        },
        TIMEOUTS_MS.x402Settle,
        "Hedera x402 verify+settle",
      );
    } catch (err) {
      return {
        ok: false,
        infraError: classifySettlementExceptionAsInfra(err),
        reason: `x402_settle_error: ${errorMessage(err)}`,
      };
    }
  }

  public async fetchHbarUsdRate(): Promise<number> {
    const nowMs = Date.now();
    if (this.cachedHbarUsd && nowMs - this.cachedHbarUsd.fetchedAtMs < 60_000) {
      return this.cachedHbarUsd.rate;
    }
    try {
      const rate = await withTimeout(
        async (signal) => {
          const res = await fetch(`${this.mirrorUrl}/api/v1/network/exchangerate`, { signal });
          if (!res.ok) throw new Error(`Mirror Node HTTP ${res.status}`);
          const data = (await res.json()) as {
            current_rate?: { cent_equivalent?: number; hbar_equivalent?: number };
          };
          const cents = data.current_rate?.cent_equivalent;
          const hbars = data.current_rate?.hbar_equivalent;
          if (!cents || !hbars || cents <= 0 || hbars <= 0) {
            throw new Error("Invalid Mirror Node exchange rate payload");
          }
          return cents / hbars / 100;
        },
        TIMEOUTS_MS.volFeed,
        "Hedera Mirror exchange rate",
      );
      if (Number.isFinite(rate) && rate > 0) {
        this.cachedHbarUsd = { rate, fetchedAtMs: nowMs };
        return rate;
      }
    } catch {
      // Safe cached/configured fallback
    }
    return this.cachedHbarUsd?.rate ?? this.fallbackHbarUsd;
  }

  public async readHonestyVaultState(): Promise<HonestyVaultSnapshot> {
    try {
      return await withTimeout(
        async () => {
          const [activeBond, burned, domainSep] = await Promise.all([
            this.evmPublicClient.readContract({
              address: this.vaultAddress,
              abi: HONESTY_BOND_VAULT_ABI,
              functionName: "activeBond",
            }),
            this.evmPublicClient.readContract({
              address: this.vaultAddress,
              abi: HONESTY_BOND_VAULT_ABI,
              functionName: "totalPermanentlyBurned",
            }),
            this.evmPublicClient.readContract({
              address: this.vaultAddress,
              abi: HONESTY_BOND_VAULT_ABI,
              functionName: "TARGET_DOMAIN_SEPARATOR",
            }),
          ]);
          return {
            activeBondTinybar: Number(activeBond),
            burnedTinybar: Number(burned),
            domainSeparator: domainSep,
          };
        },
        TIMEOUTS_MS.sepoliaRead,
        "Hedera HonestyBondVault read",
      );
    } catch {
      return { activeBondTinybar: 0, burnedTinybar: 0, domainSeparator: null };
    }
  }

  public async ensureHcsTopic(db: AgentDatabase): Promise<string | null> {
    if (this.hcsTopicId) return this.hcsTopicId;
    const saved = db.getMeta("hcs_topic_id");
    if (saved) {
      this.hcsTopicId = saved;
      return saved;
    }

    try {
      const topicId = await withTimeout(
        async () => {
          const tx = new TopicCreateTransaction().setTopicMemo("FeePass Ultra Autonomous P&L + Pass Audit Log");
          const resp = await tx.execute(this.hederaClient);
          const receipt = await resp.getReceipt(this.hederaClient);
          if (!receipt.topicId) {
            throw new Error("TopicCreateTransaction succeeded without topicId");
          }
          return receipt.topicId.toString();
        },
        TIMEOUTS_MS.x402Settle,
        "Hedera HCS TopicCreate",
      );
      this.hcsTopicId = topicId;
      db.setMeta("hcs_topic_id", topicId);
      return topicId;
    } catch {
      return null;
    }
  }

  public async publishHcsEvent(
    topicId: string,
    payload: Record<string, unknown>,
  ): Promise<HcsLogReceipt | null> {
    try {
      return await withTimeout(
        async () => {
          const tx = new TopicMessageSubmitTransaction()
            .setTopicId(TopicId.fromString(topicId))
            .setMessage(JSON.stringify(payload));
          const resp = await tx.execute(this.hederaClient);
          const receipt = await resp.getReceipt(this.hederaClient);
          const seq = receipt.topicSequenceNumber ? Number(receipt.topicSequenceNumber.toString()) : 0;
          return {
            topicId,
            sequenceNumber: seq,
            transactionId: resp.transactionId.toString(),
            estimatedFeeTinybar: ESTIMATED_HCS_SUBMIT_TINYBAR,
          };
        },
        TIMEOUTS_MS.hcsLog,
        "Hedera HCS TopicMessageSubmit",
      );
    } catch {
      return null;
    }
  }

  public async fetchRecentHcsEvents(topicId: string, limit = 100): Promise<HcsReconciledEvent[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
    return withTimeout(
      async (signal) => {
        const res = await fetch(
          `${this.mirrorUrl}/api/v1/topics/${encodeURIComponent(topicId)}/messages?limit=${safeLimit}&order=desc`,
          { signal },
        );
        if (!res.ok) {
          throw new Error(`Mirror Node HCS read failed with HTTP ${res.status}`);
        }
        const json = (await res.json()) as {
          messages?: Array<{
            sequence_number: number;
            consensus_timestamp: string;
            message: string;
          }>;
        };
        const out: HcsReconciledEvent[] = [];
        for (const msg of json.messages ?? []) {
          try {
            const decoded = Buffer.from(msg.message, "base64").toString("utf8");
            const obj = parseSafeJsonObject(decoded) as Record<string, unknown> | null;
            if (!obj || typeof obj !== "object" || Array.isArray(obj) || typeof obj.type !== "string") {
              continue;
            }
            out.push({
              sequenceNumber: Number(msg.sequence_number),
              consensusTimestamp: String(msg.consensus_timestamp),
              type: obj.type,
              windowId: typeof obj.windowId === "number" ? obj.windowId : undefined,
              slotId: typeof obj.slotId === "number" ? obj.slotId : undefined,
              slotLabel: typeof obj.slotLabel === "string" ? obj.slotLabel : undefined,
              holder: typeof obj.holder === "string" ? obj.holder : undefined,
              priceHbarTiny: typeof obj.priceHbarTiny === "number" ? obj.priceHbarTiny : undefined,
              hederaTxId: typeof obj.hederaTxId === "string" ? obj.hederaTxId : undefined,
              ensMintTx: typeof obj.ensMintTx === "string" ? obj.ensMintTx : undefined,
              ensPruneTx: typeof obj.ensPruneTx === "string" ? obj.ensPruneTx : undefined,
              ts: typeof obj.ts === "number" ? obj.ts : undefined,
            });
          } catch {
            // Skip malformed non-JSON topic entries
          }
        }
        return out;
      },
      TIMEOUTS_MS.hcsLog,
      "Hedera Mirror HCS reconcile",
    );
  }

  public async checkHealth(): Promise<HederaHealth> {
    try {
      const ok = await withTimeout(
        async (signal) => {
          const res = await fetch(`${this.mirrorUrl}/api/v1/network/exchangerate`, { signal });
          return res.ok;
        },
        TIMEOUTS_MS.volFeed,
        "Hedera Mirror healthcheck",
      );
      const supported = this.facilitator.getSupported();
      return {
        ok,
        mirrorNodeReachable: ok,
        supportedSchemes: supported.kinds.length,
        hcsTopicId: this.hcsTopicId,
        error: ok ? null : "Mirror Node returned non-200 status",
      };
    } catch (err) {
      return {
        ok: false,
        mirrorNodeReachable: false,
        supportedSchemes: this.facilitator.getSupported().kinds.length,
        hcsTopicId: this.hcsTopicId,
        error: errorMessage(err),
      };
    }
  }

  public close(): void {
    try {
      this.hederaClient.close();
    } catch {
      // Ignore shutdown close errors
    }
  }
}
