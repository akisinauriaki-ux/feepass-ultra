import { getAddress, isAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  EXPECTED_DOMAIN_SEPARATOR,
  MAX_NOTIONAL_0,
  MAX_NOTIONAL_1,
  MAX_SLOTS,
  VIP_FEE_BPS,
  WINDOW_DURATION_SEC,
  type AgentConfig,
} from "./config.js";
import { CircuitBreaker, type CircuitSnapshot } from "./circuitBreaker.js";
import { AgentDatabase, type PassOrderRow } from "./db.js";
import {
  buildSimulateCheatProof,
  computeFeePassDomainSeparator,
  hashSlotLabel,
  signPassTicket,
  slotLabelForId,
  type PassTicket,
  type SignedPassTicket,
  type SimulateCheatProofResult,
} from "./eip712.js";
import type { HederaAdapter, HederaHealth, HonestyVaultSnapshot } from "./hederaX402.js";
import type { SepoliaAdapter, SepoliaHealth } from "./sepolia.js";
import {
  errorMessage,
  formatTinybarsToHbar,
  hashscanTopicUrl,
  hashscanTxUrl,
  sepoliaEtherscanTxUrl,
  withRetry,
} from "./utils.js";
import { VolatilityEngine, type MarketRegime, type VolatilitySnapshot } from "./volatility.js";

export interface HttpResult<T = unknown> {
  status: number;
  headers?: Record<string, string>;
  body: T;
}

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
  ticket: SignedPassTicket["ticket"];
  signature: Hex;
  agentR: Hex;
  agentS: Hex;
  agentV: number;
  digest: Hex;
  domainSeparator: Hex;
}

export interface LedgerSlotEntry {
  slotId: number;
  slotLabel: string;
  ensName: string;
  status: "AVAILABLE" | "PAID" | "ENS_MINTED" | "ISSUED" | "PRUNED" | "FAILED_REFUNDABLE";
  holder: string | null;
  sepoliaExpiry: number | null;
  ensMintTx: string | null;
  ensPruneTx: string | null;
  hederaTxId: string | null;
  hcsSeqNum: number | null;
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

export interface AgentDependencies {
  config: AgentConfig;
  db: AgentDatabase;
  sepolia: SepoliaAdapter;
  hedera: HederaAdapter;
  circuitBreaker?: CircuitBreaker;
  volatility?: VolatilityEngine;
  nowSec?: () => number;
}

export class FeePassAgentService {
  private readonly config: AgentConfig;
  private readonly db: AgentDatabase;
  private readonly sepolia: SepoliaAdapter;
  private readonly hedera: HederaAdapter;
  public readonly circuitBreaker: CircuitBreaker;
  public readonly volatility: VolatilityEngine;
  private readonly nowSec: () => number;
  public readonly passSignerAddress: Address;
  public readonly domainSeparator: Hex;

  private draining = false;
  private hcsTopicId: string | null = null;
  private readonly inFlightTransitions = new Set<Promise<unknown>>();
  private volTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: AgentDependencies) {
    this.config = deps.config;
    this.db = deps.db;
    this.sepolia = deps.sepolia;
    this.hedera = deps.hedera;
    this.circuitBreaker = deps.circuitBreaker ?? new CircuitBreaker({ failureThreshold: 3, cooldownMs: 15_000 });
    const savedLastSwitch = Number(this.db.getMeta("last_fee_switch_sec") ?? "0");
    this.volatility = deps.volatility ?? new VolatilityEngine(Number.isFinite(savedLastSwitch) ? savedLastSwitch : 0);
    this.nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.passSignerAddress = privateKeyToAccount(this.config.PASS_SIGNER_KEY).address;
    this.domainSeparator = computeFeePassDomainSeparator(this.config.SEPOLIA_FEEPASS_HOOK);

    if (this.domainSeparator.toLowerCase() !== EXPECTED_DOMAIN_SEPARATOR.toLowerCase()) {
      throw new Error(
        `CRITICAL EIP-712 DOMAIN_SEPARATOR mismatch! Computed ${this.domainSeparator}, expected ${EXPECTED_DOMAIN_SEPARATOR}`,
      );
    }
  }

  public getCurrentWindowId(now = this.nowSec()): number {
    return Math.floor(now / WINDOW_DURATION_SEC);
  }

  public getHcsTopicId(): string | null {
    return this.hcsTopicId ?? this.db.getMeta("hcs_topic_id") ?? this.config.HEDERA_HCS_TOPIC_ID ?? null;
  }

  public async bootstrap(): Promise<void> {
    // 1. Ensure HCS audit topic exists (respects hourly FinOps spend guard)
    const now = this.nowSec();
    if (this.db.canSpendHbar(2_000_000, this.config.BASE_RESERVE_CAP_TINYBAR, now)) {
      const topicId = await this.hedera.ensureHcsTopic(this.db);
      if (topicId) {
        this.hcsTopicId = topicId;
      }
    }

    // 2. Pre-seed volatility ring buffer from recent Sepolia blocks (cold-start safe)
    const historical = await this.sepolia.preseedHistoricalPrices(20);
    for (const sample of historical) {
      this.volatility.pushSample(sample);
    }

    // 3. Pull one live pool snapshot
    await this.pollVolatilityAndSwitchFee().catch(() => undefined);

    // 4. Crash-recovery: finish any incomplete PAID / ENS_MINTED outbox orders from before restart
    await this.recoverPendingOutbox().catch(() => undefined);

    // 5. Start periodic background loops if enabled
    if (this.config.ENABLE_BACKGROUND_LOOPS) {
      this.volTimer = setInterval(() => {
        void this.pollVolatilityAndSwitchFee().catch(() => undefined);
      }, this.config.VOL_POLL_INTERVAL_MS);
      this.volTimer.unref();

      this.pruneTimer = setInterval(() => {
        void this.runMaintenanceTick().catch(() => undefined);
      }, this.config.PRUNE_POLL_INTERVAL_MS);
      this.pruneTimer.unref();
    }
  }

  private trackTransition<T>(promise: Promise<T>): Promise<T> {
    this.inFlightTransitions.add(promise);
    promise.finally(() => this.inFlightTransitions.delete(promise));
    return promise;
  }

  public async getQuote(): Promise<HttpResult<QuoteResponse | { error: string; retryAfterSec: number; circuit: CircuitSnapshot }>> {
    if (this.draining || this.circuitBreaker.shouldRejectRequest()) {
      const circuit = this.circuitBreaker.snapshot();
      const retryAfter = Math.max(15, circuit.retryAfterSec || 15);
      return {
        status: 503,
        headers: { "Retry-After": String(retryAfter) },
        body: {
          error: this.draining
            ? "Agent is draining for shutdown"
            : `Service unavailable: circuit breaker is ${circuit.state}`,
          retryAfterSec: retryAfter,
          circuit,
        },
      };
    }

    const now = this.nowSec();
    const windowId = this.getCurrentWindowId(now);
    const availableSlots = this.db.getAvailableSlotCount(windowId);
    const nextSlotId = this.db.getNextAvailableSlotId(windowId);

    if (availableSlots === 0 || nextSlotId === null) {
      return {
        status: 503,
        headers: { "Retry-After": "15" },
        body: {
          error: `Window ${windowId} sold out (0/${MAX_SLOTS} slots available)`,
          retryAfterSec: 15,
          circuit: this.circuitBreaker.snapshot(),
        },
      };
    }

    const hbarUsdRate = await this.hedera.fetchHbarUsdRate();
    const quote = this.volatility.quoteSlot(nextSlotId, hbarUsdRate);

    return {
      status: 200,
      body: {
        windowId,
        windowEndsAt: (windowId + 1) * WINDOW_DURATION_SEC,
        availableSlots,
        nextSlotId,
        nextSlotLabel: slotLabelForId(nextSlotId),
        priceUsd: quote.priceUsd,
        priceHbar: formatTinybarsToHbar(quote.priceHbarTiny),
        priceHbarTiny: quote.priceHbarTiny,
        hbarUsdRate: Number(hbarUsdRate.toFixed(6)),
        regime: quote.regime,
        publicFeeBps: quote.publicFeeBps,
        vipFeeBps: VIP_FEE_BPS,
        ttlSec: quote.ttlSec,
        payTo: this.hedera.payToAccountId,
        network: this.hedera.network,
        asset: this.hedera.asset,
        circuitState: this.circuitBreaker.getState(),
      },
    };
  }

  public async handlePutPass(params: {
    clientNonce: string;
    holderRaw?: string;
    paymentSignatureHeader?: string;
    resourceUrl: string;
  }): Promise<HttpResult> {
    const clientNonce = params.clientNonce.trim();
    if (!clientNonce || clientNonce.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(clientNonce)) {
      return {
        status: 400,
        body: { error: "Invalid clientNonce path parameter (alphanumeric/._:-, max 128 chars)" },
      };
    }

    // 1. Idempotent lookup by clientNonce BEFORE any external calls or payment challenges
    const existingByNonce = this.db.getOrderByClientNonce(clientNonce);
    if (existingByNonce) {
      if (existingByNonce.state === "ISSUED" || existingByNonce.state === "PRUNED") {
        return this.formatIssuedResponse(existingByNonce, true);
      }
      if (existingByNonce.state === "PAID" || existingByNonce.state === "ENS_MINTED") {
        return this.trackTransition(this.completeOrderOutbox(existingByNonce, true));
      }
      return {
        status: 503,
        headers: { "Retry-After": "15" },
        body: {
          error: "Order is in FAILED_REFUNDABLE state pending operator reconciliation",
          orderState: existingByNonce.state,
          hederaTxId: existingByNonce.hedera_tx_hash,
        },
      };
    }

    // 2. Also check idempotent replay by Hedera transaction ID if PAYMENT-SIGNATURE is present
    if (params.paymentSignatureHeader) {
      const candidateTxId = this.hedera.extractTransactionIdFromHeader(params.paymentSignatureHeader);
      if (candidateTxId) {
        const existingByTx = this.db.getOrderByHederaTx(candidateTxId);
        if (existingByTx) {
          if (existingByTx.state === "ISSUED" || existingByTx.state === "PRUNED") {
            return this.formatIssuedResponse(existingByTx, true);
          }
          if (existingByTx.state === "PAID" || existingByTx.state === "ENS_MINTED") {
            return this.trackTransition(this.completeOrderOutbox(existingByTx, true));
          }
        }
      }
    }

    // 3. CRITICAL SPEC §5 RULE: Check Circuit Breaker (503) STRICTLY BEFORE HTTP 402!
    if (this.draining || this.circuitBreaker.shouldRejectRequest()) {
      const circuit = this.circuitBreaker.snapshot();
      const retryAfter = Math.max(15, circuit.retryAfterSec || 15);
      return {
        status: 503,
        headers: { "Retry-After": String(retryAfter) },
        body: {
          error: this.draining
            ? "Agent shutting down; payment not requested"
            : `Sepolia/ENSv2 degraded (circuit ${circuit.state}); refusing before HTTP 402`,
          retryAfterSec: retryAfter,
          circuit,
        },
      };
    }

    // 4. Validate holder EVM address
    if (!params.holderRaw || !isAddress(params.holderRaw)) {
      return {
        status: 400,
        body: {
          error: "Missing or invalid `holder` Sepolia EVM address (pass in JSON body `{ holder }` or `?holder=0x...`)",
        },
      };
    }
    const holder = getAddress(params.holderRaw);

    const now = this.nowSec();
    const windowId = this.getCurrentWindowId(now);

    // 5. Seine Net anti-hoarding rule: max 1 slot per wallet per window
    const existingForHolder = this.db.getOrderByWindowAndHolder(windowId, holder);
    if (existingForHolder) {
      return {
        status: 409,
        body: {
          error: `Seine Net limit: wallet ${holder} already holds slot ${existingForHolder.slot_label} in window ${windowId}`,
          windowId,
          slotId: existingForHolder.slot_id,
          slotLabel: existingForHolder.slot_label,
          state: existingForHolder.state,
          hederaTxId: existingForHolder.hedera_tx_hash,
        },
      };
    }

    const nextSlotId = this.db.getNextAvailableSlotId(windowId);
    if (nextSlotId === null) {
      return {
        status: 503,
        headers: { "Retry-After": "15" },
        body: { error: `Window ${windowId} sold out (0/${MAX_SLOTS} slots left)` },
      };
    }

    const hbarUsdRate = await this.hedera.fetchHbarUsdRate();
    const quote = this.volatility.quoteSlot(nextSlotId, hbarUsdRate);
    const challenge = this.hedera.buildPaymentRequired({
      amountTinybar: quote.priceHbarTiny,
      resourceUrl: params.resourceUrl,
      description: `FeePass Ultra VIP Slot ${slotLabelForId(nextSlotId)}.feepass.eth (Window ${windowId}, ${quote.regime})`,
    });

    // 6. Without PAYMENT-SIGNATURE header -> return exact HTTP 402 Payment Required!
    if (!params.paymentSignatureHeader) {
      return {
        status: 402,
        headers: {
          "PAYMENT-REQUIRED": challenge.paymentRequiredHeader,
          "Cache-Control": "no-store",
        },
        body: {
          x402Version: 2,
          error: "Payment Required",
          scheme: "exact",
          network: this.hedera.network,
          asset: "HBAR",
          assetId: this.hedera.asset,
          amountTinybar: quote.priceHbarTiny,
          priceUsd: quote.priceUsd,
          payTo: this.hedera.payToAccountId,
          feePayer: this.hedera.payToAccountId,
          windowId,
          slotId: nextSlotId,
          slotLabel: slotLabelForId(nextSlotId),
          regime: quote.regime,
          ttlSec: quote.ttlSec,
          paymentRequired: challenge.paymentRequired,
        },
      };
    }

    // 7. Verify & settle Hedera x402 payment
    this.circuitBreaker.beginProbeIfHalfOpen();
    const settlement = await this.hedera.verifyAndSettlePayment({
      paymentHeader: params.paymentSignatureHeader,
      expectedRequirements: challenge.requirements,
      minAmountTinybar: quote.priceHbarTiny,
    });

    if (!settlement.ok || !settlement.transactionId) {
      return {
        status: 402,
        headers: {
          "PAYMENT-REQUIRED": challenge.paymentRequiredHeader,
          "Cache-Control": "no-store",
        },
        body: {
          error: "x402 payment verification or settlement failed",
          reason: settlement.reason ?? "payment_rejected",
          paymentRequired: challenge.paymentRequired,
        },
      };
    }

    // 8. Commit PAID row atomically in SQLite WAL (enforces UNIQUE constraints)
    const sepoliaExpiry = now + quote.ttlSec;
    let committed: { order: PassOrderRow; created: boolean };
    try {
      committed = this.db.commitPaidOrder({
        hederaTxHash: settlement.transactionId,
        clientNonce,
        windowId,
        preferredSlotId: nextSlotId,
        holder,
        priceHbarTiny: quote.priceHbarTiny,
        sepoliaExpiry,
        createdMonoNs: process.hrtime.bigint().toString(),
        tsUnix: now,
      });
    } catch (err) {
      return {
        status: 409,
        body: {
          error: errorMessage(err),
          hederaTxId: settlement.transactionId,
          hashscanUrl: settlement.hashscanUrl ?? hashscanTxUrl(settlement.transactionId),
        },
      };
    }

    // 9. Advance outbox deterministically: PAID -> ENS_MINTED -> ISSUED (+ HCS receipt)
    const result = await this.trackTransition(
      this.completeOrderOutbox(committed.order, !committed.created, settlement.paymentResponseHeader),
    );
    return result;
  }

  private async completeOrderOutbox(
    initialOrder: PassOrderRow,
    isReplay: boolean,
    paymentResponseHeader?: string,
  ): Promise<HttpResult> {
    let order = initialOrder;

    // Step A: PAID -> ENS_MINTED (single-writer Sepolia nonce queue + bounded retry)
    if (order.state === "PAID") {
      try {
        const ensTx = await withRetry(
          () =>
            this.sepolia.mintEnsSlot(
              order.slot_label,
              getAddress(order.holder),
              order.sepolia_expiry,
            ),
          {
            label: `ENS mintSlot(${order.slot_label})`,
            shouldRetry: (err) => {
              const msg = errorMessage(err);
              // Do not retry deterministic contract validation reverts
              return !msg.includes("InvalidExpiry") && !msg.includes("UnauthorizedOperator");
            },
          },
        );
        order = this.db.markEnsMinted(order.hedera_tx_hash, ensTx);
        this.circuitBreaker.recordSuccess();
      } catch (err) {
        const msg = errorMessage(err);
        this.circuitBreaker.recordFailure(msg);
        if (this.nowSec() >= order.sepolia_expiry) {
          this.db.markFailedRefundable(order.hedera_tx_hash);
        }
        return {
          status: 503,
          headers: { "Retry-After": "15" },
          body: {
            error: "Payment settled on Hedera, but Sepolia ENSv2 mint failed; order persisted in WAL for automatic recovery",
            detail: msg,
            clientNonce: order.client_nonce,
            hederaTxId: order.hedera_tx_hash,
            hashscanUrl: hashscanTxUrl(order.hedera_tx_hash),
            state: order.state,
          },
        };
      }
    }

    // Step B: ENS_MINTED -> ISSUED (sign deterministic EIP-712 PassTicket + HCS receipt)
    if (order.state === "ENS_MINTED") {
      const issuedAt = Math.max(
        1,
        Math.min(this.nowSec(), order.sepolia_expiry - 1),
      );
      const rawTicket: PassTicket = {
        poolId: this.config.SEPOLIA_POOL_ID,
        windowId: BigInt(order.window_id),
        slotId: order.slot_id,
        slotLabelHash: hashSlotLabel(order.slot_label),
        holder: getAddress(order.holder),
        maxNotional0: MAX_NOTIONAL_0,
        maxNotional1: MAX_NOTIONAL_1,
        issuedAt: BigInt(issuedAt),
        expiry: BigInt(order.sepolia_expiry),
        feeBps: VIP_FEE_BPS,
      };

      const signed = await signPassTicket(
        this.config.PASS_SIGNER_KEY,
        this.config.SEPOLIA_FEEPASS_HOOK,
        rawTicket,
      );

      let hcsSeqNum: number | null = order.hcs_seq_num;
      const topicId = this.getHcsTopicId();
      const now = this.nowSec();
      if (topicId && this.db.canSpendHbar(100_000, this.config.BASE_RESERVE_CAP_TINYBAR, now)) {
        const receipt = await this.hedera.publishHcsEvent(topicId, {
          type: "PASS_ISSUED",
          windowId: order.window_id,
          slotId: order.slot_id,
          slotLabel: order.slot_label,
          holder: order.holder,
          priceHbarTiny: order.price_hbar_tiny,
          hederaTxId: order.hedera_tx_hash,
          ensMintTx: order.ens_mint_tx,
          ticketDigest: signed.digest,
          ts: now,
        });
        if (receipt) {
          hcsSeqNum = receipt.sequenceNumber;
          this.db.recordPnlEntry("OUT_HCS", receipt.estimatedFeeTinybar, `hcs:${receipt.transactionId}`, now);
        }
      }

      order = this.db.markIssued(order.hedera_tx_hash, JSON.stringify(signed), hcsSeqNum);
    }

    return this.formatIssuedResponse(order, isReplay, paymentResponseHeader);
  }

  private formatIssuedResponse(
    order: PassOrderRow,
    idempotentReplay: boolean,
    paymentResponseHeader?: string,
  ): HttpResult<PassIssuedResponse> {
    if (!order.ticket_json || !order.ens_mint_tx) {
      throw new Error(`Order ${order.hedera_tx_hash} missing cached ticket or ENS tx`);
    }
    const signed = JSON.parse(order.ticket_json) as SignedPassTicket;
    const topicId = this.getHcsTopicId();
    const headers: Record<string, string> = {};
    if (paymentResponseHeader) {
      headers["PAYMENT-RESPONSE"] = paymentResponseHeader;
    }

    return {
      status: 200,
      headers,
      body: {
        idempotentReplay,
        state: order.state,
        clientNonce: order.client_nonce ?? order.hedera_tx_hash,
        windowId: order.window_id,
        slotId: order.slot_id,
        slotLabel: order.slot_label,
        ensName: `${order.slot_label}.feepass.eth`,
        holder: getAddress(order.holder),
        priceHbarTiny: order.price_hbar_tiny,
        hederaTxId: order.hedera_tx_hash,
        hashscanUrl: hashscanTxUrl(order.hedera_tx_hash),
        ensTx: order.ens_mint_tx,
        ensTxUrl: sepoliaEtherscanTxUrl(order.ens_mint_tx),
        hcsTopicId: topicId,
        hcsSeqNum: order.hcs_seq_num,
        hcsTopicUrl: topicId ? hashscanTopicUrl(topicId) : null,
        sepoliaExpiry: order.sepolia_expiry,
        ticket: signed.ticket,
        signature: signed.signature,
        agentR: signed.agentR,
        agentS: signed.agentS,
        agentV: signed.agentV,
        digest: signed.digest,
        domainSeparator: signed.domainSeparator,
      },
    };
  }

  public async recoverPendingOutbox(): Promise<number> {
    if (this.draining) return 0;
    const pending = this.db.getRecoverableOrders();
    let recovered = 0;
    for (const row of pending) {
      if (this.draining) break;
      const res = await this.trackTransition(this.completeOrderOutbox(row, true));
      if (res.status === 200) recovered += 1;
    }
    return recovered;
  }

  public async pruneExpiredSlots(): Promise<Array<{ slotLabel: string; ensPruneTx: Hex }>> {
    if (this.draining) return [];
    const now = this.nowSec();
    const expired = this.db.getExpiredUnprunedOrders(now);
    const pruned: Array<{ slotLabel: string; ensPruneTx: Hex }> = [];

    for (const row of expired) {
      if (this.draining) break;
      try {
        const txHash = await this.trackTransition(this.sepolia.pruneEnsSlot(row.slot_label));
        this.db.markPruned(row.hedera_tx_hash, txHash);
        this.circuitBreaker.recordSuccess();
        pruned.push({ slotLabel: row.slot_label, ensPruneTx: txHash });

        const topicId = this.getHcsTopicId();
        if (topicId && this.db.canSpendHbar(100_000, this.config.BASE_RESERVE_CAP_TINYBAR, now)) {
          const receipt = await this.hedera.publishHcsEvent(topicId, {
            type: "PASS_PRUNED",
            windowId: row.window_id,
            slotId: row.slot_id,
            slotLabel: row.slot_label,
            ensPruneTx: txHash,
            ts: now,
          });
          if (receipt) {
            this.db.recordPnlEntry("OUT_HCS", receipt.estimatedFeeTinybar, `hcs:${receipt.transactionId}`, now);
          }
        }
      } catch (err) {
        this.circuitBreaker.recordFailure(`pruneSlot(${row.slot_label}): ${errorMessage(err)}`);
      }
    }
    return pruned;
  }

  public async runMaintenanceTick(): Promise<void> {
    await this.recoverPendingOutbox();
    await this.pruneExpiredSlots();
  }

  public async pollVolatilityAndSwitchFee(): Promise<VolatilitySnapshot> {
    const now = this.nowSec();
    const pool = await this.sepolia.getPoolSnapshot();
    const { snapshot, shouldSwitchOnChain } = this.volatility.pushSample({
      timestampSec: now,
      midPrice: pool.midPriceEthUsd,
    });

    if (shouldSwitchOnChain && pool.publicDynamicFee !== snapshot.publicFeeBps) {
      try {
        const txHash = await this.trackTransition(
          this.sepolia.setDynamicPublicFee(snapshot.publicFeeBps),
        );
        this.volatility.recordOnChainFeeSwitch(now);
        this.db.setMeta("last_fee_switch_sec", String(now));
        this.circuitBreaker.recordSuccess();

        const topicId = this.getHcsTopicId();
        if (topicId && this.db.canSpendHbar(100_000, this.config.BASE_RESERVE_CAP_TINYBAR, now)) {
          const receipt = await this.hedera.publishHcsEvent(topicId, {
            type: "REGIME_SWITCH",
            regime: snapshot.regime,
            publicFeeBps: snapshot.publicFeeBps,
            volatilityBps: snapshot.volatilityBps,
            sepoliaTx: txHash,
            ts: now,
          });
          if (receipt) {
            this.db.recordPnlEntry("OUT_HCS", receipt.estimatedFeeTinybar, `hcs:${receipt.transactionId}`, now);
          }
        }
      } catch (err) {
        this.circuitBreaker.recordFailure(`setDynamicPublicFee: ${errorMessage(err)}`);
      }
    }

    return snapshot;
  }

  public async getLedger(): Promise<HttpResult<LedgerResponse>> {
    const now = this.nowSec();
    const windowId = this.getCurrentWindowId(now);
    const orders = this.db.getOrdersForWindow(windowId);
    const bySlot = new Map<number, PassOrderRow>(orders.map((o) => [o.slot_id, o]));

    const slots: LedgerSlotEntry[] = [];
    for (let slotId = 1; slotId <= MAX_SLOTS; slotId += 1) {
      const label = slotLabelForId(slotId);
      const order = bySlot.get(slotId);
      slots.push({
        slotId,
        slotLabel: label,
        ensName: `${label}.feepass.eth`,
        status: order ? order.state : "AVAILABLE",
        holder: order?.holder ?? null,
        sepoliaExpiry: order?.sepolia_expiry ?? null,
        ensMintTx: order?.ens_mint_tx ?? null,
        ensPruneTx: order?.ens_prune_tx ?? null,
        hederaTxId: order?.hedera_tx_hash ?? null,
        hcsSeqNum: order?.hcs_seq_num ?? null,
      });
    }

    const pnl = this.db.getPnlTotals();
    const hourlySpend = this.db.getHourlySpendWindow(this.config.BASE_RESERVE_CAP_TINYBAR, now);
    const vault: HonestyVaultSnapshot = await this.hedera.readHonestyVaultState();
    const vol = this.volatility.snapshot();
    const topicId = this.getHcsTopicId();

    let treasuryZone: "GREEN" | "YELLOW" | "RED" = "GREEN";
    if (vault.activeBondTinybar <= 0 || pnl.netProfitTinybar < 0) {
      treasuryZone = "RED";
    } else if (pnl.totalInTinybar > 0 && pnl.marginPct < 50) {
      treasuryZone = "YELLOW";
    }

    return {
      status: 200,
      body: {
        windowId,
        totalInHbar: formatTinybarsToHbar(pnl.totalInTinybar),
        totalOutHbar: formatTinybarsToHbar(pnl.totalOutTinybar),
        netProfitHbar: formatTinybarsToHbar(pnl.netProfitTinybar),
        totalInTinybar: pnl.totalInTinybar,
        totalOutTinybar: pnl.totalOutTinybar,
        netProfitTinybar: pnl.netProfitTinybar,
        marginPct: pnl.marginPct,
        activeBondHbar: formatTinybarsToHbar(vault.activeBondTinybar),
        burnedHbar: formatTinybarsToHbar(vault.burnedTinybar),
        activeBondTinybar: vault.activeBondTinybar,
        burnedTinybar: vault.burnedTinybar,
        slots,
        volatilityBps: vol.volatilityBps,
        regime: vol.regime,
        publicFeeBps: vol.publicFeeBps,
        vipFeeBps: VIP_FEE_BPS,
        treasuryZone,
        hourlySpend,
        hcsTopicId: topicId,
        hcsTopicUrl: topicId ? hashscanTopicUrl(topicId) : null,
        circuit: this.circuitBreaker.snapshot(),
        contracts: {
          sepoliaHook: this.config.SEPOLIA_FEEPASS_HOOK,
          sepoliaSubregistry: this.config.SEPOLIA_SUBREGISTRY,
          sepoliaPoolId: this.config.SEPOLIA_POOL_ID,
          hederaHonestyVault: this.config.HEDERA_HONESTY_VAULT,
          hederaAccountId: this.hedera.payToAccountId,
          passSigner: this.passSignerAddress,
          domainSeparator: this.domainSeparator,
        },
      },
    };
  }

  public async simulateCheat(params?: {
    holderA?: string;
    holderB?: string;
  }): Promise<HttpResult<SimulateCheatProofResult>> {
    const holderA = params?.holderA && isAddress(params.holderA) ? getAddress(params.holderA) : undefined;
    const holderB = params?.holderB && isAddress(params.holderB) ? getAddress(params.holderB) : undefined;
    const proof = await buildSimulateCheatProof({
      signerKey: this.config.DEMO_CHEAT_SIGNER_KEY ?? this.config.PASS_SIGNER_KEY,
      hookAddress: this.config.SEPOLIA_FEEPASS_HOOK,
      vaultAddress: this.config.HEDERA_HONESTY_VAULT,
      poolId: this.config.SEPOLIA_POOL_ID,
      nowSec: this.nowSec(),
      holderA,
      holderB,
    });
    return { status: 200, body: proof };
  }

  public getHealthz(): HttpResult {
    const sqliteAlive = this.db.isAlive();
    const ok = sqliteAlive && !this.draining;
    return {
      status: ok ? 200 : 503,
      body: {
        status: ok ? "ok" : "draining_or_unhealthy",
        sqlite: sqliteAlive,
        draining: this.draining,
        uptimeSec: Math.round(process.uptime()),
      },
    };
  }

  public async getReadyz(): Promise<HttpResult> {
    const sqliteAlive = this.db.isAlive();
    const circuit = this.circuitBreaker.snapshot();
    const [sepoliaHealth, hederaHealth]: [SepoliaHealth, HederaHealth] = await Promise.all([
      this.sepolia.checkHealth(),
      this.hedera.checkHealth(),
    ]);

    const ready =
      !this.draining &&
      sqliteAlive &&
      circuit.state === "CLOSED" &&
      sepoliaHealth.ok &&
      hederaHealth.ok;

    return {
      status: ready ? 200 : 503,
      headers: ready ? undefined : { "Retry-After": String(Math.max(15, circuit.retryAfterSec || 15)) },
      body: {
        ready,
        draining: this.draining,
        sqlite: sqliteAlive,
        circuit,
        sepolia: sepoliaHealth,
        hedera: hederaHealth,
      },
    };
  }

  public getSupportedFacilitator() {
    return this.hedera.getSupported();
  }

  public async gracefulShutdown(): Promise<void> {
    this.draining = true;
    if (this.volTimer) {
      clearInterval(this.volTimer);
      this.volTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }

    if (this.inFlightTransitions.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightTransitions]),
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ]);
    }

    this.db.checkpointAndClose();
    this.hedera.close();
  }
}
