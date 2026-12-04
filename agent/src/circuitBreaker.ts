export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  halfOpenProbeTimeoutMs?: number;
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
 * Deterministic 3-state Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN) [kuhn_reactive_design_patterns:decisions:13].
 * Evaluated BEFORE issuing HTTP 402 so clients are never charged when Sepolia/ENSv2 is degraded.
 * Includes bounded HALF_OPEN probe timeout + explicit cancelProbeIfHalfOpen() so an early
 * non-infra abort (e.g. client HTTP 402 validation failure) can never deadlock HALF_OPEN.
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenProbeTimeoutMs: number;
  private readonly nowMs: () => number;

  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private lastError: string | null = null;
  private halfOpenProbeStartedAtMs: number | null = null;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 15_000;
    this.halfOpenProbeTimeoutMs = options.halfOpenProbeTimeoutMs ?? 30_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  public getState(): CircuitState {
    const now = this.nowMs();
    if (this.state === "OPEN" && this.openedAtMs !== null) {
      if (now - this.openedAtMs >= this.cooldownMs) {
        this.state = "HALF_OPEN";
        this.halfOpenProbeStartedAtMs = null;
      }
    } else if (
      this.state === "HALF_OPEN" &&
      this.halfOpenProbeStartedAtMs !== null &&
      now - this.halfOpenProbeStartedAtMs >= this.halfOpenProbeTimeoutMs
    ) {
      // Auto-release stale probe to prevent permanent HALF_OPEN deadlock
      this.halfOpenProbeStartedAtMs = null;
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
    if (current === "HALF_OPEN" && this.halfOpenProbeStartedAtMs !== null) {
      return true;
    }
    return false;
  }

  /**
   * Claims the single HALF_OPEN probe slot. Returns true if this caller holds the probe lease.
   */
  public beginProbeIfHalfOpen(): boolean {
    if (this.getState() === "HALF_OPEN" && this.halfOpenProbeStartedAtMs === null) {
      this.halfOpenProbeStartedAtMs = this.nowMs();
      return true;
    }
    return false;
  }

  /**
   * Releases the HALF_OPEN probe lease without tripping OPEN (for client 4xx errors unrelated to infra health).
   */
  public cancelProbeIfHalfOpen(): void {
    if (this.state === "HALF_OPEN") {
      this.halfOpenProbeStartedAtMs = null;
    }
  }

  public recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.lastError = null;
    this.halfOpenProbeStartedAtMs = null;
    this.state = "CLOSED";
  }

  public recordFailure(reason: string): void {
    this.consecutiveFailures += 1;
    this.lastError = reason;
    this.halfOpenProbeStartedAtMs = null;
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
    this.halfOpenProbeStartedAtMs = null;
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
