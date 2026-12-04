import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import {
  AccountId,
  HBAR_ASSET_ID,
  Hbar,
  HEDERA_TESTNET_CAIP2,
  PrivateKey,
  createClientHederaSigner,
  createHederaClient,
} from "@x402/hedera";
import { ExactHederaScheme as ExactHederaClientScheme } from "@x402/hedera/exact/client";
import { AccountCreateTransaction } from "@hiero-ledger/sdk";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { sepolia } from "viem/chains";
import { FEE_PASS_SUBREGISTRY_ABI, HONESTY_BOND_VAULT_ABI } from "../src/abis.js";
import { EXPECTED_DOMAIN_SEPARATOR, VIP_ROLE, loadConfig } from "../src/config.js";
import { AgentDatabase } from "../src/db.js";
import {
  computeFeePassDomainSeparator,
  computePassTicketDigest,
  deserializePassTicket,
  hashSlotLabel,
  type SerializedPassTicket,
} from "../src/eip712.js";
import {
  HederaX402Service,
  hederaTestnetChain,
  parseHederaPrivateKey,
} from "../src/hederaX402.js";
import { SepoliaClient } from "../src/sepolia.js";
import { createAgentHttpServer } from "../src/server.js";
import { FeePassAgentService } from "../src/service.js";
import { hashscanTopicUrl, hashscanTxUrl, sepoliaEtherscanTxUrl, sleep } from "../src/utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoEnvPath = path.resolve(__dirname, "..", "..", ".env");

async function ensureDemoBuyerAccount(
  operatorAccountId: string,
  operatorKeyRaw: string,
  mirrorUrl: string,
): Promise<{ accountId: string; privateKey: PrivateKey }> {
  const existingId = process.env.HEDERA_DEMO_BUYER_ACCOUNT_ID?.trim();
  const existingKey = process.env.HEDERA_DEMO_BUYER_KEY?.trim();
  if (existingId && existingKey) {
    console.log(`[verify:live] Reusing demo buyer account ${existingId}`);
    return { accountId: existingId, privateKey: parseHederaPrivateKey(existingKey) };
  }

  console.log("[verify:live] Creating dedicated Hedera Testnet demo buyer account (funded 10 HBAR)...");
  const client = createHederaClient(HEDERA_TESTNET_CAIP2);
  client.setOperator(AccountId.fromString(operatorAccountId), parseHederaPrivateKey(operatorKeyRaw));

  try {
    const buyerKey = PrivateKey.generateECDSA();
    const tx = await new AccountCreateTransaction()
      .setKey(buyerKey.publicKey)
      .setInitialBalance(new Hbar(10))
      .execute(client);
    const receipt = await tx.getReceipt(client);
    const newAccountId = receipt.accountId?.toString();
    if (!newAccountId) {
      throw new Error("AccountCreateTransaction succeeded without accountId");
    }
    const rawKeyHex = `0x${buyerKey.toStringRaw()}`;
    if (existsSync(repoEnvPath)) {
      const content = readFileSync(repoEnvPath, "utf8");
      if (!content.includes("HEDERA_DEMO_BUYER_ACCOUNT_ID=")) {
        appendFileSync(
          repoEnvPath,
          `\n# Auto-provisioned Hedera Testnet demo x402 buyer (10 HBAR)\nHEDERA_DEMO_BUYER_ACCOUNT_ID=${newAccountId}\nHEDERA_DEMO_BUYER_KEY=${rawKeyHex}\n`,
        );
      }
    }

    // Wait for Hedera Testnet Mirror Node to index the brand-new account (required by preflight + verifyPayerSignature)
    const mirrorBase = mirrorUrl.replace(/\/$/, "");
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const res = await fetch(`${mirrorBase}/api/v1/accounts/${newAccountId}`);
      if (res.ok) {
        console.log(`[verify:live] Demo buyer ${newAccountId} indexed on Mirror Node (attempt ${attempt + 1})`);
        break;
      }
      await sleep(2_000);
    }

    return { accountId: newAccountId, privateKey: buyerKey };
  } finally {
    client.close();
  }
}

async function main(): Promise<void> {
  const baseConfig = loadConfig();
  const tempDbPath = path.resolve(__dirname, "..", "data", `verify-live-${Date.now()}.db`);
  const config = {
    ...baseConfig,
    PORT: 0,
    HOST: "127.0.0.1",
    SQLITE_PATH: tempDbPath,
    ENABLE_BACKGROUND_LOOPS: false,
  };

  const db = new AgentDatabase(config.SQLITE_PATH);
  const sepoliaAdapter = new SepoliaClient(config);
  const hederaAdapter = new HederaX402Service(config);
  const service = new FeePassAgentService({
    config,
    db,
    sepolia: sepoliaAdapter,
    hedera: hederaAdapter,
  });

  await service.bootstrap();

  // Persist auto-created HCS topic to repo .env for Render deployment reuse
  const hcsTopicId = service.getHcsTopicId();
  if (hcsTopicId && existsSync(repoEnvPath)) {
    const content = readFileSync(repoEnvPath, "utf8");
    if (!content.includes("HEDERA_HCS_TOPIC_ID=")) {
      appendFileSync(repoEnvPath, `\nHEDERA_HCS_TOPIC_ID=${hcsTopicId}\n`);
    }
  }

  const server = createAgentHttpServer(service);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const sepoliaPublic = createPublicClient({
    chain: sepolia,
    transport: http(config.SEPOLIA_RPC_URL),
  });
  const hederaPublic = createPublicClient({
    chain: hederaTestnetChain,
    transport: http(config.HEDERA_RPC_URL),
  });

  try {
    console.log(`[verify:live] Agent started at ${baseUrl}`);

    // 1. Verify /healthz & /readyz & EIP-712 domain separator parity
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200, "/healthz failed");
    const readyRes = await fetch(`${baseUrl}/readyz`);
    const readyJson = (await readyRes.json()) as {
      ready: boolean;
      sepolia: { domainSeparatorMatch: boolean; blockNumber: string };
      hedera: { ok: boolean; hcsTopicId: string | null };
    };
    console.log("[verify:live] /readyz:", JSON.stringify(readyJson));
    assert.equal(readyRes.status, 200, "/readyz must return 200");
    assert.equal(readyJson.ready, true);
    assert.equal(readyJson.sepolia.domainSeparatorMatch, true);

    const localDomainSep = computeFeePassDomainSeparator(config.SEPOLIA_FEEPASS_HOOK);
    assert.equal(localDomainSep.toLowerCase(), EXPECTED_DOMAIN_SEPARATOR.toLowerCase());
    const vaultDomainSep = await hederaPublic.readContract({
      address: config.HEDERA_HONESTY_VAULT,
      abi: HONESTY_BOND_VAULT_ABI,
      functionName: "TARGET_DOMAIN_SEPARATOR",
    });
    assert.equal(vaultDomainSep.toLowerCase(), localDomainSep.toLowerCase());
    console.log(`[verify:live] EIP-712 DOMAIN_SEPARATOR 3-way parity OK: ${localDomainSep}`);

    // 2. Verify live /v1/quote
    const quoteRes = await fetch(`${baseUrl}/v1/quote`);
    assert.equal(quoteRes.status, 200);
    const quote = (await quoteRes.json()) as {
      windowId: number;
      nextSlotId: number;
      priceHbarTiny: number;
      priceUsd: number;
      regime: string;
    };
    console.log("[verify:live] /v1/quote:", JSON.stringify(quote));

    // 3. Unpaid PUT /v1/passes/:clientNonce -> HTTP 402
    const clientNonce = `live-e2e-${Date.now()}`;
    const holder = sepoliaAdapter.deployerAddress;
    const unpaidRes = await fetch(`${baseUrl}/v1/passes/${clientNonce}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder }),
    });
    assert.equal(unpaidRes.status, 402, "Expected HTTP 402 Payment Required");
    const payReqHeader = unpaidRes.headers.get("payment-required");
    assert.ok(payReqHeader, "Missing PAYMENT-REQUIRED header on 402 response");
    const paymentRequired = decodePaymentRequiredHeader(payReqHeader);
    console.log(
      `[verify:live] Received HTTP 402 challenge: amount=${paymentRequired.accepts[0]?.amount} tinybars -> payTo=${paymentRequired.accepts[0]?.payTo}`,
    );

    // 4. Create real Hedera x402 buyer signature using @x402/core/client + @x402/hedera/exact/client
    const buyer = await ensureDemoBuyerAccount(
      config.HEDERA_ACCOUNT_ID,
      config.HEDERA_DEPLOYER_KEY,
      config.HEDERA_MIRROR_URL,
    );
    const clientSigner = createClientHederaSigner(buyer.accountId, buyer.privateKey, {
      network: HEDERA_TESTNET_CAIP2,
    });
    const x402Buyer = x402Client.fromConfig({
      schemes: [{ network: "hedera:*", client: new ExactHederaClientScheme(clientSigner) }],
      spendControls: {
        allowedAssets: [
          {
            network: HEDERA_TESTNET_CAIP2,
            asset: HBAR_ASSET_ID,
            maxAmountPerPayment: "500000000", // 5 HBAR hard cap per live verification pass
          },
        ],
      },
    });
    const paymentPayload = await x402Buyer.createPaymentPayload(paymentRequired);
    const paymentSigHeader = encodePaymentSignatureHeader(paymentPayload);

    // 5. Submit paid PUT /v1/passes/:clientNonce -> LIVE Hedera settle + Sepolia ENSv2 mint + EIP-712 + HCS!
    console.log("[verify:live] Submitting signed x402 payment for live settle + ENSv2 mint + HCS...");
    const paidRes = await fetch(`${baseUrl}/v1/passes/${clientNonce}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": paymentSigHeader,
      },
      body: JSON.stringify({ holder }),
    });
    const paidBody = (await paidRes.json()) as {
      error?: string;
      reason?: string;
      detail?: string;
      idempotentReplay: boolean;
      slotId: number;
      slotLabel: string;
      hederaTxId: string;
      hashscanUrl: string;
      ensTx: Hex;
      ensTxUrl: string;
      hcsTopicId: string | null;
      hcsSeqNum: number | null;
      ticket: SerializedPassTicket;
      digest: Hex;
      signature: Hex;
    };
    if (paidRes.status !== 200) {
      throw new Error(`Paid PUT failed with HTTP ${paidRes.status}: ${JSON.stringify(paidBody)}`);
    }
    assert.equal(paidBody.idempotentReplay, false);
    console.log("[verify:live] LIVE PASS ISSUED!");
    console.log(`  Slot:        ${paidBody.slotLabel}.feepass.eth`);
    console.log(`  Hedera x402: ${paidBody.hederaTxId} -> ${paidBody.hashscanUrl}`);
    console.log(`  Sepolia ENS: ${paidBody.ensTx} -> ${paidBody.ensTxUrl}`);
    console.log(
      `  Hedera HCS:  topic=${paidBody.hcsTopicId} seq=${paidBody.hcsSeqNum} -> ${paidBody.hcsTopicId ? hashscanTopicUrl(paidBody.hcsTopicId) : "n/a"}`,
    );

    // 6. Verify LIVE EIP-712 ticketDigest parity against HonestyBondVault on Hedera Testnet (296)
    const ticketStruct = deserializePassTicket(paidBody.ticket);
    const localDigest = computePassTicketDigest(config.SEPOLIA_FEEPASS_HOOK, ticketStruct);
    const onChainVaultDigest = await hederaPublic.readContract({
      address: config.HEDERA_HONESTY_VAULT,
      abi: HONESTY_BOND_VAULT_ABI,
      functionName: "ticketDigest",
      args: [ticketStruct],
    });
    assert.equal(localDigest.toLowerCase(), paidBody.digest.toLowerCase());
    assert.equal(
      onChainVaultDigest.toLowerCase(),
      localDigest.toLowerCase(),
      "LIVE EIP-712 ticketDigest MUST match HonestyBondVault.ticketDigest() bit-for-bit!",
    );
    console.log(`[verify:live] LIVE HonestyBondVault.ticketDigest() PARITY VERIFIED: ${onChainVaultDigest}`);

    // 7. Verify LIVE Sepolia FeePassSubregistry.hasRoles(labelHash, VIP_ROLE, holder) === true
    const labelHashUint = BigInt(hashSlotLabel(paidBody.slotLabel));
    const hasVipBeforePrune = await sepoliaPublic.readContract({
      address: config.SEPOLIA_SUBREGISTRY,
      abi: FEE_PASS_SUBREGISTRY_ABI,
      functionName: "hasRoles",
      args: [labelHashUint, VIP_ROLE, holder as Address],
    });
    assert.equal(hasVipBeforePrune, true, "Sepolia FeePassSubregistry must report VIP_ROLE active after mint");
    console.log(`[verify:live] LIVE Sepolia FeePassSubregistry.hasRoles(${paidBody.slotLabel}, VIP_ROLE) = true`);

    // 8. Verify idempotent replay on identical clientNonce returns cached 200
    const replayRes = await fetch(`${baseUrl}/v1/passes/${clientNonce}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ holder }),
    });
    assert.equal(replayRes.status, 200);
    const replayBody = (await replayRes.json()) as { idempotentReplay: boolean; ensTx: string };
    assert.equal(replayBody.idempotentReplay, true);
    assert.equal(replayBody.ensTx, paidBody.ensTx);
    console.log("[verify:live] Idempotent replay verified (cached 200, zero re-mint).");

    // 9. Verify /v1/ledger & /v1/demo/simulate-cheat
    const ledgerRes = await fetch(`${baseUrl}/v1/ledger`);
    assert.equal(ledgerRes.status, 200);
    const ledger = (await ledgerRes.json()) as {
      totalInHbar: string;
      totalOutHbar: string;
      netProfitHbar: string;
      marginPct: number;
      activeBondHbar: string;
      treasuryZone: string;
    };
    console.log("[verify:live] /v1/ledger summary:", JSON.stringify(ledger));
    assert.equal(ledger.treasuryZone, "GREEN");

    const cheatRes = await fetch(`${baseUrl}/v1/demo/simulate-cheat`, { method: "POST" });
    assert.equal(cheatRes.status, 200);
    const cheat = (await cheatRes.json()) as { vaultAddress: string; calldata: string };
    assert.equal(cheat.vaultAddress.toLowerCase(), config.HEDERA_HONESTY_VAULT.toLowerCase());
    assert.ok(cheat.calldata.startsWith("0x"));
    console.log(`[verify:live] /v1/demo/simulate-cheat calldata len=${cheat.calldata.length} chars OK`);

    // 10. Verify LIVE Sepolia ENSv2 pruneSlot lifecycle & clean up slot
    console.log(`[verify:live] Testing live Sepolia pruneSlot(${paidBody.slotLabel})...`);
    const pruneTx = await sepoliaAdapter.pruneEnsSlot(paidBody.slotLabel);
    console.log(`[verify:live] pruneSlot tx mined: ${pruneTx} -> ${sepoliaEtherscanTxUrl(pruneTx)}`);
    const pruneReceipt = await sepoliaPublic.getTransactionReceipt({ hash: pruneTx });
    let hasVipAfterPrune = true;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      hasVipAfterPrune = await sepoliaPublic.readContract({
        address: config.SEPOLIA_SUBREGISTRY,
        abi: FEE_PASS_SUBREGISTRY_ABI,
        functionName: "hasRoles",
        args: [labelHashUint, VIP_ROLE, holder as Address],
        blockNumber: pruneReceipt.blockNumber,
      });
      if (!hasVipAfterPrune) break;
      await sleep(1_500);
    }
    assert.equal(hasVipAfterPrune, false, "VIP_ROLE must be revoked immediately after pruneSlot");
    console.log(
      `[verify:live] LIVE Sepolia pruneSlot OK: ${pruneTx} -> ${sepoliaEtherscanTxUrl(pruneTx)} (hasRoles=false at block ${pruneReceipt.blockNumber})`,
    );

    console.log("\n=== ALL LIVE PHASE 2 E2E VERIFICATIONS PASSED ===");
    console.log(
      JSON.stringify(
        {
          domainSeparator: localDomainSep,
          ticketDigest: onChainVaultDigest,
          hederaBuyerAccount: buyer.accountId,
          hederaX402TxId: paidBody.hederaTxId,
          hederaX402Url: hashscanTxUrl(paidBody.hederaTxId),
          hcsTopicId: paidBody.hcsTopicId,
          hcsSeqNum: paidBody.hcsSeqNum,
          sepoliaEnsMintTx: paidBody.ensTx,
          sepoliaEnsPruneTx: pruneTx,
        },
        null,
        2,
      ),
    );
  } finally {
    await service.gracefulShutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = `${tempDbPath}${suffix}`;
      if (existsSync(f)) {
        try {
          unlinkSync(f);
        } catch {
          // Ignore Windows file lock cleanup warnings
        }
      }
    }
  }
}

main().catch((err) => {
  console.error("[verify:live] FAILED:", err);
  process.exit(1);
});
