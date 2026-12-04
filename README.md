# FeePass Ultra

**Autonomous Uniswap v4 Dynamic-Fee Tollbooth & Bonded ENSv2 VIP-Pass Merchant Agent**

> Built from scratch for **ETHGlobal Agentic Markets** (Solo Classic Track, post-kickoff).

## How It Works

1. **Dynamic-Fee Uniswap v4 Hook (`src/FeePassHook.sol` — Sepolia):**
   - Non-VIP swaps pay a volatility-responsive public fee (`0.30%–0.80%`, clamped on-chain).
   - Holders of one of **10 scarce live ENSv2 VIP passes** (`vip-1.feepass.eth` … `vip-10.feepass.eth`) pay **0.05% (6×–16× cheaper)** via fixed-width 512-byte dirty-bit-proof `hookData` (raw `calldataload`, zero `abi.decode()` revert risk), dual EIP-712 signatures (`agentSig + holderSig`), ceiling-rounded dual-direction notional caps, and gas-capped ENSv2 `hasRoles()` verification.
   - Strictly enables ONLY `BEFORE_INITIALIZE_FLAG | BEFORE_SWAP_FLAG` (zero return-delta flags).
   - Micro LP revenue share via `donateProfitToLPs()` (`IUnlockCallback` + `StateLibrary.getLiquidity() > 0` pre-check + anti-JIT caps).
2. **ENSv2 Subregistry (`src/FeePassSubregistry.sol` — Sepolia):**
   - `PermissionedRegistry`-compatible subregistry using nybble-packed ENSv2 Enhanced Access Control (`VIP_ROLE = 1 << 64`, nybble 16) with O(1) versioned pruning and instant expiry invalidation.
3. **Bridge-Free Cryptographic Slashing Vault (`src/HonestyBondVault.sol` — Hedera Testnet `296`):**
   - Locks native HBAR with persistent `ReentrancyGuard` (zero EIP-1153 transient opcodes on Hedera), tinybar-aligned math (`1 tinybar = 1e10 wei`), permanent in-vault burn accounting (80% burned / 20% whistleblower bounty with DoS-proof pull fallback), and 4 pure-math crimes (`slashEquivocation` with canonical sorted `(lo, hi)` anti-replay, `slashIllegalSlot`, `slashCapBreach`, `slashBadTerms`).

## Canonical Testnet Contracts

| Network | Contract | Address |
| :--- | :--- | :--- |
| Sepolia (`11155111`) | Uniswap v4 `PoolManager` | `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543` |
| Sepolia (`11155111`) | Circle `USDC` | `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` |
| Sepolia (`11155111`) | ENSv2 `ETHRegistry` | `0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4` |
| Sepolia (`11155111`) | ENSv2 `ENSV2Resolver` | `0x1cF3989ED3E5EC3cB1d731fC3777323813b61aCf` |
| Hedera Testnet (`296`) | JSON-RPC Relay | `https://testnet.hashio.io/api` |

## Build, Test & Formal Verification

```bash
# Compile Sepolia (Cancun) + Hedera (Shanghai) profiles
forge build --sizes
FOUNDRY_PROFILE=hedera forge build src/HonestyBondVault.sol --sizes

# Run unit + stateful invariant suite (fail_on_revert = true)
forge test -vv

# Run Halmos-compatible symbolic check_* properties
forge test --match-contract FeePassSymbolicTest --match-test "^check_" -vv

# Run live Sepolia fork Hour-1 Kill-Switch against real Uniswap v4 PoolManager
forge test --match-contract SepoliaForkKillSwitchTest \
  --fork-url https://ethereum-sepolia-rpc.publicnode.com \
  --fork-block-number 12269799 -vv
```
