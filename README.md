# FeePass Ultra

**Autonomous Uniswap v4 Dynamic-Fee Tollbooth & Bonded ENSv2 VIP-Pass Merchant Agent**

> Built from scratch for **ETHGlobal Agentic Markets** (Solo Classic Track, post-kickoff).

## Live Deployed Testnet Contracts

| Chain | Contract | Live Address | Explorer |
| :--- | :--- | :--- | :--- |
| **Sepolia (`11155111`)** | `FeePassHook` (`BEFORE_INITIALIZE \| BEFORE_SWAP`) | `0x3f764a5960cc157d46B5455b1e85E5400BF7E080` | [Sepolia Etherscan](https://sepolia.etherscan.io/address/0x3f764a5960cc157d46B5455b1e85E5400BF7E080) |
| **Sepolia (`11155111`)** | `FeePassSubregistry` (ENSv2 EAC) | `0x6a17893aB76a2802a638c8De16a8CB758BeEa479` | [Sepolia Blockscout](https://eth-sepolia.blockscout.com/address/0x6a17893aB76a2802a638c8De16a8CB758BeEa479) |
| **Sepolia (`11155111`)** | Uniswap v4 Dynamic-Fee Pool (`ETH / USDC`, `0x800000`) | `0x58fa8575cc5a8b6e831466f0d88517a4c372d6abbc4a4c03e8209aaf119aad84` | [Broadcast Proof](./broadcast/DeploySepolia.s.sol/11155111/run-latest.json) |
| **Hedera Testnet (`296`)** | `HonestyBondVault` (Funded `5 HBAR` Bond) | `0xD4CbD66B54b1F5e0D1DC23045f2ecAC6A628150b` | [HashScan Testnet](https://hashscan.io/testnet/contract/0xD4CbD66B54b1F5e0D1DC23045f2ecAC6A628150b) |

- **Cross-Chain Shared EIP-712 `DOMAIN_SEPARATOR` (Verified Byte-Identical on Sepolia & Hedera):** `0x901ce892039d1bcb9b15f979a463cfd02099510c6ee114e1da8b2d963e5082d8`

## How It Works

1. **Dynamic-Fee Uniswap v4 Hook (`src/FeePassHook.sol` — Sepolia):**
   - Non-VIP swaps pay a volatility-responsive public fee (`0.30%–0.80%`, clamped on-chain).
   - Holders of one of **10 scarce live ENSv2 VIP passes** (`vip-1.feepass.eth` … `vip-10.feepass.eth`) pay **0.05% (6×–16× cheaper)** via fixed-width 512-byte dirty-bit-proof `hookData` (raw `calldataload`, zero `abi.decode()` revert risk), dual EIP-712 signatures (`agentSig + holderSig`), ceiling-rounded dual-direction notional caps, and gas-capped ENSv2 `hasRoles()` verification.
   - Strictly enables ONLY `BEFORE_INITIALIZE_FLAG | BEFORE_SWAP_FLAG` (zero return-delta flags).
   - Micro LP revenue share via `donateProfitToLPs()` (`IUnlockCallback` + `StateLibrary.getLiquidity() > 0` pre-check + anti-JIT caps).
2. **ENSv2 Subregistry (`src/FeePassSubregistry.sol` — Sepolia):**
   - `PermissionedRegistry`-compatible subregistry using nybble-packed ENSv2 Enhanced Access Control (`VIP_ROLE = 1 << 64`, nybble 16) with O(1) versioned pruning and instant expiry invalidation.
3. **Bridge-Free Cryptographic Slashing Vault (`src/HonestyBondVault.sol` — Hedera Testnet `296`):**
   - Locks native HBAR with persistent `ReentrancyGuard` (zero EIP-1153 transient opcodes on Hedera), Hedera-native 8-decimal tinybar accounting (`MIN_UNIT = 1` on chainId 295/296), permanent in-vault burn accounting (80% burned / 20% whistleblower bounty with DoS-proof pull fallback), and 4 pure-math crimes (`slashEquivocation` with canonical sorted `(lo, hi)` anti-replay, `slashIllegalSlot`, `slashCapBreach`, `slashBadTerms`).

## Canonical External Dependencies

| Network | Contract | Address |
| :--- | :--- | :--- |
| Sepolia (`11155111`) | Uniswap v4 `PoolManager` | `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543` |
| Sepolia (`11155111`) | Circle `USDC` | `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` |
| Sepolia (`11155111`) | ENSv2 `ETHRegistry` | `0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4` |
| Sepolia (`11155111`) | ENSv2 `ENSV2Resolver` | `0x1cF3989ED3E5EC3cB1d731fC3777323813b61aCf` |
| Hedera Testnet (`296`) | JSON-RPC Relay | `https://testnet.hashio.io/api` |

## Build, Test & Formal Verification

```bash
# Install Solidity dependencies (Foundry)
forge install foundry-rs/forge-std Uniswap/v4-core --no-git
git clone --depth 1 https://github.com/Uniswap/v4-periphery.git lib/v4-periphery
git clone --depth 1 --branch v5.1.0 https://github.com/OpenZeppelin/openzeppelin-contracts.git lib/openzeppelin-contracts

# Compile Sepolia (Cancun) + Hedera (Shanghai) profiles
forge build --sizes
FOUNDRY_PROFILE=hedera forge build src/HonestyBondVault.sol --sizes

# Run unit + stateful invariant (128 runs, 4096 calls, 0 reverts) + symbolic check_* fuzz suite
forge test -vv

# Run live Sepolia fork Hour-1 Kill-Switch against real Uniswap v4 PoolManager
forge test --match-contract SepoliaForkKillSwitchTest \
  --fork-url https://ethereum-sepolia-rpc.publicnode.com \
  --fork-block-number 12269799 -vv
```
