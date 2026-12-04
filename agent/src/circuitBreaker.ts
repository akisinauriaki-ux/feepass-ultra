export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  nowMs?: () => number;
}

export interface CircuitSnapshot {
  state: CircuitState;
  consecutiveFailures: number;
  lastError: string | null;
  openedAtMs: number | null;
  retryAfterSec: number;
}

/**
 * Deterministic 3-state Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN).
 * Evaluated BEFORE issuing HTTP 402 so clients are never charged when Sepolia/ENSv2 is degraded.
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly nowMs: () => number;

  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private lastError: string | null = null;
  private halfOpenProbeInFlight = false;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 15_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  public getState(): CircuitState {
    if (this.state === "OPEN" && this.openedAtMs !== null) {
      if (this.nowMs() - this.openedAtMs >= this.cooldownMs) {
        this.state = "HALF_OPEN";
        this.halfOpenProbeInFlight = false;
      }
    }
    return this.state;
  }

  /**
   * Returns true if new paid traffic must be rejected with HTTP 503 BEFORE HTTP 402.
   */
  public shouldRejectRequest(): boolean {
    const current = this.getState();
    if (current === "OPEN") {
      return true;
    }
    if (current === "HALF_OPEN" && this.halfOpenProbeInFlight) {
      return true;
    }
    return false;
  }

  public beginProbeIfHalfOpen(): void {
    if (this.getState() === "HALF_OPEN") {
      this.halfOpenProbeInFlight = true;
    }
  }

  public recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.lastError = null;
    this.halfOpenProbeInFlight = false;
    this.state = "CLOSED";
  }

  public recordFailure(reason: string): void {
    this.consecutiveFailures += 1;
    this.lastError = reason;
    this.halfOpenProbeInFlight = false;
    if (this.state === "HALF_OPEN" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "OPEN";
      this.openedAtMs = this.nowMs();
    }
  }

  public forceOpen(reason: string): void {
    this.state = "OPEN";
    this.openedAtMs = this.nowMs();
    this.lastError = reason;
    this.consecutiveFailures = Math.max(this.consecutiveFailures, this.failureThreshold);
    this.halfOpenProbeInFlight = false;
  }

  public snapshot(): CircuitSnapshot {
    const state = this.getState();
    let retryAfterSec = 0;
    if (state === "OPEN" && this.openedAtMs !== null) {
      const remainingMs = Math.max(0, this.cooldownMs - (this.nowMs() - this.openedAtMs));
      retryAfterSec = Math.max(1, Math.ceil(remainingMs / 1000));
    } else if (state === "HALF_OPEN") {
      retryAfterSec = 15;
    }
    return {
      state,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      openedAtMs: this.openedAtMs,
      retryAfterSec,
    };
  }
}
