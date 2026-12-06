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
import { classifySettlementExceptionAsInfra, type HederaAdapter } from "../src/hederaX402.js";
import type { SepoliaAdapter } from "../src/sepolia.js";
import { createAgentHttpServer, extractTrustedClientIp } from "../src/server.js";
import { FeePassAgentService } from "../src/service.js";
import { TimeoutError, redactSecrets, sleep } from "../src/utils.js";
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

function makeTestConfig(signerKey: Hex, overrides: Partial<AgentConfig> = {}): AgentConfig {
  const dummyKey = generatePrivateKey();
  return {
    PORT: 0,
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: undefined,
    SQLITE_PATH: ":memory:",
    SEPOLIA_RPC_URL: "http://127.0.0.1:8545",
    SEPOLIA_RPC_FALLBACK_URL: undefined,
    SEPOLIA_DEPLOYER_KEY: dummyKey,
    ENS_OPERATOR_KEY: dummyKey,
    PASS_SIGNER_KEY: signerKey,
    DEMO_CHEAT_SIGNER_KEY: undefined,
    ALLOW_LIVE_BOND_SLASH_DEMO: false,
    DEMO_CHEAT_TOKEN: undefined,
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
    RATE_LIMIT_PASS_PER_MIN: 100,
    RATE_LIMIT_CHEAT_PER_MIN: 5,
    TRUST_PROXY_HOPS: 1,
    ENABLE_BACKGROUND_LOOPS: false,
    ...overrides,
  };
}

function makeStubAdapters() {
  let mintCount = 0;
  let pruneCount = 0;
  let settleCount = 0;
  let hcsSeq = 0;
  let failMint = false;
  let mintDelayMs = 0;
  let simulateHederaInfraOutage = false;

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
      if (mintDelayMs > 0) await sleep(mintDelayMs);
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
      if (simulateHederaInfraOutage) {
        return { ok: false, infraError: true, reason: "unexpected_settle_error" };
      }
      if (!paymentHeader.startsWith("tx:")) {
        return { ok: false, infraError: false, reason: "invalid_test_signature" };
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
        infraError: false,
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
        ok: !simulateHederaInfraOutage,
        mirrorNodeReachable: !simulateHederaInfraOutage,
        supportedSchemes: 1,
        hcsTopicId: "0.0.999999",
        error: simulateHederaInfraOutage ? "Mirror outage" : null,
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
    setMintDelayMs: (ms: number) => {
      mintDelayMs = ms;
    },
    setSimulateHederaInfraOutage: (v: boolean) => {
      simulateHederaInfraOutage = v;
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

test("VolatilityEngine: BigInt precision, monotonic timestamps, outlier resistance, SURGE & hysteresis exit, staleness", () => {
  assert.ok(Math.abs(sqrtPriceX96ToEthUsd(3961408125713216879677197n) - 2500) < 0.01);

  const engine = new VolatilityEngine(0);
  let t = 1_700_000_000;
  for (let i = 0; i < 4; i += 1) {
    const res = engine.pushSample({ timestampSec: t, midPrice: 2500 + i });
    assert.equal(res.snapshot.regime, "CALM");
    assert.equal(res.snapshot.publicFeeBps, CALM_PUBLIC_FEE_BPS);
    assert.equal(res.snapshot.ttlSec, CALM_TTL_SEC);
    t += 15;
  }

  // Duplicate / out-of-order timestamps MUST be ignored without adding samples
  const beforeCount = engine.snapshot(t).sampleCount;
  engine.pushSample({ timestampSec: t - 15, midPrice: 9999 });
  engine.pushSample({ timestampSec: t - 30, midPrice: 1 });
  assert.equal(engine.snapshot(t).sampleCount, beforeCount);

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

  for (let slot = 1; slot <= 10; slot += 1) {
    assert.equal(engine.quoteSlot(slot, 0.2).priceUsd, SURGE_SLOT_PRICES_USD[slot - 1]);
  }

  // Calm down gradually -> exit back to CALM after 3 calm samples + 60s cooldown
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
  assert.equal(exitedCalm, true, "Hysteresis deadband must exit back to CALM after 3 calm samples + 60s");
  for (let slot = 1; slot <= 10; slot += 1) {
    assert.equal(engine.quoteSlot(slot, 0.2).priceUsd, CALM_SLOT_PRICES_USD[slot - 1]);
  }

  // Staleness check (> 300s without fresh sample)
  assert.equal(engine.snapshot(t + 10).stale, false);
  assert.equal(engine.snapshot(t + 400).stale, true);
});

test("3-State Circuit Breaker: transitions + HALF_OPEN cancelProbe & timeout anti-deadlock", () => {
  let fakeNow = 10_000;
  const cb = new CircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 15_000,
    halfOpenProbeTimeoutMs: 30_000,
    nowMs: () => fakeNow,
  });

  cb.recordFailure("rpc timeout 1");
  cb.recordFailure("rpc timeout 2");
  cb.recordFailure("rpc timeout 3");
  assert.equal(cb.getState(), "OPEN");
  assert.equal(cb.shouldRejectRequest(), true);

  fakeNow += 15_000;
  assert.equal(cb.getState(), "HALF_OPEN");
  assert.equal(cb.beginProbeIfHalfOpen(), true);
  assert.equal(cb.shouldRejectRequest(), true, "Only 1 concurrent probe allowed in HALF_OPEN");

  // Client 402 error cancels probe without tripping OPEN or deadlocking HALF_OPEN!
  cb.cancelProbeIfHalfOpen();
  assert.equal(cb.getState(), "HALF_OPEN");
  assert.equal(cb.shouldRejectRequest(), false);

  // Stale probe auto-expires after halfOpenProbeTimeoutMs
  assert.equal(cb.beginProbeIfHalfOpen(), true);
  assert.equal(cb.shouldRejectRequest(), true);
  fakeNow += 30_001;
  assert.equal(cb.shouldRejectRequest(), false);

  cb.recordSuccess();
  assert.equal(cb.getState(), "CLOSED");
});

test("HTTP x402 E2E + Senior Hardening: single-flight dedup, 422 conflict, HALF_OPEN non-deadlock, 503 infra, expired PAID/ENS_MINTED, security headers, prototype pollution, rate limits, slash auth", async () => {
  const signerKey = generatePrivateKey();
  const signerAddr = privateKeyToAccount(signerKey).address;
  const config = makeTestConfig(signerKey, { RATE_LIMIT_CHEAT_PER_MIN: 3 });
  const db = new AgentDatabase(":memory:");
  const stubs = makeStubAdapters();
  let fakeNowSec = 1_796_400_000;
  let fakeCbNowMs = 100_000;
  const cb = new CircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 15_000,
    nowMs: () => fakeCbNowMs,
  });
  const service = new FeePassAgentService({
    config,
    db,
    sepolia: stubs.sepolia,
    hedera: stubs.hedera,
    circuitBreaker: cb,
    nowSec: () => fakeNowSec,
  });

  const server = createAgentHttpServer(service, {
    rateLimitPassPerMin: config.RATE_LIMIT_PASS_PER_MIN,
    rateLimitCheatPerMin: config.RATE_LIMIT_CHEAT_PER_MIN,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Security headers + X-Request-Id propagation on /healthz & /readyz
    const healthRes = await fetch(`${baseUrl}/healthz`, { headers: { "X-Request-Id": "req-test-42" } });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("x-request-id"), "req-test-42");
    assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(healthRes.headers.get("x-frame-options"), "DENY");
    assert.equal((await fetch(`${baseUrl}/readyz`)).status, 200);

    // 2. Prototype pollution body MUST be rejected with 400
    const protoRes = await fetch(`${baseUrl}/v1/passes/nonce-proto`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: '{"__proto__":{"polluted":true},"holder":"0xb4e87845be368d140d06dd45F8C520824F6adB46"}',
    });
    assert.equal(protoRes.status, 400);

    // 3. Circuit Breaker OPEN -> 503 BEFORE HTTP 402
    cb.forceOpen("Simulated outage");
    const holder1 = "0xb4e87845be368d140d06dd45F8C520824F6adB46";
    const blockedRes = await fetch(`${baseUrl}/v1/passes/nonce-cb-check`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder: holder1 }),
    });
    assert.equal(blockedRes.status, 503);
    assert.equal(blockedRes.headers.get("retry-after"), "15");

    // 4. Advance to HALF_OPEN -> bad client PAYMENT-SIGNATURE returns 402 AND does NOT deadlock HALF_OPEN!
    fakeCbNowMs += 15_001;
    assert.equal(cb.getState(), "HALF_OPEN");
    const badSigRes = await fetch(`${baseUrl}/v1/passes/nonce-halfopen-bad`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": "bad-sig" },
      body: JSON.stringify({ holder: holder1 }),
    });
    assert.equal(badSigRes.status, 402);
    assert.equal(cb.shouldRejectRequest(), false, "Bad 402 client signature must NOT deadlock HALF_OPEN");

    // 5. Concurrent single-flight deduplication: 5 simultaneous paid PUTs for same nonce -> ONLY 1 mint & 1 settle!
    stubs.setMintDelayMs(40);
    const raceResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/v1/passes/nonce-001`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "PAYMENT-SIGNATURE": "tx:0.0.9999999@1796400000.000000001",
          },
          body: JSON.stringify({ holder: holder1 }),
        }),
      ),
    );
    stubs.setMintDelayMs(0);
    for (const r of raceResponses) {
      assert.equal(r.status, 200);
    }
    assert.equal(stubs.stats().mintCount, 1, "Single-flight lock must guarantee exactly 1 Sepolia mint");
    assert.equal(stubs.stats().settleCount, 1, "Single-flight lock must guarantee exactly 1 Hedera settle");
    assert.equal(cb.getState(), "CLOSED", "Successful HALF_OPEN mint must close circuit breaker");

    // 6. Idempotency conflict: reusing nonce-001 with DIFFERENT holder -> 422 Unprocessable Entity!
    const holder2 = "0xd7B3D72EfA4B6e48FDDE9B14B6c6f0b1B56f00A3";
    const conflictRes = await fetch(`${baseUrl}/v1/passes/nonce-001`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder: holder2 }),
    });
    assert.equal(conflictRes.status, 422);

    // 7. Hedera infra outage during payment settle -> returns 503 (NOT false 402)!
    stubs.setSimulateHederaInfraOutage(true);
    const infraFailRes = await fetch(`${baseUrl}/v1/passes/nonce-hedera-down`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": "tx:0.0.9999999@1796400000.000000099",
      },
      body: JSON.stringify({ holder: holder2 }),
    });
    assert.equal(infraFailRes.status, 503);
    stubs.setSimulateHederaInfraOutage(false);
    cb.recordSuccess();

    // 8. Unpaid PUT returns 402 with valid base64 PAYMENT-REQUIRED header
    const unpaidRes = await fetch(`${baseUrl}/v1/passes/nonce-002`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder: holder2 }),
    });
    assert.equal(unpaidRes.status, 402);
    const payReqHeader = unpaidRes.headers.get("payment-required");
    assert.ok(payReqHeader);
    const decodedReq = decodePaymentRequiredHeader(payReqHeader);
    assert.equal(decodedReq.accepts[0]?.network, HEDERA_TESTNET_CAIP2);

    // 9. Safe default POST /v1/demo/simulate-cheat uses non-production showcase signer (protects live 5 HBAR bond!)
    const cheatRes1 = await fetch(`${baseUrl}/v1/demo/simulate-cheat`, { method: "POST" });
    assert.equal(cheatRes1.status, 200);
    const cheat = (await cheatRes1.json()) as {
      liveSlashArmed: boolean;
      signerAddress: Address;
      vaultAddress: Address;
      calldata: Hex;
    };
    assert.equal(cheat.liveSlashArmed, false);
    assert.notEqual(cheat.signerAddress, signerAddr, "Default showcase mode must NOT sign with live PASS_SIGNER");
    assert.equal(cheat.vaultAddress, LIVE_VAULT);
    assert.equal(decodeFunctionData({ abi: HONESTY_BOND_VAULT_ABI, data: cheat.calldata }).functionName, "slashEquivocation");

    // 10. Rate limiter trips 429 on 4th /v1/demo/simulate-cheat call within 60s (limit = 3)
    assert.equal((await fetch(`${baseUrl}/v1/demo/simulate-cheat`, { method: "POST" })).status, 200);
    assert.equal((await fetch(`${baseUrl}/v1/demo/simulate-cheat`, { method: "POST" })).status, 200);
    const rlRes = await fetch(`${baseUrl}/v1/demo/simulate-cheat`, { method: "POST" });
    assert.equal(rlRes.status, 429);
    assert.ok(rlRes.headers.get("retry-after"));

    // 11. Expired PAID order must transition directly to FAILED_REFUNDABLE without wasting a Sepolia mint!
    const mintsBefore = stubs.stats().mintCount;
    db.commitPaidOrder({
      hederaTxHash: "0.0.7777777@1796400001.000000001",
      clientNonce: "nonce-expired-paid",
      windowId: service.getCurrentWindowId(fakeNowSec),
      holder: "0x3333333333333333333333333333333333333333",
      priceHbarTiny: 25_000_000,
      sepoliaExpiry: fakeNowSec + 5, // < 15s remaining!
      createdMonoNs: process.hrtime.bigint().toString(),
      tsUnix: fakeNowSec,
    });
    await service.recoverPendingOutbox();
    assert.equal(stubs.stats().mintCount, mintsBefore, "Expired PAID order must NOT waste gas calling mintSlot");
    assert.equal(db.getOrderByClientNonce("nonce-expired-paid")?.state, "FAILED_REFUNDABLE");

    // 12. Expired ENS_MINTED order is caught and pruned cleanly by pruneExpiredSlots()!
    db.commitPaidOrder({
      hederaTxHash: "0.0.7777777@1796400002.000000002",
      clientNonce: "nonce-stuck-ens-minted",
      windowId: service.getCurrentWindowId(fakeNowSec),
      holder: "0x4444444444444444444444444444444444444444",
      priceHbarTiny: 25_000_000,
      sepoliaExpiry: fakeNowSec + 100,
      createdMonoNs: process.hrtime.bigint().toString(),
      tsUnix: fakeNowSec,
    });
    db.markEnsMinted("0.0.7777777@1796400002.000000002", `0x${"cc".repeat(32)}`);
    fakeNowSec += CALM_TTL_SEC + 10;
    const pruned = await service.pruneExpiredSlots();
    assert.equal(pruned.length, 2, "Must prune BOTH expired ISSUED and expired ENS_MINTED slots");
    assert.equal(db.getOrderByClientNonce("nonce-stuck-ens-minted")?.state, "PRUNED");
  } finally {
    await service.gracefulShutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Armed simulate-cheat enforces constant-time X-Demo-Token auth", async () => {
  const signerKey = generatePrivateKey();
  const signerAddr = privateKeyToAccount(signerKey).address;
  const config = makeTestConfig(signerKey, {
    ALLOW_LIVE_BOND_SLASH_DEMO: true,
    DEMO_CHEAT_TOKEN: "judge-secret-token-2026",
  });
  const db = new AgentDatabase(":memory:");
  const stubs = makeStubAdapters();
  const service = new FeePassAgentService({ config, db, sepolia: stubs.sepolia, hedera: stubs.hedera });

  try {
    const denied = await service.simulateCheat({ demoToken: "wrong-token" });
    assert.equal(denied.status, 401);

    const allowed = await service.simulateCheat({ demoToken: "judge-secret-token-2026" });
    assert.equal(allowed.status, 200);
    const body = allowed.body as { liveSlashArmed: boolean; signerAddress: Address };
    assert.equal(body.liveSlashArmed, true);
    assert.equal(body.signerAddress, signerAddr);
  } finally {
    await service.gracefulShutdown();
  }
});

test("redactSecrets strips RPC tokens, query keys, bearer tokens, and private keys", () => {
  const leaked =
    "RPC error at https://eth-sepolia.g.alchemy.com/v2/abc123XYZ987654321?api_key=supersecret Bearer tok_999 private_key=0x" +
    "a".repeat(64);
  const clean = redactSecrets(leaked);
  assert.ok(!clean.includes("abc123XYZ987654321"));
  assert.ok(!clean.includes("supersecret"));
  assert.ok(!clean.includes("tok_999"));
  assert.ok(!clean.includes("a".repeat(64)));
  assert.equal(slotLabelForId(4), "vip-4");
});

test("P0 anti-self-slash: boot reconciliation fails closed (503) and preserves HCS + Sepolia slots after DB reset", async () => {
  const signerKey = generatePrivateKey();
  const config = makeTestConfig(signerKey);
  const db = new AgentDatabase(":memory:");
  const fixedNow = 1_796_400_120; // window 2994000 (starts at 1_796_400_000)
  const windowId = Math.floor(fixedNow / 600);
  const stubs = makeStubAdapters();

  let failHcsRead = true;
  stubs.hedera.fetchRecentHcsEvents = async () => {
    if (failHcsRead) throw new Error("Mirror Node temporarily down");
    return [
      {
        sequenceNumber: 12,
        consensusTimestamp: "1796400010.000000001",
        type: "PASS_ISSUED",
        windowId,
        slotId: 1,
        slotLabel: "vip-1",
        holder: "0x1111111111111111111111111111111111111111",
        priceHbarTiny: 100_000_000,
        hederaTxId: "0.0.11718267@1796400010.000000001",
        ensMintTx: `0x${"11".repeat(32)}`,
        ts: fixedNow - 100,
      },
    ];
  };
  stubs.sepolia.readActiveEnsSlots = async () => [
    // Slot 2 active on-chain without HCS message yet
    {
      slotId: 2,
      slotLabel: "vip-2",
      owner: "0x2222222222222222222222222222222222222222",
      expiry: fixedNow + 400,
    },
    // Slot 3 minted & pruned inside the current window (must still stay locked!)
    {
      slotId: 3,
      slotLabel: "vip-3",
      owner: null,
      expiry: windowId * 600 + 30,
    },
    // Slot 4 pruned in an EARLIER window (safe to re-issue in current window)
    {
      slotId: 4,
      slotLabel: "vip-4",
      owner: null,
      expiry: windowId * 600 - 10,
    },
  ];

  const service = new FeePassAgentService({
    config,
    db,
    sepolia: stubs.sepolia,
    hedera: stubs.hedera,
    nowSec: () => fixedNow,
    requireBootReconcile: true,
  });

  try {
    // Before reconciliation succeeds, quote / pass / readyz MUST fail closed with 503
    assert.equal(service.isReconciled(), false);
    assert.equal((await service.getQuote()).status, 503);
    assert.equal((await service.getReadyz()).status, 503);
    const blockedPut = await service.handlePutPass({
      clientNonce: "boot-blocked-001",
      holderRaw: "0x3333333333333333333333333333333333333333",
      resourceUrl: "http://127.0.0.1/v1/passes/boot-blocked-001",
    });
    assert.equal(blockedPut.status, 503);

    // Failed HCS read during bootstrap keeps agent fail-closed
    await service.bootstrap();
    assert.equal(service.isReconciled(), false);

    // Once Mirror Node recovers, maintenance tick reconciles HCS + Sepolia slots
    failHcsRead = false;
    await service.runMaintenanceTick();
    assert.equal(service.isReconciled(), true);

    const quoteRes = await service.getQuote();
    assert.equal(quoteRes.status, 200);
    const quote = quoteRes.body as { nextSlotId: number; availableSlots: number };
    assert.equal(quote.nextSlotId, 4, "Slots 1 (HCS), 2 (active ENS), and 3 (pruned same-window) must stay locked");
    assert.equal(quote.availableSlots, 7);

    // Historical revenue recovered from HCS into /v1/ledger
    const ledgerRes = await service.getLedger();
    assert.equal(ledgerRes.body.totalInTinybar, 100_000_000);

    // Replaying reconciled hederaTxId returns 409 instead of 500 or re-signing a conflicting ticket!
    const replayRes = await service.handlePutPass({
      clientNonce: "new-nonce-replay",
      holderRaw: "0x1111111111111111111111111111111111111111",
      paymentSignatureHeader: "tx:0.0.11718267@1796400010.000000001",
      resourceUrl: "http://127.0.0.1/v1/passes/new-nonce-replay",
    });
    assert.equal(replayRes.status, 409);
  } finally {
    await service.gracefulShutdown();
  }
});

test("P1 classifySettlementExceptionAsInfra distinguishes infra outages from malformed client payloads", () => {
  assert.equal(classifySettlementExceptionAsInfra(new TimeoutError("Hedera x402 timed out")), true);
  assert.equal(classifySettlementExceptionAsInfra(new Error("fetch failed: ECONNRESET")), true);
  assert.equal(classifySettlementExceptionAsInfra(new Error("Upstream returned HTTP 503")), true);
  assert.equal(classifySettlementExceptionAsInfra(new Error("PLATFORM_NOT_ACTIVE")), true);

  assert.equal(classifySettlementExceptionAsInfra(new Error("invalid wire type 7 at offset 3")), false);
  assert.equal(classifySettlementExceptionAsInfra(new SyntaxError("Unexpected token } in JSON")), false);
  assert.equal(classifySettlementExceptionAsInfra(new Error("INVALID_SIGNATURE")), false);
  assert.equal(classifySettlementExceptionAsInfra(new Error("INSUFFICIENT_PAYER_BALANCE")), false);
});

test("P1 extractTrustedClientIp blocks leftmost X-Forwarded-For spoofing & emits rate-limit + HSTS headers", async () => {
  const fakeReq = (xff?: string, remote = "10.0.0.5") =>
    ({
      headers: xff ? { "x-forwarded-for": xff } : {},
      socket: { remoteAddress: remote },
    }) as unknown as import("node:http").IncomingMessage;

  // Attacker injects spoofed leftmost IPs; Render appends real client IP 203.0.113.42
  assert.equal(extractTrustedClientIp(fakeReq("1.1.1.1, 8.8.8.8, 203.0.113.42"), 1), "203.0.113.42");
  assert.equal(extractTrustedClientIp(fakeReq("1.1.1.1, 203.0.113.42, 10.1.0.2"), 2), "203.0.113.42");
  assert.equal(extractTrustedClientIp(fakeReq("1.1.1.1, 203.0.113.42"), 0), "10.0.0.5");

  const signerKey = generatePrivateKey();
  const config = makeTestConfig(signerKey, { RATE_LIMIT_CHEAT_PER_MIN: 2 });
  const db = new AgentDatabase(":memory:");
  const stubs = makeStubAdapters();
  const service = new FeePassAgentService({ config, db, sepolia: stubs.sepolia, hedera: stubs.hedera });
  const server = createAgentHttpServer(service, { rateLimitCheatPerMin: 2, trustProxyHops: 1 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;

  try {
    // Rotating spoofed leftmost IP while proxy-appended rightmost IP stays identical MUST hit 429 on 3rd call
    const r1 = await fetch(`http://127.0.0.1:${port}/v1/demo/simulate-cheat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.1, 203.0.113.99" },
      body: "{}",
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-ratelimit-limit"), "2");
    assert.equal(r1.headers.get("x-ratelimit-remaining"), "1");
    assert.ok(r1.headers.get("strict-transport-security")?.includes("max-age=31536000"));
    assert.equal(r1.headers.get("cache-control"), "no-store");

    const r2 = await fetch(`http://127.0.0.1:${port}/v1/demo/simulate-cheat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.2, 203.0.113.99" },
      body: "{}",
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get("x-ratelimit-remaining"), "0");

    const r3 = await fetch(`http://127.0.0.1:${port}/v1/demo/simulate-cheat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.3, 203.0.113.99" },
      body: "{}",
    });
    assert.equal(r3.status, 429);
  } finally {
    await service.gracefulShutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
