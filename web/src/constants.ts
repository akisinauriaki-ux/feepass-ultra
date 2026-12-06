import type { Address, Hex } from "viem";

export const CONTRACTS = {
  sepoliaChainId: 11155111,
  hederaChainId: 296,
  sepoliaRpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
  sepoliaFallbackRpcUrls: [
    "https://sepolia.gateway.tenderly.co",
    "https://rpc.sepolia.ethpandaops.io",
    "https://eth-sepolia.api.onfinality.io/public",
  ] as readonly string[],
  hederaRpcUrl: "https://testnet.hashio.io/api",
  hederaMirrorUrl: "https://testnet.mirrornode.hedera.com",

  sepoliaHook: "0x3f764a5960cc157d46B5455b1e85E5400BF7E080" as Address,
  sepoliaSubregistry: "0x6a17893aB76a2802a638c8De16a8CB758BeEa479" as Address,
  sepoliaPoolId: "0x58fa8575cc5a8b6e831466f0d88517a4c372d6abbc4a4c03e8209aaf119aad84" as Hex,
  sepoliaPoolManager: "0xE03A1074c86CFeDd5C142C4F04F1a1536e203543" as Address,
  sepoliaStateView: "0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C" as Address,
  sepoliaChainlinkEthUsd: "0x694AA1769357215DE4FAC081bf1f309aDC325306" as Address,
  sepoliaUsdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address,
  sepoliaEnsEthRegistry: "0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4" as Address,
  sepoliaEnsResolver: "0x1cF3989ED3E5EC3cB1d731fC3777323813b61aCf" as Address,
  sepoliaLpSeedTx: "0x4464dfcb5d4073b3c13b2bc3aa96a09987cfb01c939d63e77d7b9d7450e51c6b" as Hex,
  sepoliaLpTokenId: "42934",

  hederaHonestyVault: "0xD4CbD66B54b1F5e0D1DC23045f2ecAC6A628150b" as Address,
  hederaAgentAccountId: "0.0.11718267",
  hederaDemoBuyerId: "0.0.11730391",
  hederaHcsTopicId: "0.0.11730387",
  expectedDomainSeparator:
    "0x901ce892039d1bcb9b15f979a463cfd02099510c6ee114e1da8b2d963e5082d8" as Hex,

  phase2VerifiedX402TxId: "0.0.11718267@1796397356.139622058",
  phase2VerifiedEnsMintTx:
    "0x8b2616d44785f75dde160f6c22f518541fd7ddd109e65bb14387269f52efb4a7" as Hex,
  githubRepoUrl: "https://github.com/akisinauriaki-ux/feepass-ultra",
} as const;

export const VIP_ROLE = 1n << 64n;
export const WINDOW_DURATION_SEC = 600;
export const MAX_SLOTS = 10;
export const VIP_FEE_PIPS = 500; // 0.05%
export const CALM_PUBLIC_FEE_PIPS = 3000; // 0.30%
export const SURGE_PUBLIC_FEE_PIPS = 8000; // 0.80%
export const MAX_NOTIONAL_0 = 10_000_000_000_000_000_000n; // 10 ETH
export const MAX_NOTIONAL_1 = 25_000_000_000n; // 25,000 USDC
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

export function sepoliaEtherscanAddressUrl(addr: string): string {
  return `https://sepolia.etherscan.io/address/${addr}`;
}

export function sepoliaEtherscanTxUrl(txHash: string): string {
  return `https://sepolia.etherscan.io/tx/${txHash}`;
}

export function sepoliaBlockscoutAddressUrl(addr: string): string {
  return `https://eth-sepolia.blockscout.com/address/${addr}`;
}

export function hashscanContractUrl(addr: string): string {
  return `https://hashscan.io/testnet/contract/${addr}`;
}

export function hashscanAccountUrl(accountId: string): string {
  return `https://hashscan.io/testnet/account/${accountId}`;
}

export function hashscanTopicUrl(topicId: string): string {
  return `https://hashscan.io/testnet/topic/${topicId}`;
}

export function hashscanTxUrl(txId: string): string {
  if (txId.startsWith("0x")) {
    return `https://hashscan.io/testnet/transaction/${txId}`;
  }
  // Convert Hedera 0.0.123@1700000000.123456789 -> 0.0.123-1700000000-123456789
  const match = txId.match(/^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/);
  if (match) {
    return `https://hashscan.io/testnet/transaction/${match[1]}-${match[2]}-${match[3]}`;
  }
  return `https://hashscan.io/testnet/transaction/${encodeURIComponent(txId)}`;
}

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

export const PASS_TICKET_TUPLE_COMPONENTS = [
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

export const FEE_PASS_HOOK_ABI = [
  { type: "function", name: "DOMAIN_SEPARATOR", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "bytes32" }] },
  { type: "function", name: "poolLocked", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "publicDynamicFee", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint24" }] },
  { type: "function", name: "PASS_SIGNER", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "VIP_FEE", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint24" }] },
] as const;

export const FEE_PASS_SUBREGISTRY_ABI = [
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

export const CHAINLINK_AGGREGATOR_ABI = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }],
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

export const HONESTY_BOND_VAULT_ABI = [
  { type: "function", name: "activeBond", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "totalPermanentlyBurned", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "TARGET_DOMAIN_SEPARATOR", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "bytes32" }] },
  {
    type: "function",
    name: "slashEquivocation",
    stateMutability: "nonpayable",
    inputs: [
      { name: "ticketA", type: "tuple", components: PASS_TICKET_TUPLE_COMPONENTS },
      { name: "sigA", type: "bytes" },
      { name: "ticketB", type: "tuple", components: PASS_TICKET_TUPLE_COMPONENTS },
      { name: "sigB", type: "bytes" },
    ],
    outputs: [],
  },
] as const;
