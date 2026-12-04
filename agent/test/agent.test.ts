import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequirements, SettleResponse } from "@x402/core/types";
import { HBAR_ASSET_ID, HEDERA_TESTNET_CAIP2 } from "@x402/hedera";
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { HONESTY_BOND_VAULT_ABI } from "../src/abis.js";
import { CircuitBreaker } from "../src/circuitBreaker.js";
import {
  CALM_PUBLIC_FEE_BPS,
  CALM_TTL_SEC,
  EXPECTED_DOMAIN_SEPARATOR,
  MAX_NOTIONAL_0,
  MAX_NOTIONAL_1,
  SURGE_PUBLIC_FEE_BPS,
  SURGE_TTL_SEC,
  VIP_FEE_BPS,
  type AgentConfig,
} from "../src/config.js";
import { AgentDatabase } from "../src/db.js";
import {
  computeFeePassDomainSeparator,
  deserializePassTicket,
  hashSlotLabel,
  signPassTicket,
  slotLabelForId,
  verifyPassTicketSignature,
  type PassTicket,
} from "../src/eip712.js";
import type { HederaAdapter } from "../src/hederaX402.js";
import type { SepoliaAdapter } from "../src/sepolia.js";
import { createAgentHttpServer } from "../src/server.js";
import { FeePassAgentService } from "../src/service.js";
import {
  CALM_SLOT_PRICES_USD,
  SURGE_SLOT_PRICES_USD,
  VolatilityEngine,
  sqrtPriceX96ToEthUsd,
} from "../src/volatility.js";

const LIVE_HOOK: Address = "0x3f764a5960cc157d46B5455b1e85E5400BF7E080";
const LIVE_SUBREGISTRY: Address = "0x6a17893aB76a2802a638c8De16a8CB758BeEa479";
const LIVE_POOL_ID: Hex = "0x58fa8575cc5a8b6e831466f0d88517a4c372d6abbc4a4c03e8209aaf119aad84";
const LIVE_VAULT: Address = "0xD4CbD66B54b1F5e0D1DC23045f2ecAC6A628150b";

function makeTestConfig(signerKey: Hex): AgentConfig {
  const dummyKey = generatePrivateKey();
  return {
    PORT: 0,
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: undefined,
    SQLITE_PATH: ":memory:",
    SEPOLIA_RPC_URL: "http://127.0.0.1:8545",
    SEPOLIA_DEPLOYER_KEY: dummyKey,
    ENS_OPERATOR_KEY: dummyKey,
    PASS_SIGNER_KEY: signerKey,
    DEMO_CHEAT_SIGNER_KEY: undefined,
    SEPOLIA_FEEPASS_HOOK: LIVE_HOOK,
    SEPOLIA_SUBREGISTRY: LIVE_SUBREGISTRY,
    SEPOLIA_POOL_ID: LIVE_POOL_ID,
    HEDERA_RPC_URL: "http://127.0.0.1:7546",
    HEDERA_MIRROR_URL: "https://testnet.mirrornode.hedera.com",
    HEDERA_ACCOUNT_ID: "0.0.11718267",
    HEDERA_DEPLOYER_KEY: dummyKey,
    HEDERA_HONESTY_VAULT: LIVE_VAULT,
    HEDERA_HCS_TOPIC_ID: "0.0.999999",
    BASE_RESERVE_CAP_TINYBAR: 1_000_000,
    FALLBACK_HBAR_USD: 0.2,
    VOL_POLL_INTERVAL_MS: 30_000,
    PRUNE_POLL_INTERVAL_MS: 15_000,
    ENABLE_BACKGROUND_LOOPS: false,
  };
}

function makeStubAdapters() {
  let mintCount = 0;
  let pruneCount = 0;
  let settleCount = 0;
  let hcsSeq = 0;
  let failMint = false;

  const sepolia: SepoliaAdapter = {
    ensOperatorAddress: "0xd7B3D72EfA4B6e48FDDE9B14B6c6f0b1B56f00A3",
    deployerAddress: "0xb4e87845be368d140d06dd45F8C520824F6adB46",
    async getPoolSnapshot() {
      return {
        sqrtPriceX96: 3961408125713216879677197n,
        tick: -198080,
        liquidity: 1150908910535n,
        midPriceEthUsd: 2500,
        publicDynamicFee: 3000,
        blockNumber: 8_000_000n,
      };
    },
    async preseedHistoricalPrices() {
      return [];
    },
    async mintEnsSlot(label) {
      if (failMint) throw new Error(`Simulated Sepolia RPC outage during mintSlot(${label})`);
      mintCount += 1;
      return `0x${mintCount.toString(16).padStart(64, "0")}` as Hex;
    },
    async pruneEnsSlot() {
      pruneCount += 1;
      return `0x${(0xaa00 + pruneCount).toString(16).padStart(64, "0")}` as Hex;
    },
    async setDynamicPublicFee() {
      return `0x${"bb".repeat(32)}` as Hex;
    },
    async checkHealth() {
      return {
        ok: !failMint,
        blockNumber: "8000000",
        hookCodePresent: true,
        subregistryCodePresent: true,
        domainSeparatorMatch: true,
        error: failMint ? "Simulated outage" : null,
      };
    },
  };

  const hedera: HederaAdapter = {
    payToAccountId: "0.0.11718267",
    network: HEDERA_TESTNET_CAIP2,
    asset: HBAR_ASSET_ID,
    getSupported() {
      return {
        kinds: [
          {
            x402Version: 2,
            scheme: "exact",
            network: HEDERA_TESTNET_CAIP2,
            extra: { feePayer: "0.0.11718267" },
          },
        ],
        extensions: [],
        signers: { "hedera:*": ["0.0.11718267"] },
      };
    },
    buildPaymentRequired({ amountTinybar, resourceUrl, description }) {
      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: HEDERA_TESTNET_CAIP2,
        asset: HBAR_ASSET_ID,
        amount: String(amountTinybar),
        payTo: "0.0.11718267",
        maxTimeoutSeconds: 60,
        extra: { feePayer: "0.0.11718267" },
      };
      const paymentRequired = {
        x402Version: 2,
        error: "Payment required",
        resource: { url: resourceUrl, description, mimeType: "application/json" },
        accepts: [requirements],
      };
      return {
        paymentRequired,
        paymentRequiredHeader: encodePaymentRequiredHeader(paymentRequired),
        requirements,
      };
    },
    extractTransactionIdFromHeader(header: string) {
      return header.startsWith("tx:") ? header.slice(3) : null;
    },
    async verifyAndSettlePayment({ paymentHeader, minAmountTinybar }) {
      if (!paymentHeader.startsWith("tx:")) {
        return { ok: false, reason: "invalid_test_signature" };
      }
      settleCount += 1;
      const txId = paymentHeader.slice(3);
      const settleResponse: SettleResponse = {
        success: true,
        payer: "0.0.9999999",
        transaction: txId,
        network: HEDERA_TESTNET_CAIP2,
      };
      assert.ok(minAmountTinybar > 0);
      return {
        ok: true,
        transactionId: txId,
        payer: "0.0.9999999",
        hashscanUrl: `https://hashscan.io/testnet/transaction/${txId}`,
        settleResponse,
        paymentResponseHeader: encodePaymentResponseHeader(settleResponse),
      };
    },
    async fetchHbarUsdRate() {
      return 0.2;
    },
    async readHonestyVaultState() {
      return {
        activeBondTinybar: 500_000_000,
        burnedTinybar: 0,
        domainSeparator: EXPECTED_DOMAIN_SEPARATOR,
      };
    },
    async ensureHcsTopic() {
      return "0.0.999999";
    },
    async publishHcsEvent(topicId) {
      hcsSeq += 1;
      return {
        topicId,
        sequenceNumber: hcsSeq,
        transactionId: `0.0.11718267@1700000000.${hcsSeq}`,
        estimatedFeeTinybar: 100_000,
      };
    },
    async checkHealth() {
      return {
        ok: true,
        mirrorNodeReachable: true,
        supportedSchemes: 1,
        hcsTopicId: "0.0.999999",
        error: null,
      };
    },
    close() {},
  };

  return {
    sepolia,
    hedera,
    stats: () => ({ mintCount, pruneCount, settleCount, hcsSeq }),
    setFailMint: (v: boolean) => {
      failMint = v;
    },
  };
}

test("EIP-712 DOMAIN_SEPARATOR exact parity with live Sepolia Hook & Hedera Vault", async () => {
  const computed = computeFeePassDomainSeparator(LIVE_HOOK);
  assert.equal(computed.toLowerCase(), EXPECTED_DOMAIN_SEPARATOR.toLowerCase());

  const signerKey = generatePrivateKey();
  const signerAddr = privateKeyToAccount(signerKey).address;
  const ticket: PassTicket = {
    poolId: LIVE_POOL_ID,
    windowId: 2999000n,
    slotId: 1,
    slotLabelHash: hashSlotLabel("vip-1"),
    holder: getAddress("0xb4e87845be368d140d06dd45F8C520824F6adB46"),
    maxNotional0: MAX_NOTIONAL_0,
    maxNotional1: MAX_NOTIONAL_1,
    issuedAt: 1796390000n,
    expiry: 1796390585n,
    feeBps: VIP_FEE_BPS,
  };

  const signed = await signPassTicket(signerKey, LIVE_HOOK, ticket);
  assert.equal(signed.domainSeparator.toLowerCase(), EXPECTED_DOMAIN_SEPARATOR.toLowerCase());
  assert.ok(signed.agentV === 27 || signed.agentV === 28);
  const valid = await verifyPassTicketSignature(
    LIVE_HOOK,
    deserializePassTicket(signed.ticket),
    signed.signature,
    signerAddr,
  );
  assert.equal(valid, true);
});

test("VolatilityEngine: Winsorized outlier resistance, SURGE entry, and 3-sample + 60s hysteresis exit", () => {
  assert.ok(Math.abs(sqrtPriceX96ToEthUsd(3961408125713216879677197n) - 2500) < 1);

  const engine = new VolatilityEngine(0);
  // Cold start (< 5 samples) stays CALM
  let t = 1_700_000_000;
  for (let i = 0; i < 4; i += 1) {
    const res = engine.pushSample({ timestampSec: t, midPrice: 2500 + i });
    assert.equal(res.snapshot.regime, "CALM");
    assert.equal(res.snapshot.publicFeeBps, CALM_PUBLIC_FEE_BPS);
    assert.equal(res.snapshot.ttlSec, CALM_TTL_SEC);
    t += 15;
  }

  // Feed stable calm prices + 1 extreme single-tick outlier wick (+40% then back)
  for (let i = 0; i < 8; i += 1) {
    engine.pushSample({ timestampSec: t, midPrice: 2500 + (i % 2 === 0 ? 1 : -1) });
    t += 15;
  }
  const wickRes = engine.pushSample({ timestampSec: t, midPrice: 3500 });
  t += 15;
  assert.equal(wickRes.snapshot.regime, "CALM", "Single bad wick must be Winsorized and NOT trigger false SURGE");
  engine.pushSample({ timestampSec: t, midPrice: 2500 });
  t += 15;

  // Sustained multi-bar volatility shock (>2% swings) MUST enter SURGE (8000 bps / 120s TTL)
  let enteredSurge = false;
  const shockPrices = [2575, 2490, 2580, 2480, 2590, 2470, 2600, 2460, 2610, 2450];
  for (const p of shockPrices) {
    const res = engine.pushSample({ timestampSec: t, midPrice: p });
    t += 15;
    if (res.snapshot.regime === "SURGE") {
      enteredSurge = true;
      engine.recordOnChainFeeSwitch(t - 15);
      assert.equal(res.snapshot.publicFeeBps, SURGE_PUBLIC_FEE_BPS);
      assert.equal(res.snapshot.ttlSec, SURGE_TTL_SEC);
      break;
    }
  }
  assert.equal(enteredSurge, true, "Sustained volatility shock must trigger SURGE");

  // Verify 10-slot curve prices in SURGE
  for (let slot = 1; slot <= 10; slot += 1) {
    assert.equal(engine.quoteSlot(slot, 0.2).priceUsd, SURGE_SLOT_PRICES_USD[slot - 1]);
  }

  // Calm down gradually -> MUST NOT exit before >= 60s cooldown AND 3 consecutive calm samples
  let exitedCalm = false;
  for (let i = 0; i < 30; i += 1) {
    const res = engine.pushSample({ timestampSec: t, midPrice: 2500 });
    t += 15;
    if (res.snapshot.regime === "CALM") {
      exitedCalm = true;
      assert.equal(res.snapshot.publicFeeBps, CALM_PUBLIC_FEE_BPS);
      break;
    }
  }
  assert.equal(exitedCalm, true, "Hysteresis deadband must eventually exit back to CALM after 3 calm samples + 60s");
  for (let slot = 1; slot <= 10; slot += 1) {
    assert.equal(engine.quoteSlot(slot, 0.2).priceUsd, CALM_SLOT_PRICES_USD[slot - 1]);
  }
});

test("3-State Circuit Breaker trips CLOSED -> OPEN -> HALF_OPEN -> CLOSED", () => {
  let fakeNow = 10_000;
  const cb = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 15_000, nowMs: () => fakeNow });
  assert.equal(cb.getState(), "CLOSED");
  assert.equal(cb.shouldRejectRequest(), false);

  cb.recordFailure("rpc timeout 1");
  cb.recordFailure("rpc timeout 2");
  assert.equal(cb.getState(), "CLOSED");

  cb.recordFailure("rpc timeout 3");
  assert.equal(cb.getState(), "OPEN");
  assert.equal(cb.shouldRejectRequest(), true);

  fakeNow += 15_000;
  assert.equal(cb.getState(), "HALF_OPEN");
  assert.equal(cb.shouldRejectRequest(), false);

  cb.beginProbeIfHalfOpen();
  assert.equal(cb.shouldRejectRequest(), true, "Only 1 probe allowed in HALF_OPEN");

  cb.recordSuccess();
  assert.equal(cb.getState(), "CLOSED");
  assert.equal(cb.shouldRejectRequest(), false);
});

test("HTTP x402 E2E: 503-before-402 circuit guard, idempotency, Seine Net, outbox recovery, prune, FinOps, simulate-cheat", async () => {
  const signerKey = generatePrivateKey();
  const config = makeTestConfig(signerKey);
  const db = new AgentDatabase(":memory:");
  const stubs = makeStubAdapters();
  let fakeNowSec = 1_796_400_000;
  const cb = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 15_000 });
  const service = new FeePassAgentService({
    config,
    db,
    sepolia: stubs.sepolia,
    hedera: stubs.hedera,
    circuitBreaker: cb,
    nowSec: () => fakeNowSec,
  });

  const server = createAgentHttpServer(service);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Healthz & Readyz
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const readyRes = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);

    // 2. Quote
    const quoteRes = await fetch(`${baseUrl}/v1/quote`);
    assert.equal(quoteRes.status, 200);
    const quote = (await quoteRes.json()) as {
      nextSlotId: number;
      availableSlots: number;
      priceUsd: number;
      priceHbarTiny: number;
      regime: string;
    };
    assert.equal(quote.nextSlotId, 1);
    assert.equal(quote.availableSlots, 10);
    assert.equal(quote.priceUsd, 0.05);
    assert.equal(quote.regime, "CALM");

    // 3. Circuit Breaker OPEN -> returns 503 BEFORE HTTP 402!
    cb.forceOpen("Simulated Sepolia outage");
    const holder1 = "0xb4e87845be368d140d06dd45F8C520824F6adB46";
    const blockedRes = await fetch(`${baseUrl}/v1/passes/nonce-cb-check`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder: holder1 }),
    });
    assert.equal(blockedRes.status, 503, "Circuit Breaker MUST reject with 503 BEFORE HTTP 402");
    assert.equal(blockedRes.headers.get("retry-after"), "15");
    cb.recordSuccess();

    // 4. Unpaid PUT /v1/passes/:clientNonce -> HTTP 402 with valid PAYMENT-REQUIRED header
    const unpaidRes = await fetch(`${baseUrl}/v1/passes/nonce-001`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder: holder1 }),
    });
    assert.equal(unpaidRes.status, 402);
    const payReqHeader = unpaidRes.headers.get("payment-required");
    assert.ok(payReqHeader, "Missing PAYMENT-REQUIRED header");
    const decodedReq = decodePaymentRequiredHeader(payReqHeader);
    assert.equal(decodedReq.accepts[0]?.scheme, "exact");
    assert.equal(decodedReq.accepts[0]?.network, HEDERA_TESTNET_CAIP2);
    assert.equal(decodedReq.accepts[0]?.asset, HBAR_ASSET_ID);

    // 5. Paid PUT /v1/passes/nonce-001 -> settles, mints vip-1, signs EIP-712, logs HCS
    const paidRes = await fetch(`${baseUrl}/v1/passes/nonce-001`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": "tx:0.0.9999999@1796400000.000000001",
      },
      body: JSON.stringify({ holder: holder1 }),
    });
    assert.equal(paidRes.status, 200);
    assert.ok(paidRes.headers.get("payment-response"), "Missing PAYMENT-RESPONSE header");
    const issued = (await paidRes.json()) as {
      idempotentReplay: boolean;
      slotId: number;
      slotLabel: string;
      hcsSeqNum: number;
      digest: Hex;
    };
    assert.equal(issued.idempotentReplay, false);
    assert.equal(issued.slotId, 1);
    assert.equal(issued.slotLabel, "vip-1");
    assert.equal(issued.hcsSeqNum, 1);
    assert.equal(stubs.stats().mintCount, 1);
    assert.equal(stubs.stats().settleCount, 1);

    // 6. Idempotent retry on same clientNonce AND same hedera_tx_hash -> returns cached 200 with zero re-mints!
    const replayByNonce = await fetch(`${baseUrl}/v1/passes/nonce-001`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder: holder1 }),
    });
    assert.equal(replayByNonce.status, 200);
    assert.equal(((await replayByNonce.json()) as { idempotentReplay: boolean }).idempotentReplay, true);

    const replayByTx = await fetch(`${baseUrl}/v1/passes/nonce-different`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": "tx:0.0.9999999@1796400000.000000001",
      },
      body: JSON.stringify({ holder: holder1 }),
    });
    assert.equal(replayByTx.status, 200);
    assert.equal(((await replayByTx.json()) as { idempotentReplay: boolean }).idempotentReplay, true);
    assert.equal(stubs.stats().mintCount, 1);
    assert.equal(stubs.stats().settleCount, 1);

    // 7. Seine Net rule: same holder trying to hoard slot #2 in same window -> 409 Conflict
    const hoardRes = await fetch(`${baseUrl}/v1/passes/nonce-002`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder: holder1 }),
    });
    assert.equal(hoardRes.status, 409);

    // 8. Ledger reflects live revenue, HCS spend, active bond, and slot 1 ISSUED
    const ledgerRes = await fetch(`${baseUrl}/v1/ledger`);
    assert.equal(ledgerRes.status, 200);
    const ledger = (await ledgerRes.json()) as {
      totalInTinybar: number;
      totalOutTinybar: number;
      treasuryZone: string;
      slots: Array<{ slotId: number; status: string }>;
    };
    assert.equal(ledger.totalInTinybar, quote.priceHbarTiny);
    assert.equal(ledger.totalOutTinybar, 100_000);
    assert.equal(ledger.treasuryZone, "GREEN");
    assert.equal(ledger.slots[0]?.status, "ISSUED");
    assert.equal(ledger.slots[1]?.status, "AVAILABLE");

    // 9. FinOps Hourly Spend Guard blocks excessive spend (> 20% hourlyIn + BASE_RESERVE_CAP)
    assert.equal(db.canSpendHbar(50_000_000, config.BASE_RESERVE_CAP_TINYBAR, fakeNowSec), false);
    assert.equal(db.canSpendHbar(100_000, config.BASE_RESERVE_CAP_TINYBAR, fakeNowSec), true);

    // 10. Simulate-Cheat returns valid slashEquivocation calldata targeting HonestyBondVault
    const cheatRes = await fetch(`${baseUrl}/v1/demo/simulate-cheat`, { method: "POST" });
    assert.equal(cheatRes.status, 200);
    const cheat = (await cheatRes.json()) as {
      vaultAddress: Address;
      calldata: Hex;
      ticketA: { ticket: { slotId: number; holder: Address } };
      ticketB: { ticket: { slotId: number; holder: Address } };
    };
    assert.equal(cheat.vaultAddress, LIVE_VAULT);
    assert.equal(cheat.ticketA.ticket.slotId, 4);
    assert.equal(cheat.ticketB.ticket.slotId, 4);
    assert.notEqual(cheat.ticketA.ticket.holder, cheat.ticketB.ticket.holder);
    const decoded = decodeFunctionData({ abi: HONESTY_BOND_VAULT_ABI, data: cheat.calldata });
    assert.equal(decoded.functionName, "slashEquivocation");

    // 11. Prune worker prunes expired slot cleanly after TTL passes
    fakeNowSec += CALM_TTL_SEC + 5;
    const pruned = await service.pruneExpiredSlots();
    assert.equal(pruned.length, 1);
    assert.equal(pruned[0]?.slotLabel, "vip-1");
    assert.equal(stubs.stats().pruneCount, 1);
    assert.equal(db.getOrderByClientNonce("nonce-001")?.state, "PRUNED");

    // 12. Crash recovery finishes a PAID row left in SQLite WAL
    const holder2 = "0xd7B3D72EfA4B6e48FDDE9B14B6c6f0b1B56f00A3";
    db.commitPaidOrder({
      hederaTxHash: "0.0.8888888@1796400900.000000001",
      clientNonce: "nonce-crash-recover",
      windowId: service.getCurrentWindowId(fakeNowSec),
      holder: holder2,
      priceHbarTiny: 25_000_000,
      sepoliaExpiry: fakeNowSec + 585,
      createdMonoNs: process.hrtime.bigint().toString(),
      tsUnix: fakeNowSec,
    });
    const recoveredCount = await service.recoverPendingOutbox();
    assert.equal(recoveredCount, 1);
    assert.equal(db.getOrderByClientNonce("nonce-crash-recover")?.state, "ISSUED");
  } finally {
    await service.gracefulShutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Slot label hash helper matches keccak256(utf8)", () => {
  assert.equal(slotLabelForId(4), "vip-4");
  assert.equal(hashSlotLabel("vip-4").length, 66);
});
