import { timingSafeEqual } from "node:crypto";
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
  SAFE_SHOWCASE_SIGNER_KEY,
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
  logJson,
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
  priceStale: boolean;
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

export interface AgentDependencies {
  config: AgentConfig;
  db: AgentDatabase;
  sepolia: SepoliaAdapter;
  hedera: HederaAdapter;
  circuitBreaker?: CircuitBreaker;
  volatility?: VolatilityEngine;
  nowSec?: () => number;
  /** Fail closed (HTTP 503) on /v1/quote & PUT /v1/passes until bootstrap chain reconciliation succeeds. */
  requireBootReconcile?: boolean;
}

interface QuotedInvoiceLock {
  holder: Address;
  windowId: number;
  slotId: number;
  priceHbarTiny: number;
  priceUsd: number;
  ttlSec: number;
  regime: MarketRegime;
  expiresAtSec: number;
}

const QUOTE_LOCK_TTL_SEC = 90;
const QUOTE_LOCK_MAX_ENTRIES = 500;
const MIN_MINT_REMAINING_TTL_SEC = 15;

function constantTimeTokenMatch(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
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
  private reconciled: boolean;
  private hcsTopicId: string | null = null;
  private readonly inFlightTransitions = new Set<Promise<unknown>>();
  // Single-flight deduplication locks prevent duplicate concurrent mints or recovery races
  private readonly inFlightPutByNonce = new Map<string, Promise<HttpResult>>();
  private readonly inFlightOutboxByTx = new Map<string, Promise<HttpResult>>();
  // Bounded 90s quote price-lock cache protects buyers from minor Mirror Node FX drift during signing
  private readonly quoteLocks = new Map<string, QuotedInvoiceLock>();
  private volTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: AgentDependencies) {
    this.config = deps.config;
    this.db = deps.db;
    this.sepolia = deps.sepolia;
    this.hedera = deps.hedera;
    this.circuitBreaker =
      deps.circuitBreaker ??
      new CircuitBreaker({ failureThreshold: 3, cooldownMs: 15_000, halfOpenProbeTimeoutMs: 30_000 });
    const savedLastSwitch = Number(this.db.getMeta("last_fee_switch_sec") ?? "0");
    this.volatility = deps.volatility ?? new VolatilityEngine(Number.isFinite(savedLastSwitch) ? savedLastSwitch : 0);
    this.nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.reconciled = !(deps.requireBootReconcile ?? false);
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

  private setQuoteLock(clientNonce: string, lock: QuotedInvoiceLock): void {
    const now = this.nowSec();
    if (this.quoteLocks.size >= QUOTE_LOCK_MAX_ENTRIES) {
      for (const [key, val] of this.quoteLocks) {
        if (val.expiresAtSec <= now || this.quoteLocks.size >= QUOTE_LOCK_MAX_ENTRIES) {
          this.quoteLocks.delete(key);
        }
        if (this.quoteLocks.size < QUOTE_LOCK_MAX_ENTRIES) break;
      }
    }
    this.quoteLocks.set(clientNonce, lock);
  }

  private getValidQuoteLock(clientNonce: string, holder: Address, now: number): QuotedInvoiceLock | null {
    const lock = this.quoteLocks.get(clientNonce);
    if (!lock) return null;
    if (lock.expiresAtSec <= now) {
      this.quoteLocks.delete(clientNonce);
      return null;
    }
    if (lock.holder !== holder) return null;
    return lock;
  }

  public async bootstrap(): Promise<void> {
    const now = this.nowSec();
    if (this.db.canSpendHbar(2_000_000, this.config.BASE_RESERVE_CAP_TINYBAR, now)) {
      const topicId = await this.hedera.ensureHcsTopic(this.db);
      if (topicId) {
        this.hcsTopicId = topicId;
      }
    }

    await this.reconcileStateFromChains().catch((err) => {
      logJson("error", "bootstrap_reconcile_failed_fail_closed", { error: errorMessage(err) });
    });

    const historical = await this.sepolia.preseedHistoricalPrices(20);
    for (const sample of historical) {
      this.volatility.pushSample(sample);
    }

    await this.pollVolatilityAndSwitchFee().catch((err) => {
      logJson("warn", "bootstrap_vol_poll_failed", { error: errorMessage(err) });
    });

    await this.recoverPendingOutbox().catch((err) => {
      logJson("warn", "bootstrap_outbox_recovery_failed", { error: errorMessage(err) });
    });

    if (this.config.ENABLE_BACKGROUND_LOOPS) {
      this.volTimer = setInterval(() => {
        void this.pollVolatilityAndSwitchFee().catch((err) => {
          logJson("warn", "vol_poll_failed", { error: errorMessage(err) });
        });
      }, this.config.VOL_POLL_INTERVAL_MS);
      this.volTimer.unref();

      this.pruneTimer = setInterval(() => {
        void this.runMaintenanceTick().catch((err) => {
          logJson("warn", "maintenance_tick_failed", { error: errorMessage(err) });
        });
      }, this.config.PRUNE_POLL_INTERVAL_MS);
      this.pruneTimer.unref();
    }
  }

  /**
   * Reconciles slot reservations and historical P&L from immutable Hedera HCS topic logs
   * and live Sepolia ENSv2 subregistry state so ephemeral container disk resets (/tmp SQLite)
   * can NEVER re-issue an already-signed (windowId, slotId) pair and trigger equivocation slashing.
   * Fails closed (keeps `this.reconciled = false`) if a configured chain source is unreachable.
   */
  public async reconcileStateFromChains(): Promise<{
    ok: boolean;
    hcsHydrated: number;
    ensHydrated: number;
  }> {
    const now = this.nowSec();
    const currentWindowId = this.getCurrentWindowId(now);
    const windowStartSec = currentWindowId * WINDOW_DURATION_SEC;
    const topicId = this.getHcsTopicId();

    let hcsHydrated = 0;
    let ensHydrated = 0;

    if (topicId && this.hedera.fetchRecentHcsEvents) {
      const events = await this.hedera.fetchRecentHcsEvents(topicId, 100);
      const prunedKeys = new Map<string, string | null>();
      for (const ev of events) {
        if (ev.type === "PASS_PRUNED" && ev.windowId !== undefined && ev.slotId !== undefined) {
          prunedKeys.set(`${ev.windowId}:${ev.slotId}`, ev.ensPruneTx ?? null);
        }
        // Replay estimated HCS publish cost into pnl_ledger idempotently
        this.db.recordPnlEntry("OUT_HCS", 100_000, `hcs:seq:${ev.sequenceNumber}`, ev.ts ?? now);
      }

      for (const ev of events) {
        if (
          ev.type === "PASS_ISSUED" &&
          typeof ev.windowId === "number" &&
          typeof ev.slotId === "number" &&
          ev.slotId >= 1 &&
          ev.slotId <= MAX_SLOTS &&
          typeof ev.holder === "string" &&
          isAddress(ev.holder) &&
          typeof ev.hederaTxId === "string" &&
          ev.hederaTxId.length > 0
        ) {
          const key = `${ev.windowId}:${ev.slotId}`;
          const pruneTx = prunedKeys.get(key) ?? null;
          const isPruned = prunedKeys.has(key) || ev.windowId < currentWindowId;
          const estExpiry =
            ev.windowId === currentWindowId ? (currentWindowId + 1) * WINDOW_DURATION_SEC : (ev.ts ?? now);
          const inserted = this.db.hydrateReconciledOrder({
            hederaTxHash: ev.hederaTxId,
            windowId: ev.windowId,
            slotId: ev.slotId,
            holder: ev.holder,
            priceHbarTiny: typeof ev.priceHbarTiny === "number" ? ev.priceHbarTiny : 0,
            state: isPruned ? "PRUNED" : "ISSUED",
            ensMintTx: ev.ensMintTx ?? null,
            ensPruneTx: pruneTx,
            hcsSeqNum: ev.sequenceNumber,
            sepoliaExpiry: estExpiry,
            recordRevenue: true,
            tsUnix: ev.ts ?? now,
          });
          if (inserted) hcsHydrated += 1;
        }
      }
    }

    if (this.sepolia.readActiveEnsSlots) {
      const slots = await this.sepolia.readActiveEnsSlots();
      for (const slot of slots) {
        const isActive = slot.owner !== null && slot.expiry > now;
        const usedInCurrentWindow = slot.expiry >= windowStartSec;
        if (!isActive && !usedInCurrentWindow) continue;
        // Reserve deterministic placeholder holder for already-pruned current-window tombstones
        // so UNIQUE(window_id, holder) never blocks legitimate wallets while slotId stays locked.
        const tombstoneHolder = getAddress(
          `0x${slot.slotId.toString(16).padStart(40, "0")}`,
        );
        const inserted = this.db.hydrateReconciledOrder({
          hederaTxHash: `reconciled:ens:${currentWindowId}:${slot.slotId}`,
          windowId: currentWindowId,
          slotId: slot.slotId,
          holder: isActive && slot.owner ? slot.owner : tombstoneHolder,
          priceHbarTiny: 0,
          state: isActive ? "ISSUED" : "PRUNED",
          sepoliaExpiry: slot.expiry,
          recordRevenue: false,
          tsUnix: now,
        });
        if (inserted) ensHydrated += 1;
      }
    }

    this.reconciled = true;
    logJson("info", "reconcile_complete", {
      currentWindowId,
      hcsHydrated,
      ensHydrated,
    });
    return { ok: true, hcsHydrated, ensHydrated };
  }

  public isReconciled(): boolean {
    return this.reconciled;
  }

  private trackTransition<T>(promise: Promise<T>): Promise<T> {
    this.inFlightTransitions.add(promise);
    promise.finally(() => this.inFlightTransitions.delete(promise));
    return promise;
  }

  public async getQuote(): Promise<
    HttpResult<QuoteResponse | { error: string; retryAfterSec: number; circuit: CircuitSnapshot }>
  > {
    if (this.draining || !this.reconciled || this.circuitBreaker.shouldRejectRequest()) {
      const circuit = this.circuitBreaker.snapshot();
      const retryAfter = Math.max(15, circuit.retryAfterSec || 15);
      return {
        status: 503,
        headers: { "Retry-After": String(retryAfter) },
        body: {
          error: this.draining
            ? "Agent is draining for shutdown"
            : !this.reconciled
              ? "Agent booting: reconciling on-chain slot state (fail-closed anti-equivocation guard)"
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
    const volSnap = this.volatility.snapshot(now);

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
        priceStale: volSnap.stale,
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

    // Single-flight deduplication: concurrent duplicate PUTs for the same clientNonce coalesce safely
    const active = this.inFlightPutByNonce.get(clientNonce);
    if (active) {
      return active;
    }

    const work = this.executePutPass({ ...params, clientNonce });
    this.inFlightPutByNonce.set(clientNonce, work);
    try {
      return await work;
    } finally {
      this.inFlightPutByNonce.delete(clientNonce);
    }
  }

  private async executePutPass(params: {
    clientNonce: string;
    holderRaw?: string;
    paymentSignatureHeader?: string;
    resourceUrl: string;
  }): Promise<HttpResult> {
    const { clientNonce } = params;
    const providedHolder = params.holderRaw && isAddress(params.holderRaw) ? getAddress(params.holderRaw) : null;

    // 1. Idempotent lookup by clientNonce BEFORE external calls or payment challenges
    const existingByNonce = this.db.getOrderByClientNonce(clientNonce);
    if (existingByNonce) {
      // Strict idempotency payload binding: same clientNonce with different holder -> 422 Conflict
      if (providedHolder && providedHolder !== getAddress(existingByNonce.holder)) {
        return {
          status: 422,
          body: {
            error: "IDEMPOTENCY_CONFLICT: clientNonce is already bound to a different holder address",
            clientNonce,
          },
        };
      }
      if (existingByNonce.state === "ISSUED" || existingByNonce.state === "PRUNED") {
        if (!existingByNonce.ticket_json || !existingByNonce.ens_mint_tx) {
          return {
            status: 409,
            body: {
              error:
                "RECONCILED_TICKET_UNAVAILABLE: order already settled and locked from on-chain state; refusing to re-sign to prevent equivocation",
              hederaTxId: existingByNonce.hedera_tx_hash,
              windowId: existingByNonce.window_id,
              slotId: existingByNonce.slot_id,
              state: existingByNonce.state,
            },
          };
        }
        return this.formatIssuedResponse(existingByNonce, true);
      }
      if (existingByNonce.state === "PAID" || existingByNonce.state === "ENS_MINTED") {
        return this.completeOrderOutboxLocked(existingByNonce, true);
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
          if (providedHolder && providedHolder !== getAddress(existingByTx.holder)) {
            return {
              status: 422,
              body: {
                error: "IDEMPOTENCY_CONFLICT: hedera_tx_hash is already bound to a different holder address",
                hederaTxId: candidateTxId,
              },
            };
          }
          if (existingByTx.state === "ISSUED" || existingByTx.state === "PRUNED") {
            if (!existingByTx.ticket_json || !existingByTx.ens_mint_tx) {
              return {
                status: 409,
                body: {
                  error:
                    "RECONCILED_TICKET_UNAVAILABLE: payment already settled and locked from on-chain state; refusing to re-sign to prevent equivocation",
                  hederaTxId: existingByTx.hedera_tx_hash,
                  windowId: existingByTx.window_id,
                  slotId: existingByTx.slot_id,
                  state: existingByTx.state,
                },
              };
            }
            return this.formatIssuedResponse(existingByTx, true);
          }
          if (existingByTx.state === "PAID" || existingByTx.state === "ENS_MINTED") {
            return this.completeOrderOutboxLocked(existingByTx, true);
          }
        }
      }
    }

    // 3. CRITICAL SPEC §5 RULE: Check Boot Reconciliation + Circuit Breaker (503) STRICTLY BEFORE HTTP 402!
    if (this.draining || !this.reconciled || this.circuitBreaker.shouldRejectRequest()) {
      const circuit = this.circuitBreaker.snapshot();
      const retryAfter = Math.max(15, circuit.retryAfterSec || 15);
      return {
        status: 503,
        headers: { "Retry-After": String(retryAfter) },
        body: {
          error: this.draining
            ? "Agent shutting down; payment not requested"
            : !this.reconciled
              ? "Agent reconciling on-chain slot state; refusing before HTTP 402 to prevent equivocation"
              : `Sepolia/ENSv2 degraded (circuit ${circuit.state}); refusing before HTTP 402`,
          retryAfterSec: retryAfter,
          circuit,
        },
      };
    }

    // 4. Validate holder EVM address
    if (!providedHolder) {
      return {
        status: 400,
        body: {
          error: "Missing or invalid `holder` Sepolia EVM address (pass in JSON body `{ holder }` or `?holder=0x...`)",
        },
      };
    }
    const holder = providedHolder;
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
    const liveQuote = this.volatility.quoteSlot(nextSlotId, hbarUsdRate);
    const lockedQuote = this.getValidQuoteLock(clientNonce, holder, now);

    // Honor client's 90s locked 402 invoice if slot/window still aligns; allow 1% Mirror FX jitter
    const effectivePriceTiny =
      lockedQuote && lockedQuote.windowId === windowId && lockedQuote.slotId === nextSlotId
        ? Math.min(liveQuote.priceHbarTiny, lockedQuote.priceHbarTiny)
        : liveQuote.priceHbarTiny;
    const minAcceptableTiny = Math.max(1, Math.floor((effectivePriceTiny * 99) / 100));

    const challenge = this.hedera.buildPaymentRequired({
      amountTinybar: effectivePriceTiny,
      resourceUrl: params.resourceUrl,
      description: `FeePass Ultra VIP Slot ${slotLabelForId(nextSlotId)}.feepass.eth (Window ${windowId}, ${liveQuote.regime})`,
    });

    // 6. Without PAYMENT-SIGNATURE header -> lock quote for 90s and return HTTP 402 Payment Required!
    if (!params.paymentSignatureHeader) {
      this.setQuoteLock(clientNonce, {
        holder,
        windowId,
        slotId: nextSlotId,
        priceHbarTiny: effectivePriceTiny,
        priceUsd: liveQuote.priceUsd,
        ttlSec: liveQuote.ttlSec,
        regime: liveQuote.regime,
        expiresAtSec: now + QUOTE_LOCK_TTL_SEC,
      });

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
          amountTinybar: effectivePriceTiny,
          priceUsd: liveQuote.priceUsd,
          payTo: this.hedera.payToAccountId,
          feePayer: this.hedera.payToAccountId,
          windowId,
          slotId: nextSlotId,
          slotLabel: slotLabelForId(nextSlotId),
          regime: liveQuote.regime,
          ttlSec: liveQuote.ttlSec,
          paymentRequired: challenge.paymentRequired,
        },
      };
    }

    // 7. Verify & settle Hedera x402 payment (with safe HALF_OPEN probe lease cleanup!)
    const holdsProbeLease = this.circuitBreaker.beginProbeIfHalfOpen();
    let settlement;
    try {
      settlement = await this.hedera.verifyAndSettlePayment({
        paymentHeader: params.paymentSignatureHeader,
        expectedRequirements: challenge.requirements,
        minAmountTinybar: minAcceptableTiny,
      });
    } catch (err) {
      this.circuitBreaker.recordFailure(`x402_unhandled: ${errorMessage(err)}`);
      return {
        status: 503,
        headers: { "Retry-After": "15" },
        body: { error: "Hedera settlement temporarily unavailable", detail: errorMessage(err) },
      };
    }

    if (!settlement.ok || !settlement.transactionId) {
      if (settlement.infraError) {
        this.circuitBreaker.recordFailure(settlement.reason ?? "hedera_infra_error");
        return {
          status: 503,
          headers: { "Retry-After": "15" },
          body: {
            error: "Hedera facilitator/mirror node temporarily unavailable",
            reason: settlement.reason ?? "infra_unavailable",
          },
        };
      }
      // Client payment rejected (4xx): release HALF_OPEN lease without falsely tripping OPEN!
      if (holdsProbeLease) {
        this.circuitBreaker.cancelProbeIfHalfOpen();
      }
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

    this.quoteLocks.delete(clientNonce);

    // 8. Commit PAID row atomically in SQLite WAL (enforces UNIQUE constraints)
    const sepoliaExpiry = now + liveQuote.ttlSec;
    let committed: { order: PassOrderRow; created: boolean };
    try {
      committed = this.db.commitPaidOrder({
        hederaTxHash: settlement.transactionId,
        clientNonce,
        windowId,
        preferredSlotId: nextSlotId,
        holder,
        priceHbarTiny: effectivePriceTiny,
        sepoliaExpiry,
        createdMonoNs: process.hrtime.bigint().toString(),
        tsUnix: now,
      });
      logJson("info", "pass_paid_committed", {
        clientNonce,
        hederaTxId: settlement.transactionId,
        windowId,
        slotId: committed.order.slot_id,
        holder,
        priceHbarTiny: effectivePriceTiny,
      });
    } catch (err) {
      if (holdsProbeLease) {
        this.circuitBreaker.cancelProbeIfHalfOpen();
      }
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
    return this.completeOrderOutboxLocked(
      committed.order,
      !committed.created,
      settlement.paymentResponseHeader,
    );
  }

  private completeOrderOutboxLocked(
    order: PassOrderRow,
    isReplay: boolean,
    paymentResponseHeader?: string,
  ): Promise<HttpResult> {
    const existingOp = this.inFlightOutboxByTx.get(order.hedera_tx_hash);
    if (existingOp) {
      return existingOp;
    }

    const op = this.trackTransition(this.completeOrderOutbox(order, isReplay, paymentResponseHeader));
    this.inFlightOutboxByTx.set(order.hedera_tx_hash, op);
    op.finally(() => this.inFlightOutboxByTx.delete(order.hedera_tx_hash));
    return op;
  }

  private async completeOrderOutbox(
    initialOrder: PassOrderRow,
    isReplay: boolean,
    paymentResponseHeader?: string,
  ): Promise<HttpResult> {
    let order = this.db.getOrderByHederaTx(initialOrder.hedera_tx_hash) ?? initialOrder;

    // Step A: PAID -> ENS_MINTED (guard against expired rows before burning Sepolia gas!)
    if (order.state === "PAID") {
      if (this.nowSec() >= order.sepolia_expiry - MIN_MINT_REMAINING_TTL_SEC) {
        order = this.db.markFailedRefundable(order.hedera_tx_hash);
        logJson("warn", "pass_expired_before_mint", {
          hederaTxId: order.hedera_tx_hash,
          sepoliaExpiry: order.sepolia_expiry,
        });
        return {
          status: 503,
          headers: { "Retry-After": "15" },
          body: {
            error: "Order expired before Sepolia ENSv2 mint completed; marked FAILED_REFUNDABLE",
            hederaTxId: order.hedera_tx_hash,
            state: order.state,
          },
        };
      }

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
              return !msg.includes("InvalidExpiry") && !msg.includes("UnauthorizedOperator");
            },
          },
        );
        order = this.db.markEnsMinted(order.hedera_tx_hash, ensTx);
        this.circuitBreaker.recordSuccess();
        logJson("info", "pass_ens_minted", {
          hederaTxId: order.hedera_tx_hash,
          slotLabel: order.slot_label,
          ensTx,
        });
      } catch (err) {
        const msg = errorMessage(err);
        this.circuitBreaker.recordFailure(msg);
        if (this.nowSec() >= order.sepolia_expiry - MIN_MINT_REMAINING_TTL_SEC) {
          order = this.db.markFailedRefundable(order.hedera_tx_hash);
        }
        logJson("error", "pass_ens_mint_failed", {
          hederaTxId: order.hedera_tx_hash,
          slotLabel: order.slot_label,
          state: order.state,
          error: msg,
        });
        return {
          status: 503,
          headers: { "Retry-After": "15" },
          body: {
            error:
              "Payment settled on Hedera, but Sepolia ENSv2 mint failed; order persisted in WAL for automatic recovery",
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
      const issuedAt = Math.max(1, Math.min(this.nowSec(), order.sepolia_expiry - 1));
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
      logJson("info", "pass_issued", {
        hederaTxId: order.hedera_tx_hash,
        slotLabel: order.slot_label,
        digest: signed.digest,
        hcsSeqNum,
      });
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
      const res = await this.completeOrderOutboxLocked(row, true);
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
        logJson("info", "pass_ens_pruned", { slotLabel: row.slot_label, ensPruneTx: txHash });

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
    if (!this.reconciled) {
      await this.reconcileStateFromChains().catch((err) => {
        logJson("warn", "maintenance_reconcile_retry_failed", { error: errorMessage(err) });
      });
    }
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
        logJson("info", "regime_fee_switched", {
          regime: snapshot.regime,
          publicFeeBps: snapshot.publicFeeBps,
          sepoliaTx: txHash,
        });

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
    const vol = this.volatility.snapshot(now);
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
        priceStale: vol.stale,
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
    demoToken?: string;
  }): Promise<HttpResult<SimulateCheatProofResult | { error: string }>> {
    // Trust-boundary check: if DEMO_CHEAT_TOKEN is configured and ALLOW_LIVE_BOND_SLASH_DEMO is armed,
    // require constant-time token verification before issuing live PASS_SIGNER equivocation proofs.
    const liveArmed = this.config.ALLOW_LIVE_BOND_SLASH_DEMO;
    if (liveArmed && this.config.DEMO_CHEAT_TOKEN) {
      if (!constantTimeTokenMatch(this.config.DEMO_CHEAT_TOKEN, params?.demoToken)) {
        return {
          status: 401,
          body: { error: "Unauthorized: valid X-Demo-Token required when live bond slash demo is armed" },
        };
      }
    }

    const holderA = params?.holderA && isAddress(params.holderA) ? getAddress(params.holderA) : undefined;
    const holderB = params?.holderB && isAddress(params.holderB) ? getAddress(params.holderB) : undefined;
    const signingKey = liveArmed
      ? this.config.PASS_SIGNER_KEY
      : (this.config.DEMO_CHEAT_SIGNER_KEY ?? SAFE_SHOWCASE_SIGNER_KEY);

    const proof = await buildSimulateCheatProof({
      signerKey: signingKey,
      liveSlashArmed: liveArmed,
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
      this.reconciled &&
      sqliteAlive &&
      circuit.state === "CLOSED" &&
      sepoliaHealth.ok &&
      hederaHealth.ok;

    return {
      status: ready ? 200 : 503,
      headers: ready ? undefined : { "Retry-After": String(Math.max(15, circuit.retryAfterSec || 15)) },
      body: {
        ready,
        reconciled: this.reconciled,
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
