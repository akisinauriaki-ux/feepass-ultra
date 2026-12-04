import {
  encodeFunctionData,
  getAddress,
  hashDomain,
  hashTypedData,
  keccak256,
  parseSignature,
  recoverTypedDataAddress,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  getFeePassDomain,
  HONESTY_BOND_VAULT_ABI,
  PASS_TICKET_EIP712_TYPES,
} from "./abis.js";
import { MAX_NOTIONAL_0, MAX_NOTIONAL_1, VIP_FEE_BPS } from "./config.js";

export interface PassTicket {
  poolId: Hex;
  windowId: bigint;
  slotId: number;
  slotLabelHash: Hex;
  holder: Address;
  maxNotional0: bigint;
  maxNotional1: bigint;
  issuedAt: bigint;
  expiry: bigint;
  feeBps: number;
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

// Deterministic non-production showcase key (never holds funds, never authorized on live HonestyBondVault)
export const SAFE_SHOWCASE_SIGNER_KEY: Hex = keccak256(toBytes("feepass-ultra-safe-demo-showcase-signer-v1"));

export function slotLabelForId(slotId: number): string {
  return `vip-${slotId}`;
}

export function hashSlotLabel(label: string): Hex {
  return keccak256(toBytes(label));
}

export function computeFeePassDomainSeparator(hookAddress: Address): Hex {
  const domain = getFeePassDomain(hookAddress);
  return hashDomain({
    domain: {
      name: domain.name,
      version: domain.version,
      chainId: BigInt(domain.chainId),
      verifyingContract: domain.verifyingContract,
    },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
    },
  });
}

export function computePassTicketDigest(hookAddress: Address, ticket: PassTicket): Hex {
  return hashTypedData({
    domain: getFeePassDomain(hookAddress),
    types: PASS_TICKET_EIP712_TYPES,
    primaryType: "PassTicket",
    message: ticket,
  });
}

export function serializePassTicket(ticket: PassTicket): SerializedPassTicket {
  return {
    poolId: ticket.poolId,
    windowId: ticket.windowId.toString(),
    slotId: ticket.slotId,
    slotLabelHash: ticket.slotLabelHash,
    holder: getAddress(ticket.holder),
    maxNotional0: ticket.maxNotional0.toString(),
    maxNotional1: ticket.maxNotional1.toString(),
    issuedAt: ticket.issuedAt.toString(),
    expiry: ticket.expiry.toString(),
    feeBps: ticket.feeBps,
  };
}

export function deserializePassTicket(raw: SerializedPassTicket): PassTicket {
  return {
    poolId: raw.poolId,
    windowId: BigInt(raw.windowId),
    slotId: raw.slotId,
    slotLabelHash: raw.slotLabelHash,
    holder: getAddress(raw.holder),
    maxNotional0: BigInt(raw.maxNotional0),
    maxNotional1: BigInt(raw.maxNotional1),
    issuedAt: BigInt(raw.issuedAt),
    expiry: BigInt(raw.expiry),
    feeBps: raw.feeBps,
  };
}

export async function signPassTicket(
  signerKey: Hex,
  hookAddress: Address,
  ticket: PassTicket,
): Promise<SignedPassTicket> {
  const account = privateKeyToAccount(signerKey);
  const domain = getFeePassDomain(hookAddress);
  const signature = await account.signTypedData({
    domain,
    types: PASS_TICKET_EIP712_TYPES,
    primaryType: "PassTicket",
    message: ticket,
  });
  const parsed = parseSignature(signature);
  const digest = computePassTicketDigest(hookAddress, ticket);
  const domainSeparator = computeFeePassDomainSeparator(hookAddress);

  return {
    ticket: serializePassTicket(ticket),
    signature,
    agentR: parsed.r,
    agentS: parsed.s,
    agentV: Number(parsed.v ?? (parsed.yParity === 1 ? 28 : 27)),
    digest,
    signer: account.address,
    domainSeparator,
  };
}

export async function verifyPassTicketSignature(
  hookAddress: Address,
  ticket: PassTicket,
  signature: Hex,
  expectedSigner: Address,
): Promise<boolean> {
  const recovered = await recoverTypedDataAddress({
    domain: getFeePassDomain(hookAddress),
    types: PASS_TICKET_EIP712_TYPES,
    primaryType: "PassTicket",
    message: ticket,
    signature,
  });
  return getAddress(recovered) === getAddress(expectedSigner);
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
}

/**
 * Demo-only slash showcase helper for POST /v1/demo/simulate-cheat (Spec §5).
 * By default signs with SAFE_SHOWCASE_SIGNER_KEY so public internet bots cannot drain the live
 * 5 HBAR testnet bond before judges view the demo. Setting `liveSlashArmed: true` (via
 * ALLOW_LIVE_BOND_SLASH_DEMO=true + optional DEMO_CHEAT_TOKEN) arms live PASS_SIGNER_KEY proofs.
 */
export async function buildSimulateCheatProof(params: {
  signerKey: Hex;
  liveSlashArmed: boolean;
  hookAddress: Address;
  vaultAddress: Address;
  poolId: Hex;
  nowSec?: number;
  holderA?: Address;
  holderB?: Address;
}): Promise<SimulateCheatProofResult> {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const demoWindowId = BigInt(900_000_000 + (nowSec % 100_000_000));
  const slotId = 4;
  const slotLabelHash = hashSlotLabel(slotLabelForId(slotId));
  const holderA = getAddress(params.holderA ?? "0x1111111111111111111111111111111111111111");
  const holderB = getAddress(params.holderB ?? "0x2222222222222222222222222222222222222222");

  const baseTicket = {
    poolId: params.poolId,
    windowId: demoWindowId,
    slotId,
    slotLabelHash,
    maxNotional0: MAX_NOTIONAL_0,
    maxNotional1: MAX_NOTIONAL_1,
    issuedAt: BigInt(nowSec),
    expiry: BigInt(nowSec + 300),
    feeBps: VIP_FEE_BPS,
  };

  const ticketARaw: PassTicket = { ...baseTicket, holder: holderA };
  const ticketBRaw: PassTicket = { ...baseTicket, holder: holderB };

  const [signedA, signedB] = await Promise.all([
    signPassTicket(params.signerKey, params.hookAddress, ticketARaw),
    signPassTicket(params.signerKey, params.hookAddress, ticketBRaw),
  ]);

  const calldata = encodeFunctionData({
    abi: HONESTY_BOND_VAULT_ABI,
    functionName: "slashEquivocation",
    args: [ticketARaw, signedA.signature, ticketBRaw, signedB.signature],
  });

  return {
    demoOnly: true,
    liveSlashArmed: params.liveSlashArmed,
    signerAddress: signedA.signer,
    crime: "EQUIVOCATION_DOUBLE_SIGN_SLOT_4",
    hederaChainId: 296,
    vaultAddress: params.vaultAddress,
    functionName: "slashEquivocation",
    calldata,
    ticketA: signedA,
    ticketB: signedB,
    note: params.liveSlashArmed
      ? "ARMED LIVE TESTNET PROOF: Submitting `calldata` to `vaultAddress` on Hedera Testnet (296) will slash 50% of activeBond (40% permanently burned, 10% challenger bounty)."
      : "SAFE SHOWCASE MODE: Signed with non-production showcase signer so anonymous traffic cannot drain the live 5 HBAR testnet bond. Enable ALLOW_LIVE_BOND_SLASH_DEMO=true (and X-Demo-Token) during live judge demo to arm PASS_SIGNER.",
  };
}
