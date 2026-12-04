import { RETRY_DELAYS_MS } from "./config.js";

export class TimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = "TimeoutError";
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
  if (err instanceof Error) return err.message;
  return String(err);
}
