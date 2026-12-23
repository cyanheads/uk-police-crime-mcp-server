/**
 * @fileoverview Single-flight coordinator for PoliceApiService reads: coalesces
 * concurrent callers sharing a key onto one upstream flight while isolating
 * per-caller cancellation, call budgets, dynamic Retry-After fail-fast,
 * range-month fullAttempt checks, per-waiter failure hints/logging,
 * generation-guarded detachment, and disposal cleanup.
 * @module services/police-api/single-flight
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { CallBudget } from './types.js';

/** Configuration for a {@link SingleFlightGroup}. */
export interface SingleFlightOptions {
  /** Error thrown when a caller's budget is already exhausted before joining or starting a flight. */
  readonly budgetExhaustedError: () => McpError;
  /** Error thrown when a waiter's own deadline expires after at least one attempt left the queues. */
  readonly deadlineExceededError: (details: {
    readonly deadlineHint: string | undefined;
    readonly deadlineMs: number;
    readonly elapsedMs: number;
    readonly retryAttempts: number;
  }) => McpError;
  /** Maximum lifetime of a shared flight and ceiling on each waiter's own deadline. */
  readonly flightDeadlineMs: number;
  /** Maps a raw flight error to a caller-facing error using the waiter's own deadlineHint and sent flag. */
  readonly mapFailure: (
    error: unknown,
    deadlineHint: string | undefined,
    now: number,
    sent: boolean,
  ) => unknown;
  /** Maximum retries after attempt 1 (so total attempts = `maxRetries + 1`). */
  readonly maxRetries: number;
  /** Minimum time required for the next attempt after honoring an upstream Retry-After. */
  readonly minAttemptAfterWaitMs: number;
  /** Injected clock in epoch milliseconds. */
  readonly now: () => number;
  /** Optional hook invoked on each active real waiter when a flight rejects (e.g. HTTP 400 ctx.log). */
  readonly onWaiterError?: (error: unknown, ctx: Context) => void;
  /** Error thrown when a waiter's own deadline expires before any attempt left the queues. */
  readonly shedError: () => McpError;
}

/** Per-caller options when joining or starting a shared flight. */
export interface JoinOptions {
  readonly budget: CallBudget;
  /** Caller Context for per-waiter error logging; omitted for internal bridge waiters. */
  readonly ctx?: Context;
  /** Per-waiter recovery hint applied to `retry_deadline_exceeded` failures. */
  readonly deadlineHint?: string;
  /** True for range-month reads that resolve `late` if a full attempt no longer fits once slots are acquired. */
  readonly fullAttempt?: boolean;
  /** AbortSignal for this caller. */
  readonly signal: AbortSignal;
  /** Optional override for this waiter's deadline timer (used by internal bridge waiters). */
  readonly timerMs?: number;
}

/** Handle passed to the shared loader function of a flight. */
export interface FlightHandle {
  /** Incremented as each attempt enters the retry callback. */
  attempts: number;
  /**
   * Before attempt 1 sends, checks every attached `fullAttempt` waiter with `fitsAttempt`.
   * Non-fitting waiters resolve immediately with `lateValue` and detach. Returns `true`
   * when at least one waiter remains, or `false` when none remain (flight detached and skipped).
   */
  dropLateWaiters<L>(fitsAttempt: (budget: CallBudget) => boolean, lateValue: L): boolean;
  /** Maximum effective deadline across active waiters, capped at this flight's own ceiling. */
  maxWaiterDeadlineAt(): number;
  /** Remaining ms until this flight's own ceiling. */
  remainingFlightMs(): number;
  /** True once at least one attempt has acquired its slots and started upstream I/O. */
  sent: boolean;
  /**
   * Decides whether the flight should wait out a readable `Retry-After` (`waitMs`).
   * Returns `false` when no active waiter can fit the wait plus `minAttemptAfterWaitMs`
   * (failing fast for all waiters). Otherwise returns `true`, and when retries remain,
   * detaches and fails fast any individual waiter that cannot fit the wait.
   */
  shouldRetryAfter(waitMs: number, rawError: unknown, now: number): boolean;
  /** Internal AbortSignal aborted only when the last waiter leaves or the group disposes. */
  readonly signal: AbortSignal;
  /** Epoch ms when the flight started. */
  readonly startedAt: number;
}

interface Waiter<V> {
  readonly budget: CallBudget;
  readonly cleanup: () => void;
  readonly ctx: Context | undefined;
  readonly deadlineHint: string | undefined;
  readonly fullAttempt: boolean;
  readonly joinedAt: number;
  readonly reject: (reason: unknown) => void;
  readonly resolve: (value: V) => void;
}

interface Flight<V> {
  attempts: number;
  readonly controller: AbortController;
  readonly handle: FlightHandle;
  readonly key: string;
  sent: boolean;
  settled: boolean;
  readonly startedAt: number;
  readonly waiters: Set<Waiter<V>>;
}

/**
 * Coalesces concurrent calls sharing a string key onto one in-flight execution.
 * Tracks both currently joinable flights (`byKey`) and all unsettled flights
 * (`active`, including generation-detached ones) so `dispose()` cleans up every
 * upstream request and waiter timer.
 */
export class SingleFlightGroup<V> {
  private readonly byKey = new Map<string, Flight<V>>();
  private readonly active = new Set<Flight<V>>();
  private readonly options: SingleFlightOptions;

  constructor(options: SingleFlightOptions) {
    this.options = options;
  }

  /** Whether a joinable flight is currently active for `key`. */
  has(key: string): boolean {
    return this.byKey.has(key);
  }

  /**
   * Detaches all currently joinable flights without aborting their existing waiters.
   * New callers start fresh flights while pre-generation waiters finish cleanly.
   */
  detachAll(): void {
    this.byKey.clear();
  }

  /**
   * Aborts every unsettled flight (joinable and detached alike), clears every
   * waiter deadline timer and abort listener, and rejects all pending waiters.
   */
  dispose(): void {
    const flights = [...this.active];
    this.byKey.clear();
    this.active.clear();
    const error = new Error('PoliceApiService disposed.');
    for (const flight of flights) {
      if (flight.settled) continue;
      flight.settled = true;
      const waiters = [...flight.waiters];
      flight.waiters.clear();
      for (const waiter of waiters) {
        waiter.cleanup();
        waiter.reject(error);
      }
      flight.controller.abort(error);
    }
  }

  /**
   * Joins an existing flight for `key` or starts one with `loader`.
   * Rejects before touching the flight map if `options.signal` is already aborted
   * or `options.budget` is already expired.
   */
  run(key: string, join: JoinOptions, loader: (flight: FlightHandle) => Promise<V>): Promise<V> {
    if (join.signal.aborted) return Promise.reject(join.signal.reason);
    const joinedAt = this.options.now();
    const remainingMs = join.budget.deadlineAt - joinedAt;
    if (remainingMs <= 0) return Promise.reject(this.options.budgetExhaustedError());

    const existing = this.byKey.get(key);
    const flight = existing ?? this.createFlight(key, joinedAt);
    if (!existing) {
      this.byKey.set(key, flight);
      this.active.add(flight);
    }

    const waiterPromise = new Promise<V>((resolve, reject) => {
      const timerMs = join.timerMs ?? Math.min(this.options.flightDeadlineMs, remainingMs);
      const onAbort = () => {
        if (!this.detachWaiter(flight, waiter)) return;
        reject(join.signal.reason);
      };
      const timer = setTimeout(() => {
        const { attempts: retryAttempts, sent } = flight;
        if (!this.detachWaiter(flight, waiter)) return;
        if (!sent) {
          reject(this.options.shedError());
          return;
        }
        reject(
          this.options.deadlineExceededError({
            deadlineHint: join.deadlineHint,
            deadlineMs: timerMs,
            elapsedMs: this.options.now() - joinedAt,
            retryAttempts,
          }),
        );
      }, timerMs);
      join.signal.addEventListener('abort', onAbort, { once: true });

      const waiter: Waiter<V> = {
        budget: join.budget,
        ctx: join.ctx,
        deadlineHint: join.deadlineHint,
        fullAttempt: join.fullAttempt === true,
        joinedAt,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          join.signal.removeEventListener('abort', onAbort);
        },
      };
      flight.waiters.add(waiter);
    });

    if (!existing) this.execute(flight, loader);
    return waiterPromise;
  }

  private createFlight(key: string, startedAt: number): Flight<V> {
    const controller = new AbortController();
    const flightCapAt = startedAt + this.options.flightDeadlineMs;
    const flight: Flight<V> = {
      key,
      startedAt,
      controller,
      attempts: 0,
      sent: false,
      settled: false,
      waiters: new Set(),
      handle: {
        get attempts() {
          return flight.attempts;
        },
        set attempts(value: number) {
          flight.attempts = value;
        },
        get sent() {
          return flight.sent;
        },
        set sent(value: boolean) {
          flight.sent = value;
        },
        signal: controller.signal,
        startedAt,
        remainingFlightMs: () => Math.max(0, flightCapAt - this.options.now()),
        maxWaiterDeadlineAt: () => this.maxWaiterDeadlineAt(flight, flightCapAt),
        dropLateWaiters: <L>(fitsAttempt: (budget: CallBudget) => boolean, lateValue: L) => {
          for (const waiter of [...flight.waiters]) {
            if (!waiter.fullAttempt || fitsAttempt(waiter.budget)) continue;
            flight.waiters.delete(waiter);
            waiter.cleanup();
            waiter.resolve(lateValue as unknown as V);
          }
          if (flight.waiters.size === 0 && !flight.settled) {
            flight.settled = true;
            this.cleanupFlight(flight);
            return false;
          }
          return flight.waiters.size > 0;
        },
        shouldRetryAfter: (waitMs: number, rawError: unknown, now: number) => {
          if (flight.waiters.size === 0) return false;
          // On the final attempt no further retry will run; return true so withRetry
          // throws enrichExhaustedError for every active waiter instead of failing un-enriched.
          if (flight.attempts > this.options.maxRetries) return true;
          const effectiveDeadlineAt = this.maxWaiterDeadlineAt(flight, flightCapAt);
          if (now + waitMs > effectiveDeadlineAt - this.options.minAttemptAfterWaitMs) {
            return false;
          }
          for (const waiter of [...flight.waiters]) {
            const waiterCapAt = this.waiterDeadlineAt(waiter, flightCapAt);
            if (now + waitMs <= waiterCapAt - this.options.minAttemptAfterWaitMs) continue;
            this.detachWaiter(flight, waiter);
            const mapped = this.options.mapFailure(rawError, waiter.deadlineHint, now, flight.sent);
            if (waiter.ctx) this.options.onWaiterError?.(mapped, waiter.ctx);
            waiter.reject(mapped);
          }
          return flight.waiters.size > 0;
        },
      },
    };
    return flight;
  }

  private waiterDeadlineAt(waiter: Waiter<V>, flightCapAt: number): number {
    return Math.min(flightCapAt, waiter.budget.deadlineAt);
  }

  private maxWaiterDeadlineAt(flight: Flight<V>, flightCapAt: number): number {
    let max = Number.NEGATIVE_INFINITY;
    for (const waiter of flight.waiters) {
      const cap = this.waiterDeadlineAt(waiter, flightCapAt);
      if (cap > max) max = cap;
    }
    return max;
  }

  private execute(flight: Flight<V>, loader: (handle: FlightHandle) => Promise<V>): void {
    let promise: Promise<V>;
    try {
      promise = loader(flight.handle);
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise.then(
      (value) => this.resolveFlight(flight, value),
      (error: unknown) => this.rejectFlight(flight, error),
    );
  }

  private resolveFlight(flight: Flight<V>, value: V): void {
    if (flight.settled) return;
    flight.settled = true;
    this.cleanupFlight(flight);
    const waiters = [...flight.waiters];
    flight.waiters.clear();
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.resolve(value);
    }
  }

  private rejectFlight(flight: Flight<V>, error: unknown): void {
    if (flight.settled) return;
    flight.settled = true;
    this.cleanupFlight(flight);
    const waiters = [...flight.waiters];
    flight.waiters.clear();
    const now = this.options.now();
    for (const waiter of waiters) {
      waiter.cleanup();
      const mapped = this.options.mapFailure(error, waiter.deadlineHint, now, flight.sent);
      if (waiter.ctx) this.options.onWaiterError?.(mapped, waiter.ctx);
      waiter.reject(mapped);
    }
  }

  private detachWaiter(flight: Flight<V>, waiter: Waiter<V>): boolean {
    if (!flight.waiters.delete(waiter)) return false;
    waiter.cleanup();
    if (flight.waiters.size === 0 && !flight.settled) {
      flight.settled = true;
      this.cleanupFlight(flight);
      flight.controller.abort(new Error('All waiters left shared flight.'));
    }
    return true;
  }

  private cleanupFlight(flight: Flight<V>): void {
    if (this.byKey.get(flight.key) === flight) this.byKey.delete(flight.key);
    this.active.delete(flight);
  }
}
