# Uniswap v4 Developer Feedback — FeePass Ultra

**Project:** FeePass Ultra — Autonomous Uniswap v4 Dynamic-Fee Tollbooth & Bonded ENSv2 VIP-Pass Merchant Agent  
**Event:** ETHGlobal Agentic Markets (December 3–6, 2026 · Solo Classic Track)  
**Repository:** https://github.com/akisinauriaki-ux/feepass-ultra  
**Stack:** Solidity `0.8.26+` (Foundry, Cancun profile on Sepolia + Shanghai profile on Hedera), Uniswap `v4-core` & `v4-periphery`, `viem` v2, TypeScript Node `24.14.0`, React 19 + Vite 6.

---

## 1. Live Sepolia Deployment Context

Every observation below comes directly from writing, testing (fork kill-switch, unit, stateful invariant `fail_on_revert = true`, symbolic `check_*`), deploying, verifying, and seeding a live dynamic-fee pool on **Ethereum Sepolia (`11155111`)**:

| Component | Address / ID | Transaction Hash |
| :--- | :--- | :--- |
| `PoolManager` (canonical) | `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543` | — |
| `PositionManager` (canonical) | `0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4` | — |
| `StateView` (canonical) | `0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C` | — |
| `FeePassHook` (`CREATE2`) | `0x3f764a5960cc157d46B5455b1e85E5400BF7E080` | `0x58a5561352502e210cd7e60a889ec8d7f1ba12d70641de3bbcbcf5edbaa2c817` |
| ETH / USDC Pool (`0x800000`) | `0x58fa8575cc5a8b6e831466f0d88517a4c372d6abbc4a4c03e8209aaf119aad84` | `0x26e0f1f747f275a947f29d4eeb2bf302d23175ed2adf197f3c8daf3b55225200` |
| LP Seed (`NFT #42934`, `0.006 ETH` + `15 USDC`) | Permit2 → `modifyLiquidities` | `0x4464dfcb5d4073b3c13b2bc3aa96a09987cfb01c939d63e77d7b9d7450e51c6b` |

Hook flags enabled: **`BEFORE_INITIALIZE_FLAG | BEFORE_SWAP_FLAG`** only (no return-delta flags, no custom accounting curves).

---

## 2. What Worked Great

1. **Per-Swap Dynamic Fee Overrides (`0x800000` + `OVERRIDE_FEE_FLAG`):** Returning `lpFee | LPFeeLibrary.OVERRIDE_FEE_FLAG` straight from `beforeSwap` made implementing a 2-tier fee market (`0.05%` VIP vs `0.30%–0.80%` volatility-responsive public fee) clean, minimal, and gas-efficient without storing per-user fee overrides in pool state.
2. **Singleton `PoolManager` + `StateView` Read Ergonomics:** Reading `getSlot0(poolId)` and `getLiquidity(poolId)` through `StateView` (`0xE1Dd9c3f...37E4C`) from both our off-chain volatility agent (`agent/src/sepolia.ts`) and browser cockpit (`web/src/lib/clients.ts`) via `viem` was fast and avoided manual storage slot computation off-chain.
3. **Composable `PoolManager.donate()` via `IUnlockCallback`:** Routing 20% of off-chain VIP pass profit back to active in-range LPs without maintaining a custom staking/reward contract is a genuine superpower of v4.
4. **Fork Testing Speed in Foundry:** Running a deterministic Sepolia fork kill-switch (`--fork-block-number 12269799`) against the real `PoolManager` validated our `CREATE2` hook address bits, pool initialization (`0x800000`), and `500` vs `3000` pip swap delta in under 60 minutes from kickoff.
5. **Native ETH (`address(0)`) First-Class Support:** Skipping WETH wrapping on our `ETH / USDC` pool simplified both LP seeding (`modifyLiquidities` with `msg.value`) and user mental models.

---

## 3. Concrete Friction Points Encountered (With Severity)

### P1 — `beforeSwap` Caller Is the Router, Not the End Trader
- **What happened:** In v4, `sender` passed to `beforeSwap` is the router / unlock caller rather than the underlying EOA or agent. Any per-wallet discount hook checking `sender` directly either leaks discounts to every user sharing a router or breaks under standard aggregators.
- **How we worked around it:** We implemented a **dual EIP-712 signature** (`agentSig` over `PassTicket` + `holderSig` over a single-use swap authorization bound to the swapper's nonce) plus a live ENSv2 `hasRoles()` lookup, eliminating mempool replay and router spoofing without touching router contracts.
- **Suggested improvement:** Publish an official, audited reference library (`HookSenderAuth.sol` / EIP-712 `hookData` convention) in `v4-periphery` so wallets, aggregators, and hook authors agree on a single way to pass authenticated trader intent in `hookData`.

### P1 — `abi.decode(hookData, ...)` Is a Silent Pool-Bricking Trap
- **What happened:** A malicious or misconfigured router passing truncated, dirty-bit, or non-standard `hookData` into a hook that calls `abi.decode()` causes `beforeSwap` to revert—potentially bricking normal public swaps for non-VIP callers.
- **How we worked around it:** We enforced a strict **fixed-width 512-byte layout parsed via raw `calldataload`**, zero `abi.decode()`, plus a gas-capped external `try` call to `FeePassSubregistry.hasRoles()`. Any malformed length, dirty upper bits, invalid signature, expired ticket, or ENSv2 failure falls back cleanly to `publicDynamicFee` without reverting.
- **Suggested improvement:** Highlight this anti-pattern prominently in the official `beforeSwap` dynamic-fee tutorial and provide a safe `HookDataReader` helper library in `v4-periphery` that returns `(bool ok, ...)` instead of reverting on malformed bytes.

### P1 — `PositionManager.modifyLiquidities` Action Encoding & 3-Transaction Permit2 Dance
- **What happened:** Seeding initial `ETH / USDC` liquidity on Sepolia required a 3-step sequence:
  1. `USDC.approve(Permit2)` (`0x2282590a...f5e9`)
  2. `Permit2.approve(PositionManager, uint160, uint48)` (`0x87a9ba1d...726f`)
  3. `PositionManager.modifyLiquidities(abi.encode(actions, params), deadline)` (`0x4464dfcb...1c6b`)
  Mismatching `Actions.MINT_POSITION` / `SETTLE_PAIR` / `SWEEP` parameter tuple types fails with opaque ABI reverts unless you inspect `v4-periphery` internals line by line. Notice `SWEEP` is essential for native ETH refunds on tight price ranges.
- **Suggested improvement:** Ship a high-level `LiquidityScriptHelper.sol` in `v4-periphery` (e.g., `mintFullRangeNativePair(...)`) and decode action-plan mismatches with typed custom errors identifying which action index failed.

### P2 — Fee Units Confusion (`uint24` Pips vs Basis Points)
- **What happened:** Uniswap v4 expresses `lpFee` in **hundredths of a bip** (`1_000_000 = 100%`, so `500 = 0.05%`, `3000 = 0.30%`, `8000 = 0.80%`). Across Solidity, backend agents, and frontend codebases, engineers routinely say "bps" when `3000` is actually `30 bps` (`3000 pips`), creating a 100× off-by-one risk in UI displays and off-chain pricing calculators.
- **How we worked around it:** Explicit pip denominator `1_000_000n` in our ceiling-rounded BigInt calculator (`web/src/lib/math.ts`) and comments clarifying `500 = 0.05%`.
- **Suggested improvement:** Standardize naming on `feePips` (`ONE_HUNDRED_PERCENT_PIPS = 1_000_000`) across docs, examples, and SDK types instead of alternating between "pips", "hundredths of a bip", and "bps".

### P2 — `PoolManager.donate()` Reverts When Active Liquidity Is Zero + JIT Risk
- **What happened:** Calling `PoolManager.donate()` when a pool is momentarily out of range (`liquidity == 0`) reverts inside `PoolManager`. Additionally, unthrottled lump-sum donations invite just-in-time (JIT) single-block liquidity sniping.
- **How we worked around it:** Added an explicit `StateLibrary.getLiquidity(poolManager, poolId) > 0` pre-check inside `unlockCallback` plus anti-JIT micro-donation caps.
- **Suggested improvement:** Expose a clear doc callout (and optional `donateIfActive` helper) explaining the zero-liquidity revert condition and minimum-size / streaming donation patterns for revenue-sharing hooks.

### P2 — `HookMiner` `CREATE2` Address Prefix Parity Between `forge test` & `forge script`
- **What happened:** In `forge test`, `address(this)` is the default deployer, whereas `forge script --broadcast` routes `new Foo{salt: s}(...)` through the deterministic `CREATE2_DEPLOYER` (`0x4e59b44847b379578588920cA78FbF26c0B4956C`). Forgetting that distinction yields a mined salt that works in tests and reverts with `HookAddressNotValid` on broadcast.
- **Suggested improvement:** Add a runtime warning or separate typed helpers `HookMiner.findForBroadcast(...)` vs `HookMiner.findForTest(...)` so the deployer parameter is hard to mix up under hackathon time pressure.

### P3 — Dependency Version Alignment & Cross-Chain EVM Targets (`Cancun` vs `Shanghai`)
- **What happened:** Cloning `v4-core` and `v4-periphery` alongside `openzeppelin-contracts v5.1.0` requires pinning `evm_version = "cancun"` (for EIP-1153 transient storage used inside `PoolManager`). Because FeePass Ultra deploys a companion slashing vault on **Hedera Testnet (`296`)**—where EIP-1153 opcodes are unavailable—we had to split `foundry.toml` into separate `default` (Cancun) and `hedera` (Shanghai) profiles sharing `FeePassTypes.sol`.
- **Suggested improvement:** Publish a single machine-readable `deployments.json` per chain (containing `PoolManager`, `PositionManager`, `UniversalRouter`, `StateView`, `Permit2`, `Quoter`, plus pinned commit SHAs) inside `v4-periphery` and keep shared library contracts (`PoolId`, `Currency`) free of Cancun-only opcodes where possible.

---

## 4. Top 3 Prioritized Recommendations for the Uniswap v4 Team

| Priority | Proposal | Impact for Agentic & Hook Builders |
| :---: | :--- | :--- |
| **1** | **Official non-reverting `HookData` + EIP-712 trader-auth convention** (`HookSenderAuth.sol` + safe `calldataload` decoder) | Prevents pool-bricking `abi.decode` bugs and unlocks safe per-agent/per-wallet discounts across all routers & aggregators. |
| **2** | **Machine-readable canonical testnet/mainnet `deployments.json` + typed `PositionManager` action errors** | Cuts hours of address hunting and opaque Permit2/action-plan debugging during first deploy. |
| **3** | **First-class `HookMiner.findForBroadcast()` + `donateIfActive` streaming guide** | Eliminates the #1 `forge script` salt mismatch failure and helps hooks safely share off-chain agent revenue with LPs without JIT leakage. |

---

## 5. Summary Score & Closing Note

- **Core Protocol Design (`PoolManager`, dynamic fees, `donate`):** `9.5 / 10` — remarkably composable for autonomous agentic markets.
- **Periphery / Deployment Ergonomics (`PositionManager`, Permit2, `hookData` auth, docs):** `7.5 / 10` — powerful once mastered, with clear low-hanging wins around safe `hookData` decoding, trader-identity standards, and testnet deployment helpers.

Building a non-reverting dynamic-fee tollbooth coupled with an off-chain `x402` merchant agent and bridge-free cross-chain slashing would not have been practical on Uniswap v3 without a full fork. Uniswap v4's hook interface let us ship the complete hook cleanly, formally verify invariants, and go live on Sepolia inside a solo 72-hour sprint.
