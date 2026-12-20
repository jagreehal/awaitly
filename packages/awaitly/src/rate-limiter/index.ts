/**
 * Rate Limiting / Concurrency Control
 *
 * Control throughput for steps that hit rate-limited APIs or shared resources.
 *
 * @example
 * ```typescript
 * import { createRateLimiter, createConcurrencyLimiter } from 'awaitly';
 *
 * // Rate limiting (requests per second)
 * const rateLimiter = createRateLimiter({ maxPerSecond: 10 });
 *
 * // Concurrency limiting (max concurrent)
 * const concurrencyLimiter = createConcurrencyLimiter({ maxConcurrent: 5 });
 *
 * const result = await workflow(async ({ step }) => {
 *   // Wrap operations with rate limiting
 *   const data = await rateLimiter.execute(() =>
 *     step(() => callRateLimitedApi())
 *   );
 *
 *   // Wrap batch operations with concurrency control
 *   const results = await concurrencyLimiter.executeAll(
 *     ids.map(id => () => step(() => fetchItem(id)))
 *   );
 *
 *   return { data, results };
 * });
 * ```
 */

import { steadyTime } from "../clock";
import { err, type Result, type AsyncResult } from "../core";
import { createTokenBucket, createWaiters } from "./token-bucket";

// =============================================================================
// Types
// =============================================================================

/**
 * Configuration for rate limiter.
 */
export interface RateLimiterConfig {
  /**
   * Maximum operations per second.
   */
  maxPerSecond: number;

  /**
   * Burst capacity - allows brief spikes above the rate.
   * @default maxPerSecond * 2, and at least 1
   */
  burstCapacity?: number;

  /**
   * Strategy when rate limit is exceeded.
   * - 'wait': Wait until a slot is available (default)
   * - 'reject': Reject immediately with error
   * @default 'wait'
   */
  strategy?: "wait" | "reject";
}

/**
 * Configuration for concurrency limiter.
 */
export interface ConcurrencyLimiterConfig {
  /**
   * Maximum concurrent operations.
   */
  maxConcurrent: number;

  /**
   * Strategy when limit is reached.
   * - 'queue': Queue and wait (default)
   * - 'reject': Reject immediately
   * @default 'queue'
   */
  strategy?: "queue" | "reject";

  /**
   * Maximum queue size (only for 'queue' strategy).
   * @default Infinity
   */
  maxQueueSize?: number;
}

/**
 * Error when rate/concurrency limit is exceeded and strategy is 'reject'.
 */
export interface RateLimitExceededError {
  type: "RATE_LIMIT_EXCEEDED";
  limiterName: string;
  retryAfterMs?: number;
}

/**
 * Error when concurrency limit queue is full.
 */
export interface QueueFullError {
  type: "QUEUE_FULL";
  limiterName: string;
  queueSize: number;
  maxQueueSize: number;
}

/**
 * Type guard for RateLimitExceededError.
 */
export function isRateLimitExceededError(
  error: unknown
): error is RateLimitExceededError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as RateLimitExceededError).type === "RATE_LIMIT_EXCEEDED"
  );
}

/**
 * Type guard for QueueFullError.
 */
export function isQueueFullError(error: unknown): error is QueueFullError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as QueueFullError).type === "QUEUE_FULL"
  );
}

/**
 * Statistics for rate limiter.
 */
export interface RateLimiterStats {
  availableTokens: number;
  maxTokens: number;
  tokensPerSecond: number;
  waitingCount: number;
}

/**
 * Statistics for concurrency limiter.
 */
export interface ConcurrencyLimiterStats {
  activeCount: number;
  maxConcurrent: number;
  queueSize: number;
  maxQueueSize: number;
}

// =============================================================================
// Rate Limiter (Token Bucket)
// =============================================================================

/**
 * Rate limiter interface.
 */
export interface RateLimiter {
  /**
   * Execute an operation with rate limiting.
   * @param operation - The operation to execute
   * @returns The operation result
   */
  execute<T>(operation: () => T | Promise<T>): Promise<T>;

  /**
   * Execute a Result-returning operation with rate limiting.
   */
  executeResult<T, E>(
    operation: () => Result<T, E> | AsyncResult<T, E>
  ): AsyncResult<T, E | RateLimitExceededError>;

  /**
   * Get current statistics.
   */
  getStats(): RateLimiterStats;

  /**
   * Reset the rate limiter.
   */
  reset(): void;
}

/**
 * Create a token bucket rate limiter.
 *
 * @param name - Name for the limiter (used in errors)
 * @param config - Rate limiter configuration
 * @returns A RateLimiter instance
 *
 * @example
 * ```typescript
 * const limiter = createRateLimiter('api-calls', {
 *   maxPerSecond: 10,
 *   burstCapacity: 20,
 * });
 *
 * // In workflow
 * const data = await limiter.execute(() =>
 *   step(() => callApi())
 * );
 * ```
 */
export function createRateLimiter(
  name: string,
  config: RateLimiterConfig
): RateLimiter {
  const { maxPerSecond, strategy = "wait" } = config;
  const maxTokens = config.burstCapacity ?? Math.max(1, maxPerSecond * 2);

  // Each operation takes one token, so with less none would ever run.
  if (!(maxPerSecond > 0 && Number.isFinite(maxPerSecond) && maxTokens >= 1)) {
    throw new RangeError(`Rate limiter '${name}' needs a finite maxPerSecond above 0 and a burstCapacity of at least 1.`);
  }

  const bucket = createTokenBucket(maxTokens, maxPerSecond);

  return {
    async execute<T>(operation: () => T | Promise<T>): Promise<T> {
      const waitTime = bucket.take(1);

      if (waitTime > 0) {
        if (strategy === "reject") {
          throw {
            type: "RATE_LIMIT_EXCEEDED",
            limiterName: name,
            retryAfterMs: waitTime,
          } as RateLimitExceededError;
        }

        // Wait strategy
        await bucket.wait(1);
      }

      return operation();
    },

    async executeResult<T, E>(
      operation: () => Result<T, E> | AsyncResult<T, E>
    ): AsyncResult<T, E | RateLimitExceededError> {
      const waitTime = bucket.take(1);

      if (waitTime > 0) {
        if (strategy === "reject") {
          return err({
            type: "RATE_LIMIT_EXCEEDED",
            limiterName: name,
            retryAfterMs: waitTime,
          });
        }

        // Wait strategy
        await bucket.wait(1);
      }

      return operation();
    },

    getStats(): RateLimiterStats {
      return {
        availableTokens: Math.floor(bucket.available()),
        maxTokens,
        tokensPerSecond: maxPerSecond,
        waitingCount: bucket.waiting(),
      };
    },

    reset(): void {
      bucket.reset();
    },
  };
}

// =============================================================================
// Concurrency Limiter
// =============================================================================

/**
 * Concurrency limiter interface.
 */
export interface ConcurrencyLimiter {
  /**
   * Execute an operation with concurrency limiting.
   * @param operation - The operation to execute
   * @returns The operation result
   */
  execute<T>(operation: () => T | Promise<T>): Promise<T>;

  /**
   * Execute multiple operations with concurrency control.
   * @param operations - Array of operation factories
   * @returns Array of results (in order)
   */
  executeAll<T>(operations: Array<() => T | Promise<T>>): Promise<T[]>;

  /**
   * Execute a Result-returning operation with concurrency limiting.
   */
  executeResult<T, E>(
    operation: () => Result<T, E> | AsyncResult<T, E>
  ): AsyncResult<T, E | QueueFullError>;

  /**
   * Get current statistics.
   */
  getStats(): ConcurrencyLimiterStats;

  /**
   * Reject every queued operation. Running ones keep their slots until they finish.
   */
  reset(): void;
}

/**
 * Create a concurrency limiter.
 *
 * @param name - Name for the limiter (used in errors)
 * @param config - Concurrency limiter configuration
 * @returns A ConcurrencyLimiter instance
 *
 * @example
 * ```typescript
 * const limiter = createConcurrencyLimiter('db-pool', {
 *   maxConcurrent: 10,
 * });
 *
 * // Execute with concurrency control
 * const results = await limiter.executeAll(
 *   ids.map(id => () => fetchItem(id))
 * );
 * ```
 */
export function createConcurrencyLimiter(
  name: string,
  config: ConcurrencyLimiterConfig
): ConcurrencyLimiter {
  const { maxConcurrent, strategy = "queue", maxQueueSize = Infinity } = config;

  if (!(maxConcurrent >= 1)) {
    throw new RangeError(`Concurrency limiter '${name}' needs a maxConcurrent of at least 1.`);
  }

  let activeCount = 0;
  const queue: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];

  /** `maxConcurrent` can be a fraction, and part of a slot is none. */
  const hasFreeSlot = (): boolean => activeCount + 1 <= maxConcurrent;

  /**
   * Acquire a slot.
   */
  async function acquire(): Promise<void> {
    if (hasFreeSlot()) {
      activeCount++;
      return;
    }

    if (strategy === "reject") {
      throw {
        type: "QUEUE_FULL",
        limiterName: name,
        queueSize: queue.length,
        maxQueueSize,
      } as QueueFullError;
    }

    // Queue strategy
    if (queue.length >= maxQueueSize) {
      throw {
        type: "QUEUE_FULL",
        limiterName: name,
        queueSize: queue.length,
        maxQueueSize,
      } as QueueFullError;
    }

    return new Promise<void>((resolve, reject) => {
      queue.push({ resolve, reject });
    });
  }

  /**
   * Release a slot.
   */
  function release(): void {
    activeCount--;
    if (queue.length > 0 && hasFreeSlot()) {
      activeCount++;
      const next = queue.shift();
      next?.resolve();
    }
  }

  return {
    async execute<T>(operation: () => T | Promise<T>): Promise<T> {
      await acquire();
      try {
        return await operation();
      } finally {
        release();
      }
    },

    async executeAll<T>(operations: Array<() => T | Promise<T>>): Promise<T[]> {
      const results: T[] = new Array(operations.length);
      const executing: Promise<void>[] = [];

      for (let i = 0; i < operations.length; i++) {
        const index = i;
        const promise = this.execute(operations[index]).then((result) => {
          results[index] = result;
        });
        executing.push(promise);
      }

      await Promise.all(executing);
      return results;
    },

    async executeResult<T, E>(
      operation: () => Result<T, E> | AsyncResult<T, E>
    ): AsyncResult<T, E | QueueFullError> {
      try {
        await acquire();
      } catch (error) {
        if (isQueueFullError(error)) {
          return err(error);
        }
        throw error;
      }

      try {
        return await operation();
      } finally {
        release();
      }
    },

    getStats(): ConcurrencyLimiterStats {
      return {
        activeCount,
        maxConcurrent,
        queueSize: queue.length,
        maxQueueSize,
      };
    },

    reset(): void {
      // Running operations keep their slots, and free them when they finish
      // Reject all queued operations
      while (queue.length > 0) {
        const item = queue.shift();
        item?.reject(new Error("Limiter reset"));
      }
    },
  };
}

// =============================================================================
// Combined Limiter
// =============================================================================

/**
 * Configuration for combined rate + concurrency limiter.
 */
export interface CombinedLimiterConfig {
  /**
   * Rate limiting configuration.
   */
  rate?: RateLimiterConfig;

  /**
   * Concurrency limiting configuration.
   */
  concurrency?: ConcurrencyLimiterConfig;
}

/**
 * Create a combined rate + concurrency limiter.
 *
 * Operations first wait for a free place, then for the rate, so calls never start faster than the rate allows.
 * One that waits for the rate already has its place.
 *
 * @param name - Name for the limiter
 * @param config - Combined limiter configuration
 * @returns An object with both limiters and a combined execute function
 *
 * @example
 * ```typescript
 * const limiter = createCombinedLimiter('api', {
 *   rate: { maxPerSecond: 10 },
 *   concurrency: { maxConcurrent: 5 },
 * });
 *
 * const result = await limiter.execute(() => callApi());
 * ```
 */
export function createCombinedLimiter(
  name: string,
  config: CombinedLimiterConfig
): {
  rate?: RateLimiter;
  concurrency?: ConcurrencyLimiter;
  execute: <T>(operation: () => T | Promise<T>) => Promise<T>;
} {
  const rate = config.rate ? createRateLimiter(`${name}-rate`, config.rate) : undefined;
  const concurrency = config.concurrency
    ? createConcurrencyLimiter(`${name}-concurrency`, config.concurrency)
    : undefined;

  return {
    rate,
    concurrency,

    async execute<T>(operation: () => T | Promise<T>): Promise<T> {
      const run = () => (rate ? rate.execute(operation) : operation());

      // The rate is asked last, right before the call: one let through earlier could start together with others.
      return concurrency ? concurrency.execute(run) : run();
    },
  };
}

// =============================================================================
// Fixed Window Rate Limiter
// =============================================================================

/**
 * Configuration for fixed window rate limiter.
 */
export interface FixedWindowLimiterConfig {
  /**
   * Maximum requests allowed per window.
   */
  limit: number;

  /**
   * Window duration in milliseconds.
   * @default 1000 (1 second)
   */
  windowMs?: number;

  /**
   * Strategy when rate limit is exceeded.
   * - 'wait': Wait until window resets (default)
   * - 'reject': Reject immediately with error
   * @default 'wait'
   */
  strategy?: "wait" | "reject";
}

/**
 * Statistics for fixed window rate limiter.
 */
export interface FixedWindowLimiterStats {
  /** Requests made in current window */
  requestCount: number;
  /** Maximum requests allowed per window */
  limit: number;
  /** Window duration in milliseconds */
  windowMs: number;
  /** Time remaining until window reset (ms) */
  remainingMs: number;
  /** Number of requests waiting for next window */
  waitingCount: number;
}

/**
 * Fixed window rate limiter interface.
 */
export interface FixedWindowLimiter {
  /**
   * Execute an operation with rate limiting.
   * @param operation - The operation to execute
   * @param cost - Optional cost for this operation (default: 1)
   * @returns The operation result
   */
  execute<T>(operation: () => T | Promise<T>, cost?: number): Promise<T>;

  /**
   * Execute a Result-returning operation with rate limiting.
   * @param operation - The operation to execute
   * @param cost - Optional cost for this operation (default: 1)
   */
  executeResult<T, E>(
    operation: () => Result<T, E> | AsyncResult<T, E>,
    cost?: number
  ): AsyncResult<T, E | RateLimitExceededError>;

  /**
   * Get current statistics.
   */
  getStats(): FixedWindowLimiterStats;

  /**
   * Reset the rate limiter.
   */
  reset(): void;
}

/** A negative cost would add capacity, and NaN or Infinity cannot be counted. */
function assertCost(cost: number): void {
  if (!(cost >= 0 && Number.isFinite(cost))) {
    throw new RangeError(`The cost of an operation must be a finite number of 0 or more, not ${cost}.`);
  }
}

/**
 * Create a fixed window rate limiter.
 *
 * Unlike token bucket, fixed window resets at fixed intervals.
 * Simpler to reason about but can allow bursts at window boundaries.
 *
 * @param name - Name for the limiter (used in errors)
 * @param config - Rate limiter configuration
 * @returns A FixedWindowLimiter instance
 *
 * @example
 * ```typescript
 * const limiter = createFixedWindowLimiter('api-calls', {
 *   limit: 100,       // 100 requests
 *   windowMs: 60000,  // per minute
 * });
 *
 * // In workflow
 * const data = await limiter.execute(() => callApi());
 *
 * // Cost-based limiting (e.g., batch operations cost more)
 * const batchData = await limiter.execute(() => callBatchApi(), 10);
 * ```
 */
export function createFixedWindowLimiter(
  name: string,
  config: FixedWindowLimiterConfig
): FixedWindowLimiter {
  const { limit, windowMs = 1000, strategy = "wait" } = config;

  if (!(limit >= 0 && windowMs >= 0 && Number.isFinite(windowMs))) {
    throw new RangeError(`Rate limiter '${name}' needs a limit of 0 or more and a finite windowMs of 0 or more.`);
  }

  const readTime = steadyTime(() => Date.now());
  let windowStart = readTime();
  let requestCount = 0;
  const waiters = createWaiters();

  /**
   * Reset window if needed and return remaining time.
   */
  function checkWindow(): number {
    const now = readTime();
    const elapsed = now - windowStart;

    if (elapsed >= windowMs) {
      // New window
      windowStart = now;
      requestCount = 0;

      return windowMs;
    }

    return windowMs - elapsed;
  }

  /**
   * Try to consume capacity.
   * Returns remaining wait time if insufficient capacity.
   */
  function tryConsume(cost: number): number {
    const remainingMs = checkWindow();

    if (requestCount + cost <= limit) {
      requestCount += cost;
      return 0;
    }

    return remainingMs;
  }

  return {
    async execute<T>(operation: () => T | Promise<T>, cost = 1): Promise<T> {
      assertCost(cost);

      // Reject immediately if cost exceeds limit - can never succeed
      if (cost > limit) {
        throw {
          type: "RATE_LIMIT_EXCEEDED",
          limiterName: name,
          retryAfterMs: windowMs,
        } as RateLimitExceededError;
      }

      const waitTime = tryConsume(cost);

      if (waitTime > 0) {
        if (strategy === "reject") {
          throw {
            type: "RATE_LIMIT_EXCEEDED",
            limiterName: name,
            retryAfterMs: waitTime,
          } as RateLimitExceededError;
        }

        await waiters.wait(() => tryConsume(cost));
      }

      return operation();
    },

    async executeResult<T, E>(
      operation: () => Result<T, E> | AsyncResult<T, E>,
      cost = 1
    ): AsyncResult<T, E | RateLimitExceededError> {
      assertCost(cost);

      // Reject immediately if cost exceeds limit - can never succeed
      if (cost > limit) {
        return err({
          type: "RATE_LIMIT_EXCEEDED",
          limiterName: name,
          retryAfterMs: windowMs,
        });
      }

      const waitTime = tryConsume(cost);

      if (waitTime > 0) {
        if (strategy === "reject") {
          return err({
            type: "RATE_LIMIT_EXCEEDED",
            limiterName: name,
            retryAfterMs: waitTime,
          });
        }

        await waiters.wait(() => tryConsume(cost));
      }

      return operation();
    },

    getStats(): FixedWindowLimiterStats {
      const remainingMs = checkWindow();
      return {
        requestCount,
        limit,
        windowMs,
        remainingMs,
        waitingCount: waiters.count(),
      };
    },

    reset(): void {
      windowStart = readTime();
      requestCount = 0;
      waiters.retry();
    },
  };
}

// =============================================================================
// Cost-Based Token Bucket Rate Limiter
// =============================================================================

/**
 * Configuration for cost-based rate limiter.
 */
export interface CostBasedRateLimiterConfig {
  /**
   * Maximum tokens (credits) per second refill rate.
   */
  tokensPerSecond: number;

  /**
   * Maximum token capacity (burst capacity).
   * @default tokensPerSecond * 2, and at least 1
   */
  maxTokens?: number;

  /**
   * Strategy when rate limit is exceeded.
   * - 'wait': Wait until tokens are available (default)
   * - 'reject': Reject immediately with error
   * @default 'wait'
   */
  strategy?: "wait" | "reject";
}

/**
 * Statistics for cost-based rate limiter.
 */
export interface CostBasedRateLimiterStats {
  /** Available tokens (can be fractional) */
  availableTokens: number;
  /** Maximum token capacity */
  maxTokens: number;
  /** Token refill rate per second */
  tokensPerSecond: number;
  /** Number of operations waiting */
  waitingCount: number;
}

/**
 * Cost-based rate limiter interface.
 */
export interface CostBasedRateLimiter {
  /**
   * Execute an operation with cost-based rate limiting.
   * @param operation - The operation to execute
   * @param cost - Token cost for this operation (default: 1)
   * @returns The operation result
   */
  execute<T>(operation: () => T | Promise<T>, cost?: number): Promise<T>;

  /**
   * Execute a Result-returning operation with cost-based rate limiting.
   * @param operation - The operation to execute
   * @param cost - Token cost for this operation (default: 1)
   */
  executeResult<T, E>(
    operation: () => Result<T, E> | AsyncResult<T, E>,
    cost?: number
  ): AsyncResult<T, E | RateLimitExceededError>;

  /**
   * Get current statistics.
   */
  getStats(): CostBasedRateLimiterStats;

  /**
   * Reset the rate limiter.
   */
  reset(): void;
}

/**
 * Create a cost-based token bucket rate limiter.
 *
 * Different operations can have different costs, allowing fine-grained
 * control over resource usage. For example, a batch API call might cost
 * 10 tokens while a simple query costs 1.
 *
 * @param name - Name for the limiter (used in errors)
 * @param config - Rate limiter configuration
 * @returns A CostBasedRateLimiter instance
 *
 * @example
 * ```typescript
 * const limiter = createCostBasedRateLimiter('api', {
 *   tokensPerSecond: 100,  // 100 tokens/second refill
 *   maxTokens: 200,        // Can burst up to 200 tokens
 * });
 *
 * // Simple query costs 1 token
 * await limiter.execute(() => simpleQuery());
 *
 * // Batch operation costs 10 tokens
 * await limiter.execute(() => batchOperation(), 10);
 *
 * // Heavy export costs 50 tokens
 * await limiter.execute(() => exportData(), 50);
 * ```
 */
export function createCostBasedRateLimiter(
  name: string,
  config: CostBasedRateLimiterConfig
): CostBasedRateLimiter {
  const { tokensPerSecond, strategy = "wait" } = config;
  const maxTokens = config.maxTokens ?? Math.max(1, tokensPerSecond * 2);

  // Otherwise a call that waits for tokens would never run.
  if (!(tokensPerSecond > 0 && Number.isFinite(tokensPerSecond) && maxTokens >= 0)) {
    throw new RangeError(`Rate limiter '${name}' needs a finite tokensPerSecond above 0 and a maxTokens of 0 or more.`);
  }

  const bucket = createTokenBucket(maxTokens, tokensPerSecond);

  return {
    async execute<T>(operation: () => T | Promise<T>, cost = 1): Promise<T> {
      assertCost(cost);

      // Reject immediately if cost exceeds maxTokens - can never succeed
      if (cost > maxTokens) {
        throw {
          type: "RATE_LIMIT_EXCEEDED",
          limiterName: name,
          retryAfterMs: bucket.refillMs(cost),
        } as RateLimitExceededError;
      }

      const waitTime = bucket.take(cost);

      if (waitTime > 0) {
        if (strategy === "reject") {
          throw {
            type: "RATE_LIMIT_EXCEEDED",
            limiterName: name,
            retryAfterMs: waitTime,
          } as RateLimitExceededError;
        }

        await bucket.wait(cost);
      }

      return operation();
    },

    async executeResult<T, E>(
      operation: () => Result<T, E> | AsyncResult<T, E>,
      cost = 1
    ): AsyncResult<T, E | RateLimitExceededError> {
      assertCost(cost);

      // Reject immediately if cost exceeds maxTokens - can never succeed
      if (cost > maxTokens) {
        return err({
          type: "RATE_LIMIT_EXCEEDED",
          limiterName: name,
          retryAfterMs: bucket.refillMs(cost),
        });
      }

      const waitTime = bucket.take(cost);

      if (waitTime > 0) {
        if (strategy === "reject") {
          return err({
            type: "RATE_LIMIT_EXCEEDED",
            limiterName: name,
            retryAfterMs: waitTime,
          });
        }

        await bucket.wait(cost);
      }

      return operation();
    },

    getStats(): CostBasedRateLimiterStats {
      return {
        availableTokens: bucket.available(),
        maxTokens,
        tokensPerSecond,
        waitingCount: bucket.waiting(),
      };
    },

    reset(): void {
      bucket.reset();
    },
  };
}

// =============================================================================
// Presets
// =============================================================================

/**
 * Preset configurations for common use cases.
 */
export const rateLimiterPresets = {
  /**
   * Typical API rate limit (10 req/s).
   */
  api: {
    maxPerSecond: 10,
    burstCapacity: 20,
    strategy: "wait",
  } satisfies RateLimiterConfig,

  /**
   * Database pool limit (concurrent connections).
   */
  database: {
    maxConcurrent: 10,
    strategy: "queue",
    maxQueueSize: 100,
  } satisfies ConcurrencyLimiterConfig,

  /**
   * Aggressive rate limit for external APIs (5 req/s).
   */
  external: {
    maxPerSecond: 5,
    burstCapacity: 10,
    strategy: "wait",
  } satisfies RateLimiterConfig,
} as const;
