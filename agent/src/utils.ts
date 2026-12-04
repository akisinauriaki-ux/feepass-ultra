import { RETRY_DELAYS_MS } from "./config.js";

export class TimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

/**
 * Redacts private keys, Alchemy/Infura RPC tokens, and bearer credentials from any string
 * before logging or returning error diagnostics across trust boundaries.
 */
export function redactSecrets(input: string): string {
  return input
    .replace(/(\/v2\/)[A-Za-z0-9_-]{12,}/gi, "$1[REDACTED]")
    .replace(/([?&](?:api[_-]?key|key|token|secret)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/(private[_-]?key["'=:\s]+)(0x)?[0-9a-fA-F]{64}/gi, "$1[REDACTED]");
}

export type LogLevel = "info" | "warn" | "error";

export function logJson(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const sanitized: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event,
  };
  for (const [k, v] of Object.entries(fields)) {
    sanitized[k] = typeof v === "string" ? redactSecrets(v) : v;
  }
  const line = JSON.stringify(sanitized);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Wraps an async operation with a strict AbortController timeout.
 */
export async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new TimeoutError(label, ms));
      reject(new TimeoutError(label, ms));
    }, ms);
  });

  try {
    return await Promise.race([operation(controller.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic bounded retry (max 3 retries: 500ms -> 1500ms -> 3500ms).
 * Must ONLY be used on idempotent reads or idempotent writes.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: {
    label: string;
    delaysMs?: readonly number[];
    shouldRetry?: (err: unknown) => boolean;
  },
): Promise<T> {
  const delays = options.delaysMs ?? RETRY_DELAYS_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const canRetry = attempt < delays.length && (options.shouldRetry ? options.shouldRetry(err) : true);
      if (!canRetry) {
        throw err;
      }
      await sleep(delays[attempt]!);
    }
  }
  throw lastError;
}

/**
 * Formats a Hedera transaction id (e.g. `0.0.123@1700000000.123456789`) into a HashScan testnet URL.
 */
export function hashscanTxUrl(transactionId: string): string {
  const normalized = transactionId.includes("@")
    ? transactionId.replace("@", "-").replace(/\.(\d+)$/, "-$1")
    : transactionId;
  return `https://hashscan.io/testnet/transaction/${encodeURIComponent(normalized)}`;
}

export function hashscanTopicUrl(topicId: string): string {
  return `https://hashscan.io/testnet/topic/${encodeURIComponent(topicId)}`;
}

export function sepoliaEtherscanTxUrl(txHash: string): string {
  return `https://sepolia.etherscan.io/tx/${txHash}`;
}

export function formatTinybarsToHbar(tinybars: number | bigint): string {
  const val = typeof tinybars === "bigint" ? Number(tinybars) : tinybars;
  return (val / 1e8).toFixed(8);
}

export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw);
}
