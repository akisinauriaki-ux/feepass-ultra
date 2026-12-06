# FeePass Ultra

**Pay `$0.05` HBAR via `x402`, Cut Your Uniswap v4 Swap Fee 6× (`0.30% → 0.05%`) with 10 Scarce Auto-Pruning ENSv2 VIP Passes — Backed by a Bridge-Free Slashable Hedera Bond.**

> Built from scratch for **ETHGlobal Agentic Markets** (Dec 3–6, 2026 · Solo Classic Track · all commits strictly post-kickoff).  
> **Mandatory Uniswap v4 Developer Feedback:** see [`FEEDBACK.md`](./FEEDBACK.md).

Static Uniswap pools trap everyone: calm trading bots overpay `0.30%` on every swap, while sudden volatility lets arbitrageurs drain LPs. **FeePass Ultra** fixes both and operates as an autonomous, self-funding merchant agent across **Ethereum Sepolia** and **Hedera Testnet**:
- Sells strictly **10 scarce live ENSv2 VIP slots** (`vip-1.feepass.eth` … `vip-10.feepass.eth`) per 10-minute window on a smooth `$0.05 → $0.25` Hedera `x402` bonding curve (max 1 slot per wallet via Seine Net anti-hoarding).
- Shields LPs with a Winsorized MAD / CUSUM hysteresis volatility engine (`0.30% → 0.80%` surge public fee, `16×` VIP delta, shortened `120s` TTL) + micro `PoolManager.donate()` LP revenue share.
- Stakes its own HBAR in **`HonestyBondVault`** on Hedera Testnet (`296`). Because both chains share the **byte-identical Sepolia EIP-712 `DOMAIN_SEPARATOR`**, if the agent ever double-signs a slot or prints Slot `#11`, **anyone can slash its bond on Hedera with zero cross-chain bridge** (`80%` permanently burned / `20%` whistleblower bounty).

---

## Live Links & Demo

- **Repository:** https://github.com/akisinauriaki-ux/feepass-ultra
- **Live Cockpit (HTTPS):** https://akisinauriaki-ux.github.io/feepass-ultra/ *(auto-connected to the live Render `x402` agent, with automatic fallback to direct Sepolia + Hedera RPC & Mirror Node reads)*
- **Live x402 Agent API (HTTPS):** https://feepass-ultra-agent.onrender.com ([`/readyz`](https://feepass-ultra-agent.onrender.com/readyz) · [`/v1/quote`](https://feepass-ultra-agent.onrender.com/v1/quote) · [`/v1/ledger`](https://feepass-ultra-agent.onrender.com/v1/ledger) · [`render.yaml`](./render.yaml))
- **Uniswap v4 DX Feedback:** [`FEEDBACK.md`](./FEEDBACK.md)

---

## Architecture (Zero-Bridge Cross-Chain Triangle)

```mermaid
flowchart LR
  Trader["Trader / Agent Wallet"]
  UI["web/ Single-Viewport Cockpit\n(React + Vite + viem)"]
  Agent["agent/ Autonomous x402 Merchant\n(SQLite WAL Outbox + 3-State CB\n+ Winsorized MAD/CUSUM Vol Engine)"]
  HederaX402["Hedera Testnet x402\nExact HBAR Settlement\nAccount 0.0.11718267"]
  HCS["Hedera Consensus Service\nImmutable Audit Topic\n0.0.11730387"]
  Vault["HonestyBondVault (Hedera 296)\n5 HBAR Active Bond\n80% Burn / 20% Bounty"]
  ENS["FeePassSubregistry (Sepolia)\nENSv2 EAC VIP_ROLE = 1<<64\nvip-1..10.feepass.eth"]
  Hook["FeePassHook (Sepolia v4)\n0.05% VIP vs 0.30%–0.80% Public\n512B calldataload · Never Reverts"]

  Trader --> UI
  UI -- "PUT /v1/passes/:nonce (HTTP 402)" --> Agent
  Trader -- "x402 HBAR payment" --> HederaX402
  HederaX402 -- "verify & settle" --> Agent
  Agent -- "mintSlot / auto pruneSlot" --> ENS
  Agent -- "PASS_ISSUED / PRUNED / REGIME" --> HCS
  Agent -- "512B dual EIP-712 PassTicket" --> Trader
  Trader -- "Uniswap v4 swap(hookData)" --> Hook
  Hook -- "gas-capped try hasRoles()" --> ENS
  Trader -. "Double-sign / Slot #11 proof\n(zero bridge — same DOMAIN_SEPARATOR)" .-> Vault
```

---

## Live Deployed Testnet Contracts & Verified Receipts

| Chain | Component | Address / ID | Explorer / TX Proof |
| :--- | :--- | :--- | :--- |
| **Sepolia (`11155111`)** | `FeePassHook` (`BEFORE_INITIALIZE \| BEFORE_SWAP`) | `0x3f764a5960cc157d46B5455b1e85E5400BF7E080` | [Etherscan](https://sepolia.etherscan.io/address/0x3f764a5960cc157d46B5455b1e85E5400BF7E080) · [Deploy TX](https://sepolia.etherscan.io/tx/0x58a5561352502e210cd7e60a889ec8d7f1ba12d70641de3bbcbcf5edbaa2c817) |
| **Sepolia (`11155111`)** | `FeePassSubregistry` (ENSv2 EAC) | `0x6a17893aB76a2802a638c8De16a8CB758BeEa479` | [Blockscout](https://eth-sepolia.blockscout.com/address/0x6a17893aB76a2802a638c8De16a8CB758BeEa479) · [Deploy TX](https://sepolia.etherscan.io/tx/0x8ecfca18d5cf59bcb5fb9837f0e96338e5a52e9a72d5cd72988624f73a5e8bf0) |
| **Sepolia (`11155111`)** | Uniswap v4 Pool (`ETH / USDC`, `0x800000`) | `0x58fa8575cc5a8b6e831466f0d88517a4c372d6abbc4a4c03e8209aaf119aad84` | [Init TX](https://sepolia.etherscan.io/tx/0x26e0f1f747f275a947f29d4eeb2bf302d23175ed2adf197f3c8daf3b55225200) · [Broadcast](./broadcast/DeploySepolia.s.sol/11155111/run-latest.json) |
| **Sepolia (`11155111`)** | Seeded LP Position (`NFT #42934`, `0.006 ETH` + `15 USDC`) | `liq = 1150908910535` | [Seed TX](https://sepolia.etherscan.io/tx/0x4464dfcb5d4073b3c13b2bc3aa96a09987cfb01c939d63e77d7b9d7450e51c6b) · [Broadcast](./broadcast/SeedLiquidity.s.sol/11155111/run-latest.json) |
| **Hedera Testnet (`296`)** | `HonestyBondVault` (`5 HBAR` Active Bond) | `0xD4CbD66B54b1F5e0D1DC23045f2ecAC6A628150b` | [HashScan](https://hashscan.io/testnet/contract/0xD4CbD66B54b1F5e0D1DC23045f2ecAC6A628150b) · [Deploy TX](https://hashscan.io/testnet/transaction/0x3054c56472fdc8efc5597223883cc8196aef60e9066024cec17b9c9fef4b33e0) · [Broadcast](./broadcast/DeployHedera.s.sol/296/run-latest.json) |
| **Hedera Testnet (`296`)** | Agent Account (`x402` Payee) | `0.0.11718267` | [HashScan Account](https://hashscan.io/testnet/account/0.0.11718267) |
| **Hedera Testnet (`296`)** | HCS Immutable Profit / Lifecycle Topic | `0.0.11730387` | [HashScan Topic](https://hashscan.io/testnet/topic/0.0.11730387) |
| **Hedera Testnet (`296`)** | Verified `x402` Live Pass Payment (`1.0372 HBAR`) | `0.0.11718267@1796397356.139622058` | [HashScan TX](https://hashscan.io/testnet/transaction/0.0.11718267-1796397356-139622058) |
| **Sepolia (`11155111`)** | Verified ENSv2 Live `vip-1` Mint (logged in HCS `#1`) | `0x8b2616d4...2efb4a7` | [Etherscan TX](https://sepolia.etherscan.io/tx/0x8b2616d44785f75dde160f6c22f518541fd7ddd109e65bb14387269f52efb4a7) |

- **Cross-Chain Shared EIP-712 `DOMAIN_SEPARATOR` (Verified Byte-Identical on Sepolia `FeePassHook`, Hedera `HonestyBondVault`, and TypeScript Agent):**  
  `0x901ce892039d1bcb9b15f979a463cfd02099510c6ee114e1da8b2d963e5082d8`

---

## Sponsor Track Alignment

| Track | How FeePass Ultra Qualifies |
| :--- | :--- |
| **Uniswap v4** | Live Sepolia dynamic-fee hook (`BEFORE_INITIALIZE \| BEFORE_SWAP`, `0x800000`), `StateView` telemetry, seeded ETH/USDC LP position (`#42934`), `PoolManager.donate()` LP revenue share, never-brick 512B `calldataload` `hookData`, plus detailed [`FEEDBACK.md`](./FEEDBACK.md). |
| **ENSv2** | Live `FeePassSubregistry` using nybble-packed Enhanced Access Control (`VIP_ROLE = 1 << 64`), real mint & auto-prune lifecycle for `vip-1..10.feepass.eth`, gas-capped `hasRoles()` inside `beforeSwap`, and live single-viewport HTTPS verification UI (`web/`). |
| **Hedera (Autonomous Agent + `x402` + HCS)** | Self-facilitated `@x402/hedera` v2 exact-HBAR revenue endpoint, immutable HCS audit topic (`0.0.11730387`), Shanghai-compatible native 8-decimal tinybar `HonestyBondVault` (`296`) with 4 pure-math bridge-free slashing crimes (`slashEquivocation`, `slashIllegalSlot`, `slashCapBreach`, `slashBadTerms`), and live Mirror Node books. |

---

## 10-Slot Scarcity Curve & Unit Economics

| Slot # | Calm Price (USD in HBAR) | Surge Price (USD in HBAR) | Calm TTL / Surge TTL | Swap Saving on `$100` (`0.30% → 0.05%`) |
| :---: | :---: | :---: | :---: | :---: |
| **1 – 2** | `$0.05` / `$0.06` | `$0.15` / `$0.18` | `585s` / `120s` | `+$0.25` gross (`+$0.20` / `+$0.19` net) |
| **3 – 4** | `$0.07` / `$0.08` | `$0.21` / `$0.24` | `585s` / `120s` | `+$0.25` gross (`+$0.18` / `+$0.17` net) |
| **5 – 6** | `$0.10` / `$0.12` | `$0.28` / `$0.32` | `585s` / `120s` | `+$0.25` gross (`+$0.15` / `+$0.13` net) |
| **7 – 8** | `$0.15` / `$0.18` | `$0.36` / `$0.40` | `585s` / `120s` | `+$0.25` gross (`+$0.10` / `+$0.07` net) |
| **9 – 10** | `$0.21` / `$0.25` | `$0.45` / `$0.50` | `585s` / `120s` | `+$0.25` gross (`+$0.04` / `$0.00` net) |

*During volatility **SURGE** (`0.80%` public fee vs `0.05%` VIP = **16× cheaper**), a `$100` swap saves `$0.75` gross (`+$0.60` net on Slot #1).*

---

## Repository Layout

```text
feepass-ultra/
├── src/                  # Solidity contracts (FeePassHook, FeePassSubregistry, FeePassTypes, HonestyBondVault)
├── test/                 # Foundry unit, stateful invariant, Halmos check_* symbolic & Sepolia fork kill-switch suites
├── script/               # Sepolia CREATE2 HookMiner, LP seed, and Hedera Testnet deployment scripts
├── broadcast/            # Verified on-chain broadcast run-latest.json receipts (Sepolia + Hedera + LP Seed)
├── agent/                # Autonomous Node 24 TypeScript x402 merchant agent (SQLite WAL, CB, MAD/CUSUM, HCS)
├── web/                  # Single-viewport React + Vite + Tailwind + viem live cockpit
├── render.yaml           # One-click Render HTTPS deployment blueprint for agent/
├── FEEDBACK.md           # Uniswap v4 developer experience feedback (mandatory track deliverable)
└── foundry.toml          # Dual EVM profiles: default (Cancun / Sepolia) & hedera (Shanghai / 296)
```

---

## Security & Engineering Invariants

1. **Never-Brick `beforeSwap`:** Fixed-width 512-byte raw `calldataload` (zero `abi.decode()`), gas-capped `try` call to ENSv2, graceful fallback to `publicDynamicFee`.
2. **Router-Safe Dual EIP-712 Auth:** Binds both `agentSig` (`PassTicket`) and `holderSig` (single-use swap nonce) so routers/mempool observers cannot spoof VIP slots.
3. **Bridge-Free Slashing (4 Pure-Math Crimes):** `slashEquivocation` (canonical sorted `(lo, hi)` anti-replay), `slashIllegalSlot` (`slotId > 10`), `slashCapBreach`, and `slashBadTerms` — persistent `ReentrancyGuard` (zero EIP-1153 opcodes on Hedera), 80% permanent in-vault burn (prevents self-slashing refund attack), 20% pull-fallback whistleblower bounty.
4. **Crash-Safe Agent Outbox & Backpressure:** SQLite WAL idempotent outbox (`PAID → ENS_MINTED → ISSUED → PRUNED`), single-flight deduplication on `clientNonce` & `hedera_tx_hash`, strict `422` conflict on mismatched holder, and **3-state circuit breaker returning `HTTP 503` strictly before `HTTP 402`**.
5. **Hardened HTTP Boundary:** 64 KiB body cap, prototype-pollution key rejection (`__proto__`/`constructor`/`prototype`), bounded sliding-window rate limits, constant-time `X-Demo-Token` auth when live slash demo is armed, Slowloris timeouts, and secret redaction in logs.

---

## Quickstart (Contracts, Agent & Web Cockpit)

### 1. Smart Contracts (Foundry)
```bash
# Install Solidity dependencies
forge install foundry-rs/forge-std Uniswap/v4-core --no-git
git clone --depth 1 https://github.com/Uniswap/v4-periphery.git lib/v4-periphery
git clone --depth 1 --branch v5.1.0 https://github.com/OpenZeppelin/openzeppelin-contracts.git lib/openzeppelin-contracts

# Compile Sepolia (Cancun) + Hedera (Shanghai) profiles
forge build --sizes
FOUNDRY_PROFILE=hedera forge build src/HonestyBondVault.sol --sizes

# Run unit + stateful invariant + symbolic check_* suite
forge test -vv

# Run live Sepolia fork Hour-1 Kill-Switch
forge test --match-contract SepoliaForkKillSwitchTest \
  --fork-url https://ethereum-sepolia-rpc.publicnode.com \
  --fork-block-number 12269799 -vv
```

### 2. Autonomous `x402` Agent (`agent/`)
```bash
cd agent
npm ci
npm run typecheck
npm test          # 9/9 E2E & hardening tests (domain parity, CUSUM vol, CB, boot reconcile, security)
npm run build

# Copy ../.env.example -> ../.env with Sepolia & Hedera testnet keys, then start:
npm start         # listens on http://0.0.0.0:8787
```

Request an `x402` HTTP `402 Payment Required` invoice for the next VIP slot:
```bash
curl -i -X PUT "https://feepass-ultra-agent.onrender.com/v1/passes/my-unique-nonce-001" \
  -H "Content-Type: application/json" \
  -d '{"holder":"0xb4e87845be368d140d06dd45F8C520824F6adB46"}'
```

### 3. Single-Viewport Live Cockpit (`web/`)
```bash
cd web
npm ci
npm run typecheck
npm run build     # outputs static bundle to web/dist/
npm run dev       # http://localhost:5173 (connects directly to Sepolia + Hedera RPC; pass ?agent=... for live x402)
```

---

## Canonical External Dependencies

| Network | Contract | Address |
| :--- | :--- | :--- |
| Sepolia (`11155111`) | Uniswap v4 `PoolManager` | `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543` |
| Sepolia (`11155111`) | Uniswap v4 `PositionManager` | `0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4` |
| Sepolia (`11155111`) | Uniswap v4 `StateView` | `0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C` |
| Sepolia (`11155111`) | Circle `USDC` | `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` |
| Sepolia (`11155111`) | Chainlink `ETH / USD` Price Feed | `0x694AA1769357215DE4FAC081bf1f309aDC325306` |
| Sepolia (`11155111`) | ENSv2 `ETHRegistry` | `0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4` |
| Sepolia (`11155111`) | ENSv2 `ENSV2Resolver` | `0x1cF3989ED3E5EC3cB1d731fC3777323813b61aCf` |
| Hedera Testnet (`296`) | JSON-RPC Relay / Mirror Node | `https://testnet.hashio.io/api` · `https://testnet.mirrornode.hedera.com` |

## License

[MIT](./LICENSE)
