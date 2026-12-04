import type { Address } from "viem";

export const PASS_TICKET_EIP712_TYPES = {
  PassTicket: [
    { name: "poolId", type: "bytes32" },
    { name: "windowId", type: "uint64" },
    { name: "slotId", type: "uint8" },
    { name: "slotLabelHash", type: "bytes32" },
    { name: "holder", type: "address" },
    { name: "maxNotional0", type: "uint128" },
    { name: "maxNotional1", type: "uint128" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiry", type: "uint64" },
    { name: "feeBps", type: "uint24" },
  ],
} as const;

export function getFeePassDomain(hookAddress: Address) {
  return {
    name: "FeePassUltra",
    version: "1",
    chainId: 11155111,
    verifyingContract: hookAddress,
  } as const;
}

export const FEE_PASS_HOOK_ABI = [
  {
    type: "function",
    name: "DOMAIN_SEPARATOR",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "poolLocked",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "publicDynamicFee",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint24" }],
  },
  {
    type: "function",
    name: "PASS_SIGNER",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "VIP_FEE",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint24" }],
  },
  {
    type: "function",
    name: "VIP_ROLE",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "setDynamicPublicFee",
    stateMutability: "nonpayable",
    inputs: [{ name: "newFee", type: "uint24" }],
    outputs: [],
  },
] as const;

export const FEE_PASS_SUBREGISTRY_ABI = [
  {
    type: "function",
    name: "operator",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "mintSlot",
    stateMutability: "nonpayable",
    inputs: [
      { name: "label", type: "string" },
      { name: "holder", type: "address" },
      { name: "roleBitmap", type: "uint256" },
      { name: "expiry", type: "uint64" },
    ],
    outputs: [{ name: "labelHash", type: "uint256" }],
  },
  {
    type: "function",
    name: "pruneSlot",
    stateMutability: "nonpayable",
    inputs: [{ name: "label", type: "string" }],
    outputs: [],
  },
  {
    type: "function",
    name: "hasRoles",
    stateMutability: "view",
    inputs: [
      { name: "anyId", type: "uint256" },
      { name: "roleBitmap", type: "uint256" },
      { name: "account", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "getOwner",
    stateMutability: "view",
    inputs: [{ name: "anyId", type: "uint256" }],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "getExpiry",
    stateMutability: "view",
    inputs: [{ name: "anyId", type: "uint256" }],
    outputs: [{ name: "", type: "uint64" }],
  },
] as const;

export const STATE_VIEW_ABI = [
  {
    type: "function",
    name: "getSlot0",
    stateMutability: "view",
    inputs: [{ name: "poolId", type: "bytes32" }],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "protocolFee", type: "uint24" },
      { name: "lpFee", type: "uint24" },
    ],
  },
  {
    type: "function",
    name: "getLiquidity",
    stateMutability: "view",
    inputs: [{ name: "poolId", type: "bytes32" }],
    outputs: [{ name: "liquidity", type: "uint128" }],
  },
] as const;

const PASS_TICKET_TUPLE_COMPONENTS = [
  { name: "poolId", type: "bytes32" },
  { name: "windowId", type: "uint64" },
  { name: "slotId", type: "uint8" },
  { name: "slotLabelHash", type: "bytes32" },
  { name: "holder", type: "address" },
  { name: "maxNotional0", type: "uint128" },
  { name: "maxNotional1", type: "uint128" },
  { name: "issuedAt", type: "uint64" },
  { name: "expiry", type: "uint64" },
  { name: "feeBps", type: "uint24" },
] as const;

export const HONESTY_BOND_VAULT_ABI = [
  {
    type: "function",
    name: "activeBond",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "totalPermanentlyBurned",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "TARGET_DOMAIN_SEPARATOR",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "ticketDigest",
    stateMutability: "view",
    inputs: [
      {
        name: "ticket",
        type: "tuple",
        components: PASS_TICKET_TUPLE_COMPONENTS,
      },
    ],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "slashEquivocation",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "ticketA",
        type: "tuple",
        components: PASS_TICKET_TUPLE_COMPONENTS,
      },
      { name: "sigA", type: "bytes" },
      {
        name: "ticketB",
        type: "tuple",
        components: PASS_TICKET_TUPLE_COMPONENTS,
      },
      { name: "sigB", type: "bytes" },
    ],
    outputs: [],
  },
] as const;
