import {
  createPublicClient,
  createWalletClient,
  fallback,
  getAddress,
  http,
  keccak256,
  toBytes,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { FEE_PASS_HOOK_ABI, FEE_PASS_SUBREGISTRY_ABI, STATE_VIEW_ABI } from "./abis.js";
import {
  CANONICAL_SEPOLIA_STATE_VIEW,
  EXPECTED_DOMAIN_SEPARATOR,
  MAX_SLOTS,
  TIMEOUTS_MS,
  VIP_ROLE,
  type AgentConfig,
} from "./config.js";
import { errorMessage, logJson, withRetry, withTimeout } from "./utils.js";
import { sqrtPriceX96ToEthUsd, type PriceSample } from "./volatility.js";

export interface PoolSnapshot {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  midPriceEthUsd: number;
  publicDynamicFee: number;
  blockNumber: bigint;
}

export interface SepoliaHealth {
  ok: boolean;
  blockNumber: string | null;
  hookCodePresent: boolean;
  subregistryCodePresent: boolean;
  domainSeparatorMatch: boolean;
  error: string | null;
}

export interface OnChainSlotState {
  slotId: number;
  slotLabel: string;
  owner: Address | null;
  expiry: number;
}

export interface SepoliaAdapter {
  readonly ensOperatorAddress: Address;
  readonly deployerAddress: Address;
  getPoolSnapshot(): Promise<PoolSnapshot>;
  preseedHistoricalPrices(maxBlocks?: number): Promise<PriceSample[]>;
  readActiveEnsSlots?(): Promise<OnChainSlotState[]>;
  mintEnsSlot(label: string, holder: Address, expirySec: number): Promise<Hex>;
  pruneEnsSlot(label: string): Promise<Hex>;
  setDynamicPublicFee(newFeeBps: number): Promise<Hex>;
  checkHealth(): Promise<SepoliaHealth>;
}

const GAS_SAFETY_NUMERATOR = 125n; // 1.25x gas safety buffer [go_relayer_viem_wagmi-p4-005 | p.109]
const GAS_SAFETY_DENOMINATOR = 100n;

/**
 * Sepolia viem adapter with:
 * 1. Strict single-writer serialized nonce queues with local monotonic nonce tracking
 *    [evm_yul_gas_compendium-p1-014 | p.71] (prevents stale-replica nonce collisions).
 * 2. Mandatory simulateContract() pre-flight + 1.25x gas safety buffer
 *    [go_relayer_viem_wagmi-p3-001 | p.43] [go_relayer_viem_wagmi-p4-005 | p.109].
 * 3. Replace-By-Fee onReplaced receipt lifecycle tracking [go_relayer_viem_wagmi-p4-006 | p.111].
 */
export class SepoliaClient implements SepoliaAdapter {
  private readonly publicClient: PublicClient;
  private readonly ensWalletClient: WalletClient;
  private readonly deployerWalletClient: WalletClient;
  private readonly ensAccount: PrivateKeyAccount;
  private readonly deployerAccount: PrivateKeyAccount;
  private readonly hookAddress: Address;
  private readonly subregistryAddress: Address;
  private readonly poolId: Hex;

  // Single-writer serialized execution chains + local monotonic nonce allocators
  private ensQueue: Promise<unknown> = Promise.resolve();
  private deployerQueue: Promise<unknown> = Promise.resolve();
  private ensNextNonce: number | null = null;
  private deployerNextNonce: number | null = null;

  public readonly ensOperatorAddress: Address;
  public readonly deployerAddress: Address;

  constructor(config: AgentConfig) {
    this.hookAddress = config.SEPOLIA_FEEPASS_HOOK;
    this.subregistryAddress = config.SEPOLIA_SUBREGISTRY;
    this.poolId = config.SEPOLIA_POOL_ID;

    this.ensAccount = privateKeyToAccount(config.ENS_OPERATOR_KEY);
    this.deployerAccount = privateKeyToAccount(config.SEPOLIA_DEPLOYER_KEY);
    this.ensOperatorAddress = this.ensAccount.address;
    this.deployerAddress = this.deployerAccount.address;

    const isLocalRpc =
      config.SEPOLIA_RPC_URL.includes("127.0.0.1") || config.SEPOLIA_RPC_URL.includes("localhost");
    const fallbackUrl =
      config.SEPOLIA_RPC_FALLBACK_URL ??
      (!isLocalRpc && !config.SEPOLIA_RPC_URL.includes("publicnode.com")
        ? "https://ethereum-sepolia-rpc.publicnode.com"
        : undefined);
    // Multi-RPC fallback transport for read/write resilience [go_relayer_viem_wagmi-p2-007 | p.28]
    const transport = fallbackUrl
      ? fallback(
          [
            http(config.SEPOLIA_RPC_URL, { retryCount: 0 }),
            http(fallbackUrl, { retryCount: 0 }),
          ],
          { rank: true },
        )
      : http(config.SEPOLIA_RPC_URL, { retryCount: 0 });
    this.publicClient = createPublicClient({ chain: sepolia, transport });
    this.ensWalletClient = createWalletClient({
      account: this.ensAccount,
      chain: sepolia,
      transport,
    });
    this.deployerWalletClient = createWalletClient({
      account: this.deployerAccount,
      chain: sepolia,
      transport,
    });
  }

  private enqueueEns<T>(task: () => Promise<T>): Promise<T> {
    const run = this.ensQueue.then(task, task);
    this.ensQueue = run.catch(() => undefined);
    return run;
  }

  private enqueueDeployer<T>(task: () => Promise<T>): Promise<T> {
    const run = this.deployerQueue.then(task, task);
    this.deployerQueue = run.catch(() => undefined);
    return run;
  }

  private async allocateNonce(account: PrivateKeyAccount, kind: "ens" | "deployer"): Promise<number> {
    const pending = await this.publicClient.getTransactionCount({
      address: account.address,
      blockTag: "pending",
    });
    const local = kind === "ens" ? this.ensNextNonce : this.deployerNextNonce;
    return local !== null ? Math.max(pending, local) : pending;
  }

  private advanceNonce(kind: "ens" | "deployer", usedNonce: number): void {
    if (kind === "ens") {
      this.ensNextNonce = usedNonce + 1;
    } else {
      this.deployerNextNonce = usedNonce + 1;
    }
  }

  private resetNonce(kind: "ens" | "deployer"): void {
    if (kind === "ens") {
      this.ensNextNonce = null;
    } else {
      this.deployerNextNonce = null;
    }
  }

  private async waitForConfirmedHash(initialHash: Hex, label: string): Promise<Hex> {
    let finalHash = initialHash;
    const receipt = await this.publicClient.waitForTransactionReceipt({
      hash: initialHash,
      confirmations: 1,
      timeout: TIMEOUTS_MS.sepoliaWrite - 2_000,
      onReplaced: (replacement) => {
        finalHash = replacement.transaction.hash;
        logJson("warn", "sepolia_tx_replaced", {
          label,
          reason: replacement.reason,
          oldHash: initialHash,
          newHash: finalHash,
        });
      },
    });
    if (receipt.status !== "success") {
      throw new Error(`${label} reverted on-chain in tx ${finalHash}`);
    }
    return finalHash;
  }

  public async getPoolSnapshot(): Promise<PoolSnapshot> {
    return withRetry(
      () =>
        withTimeout(
          async () => {
            const [blockNumber, slot0, liquidity, publicFee] = await Promise.all([
              this.publicClient.getBlockNumber(),
              this.publicClient.readContract({
                address: CANONICAL_SEPOLIA_STATE_VIEW,
                abi: STATE_VIEW_ABI,
                functionName: "getSlot0",
                args: [this.poolId],
              }),
              this.publicClient.readContract({
                address: CANONICAL_SEPOLIA_STATE_VIEW,
                abi: STATE_VIEW_ABI,
                functionName: "getLiquidity",
                args: [this.poolId],
              }),
              this.publicClient.readContract({
                address: this.hookAddress,
                abi: FEE_PASS_HOOK_ABI,
                functionName: "publicDynamicFee",
              }),
            ]);

            const [sqrtPriceX96, tick] = slot0;
            return {
              sqrtPriceX96,
              tick: Number(tick),
              liquidity,
              midPriceEthUsd: sqrtPriceX96ToEthUsd(sqrtPriceX96),
              publicDynamicFee: Number(publicFee),
              blockNumber,
            };
          },
          TIMEOUTS_MS.sepoliaRead,
          "Sepolia getPoolSnapshot",
        ),
      { label: "Sepolia getPoolSnapshot" },
    );
  }

  public async preseedHistoricalPrices(maxBlocks = 20): Promise<PriceSample[]> {
    const samples: PriceSample[] = [];
    try {
      const latestBlock = await withTimeout(
        () => this.publicClient.getBlockNumber(),
        TIMEOUTS_MS.sepoliaRead,
        "Sepolia getBlockNumber",
      );
      const latestNowSec = Math.floor(Date.now() / 1000);
      const startBlock = latestBlock > BigInt(maxBlocks) ? latestBlock - BigInt(maxBlocks) : 1n;

      const step = Math.max(1, Math.floor(maxBlocks / 5));
      for (let b = startBlock; b <= latestBlock; b += BigInt(step)) {
        try {
          const slot0 = await withTimeout(
            () =>
              this.publicClient.readContract({
                address: CANONICAL_SEPOLIA_STATE_VIEW,
                abi: STATE_VIEW_ABI,
                functionName: "getSlot0",
                args: [this.poolId],
                blockNumber: b,
              }),
            TIMEOUTS_MS.sepoliaRead,
            "Sepolia historical slot0",
          );
          const price = sqrtPriceX96ToEthUsd(slot0[0]);
          if (price > 0) {
            const blocksAgo = Number(latestBlock - b);
            samples.push({
              timestampSec: latestNowSec - blocksAgo * 12,
              midPrice: price,
            });
          }
        } catch {
          // Non-archive RPCs may prune historical state; gracefully skip older blocks
        }
      }
    } catch {
      // Cold-start fallback handled deterministically by VolatilityEngine (CALM 3000 bps)
    }
    return samples;
  }

  public async mintEnsSlot(label: string, holder: Address, expirySec: number): Promise<Hex> {
    const checksummedHolder = getAddress(holder);
    return this.enqueueEns(async () => {
      try {
        return await withTimeout(
          async () => {
            const { request } = await this.publicClient.simulateContract({
              account: this.ensAccount,
              address: this.subregistryAddress,
              abi: FEE_PASS_SUBREGISTRY_ABI,
              functionName: "mintSlot",
              args: [label, checksummedHolder, VIP_ROLE, BigInt(expirySec)],
            });
            const estimatedGas = await this.publicClient.estimateContractGas({
              account: this.ensAccount,
              address: this.subregistryAddress,
              abi: FEE_PASS_SUBREGISTRY_ABI,
              functionName: "mintSlot",
              args: [label, checksummedHolder, VIP_ROLE, BigInt(expirySec)],
            });
            const gas = (estimatedGas * GAS_SAFETY_NUMERATOR) / GAS_SAFETY_DENOMINATOR;
            const nonce = await this.allocateNonce(this.ensAccount, "ens");
            const hash = await this.ensWalletClient.writeContract({
              ...request,
              account: this.ensAccount,
              chain: sepolia,
              gas,
              nonce,
            });
            this.advanceNonce("ens", nonce);
            return await this.waitForConfirmedHash(hash, `Sepolia mintSlot(${label})`);
          },
          TIMEOUTS_MS.sepoliaWrite,
          `Sepolia mintSlot(${label})`,
        );
      } catch (err) {
        this.resetNonce("ens");
        throw err;
      }
    });
  }

  public async pruneEnsSlot(label: string): Promise<Hex> {
    return this.enqueueEns(async () => {
      try {
        return await withTimeout(
          async () => {
            const { request } = await this.publicClient.simulateContract({
              account: this.ensAccount,
              address: this.subregistryAddress,
              abi: FEE_PASS_SUBREGISTRY_ABI,
              functionName: "pruneSlot",
              args: [label],
            });
            const estimatedGas = await this.publicClient.estimateContractGas({
              account: this.ensAccount,
              address: this.subregistryAddress,
              abi: FEE_PASS_SUBREGISTRY_ABI,
              functionName: "pruneSlot",
              args: [label],
            });
            const gas = (estimatedGas * GAS_SAFETY_NUMERATOR) / GAS_SAFETY_DENOMINATOR;
            const nonce = await this.allocateNonce(this.ensAccount, "ens");
            const hash = await this.ensWalletClient.writeContract({
              ...request,
              account: this.ensAccount,
              chain: sepolia,
              gas,
              nonce,
            });
            this.advanceNonce("ens", nonce);
            return await this.waitForConfirmedHash(hash, `Sepolia pruneSlot(${label})`);
          },
          TIMEOUTS_MS.sepoliaWrite,
          `Sepolia pruneSlot(${label})`,
        );
      } catch (err) {
        this.resetNonce("ens");
        throw err;
      }
    });
  }

  public async setDynamicPublicFee(newFeeBps: number): Promise<Hex> {
    return this.enqueueDeployer(async () => {
      try {
        return await withTimeout(
          async () => {
            const { request } = await this.publicClient.simulateContract({
              account: this.deployerAccount,
              address: this.hookAddress,
              abi: FEE_PASS_HOOK_ABI,
              functionName: "setDynamicPublicFee",
              args: [newFeeBps],
            });
            const estimatedGas = await this.publicClient.estimateContractGas({
              account: this.deployerAccount,
              address: this.hookAddress,
              abi: FEE_PASS_HOOK_ABI,
              functionName: "setDynamicPublicFee",
              args: [newFeeBps],
            });
            const gas = (estimatedGas * GAS_SAFETY_NUMERATOR) / GAS_SAFETY_DENOMINATOR;
            const nonce = await this.allocateNonce(this.deployerAccount, "deployer");
            const hash = await this.deployerWalletClient.writeContract({
              ...request,
              account: this.deployerAccount,
              chain: sepolia,
              gas,
              nonce,
            });
            this.advanceNonce("deployer", nonce);
            return await this.waitForConfirmedHash(hash, `Sepolia setDynamicPublicFee(${newFeeBps})`);
          },
          TIMEOUTS_MS.sepoliaWrite,
          `Sepolia setDynamicPublicFee(${newFeeBps})`,
        );
      } catch (err) {
        this.resetNonce("deployer");
        throw err;
      }
    });
  }

  public async readActiveEnsSlots(): Promise<OnChainSlotState[]> {
    const zero = "0x0000000000000000000000000000000000000000";
    return withTimeout(
      async () => {
        const calls = Array.from({ length: MAX_SLOTS }, (_, i) => {
          const id = BigInt(keccak256(toBytes(`vip-${i + 1}`)));
          return [
            {
              address: this.subregistryAddress,
              abi: FEE_PASS_SUBREGISTRY_ABI,
              functionName: "getOwner" as const,
              args: [id],
            },
            {
              address: this.subregistryAddress,
              abi: FEE_PASS_SUBREGISTRY_ABI,
              functionName: "getExpiry" as const,
              args: [id],
            },
          ];
        }).flat();
        const results = await this.publicClient.multicall({
          allowFailure: false,
          contracts: calls,
        });
        const out: OnChainSlotState[] = [];
        for (let i = 0; i < MAX_SLOTS; i += 1) {
          const ownerRaw = results[i * 2] as Address;
          const expiryRaw = results[i * 2 + 1] as bigint;
          out.push({
            slotId: i + 1,
            slotLabel: `vip-${i + 1}`,
            owner: ownerRaw.toLowerCase() === zero ? null : getAddress(ownerRaw),
            expiry: Number(expiryRaw),
          });
        }
        return out;
      },
      TIMEOUTS_MS.sepoliaRead,
      "Sepolia readActiveEnsSlots",
    );
  }

  public async checkHealth(): Promise<SepoliaHealth> {
    try {
      return await withTimeout(
        async () => {
          const [blockNumber, hookCode, subCode, domainSep] = await Promise.all([
            this.publicClient.getBlockNumber(),
            this.publicClient.getCode({ address: this.hookAddress }),
            this.publicClient.getCode({ address: this.subregistryAddress }),
            this.publicClient.readContract({
              address: this.hookAddress,
              abi: FEE_PASS_HOOK_ABI,
              functionName: "DOMAIN_SEPARATOR",
            }),
          ]);
          const hookCodePresent = Boolean(hookCode && hookCode !== "0x");
          const subregistryCodePresent = Boolean(subCode && subCode !== "0x");
          const domainSeparatorMatch =
            domainSep.toLowerCase() === EXPECTED_DOMAIN_SEPARATOR.toLowerCase();
          return {
            ok: hookCodePresent && subregistryCodePresent && domainSeparatorMatch,
            blockNumber: blockNumber.toString(),
            hookCodePresent,
            subregistryCodePresent,
            domainSeparatorMatch,
            error: null,
          };
        },
        TIMEOUTS_MS.sepoliaRead,
        "Sepolia checkHealth",
      );
    } catch (err) {
      return {
        ok: false,
        blockNumber: null,
        hookCodePresent: false,
        subregistryCodePresent: false,
        domainSeparatorMatch: false,
        error: errorMessage(err),
      };
    }
  }
}
