import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const agentRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(agentRoot, "..");

// Load agent/.env first if present, then fall back to repo/.env (never overwrites existing process.env)
for (const candidate of [path.join(agentRoot, ".env"), path.join(repoRoot, ".env")]) {
  if (existsSync(candidate)) {
    loadDotenv({ path: candidate, override: false });
  }
}

export const CANONICAL_SEPOLIA_POOL_MANAGER: Address = "0xE03A1074c86CFeDd5C142C4F04F1a1536e203543";
export const CANONICAL_SEPOLIA_STATE_VIEW: Address = "0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C";
export const CANONICAL_SEPOLIA_USDC: Address = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
export const EXPECTED_DOMAIN_SEPARATOR: Hex =
  "0x901ce892039d1bcb9b15f979a463cfd02099510c6ee114e1da8b2d963e5082d8";

export const VIP_ROLE = 1n << 64n;
export const VIP_FEE_BPS = 500;
export const CALM_PUBLIC_FEE_BPS = 3000;
export const SURGE_PUBLIC_FEE_BPS = 8000;
export const CALM_TTL_SEC = 585;
export const SURGE_TTL_SEC = 120;
export const MAX_SLOTS = 10;
export const WINDOW_DURATION_SEC = 600;

export const MAX_NOTIONAL_0 = 10_000_000_000_000_000_000n; // 10 ETH (18 dec)
export const MAX_NOTIONAL_1 = 25_000_000_000n; // 25,000 USDC (6 dec)

// Strict Per-Call AbortController Timeouts (Spec §4)
export const TIMEOUTS_MS = {
  x402Settle: 8_000,
  hcsLog: 5_000,
  volFeed: 3_000,
  sepoliaRead: 4_000,
  sepoliaWrite: 25_000,
} as const;

// Hard Retry Schedule (Spec §4: 3 retries, 500ms -> 1500ms -> 3500ms)
export const RETRY_DELAYS_MS = [500, 1_500, 3_500] as const;

const addressSchema = z.string().refine((v) => isAddress(v), "Invalid EVM address").transform((v) => getAddress(v));
const hex32Schema = z
  .string()
  .refine((v) => isHex(v) && v.length === 66, "Expected 32-byte 0x hex")
  .transform((v) => v as Hex);
const privateKeySchema = z
  .string()
  .transform((v) => (v.startsWith("0x") ? v : `0x${v}`))
  .refine((v) => isHex(v) && v.length === 66, "Expected 32-byte private key")
  .transform((v) => v as Hex);
const boolStringSchema = (defaultVal: "true" | "false") =>
  z
    .enum(["true", "false"])
    .default(defaultVal)
    .transform((v) => v === "true");

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  HOST: z.string().default("0.0.0.0"),
  PUBLIC_BASE_URL: z.string().url().optional(),
  SQLITE_PATH: z.string().default(path.join(agentRoot, "data", "feepass.db")),

  SEPOLIA_RPC_URL: z.string().url(),
  SEPOLIA_RPC_FALLBACK_URL: z.string().url().optional(),
  SEPOLIA_DEPLOYER_KEY: privateKeySchema,
  ENS_OPERATOR_KEY: privateKeySchema,
  PASS_SIGNER_KEY: privateKeySchema,

  // Slash-demo trust-boundary guard: defaults to safe showcase signer unless explicitly armed
  DEMO_CHEAT_SIGNER_KEY: privateKeySchema.optional(),
  ALLOW_LIVE_BOND_SLASH_DEMO: boolStringSchema("false"),
  DEMO_CHEAT_TOKEN: z.string().min(8).optional(),

  SEPOLIA_FEEPASS_HOOK: addressSchema.default("0x3f764a5960cc157d46B5455b1e85E5400BF7E080"),
  SEPOLIA_SUBREGISTRY: addressSchema.default("0x6a17893aB76a2802a638c8De16a8CB758BeEa479"),
  SEPOLIA_POOL_ID: hex32Schema.default(
    "0x58fa8575cc5a8b6e831466f0d88517a4c372d6abbc4a4c03e8209aaf119aad84",
  ),

  HEDERA_RPC_URL: z.string().url().default("https://testnet.hashio.io/api"),
  HEDERA_MIRROR_URL: z.string().url().default("https://testnet.mirrornode.hedera.com"),
  HEDERA_ACCOUNT_ID: z.string().regex(/^\d+\.\d+\.\d+$/, "Invalid Hedera account ID (0.0.x)"),
  HEDERA_DEPLOYER_KEY: z.string().min(32, "Missing HEDERA_DEPLOYER_KEY"),
  HEDERA_HONESTY_VAULT: addressSchema.default("0xD4CbD66B54b1F5e0D1DC23045f2ecAC6A628150b"),
  HEDERA_HCS_TOPIC_ID: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),

  // FinOps, rate-limiting & volatility parameters
  BASE_RESERVE_CAP_TINYBAR: z.coerce.number().int().positive().default(50_000_000), // 0.5 HBAR hourly base reserve
  FALLBACK_HBAR_USD: z.coerce.number().positive().default(0.18),
  VOL_POLL_INTERVAL_MS: z.coerce.number().int().min(5_000).default(30_000),
  PRUNE_POLL_INTERVAL_MS: z.coerce.number().int().min(5_000).default(15_000),
  RATE_LIMIT_PASS_PER_MIN: z.coerce.number().int().min(1).max(600).default(30),
  RATE_LIMIT_CHEAT_PER_MIN: z.coerce.number().int().min(1).max(60).default(5),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  ENABLE_BACKGROUND_LOOPS: boolStringSchema("true"),
});

export type AgentConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid FeePass Agent configuration: ${details}`);
  }
  return parsed.data;
}
