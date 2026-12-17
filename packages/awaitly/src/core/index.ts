/**
 * Core module (internal): Result primitives and the run() function.
 *
 * Surfaced through the root `awaitly` entry (formerly `awaitly/core`).
 * Use this module for minimal bundle size when you don't need the full workflow capabilities
 * (like retries, timeout, or state persistence) provided by `createWorkflow`.
 *
 * This module provides:
 * 1. `Result` types for error handling without try/catch
 * 2. `run()` function for executing steps with standardized error management
 * 3. Utilities for transforming and combining Results
 */

// Inline duration type and parser to avoid importing the full duration module
// This keeps the core bundle minimal (~1KB saved)

/** Duration object with tagged type for type safety */
type DurationObject = { readonly _tag: "Duration"; readonly millis: number };

/** Duration input: either a string ("5s", "100ms") or a Duration object */
type DurationInput = string | DurationObject;

/** Parse a duration string like "100ms", "5s", "2m", "1h", "1d" */
function parseDurationString(input: string): DurationObject | undefined {
  const match = input.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i);
  if (!match) return undefined;
  const value = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return { _tag: "Duration", millis: value * (multipliers[unit] ?? 1) };
}

// =============================================================================
// Core Result Types
// =============================================================================

/**
 * Represents a successful result.
 * Use `ok(value)` to create instances.
 *
 * @template T - The type of the success value
 *
 * @example
 * ```typescript
 * const success = ok(42);
 * // Type shown: Ok<number>
 * ```
 */
export type Ok<T> = {
  ok: true;
  value: T;
};

/**
 * Represents a failed result.
 * Use `err(error)` to create instances.
 *
 * @template E - The type of the error value
 * @template C - The type of the cause (defaults to unknown)
 * @template T - Phantom type for the success value (preserved after narrowing)
 *
 * @example
 * ```typescript
 * const failure = err({ type: "NOT_FOUND", message: "User not found" });
 * // Type shown: Err<{ type: string; message: string }>
 * ```
 */
export type Err<E, C = unknown> = {
  ok: false;
  error: E;
  cause?: C;
};

/**
 * Represents a successful computation or a failed one.
 * Use this type to represent the outcome of an operation that might fail,
 * instead of throwing exceptions.
 *
 * @template T - The type of the success value
 * @template E - The type of the error value (defaults to unknown)
 * @template C - The type of the cause (defaults to unknown)
 */
export type Result<T, E = unknown> = Ok<T> | Err<E>;

/**
 * A Promise that resolves to a Result.
 * Use this for asynchronous operations that might fail.
 */
export type AsyncResult<T, E = unknown> = Promise<Result<T, E>>;

/**
 * Shape required for errors you construct (`err()`, mappers, `step.try`,
 * `catchUnexpected`): a `TaggedError` instance or a plain `{ type: "..." }`
 * object. Bare strings are rejected. `Result<T, E>` itself stays unconstrained,
 * so forwarded or unmapped errors (e.g. `unknown` causes) need not match this.
 */
export type ErrorValue = { readonly type: string };

/** Errors a workflow's `errors: ["X", ...]` declaration adds: `{ type: "X" }` per tag. */
export type DeclaredErrors<Errs extends readonly string[]> = Errs[number] extends infer T
  ? T extends string ? { type: T } : never
  : never;

/** Discriminant for PromiseRejectedError type - use in switch statements */
export const PROMISE_REJECTED = "PROMISE_REJECTED" as const;

// =============================================================================
// Named Error Constants (for static analysis)
// =============================================================================

/**
 * Named error constant for unexpected/unhandled errors.
 * Used by the analyzer when a step doesn't declare errors.
 */
export const AWAITLY_UNEXPECTED = "AWAITLY_UNEXPECTED" as const;

/**
 * Named error constant for cancelled operations.
 */
export const AWAITLY_CANCELLED = "AWAITLY_CANCELLED" as const;

/**
 * Named error constant for timed-out operations.
 */
export const AWAITLY_TIMEOUT = "AWAITLY_TIMEOUT" as const;

// =============================================================================
// Static Analysis Helpers
// =============================================================================

/**
 * Helper to create a tuple of string literal tags with preserved literal types.
 * Use this when you need to store error tags in a variable while keeping
 * TypeScript's literal type inference (avoiding widening to string[]).
 *
 * @param t - The string literal tags
 * @returns The same array with preserved literal types
 *
 * @example
 * ```typescript
 * // Without tags() - type widens to string[]
 * const errs = ['CART_NOT_FOUND', 'CART_EMPTY'];  // string[]
 *
 * // With tags() - literal types preserved
 * const errs = tags('CART_NOT_FOUND', 'CART_EMPTY');  // ['CART_NOT_FOUND', 'CART_EMPTY']
 *
 * await step('getCart', () => getCart(id), {
 *   errors: errs,  // Analyzer can extract literal types
 *   out: 'cart',
 * });
 * ```
 */
export const tags = <const T extends readonly string[]>(...t: T): T => t;

import type { Attributes } from "@opentelemetry/api";
import {
  IterationLimitError,
  UnexpectedError,
  isRetryableFailure,
  isRetryableResultFailure,
} from "../errors";
import { systemClock } from "../clock";
import type { Clock, DelayRange } from "../clock";
// Runtime import, but not a cycle: streaming/types imports only `type` from core.
import { isStreamError } from "../streaming/types";
import { bindSteps, type BoundSteps, type StepCallable } from "./bound-steps";
import {
  resolveTelemetry,
  withAttemptSpan,
  withRunSpan,
  inferRunName,
  recordWorkflowEvent,
  withScopeSpan,
  withStepSpan,
} from "./opentelemetry";
import { exitTo, metaForEvent, metaOf, rememberRemap, rememberThrow } from "./failure-origin";
import {
  STEP_TIMEOUT_MARKER,
  causeOf,
  createEarlyExit,
  getStepTimeoutMeta,
  isEarlyExit,
  isStepTimeoutError,
  type EarlyExit,
  type StepFailureMeta,
  type StepTimeoutError,
  type StepTimeoutMarkerMeta,
} from "./step-failure";

export * from "./step-failure";

export { bindSteps, type BoundSteps } from "./bound-steps";
export {
  retry,
  timeout,
  fallback,
  type RetryPolicyOptions,
  type PolicyFn,
  type PolicyDelay,
} from "./policies";
export { UnexpectedError };
export { type Clock, systemClock };

/**
 * Default mapper for unexpected causes (uncaught exceptions, cancellation, etc.).
 * Returns an UnexpectedError TaggedError instance.
 * Used when run() is called without catchUnexpected.
 *
 * @param cause - The thrown value
 * @returns An UnexpectedError instance
 */
export function defaultCatchUnexpected(cause: unknown): UnexpectedError {
  return new UnexpectedError({ cause });
}

export type PromiseRejectedError = { type: typeof PROMISE_REJECTED; cause: unknown };
/** Cause type for promise rejections in async batch helpers */
export type PromiseRejectionCause = { type: "PROMISE_REJECTION"; reason: unknown };
export type EmptyInputError = { type: "EMPTY_INPUT"; message: string };
export type MaybeAsyncResult<T, E = unknown> = Result<T, E> | Promise<Result<T, E>>;

// =============================================================================
// Result Constructors
// =============================================================================

/**
 * Creates a successful Result.
 * Use this when an operation completes successfully.
 *
 * @remarks When to use: Wrap a successful value in a Result for consistent return types.
 *
 * @param value - The success value to wrap
 * @returns An Ok object with `{ ok: true, value }`
 *
 * @example
 * ```typescript
 * const success = ok(42);
 * // Type: Ok<number>
 *
 * function divide(a: number, b: number): Result<number, { type: "DIVISION_BY_ZERO" }> {
 *   if (b === 0) return err({ type: "DIVISION_BY_ZERO" });
 *   return ok(a / b);
 * }
 * ```
 */
export function ok<T>(value: T): Ok<T> {
  return { ok: true as const, value };
}

/**
 * Creates a failed Result.
 * Use this when an operation fails.
 *
 * @remarks When to use: Return a typed failure without throwing so callers can handle it explicitly.
 *
 * @param error - The error value describing what went wrong (e.g., error code, object)
 * @returns An Err object with `{ ok: false, error }`
 *
 * @example
 * ```typescript
 * // Simple error
 * const r1 = err({ type: "NOT_FOUND" });
 * // Type: Err<{ readonly type: "NOT_FOUND" }>
 *
 * // Error with context (include in error object)
 * const r2 = err({ type: "PROCESSING_FAILED", cause: originalError });
 * // Type: Err<{ readonly type: "PROCESSING_FAILED"; readonly cause: Error }>
 * ```
 */
// `const E` so the discriminant survives inference. Without it,
// `err({ type: "NOT_FOUND" })` widens to `{ type: string }`, which silently
// destroys the discriminated union for any dep that doesn't annotate its
// return type — no exhaustive switch, no narrowing on `.type`. Callers used to
// need `as const` to get this back; now they don't.
//
// The cost is `readonly` modifiers on inferred error literals, so an inferred
// error object containing an array (`{ fields: ["email"] }`) is a readonly
// tuple and won't assign to a mutable `string[]`. Annotating the function's
// return type — the documented pattern — makes it contextual and avoids this.
// Deliberately NOT unwrapped with a `Mutable<E>` helper: that flattens
// `Error`/`TaggedError` instances into structural objects, which is a worse
// and far more common regression than the readonly-array papercut it fixes.
export const err: <const E extends ErrorValue, C = unknown>(error: E, options?: { cause?: C }) => Err<E, C> =
  errAny;

/**
 * @internal Unconstrained `err` for library code that forwards an already-typed
 * `E` (generic plumbing, `unknown` causes). Not exported from any entry point.
 */
export function errAny<E, C = unknown>(error: E, options?: { cause?: C }): Err<E, C> {
  const cause = options?.cause;
  return { ok: false as const, error, ...(cause !== undefined ? { cause } : {}) } as Err<E, C>;
}

/** A whole Result: `ok: true` with a `value`, or `ok: false` with an `error`. A plain object with an `ok` key is data. */
function isCompleteResult(value: unknown): value is Result<unknown, unknown> {
  if (typeof value !== "object" || value === null || !("ok" in value)) {
    return false;
  }

  return value.ok === true ? "value" in value : value.ok === false && "error" in value;
}

// =============================================================================
// Type Guards
// =============================================================================

/**
 * Checks if a Result is successful.
 * Use this to narrow the type of a Result to the success case.
 *
 * @remarks When to use: Prefer functional-style checks or array filtering over `result.ok`.
 *
 * @param r - The Result to check
 * @returns `true` if successful, allowing access to `r.value`
 *
 * @example
 * ```typescript
 * const r = someOperation();
 * if (isOk(r)) {
 *   // Use r.value (Type is T)
 *   processValue(r.value);
 * } else {
 *   // Handle r.error (Type is E)
 *   handleError(r.error);
 * }
 * ```
 */
export const isOk = <T, E>(r: Result<T, E>): r is Ok<T> => r.ok;

/**
 * Checks if a Result is a failure.
 * Use this to narrow the type of a Result to the error case.
 *
 * @remarks When to use: Prefer functional-style checks or array filtering over `result.ok`.
 *
 * @param r - The Result to check
 * @returns `true` if failed, allowing access to `r.error` and `r.cause`
 *
 * @example
 * ```typescript
 * if (isErr(r)) {
 *   // Handle error case early
 *   return;
 * }
 * // Proceed with success case
 * ```
 */
export const isErr = <T, E>(r: Result<T, E>): r is Err<E> => !r.ok;

/**
 * Checks if an error is an UnexpectedError.
 * Used internally by the framework but exported for advanced custom handling.
 * Indicates an error that wasn't typed/expected in the `run` signature.
 *
 * @remarks When to use: Distinguish unexpected failures from your typed error union.
 */
export const isUnexpectedError = (e: unknown): e is UnexpectedError =>
  e instanceof UnexpectedError ||
  (typeof e === "object" &&
    e !== null &&
    "_tag" in e &&
    (e as { _tag: string })._tag === "UnexpectedError");

/**
 * Checks if an error is a PromiseRejectedError.
 * Occurs when a Promise rejects in batch operations (allAsync, anyAsync, zipAsync).
 *
 * @example
 * ```typescript
 * onError: (error): FetchError => {
 *   if (isPromiseRejectedError(error)) return { type: 'FETCH_FAILED' };
 *   return error; // TypeScript narrows to FetchError
 * }
 * ```
 */
export const isPromiseRejectedError = (e: unknown): e is PromiseRejectedError =>
  typeof e === "object" &&
  e !== null &&
  (e as PromiseRejectedError).type === PROMISE_REJECTED;

// =============================================================================
// Error Matching
// =============================================================================

/**
 * Type for exhaustive error handlers mapping string literal errors and UnexpectedError.
 * Each key in E gets a handler, plus UnexpectedError is required.
 */
/**
 * The discriminant of one member of an error union.
 *
 * A bare string error is its own tag; a tagged object or `TaggedError` class
 * is keyed by its `type` (with the deprecated `_tag` accepted as a fallback),
 * so one set of handlers covers a union that mixes both shapes.
 */
export type ErrorTagOf<E> = E extends string
  ? E
  : E extends { readonly type: infer T extends string }
    ? T
    : E extends { readonly _tag: infer T extends string }
      ? T
      : never;

/** The member of error union `E` carrying tag `K`. */
export type ErrorByTag<E, K extends string> = E extends string
  ? E extends K
    ? E
    : never
  : E extends { readonly type: K }
    ? E
    : E extends { readonly _tag: K }
      ? E
      : never;

export type MatchErrorHandlers<E, R> = {
  [K in Exclude<ErrorTagOf<E>, "UnexpectedError">]: (
    error: ErrorByTag<E, K>
  ) => R;
} & {
  UnexpectedError: (error: UnexpectedError) => R;
};

/**
 * Exhaustive pattern matching for error types.
 * Handles both string literal errors and UnexpectedError, ensuring all cases are covered.
 *
 * @param error - The error to match (string literal or UnexpectedError)
 * @param handlers - Object with a handler for each error case plus UnexpectedError
 * @returns The result of the matched handler
 *
 * @example
 * ```typescript
 * type FetchError = { type: "NOT_FOUND" } | { type: "FETCH_ERROR" };
 * const result: Result<User, FetchError | UnexpectedError> = await fetchUser();
 *
 * if (!result.ok) {
 *   return matchError(result.error, {
 *     NOT_FOUND: () => 404,
 *     FETCH_ERROR: () => 500,
 *     UnexpectedError: (e) => { throw e.cause; }
 *   });
 * }
 * ```
 */
export function matchError<E, R>(
  handlers: MatchErrorHandlers<E, R>
): (error: E | UnexpectedError) => R;
export function matchError<E, R>(
  error: E | UnexpectedError,
  handlers: MatchErrorHandlers<E, R>
): R;
export function matchError<E, R>(
  errorOrHandlers: E | UnexpectedError | MatchErrorHandlers<E, R>,
  handlers?: MatchErrorHandlers<E, R>
): R | ((error: E | UnexpectedError) => R) {
  if (handlers === undefined) {
    const h = errorOrHandlers as MatchErrorHandlers<E, R>;
    return (e: E | UnexpectedError) => matchError(e, h);
  }
  const error = errorOrHandlers as E | UnexpectedError;
  // Handle UnexpectedError instances
  if (isUnexpectedError(error)) {
    return handlers.UnexpectedError(error as UnexpectedError);
  }
  // A bare string error is its own tag; anything else is keyed by `type`,
  // falling back to the deprecated `_tag`. This is what lets one handler
  // object cover a union that mixes string tags and TaggedError classes.
  const tag =
    typeof error === "string"
      ? error
      : ((error as { type?: string; _tag?: string } | null)?.type ??
        (error as { _tag?: string } | null)?._tag);
  const handler = (handlers as unknown as Record<string, (e: unknown) => R>)[
    tag as string
  ];
  if (!handler) {
    throw new Error(
      `[awaitly] matchError: no handler for error tag ${JSON.stringify(tag)}`
    );
  }
  return handler(error);
}

// =============================================================================
// Type Utilities
// =============================================================================

type AnyFunction = (...args: never[]) => unknown;

/**
 * Helper to extract the error type from Result or AsyncResult return values.
 * Works even when a function is declared to return a union of both forms.
 * Plain (non-Result) return types contribute `never` — without the [never]
 * guard they would infer `unknown` and poison error unions built from
 * mixed deps.
 */
type ErrorOfReturn<R> = [Extract<Awaited<R>, { ok: false }>] extends [never]
  ? never
  : Extract<Awaited<R>, { ok: false }> extends { error: infer E }
    ? E
    : never;

/**
 * Extract error type from a single function's return type
 */
export type ErrorOf<T extends AnyFunction> = ErrorOfReturn<ReturnType<T>>;

/**
 * Extract union of error types from multiple functions (tuple form)
 */
export type Errors<T extends AnyFunction[]> = {
  [K in keyof T]: ErrorOf<T[K]>;
}[number];

/**
 * Extract union of error types from a deps object.
 *
 * @example
 * ```typescript
 * const deps = { getUser, createOrder, sendEmail };
 * type E = ErrorsOf<typeof deps>;
 * // = { type: "NOT_FOUND" } | { type: "ORDER_FAILED" } | { type: "EMAIL_ERROR" }
 * ```
 */
export type ErrorsOf<Deps extends Record<string, AnyFunction>> = {
  [K in keyof Deps]: ErrorOf<Deps[K]>;
}[keyof Deps];

/**
 * Extract value type from Result
 */
export type ExtractValue<T> = T extends { ok: true; value: infer U }
  ? U
  : never;

/**
 * Extract error type from Result
 */
export type ExtractError<T> = T extends { ok: false; error: infer E }
  ? E
  : never;

/**
 * Extract cause type from Result
 */
export type ExtractCause<T> = T extends { ok: false; cause?: infer C }
  ? C
  : never;

/**
 * Helper to extract the cause type from Result or AsyncResult return values.
 * Works even when a function is declared to return a union of both forms.
 */
type CauseOfReturn<R> = Extract<Awaited<R>, { ok: false }> extends { cause?: infer C }
  ? C
  : never;

/**
 * Extract cause type from a function's return type
 */
export type CauseOf<T extends AnyFunction> = CauseOfReturn<ReturnType<T>>;

// =============================================================================
// Step Options
// =============================================================================

/**
 * Options for configuring a step within a workflow.
 * Use these to enable tracing, caching, state persistence, and static analysis.
 */
export type StepOptions<
  Errs extends readonly string[] = readonly string[],
  Out extends string | undefined = undefined,
> = {
  /**
   * Stable identity key for the step.
   * REQUIRED for:
   * 1. Caching: Used as the cache key.
   * 2. Resuming: Used to identify which steps have already completed.
   *
   * Must be unique within the workflow.
   */
  key?: string | undefined;

  /**
   * Short description for labels/tooltips.
   * Used by static analysis visualization tools.
   */
  description?: string | undefined;

  /**
   * Full markdown documentation for the step.
   * Used by static analysis visualization tools.
   */
  markdown?: string | undefined;

  /**
   * Retry configuration for transient failures.
   * When specified, the step will retry on errors according to this config.
   */
  retry?: RetryOptions | undefined;

  /**
   * Timeout configuration for the operation.
   * When specified, each attempt will be aborted after the timeout duration.
   */
  timeout?: TimeoutOptions | undefined;

  /**
   * Time-to-live for this step's cache entry in milliseconds.
   * Overrides any global cache TTL. Requires `key` for caching.
   */
  ttl?: number | undefined;

  // ==========================================================================
  // Static Analysis Options
  // ==========================================================================

  /**
   * Declared tagged errors this step may return.
   * Used by the static analyzer to build error flow graphs.
   *
   * Use `tags()` helper when storing in a variable:
   * @example
   * ```typescript
   * const cartErrors = tags('CART_NOT_FOUND', 'CART_EMPTY');
   * await step('getCart', () => getCart(id), { errors: cartErrors });
   *
   * // Or inline (no helper needed)
   * await step('getCart', () => getCart(id), {
   *   errors: ['CART_NOT_FOUND', 'CART_EMPTY'],
   * });
   * ```
   */
  errors?: Errs | undefined;

  /**
   * Write the step's return value to this context key.
   * Replaces manual `ctx.set()` calls for the happy path.
   *
   * @example
   * ```typescript
   * await step('getCart', () => getCart(id), { out: 'cart' });
   * // Now ctx.cart contains the result
   * ```
   */
  out?: Out | undefined;

  /**
   * Override auto-detected reads from context.
   * Use when the analyzer can't trace complex data dependencies.
   *
   * @example
   * ```typescript
   * await step('charge', () => chargeCard(getCartTotal()), {
   *   reads: ['cart'],  // Explicitly declare dependency
   * });
   * ```
   */
  reads?: readonly string[] | undefined;

  /**
   * Hint for dependency source tracking.
   * Use when the callback is complex and the analyzer can't detect
   * which dependency function is being called.
   *
   * @example
   * ```typescript
   * await step('getCart', () => {
   *   const id = transform(ctx.input.cartId);
   *   return deps.getCart(id);
   * }, {
   *   dep: 'getCart',  // Hint for analyzer
   * });
   * ```
   */
  dep?: string | undefined;

  // ==========================================================================
  // Agent Metadata — Architecture & Intent
  // ==========================================================================

  /**
   * Why this step exists in the business flow.
   * Unlike `description` (which says *what* the step does), `intent` explains
   * the business reason it exists in the workflow.
   *
   * @example
   * ```typescript
   * await step('validateCart', () => validate(cart), {
   *   description: 'Validates cart contents and pricing',
   *   intent: 'Prevent charging customers for out-of-stock items',
   * });
   * ```
   */
  intent?: string | undefined;

  /**
   * Business domain this step belongs to.
   * Used by the static analyzer to group steps by bounded context.
   *
   * @example
   * ```typescript
   * await step('chargeCard', () => charge(card, amount), {
   *   domain: 'payments',
   * });
   * ```
   */
  domain?: string | undefined;

  /**
   * Team, service, or bounded-context that owns this step.
   *
   * @example
   * ```typescript
   * await step('shipOrder', () => ship(order), {
   *   owner: 'fulfillment-team',
   * });
   * ```
   */
  owner?: string | undefined;

  /**
   * Classification tags for this step.
   *
   * Recommended vocabulary:
   * `'side-effect'`, `'external-api'`, `'idempotent'`, `'read-only'`,
   * `'cacheable'`, `'pii'`, `'pci'`, `'compensatable'`
   *
   * @example
   * ```typescript
   * await step('chargeCard', () => charge(card, amount), {
   *   tags: ['side-effect', 'external-api', 'pci'],
   * });
   * ```
   */
  tags?: readonly string[] | undefined;

  // ==========================================================================
  // Agent Metadata — Effects & Dependencies
  // ==========================================================================

  /**
   * Human-oriented descriptions of state mutations this step performs.
   * These are free-text labels for documentation and visualization — they are
   * not machine-parsed at runtime.
   *
   * A future `stateEffects` field will provide structured effect declarations.
   *
   * @example
   * ```typescript
   * await step('placeOrder', () => place(cart), {
   *   stateChanges: ['order.status → PLACED', 'inventory.reserved += qty'],
   * });
   * ```
   */
  stateChanges?: readonly string[] | undefined;

  /**
   * Domain events this step produces.
   * Used by the static analyzer to build event flow graphs.
   *
   * @example
   * ```typescript
   * await step('placeOrder', () => place(cart), {
   *   emits: ['OrderPlaced', 'InventoryReserved'],
   * });
   * ```
   */
  emits?: readonly string[] | undefined;

  /**
   * External systems or services this step calls.
   * Used by the static analyzer to map external dependencies.
   *
   * @example
   * ```typescript
   * await step('chargeCard', () => charge(card, amount), {
   *   calls: ['stripe-api', 'fraud-detection-service'],
   * });
   * ```
   */
  calls?: readonly string[] | undefined;

  // ==========================================================================
  // Agent Metadata — Error Classification
  // ==========================================================================

  /**
   * Structured metadata for each error this step may produce.
   * Keys should match entries in the `errors` array.
   *
   * Note: `retryable` classifies the error's nature (whether it CAN be retried),
   * separate from whether this step actually retries it (that's `retry.shouldRetry`).
   * Both dimensions are useful — "this error IS retryable" vs "this step DOES retry it".
   * Defaults to `undefined` (unknown), not `true`.
   *
   * @example
   * ```typescript
   * await step('chargeCard', () => charge(card, amount), {
   *   errors: ['CARD_DECLINED', 'GATEWAY_TIMEOUT'],
   *   errorMeta: {
   *     CARD_DECLINED: {
   *       retryable: false,
   *       severity: 'business',
   *       description: 'Card was declined by issuer',
   *     },
   *     GATEWAY_TIMEOUT: {
   *       retryable: true,
   *       severity: 'infrastructure',
   *       description: 'Payment gateway did not respond in time',
   *     },
   *   },
   * });
   * ```
   */
  errorMeta?: Record<string, ErrorClassification> | undefined;

  /**
   * Compensation action to run if a later step fails.
   *
   * When set, the step's return value is captured. If the workflow later fails
   * (any step error, or the user callback throws), every step that recorded a
   * compensation runs its `compensate` callback in reverse order.
   *
   * If a compensation throws, errors are collected. When at least one fails,
   * the workflow result becomes a `SagaCompensationError` containing the
   * original error and all compensation failures.
   *
   * @example
   * ```typescript
   * const reservation = await step('reserve', () => deps.reserve(items), {
   *   compensate: (r) => deps.release(r.id),
   * });
   * ```
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  compensate?: CompensationAction<any> | undefined;
};

/** A rollback action. Returned Results are inspected; an err is a compensation failure. */
export type CompensationAction<T> = (value: T) => unknown;

/** Shared error classification — used in StepOptions.errorMeta, diagnostics, and wide events. */
export interface ErrorClassification {
  retryable?: boolean;
  severity?: 'business' | 'infrastructure' | 'validation';
  description?: string;
}

/** Runtime-visible business context from StepOptions. Does NOT include errorMeta. */
export interface StepMetadata {
  intent?: string;
  domain?: string;
  owner?: string;
  tags?: readonly string[];
  stateChanges?: readonly string[];
  emits?: readonly string[];
  calls?: readonly string[];
}

/** Runtime error diagnostics. classification is the matched ErrorClassification for this error. */
export interface StepErrorDiagnostics {
  tag: string;
  classification?: ErrorClassification;
  attempt?: number;             // 1-based
  cumulativeDurationMs?: number; // execution only, excludes backoff
  origin: 'result' | 'throw' | 'timeout';
}

/** Extract canonical error tag. Priority: _tag > tag > code > Error.name > "unknown".
 * Tags are case-sensitive, whitespace-trimmed, otherwise deps.
 * Note: Error.name is fallback-grade (often too coarse like "Error", "TypeError"). */
export function extractErrorTag(error: unknown): string {
  if (error == null) return 'unknown';

  if (typeof error === 'string') return error.trim() || 'unknown';

  if (typeof error === 'object') {
    // Priority 1: _tag (TaggedError pattern)
    const tagged = error as Record<string, unknown>;
    if (typeof tagged._tag === 'string') {
      const trimmed = tagged._tag.trim();
      if (trimmed) return trimmed;
    }
    // Priority 2: tag
    if (typeof tagged.tag === 'string') {
      const trimmed = tagged.tag.trim();
      if (trimmed) return trimmed;
    }
    // Priority 3: code — string used directly, number stringified, anything else skipped
    if (typeof tagged.code === 'string') {
      const trimmed = tagged.code.trim();
      if (trimmed) return trimmed;
    } else if (typeof tagged.code === 'number') {
      return String(tagged.code);
    }
    // Priority 4: Error.name (fallback-grade)
    if (error instanceof Error && error.name) {
      const trimmed = error.name.trim();
      if (trimmed) return trimmed;
    }
  }

  return 'unknown';
}

/** Look up ErrorClassification from errorMeta for a given tag. */
export function lookupErrorClassification(
  tag: string,
  errorMeta?: Record<string, ErrorClassification>,
): ErrorClassification | undefined {
  if (!errorMeta || !tag) return undefined;
  return errorMeta[tag];
}

/** Extract StepMetadata from StepOptions (returns undefined when empty). */
export function extractStepMetadata(options: StepOptions): StepMetadata | undefined {
  const { intent, domain, owner, tags, stateChanges, emits, calls } = options;
  if (!intent && !domain && !owner && !tags?.length && !stateChanges?.length && !emits?.length && !calls?.length) {
    return undefined;
  }
  const metadata: StepMetadata = {};
  if (intent) metadata.intent = intent;
  if (domain) metadata.domain = domain;
  if (owner) metadata.owner = owner;
  if (tags?.length) metadata.tags = tags;
  if (stateChanges?.length) metadata.stateChanges = stateChanges;
  if (emits?.length) metadata.emits = emits;
  if (calls?.length) metadata.calls = calls;
  return metadata;
}

/** Build StepErrorDiagnostics from error + errorMeta. */
function buildStepErrorPayload(
  error: unknown,
  errorMeta: StepOptions['errorMeta'],
  origin: StepErrorDiagnostics['origin'],
  attempt?: number,
  cumulativeDurationMs?: number,
): StepErrorDiagnostics {
  const tag = extractErrorTag(error);
  const classification = lookupErrorClassification(tag, errorMeta);
  const diagnostics: StepErrorDiagnostics = { tag, origin };
  if (classification !== undefined) diagnostics.classification = classification;
  if (attempt !== undefined) diagnostics.attempt = attempt;
  if (cumulativeDurationMs !== undefined) diagnostics.cumulativeDurationMs = cumulativeDurationMs;
  return diagnostics;
}

// =============================================================================
// Retry and Timeout Types
// =============================================================================

/**
 * Backoff strategy for retry operations.
 */
export type BackoffStrategy = "fixed" | "linear" | "exponential";

/**
 * Configuration for step retry behavior.
 */
export type RetryOptions<E = unknown> = {
  /**
   * Total number of attempts (1 = no retry, 3 = initial + 2 retries).
   * Must be >= 1.
   */
  attempts: number;

  /**
   * Backoff strategy between retries.
   * - 'fixed': Same delay each time (initialDelay)
   * - 'linear': Delay increases linearly (initialDelay * attempt)
   * - 'exponential': Delay doubles each time (initialDelay * 2^(attempt-1))
   * @default 'exponential'
   */
  backoff?: BackoffStrategy;

  /**
   * Initial delay in milliseconds before first retry.
   * @default 100
   */
  initialDelay?: number;

  /**
   * Alias for `initialDelay`, matching the `retry()` dependency policy so the
   * same spelling works in both places. `initialDelay` wins if both are set.
   */
  delay?: number;

  /**
   * Maximum delay cap in milliseconds.
   * Prevents exponential backoff from growing too large.
   * @default 30000 (30 seconds)
   */
  maxDelay?: number;

  /**
   * Whether to add random jitter (0-25% of delay).
   * Helps prevent thundering herd when multiple workflows retry simultaneously.
   * @default true
   */
  jitter?: boolean;

  /**
   * Predicate to determine if a retry should occur.
   * Receives the error and current attempt number (1-indexed).
   * Return true to retry, false to fail immediately.
   * @default Typed errors retry; UnexpectedError and untagged throws do not.
   */
  shouldRetry?: (error: E, attempt: number) => boolean;

  /**
   * Alias for `shouldRetry`, matching the `retry()` dependency policy so the
   * same spelling works in both places. `shouldRetry` wins if both are set.
   */
  retryIf?: (error: E, attempt: number) => boolean;

  /**
   * Clock used for retry delays. Defaults to the run/workflow clock, or
   * the system clock when used outside `run()`.
   */
  clock?: Clock;

  /**
   * Callback invoked before each retry attempt.
   * Useful for logging, metrics, or side effects.
   */
  onRetry?: (error: E, attempt: number, delayMs: number) => void;
};

/**
 * Timeout behavior when the timeout is reached.
 *
 * - 'error' (default): Return an error result with StepTimeoutError
 * - 'option': Return Ok(undefined) instead of an error (useful for optional operations)
 * - 'disconnect': Let the operation complete in background, return timeout error immediately
 * - function: Custom handler to generate the timeout error
 */
export type TimeoutBehavior<TErr = unknown> =
  | "error"
  | "option"
  | "disconnect"
  | ((stepInfo: { name?: string; key?: string; ms: number }) => TErr & ErrorValue);

/**
 * Configuration for step timeout behavior.
 */
export type TimeoutOptions<TErr = unknown> = {
  /**
   * Timeout duration in milliseconds per attempt.
   * When combined with retry, each attempt gets its own timeout.
   */
  ms: number;

  /**
   * Custom error to use when timeout occurs.
   *
   * On `step.withTimeout` this is checked against the workflow's error union,
   * so a tag that is not in it is a compile error rather than a silent
   * `unknown`. Add new tags with `errors: [...]`.
   *
   * @default StepTimeoutError with step details
   */
  error?: TErr;

  /**
   * Whether to pass an AbortSignal to the operation.
   * When true, the operation function receives (signal: AbortSignal) as argument.
   * Useful for fetch() and other APIs that support cancellation.
   * @default false
   */
  signal?: boolean;

  /**
   * Behavior when timeout is reached.
   *
   * - 'error' (default): Return StepTimeoutError (or custom error if provided)
   * - 'option': Return Ok(undefined) instead of error (operation treated as optional)
   * - 'disconnect': Let operation complete in background, return error immediately
   * - function: Custom handler `(stepInfo) => customError`
   *
   * @default 'error'
   *
   * @example
   * ```typescript
   * // Default: Return timeout error
   * step.withTimeout(() => slowOp(), { ms: 5000 });
   *
   * // Optional: Return undefined if times out
   * step.withTimeout(() => optionalOp(), { ms: 5000, onTimeout: 'option' });
   *
   * // Disconnect: Don't wait for slow operation
   * step.withTimeout(() => fireAndForget(), { ms: 5000, onTimeout: 'disconnect' });
   *
   * // Custom error — the tag must be in the workflow's error union, so
   * // declare it with `errors: [...]` on createWorkflow. An undeclared tag
   * // is a compile error rather than a silent `unknown`.
   * const workflow = createWorkflow({ apiCall }, { errors: ['API_TIMEOUT'] });
   * await workflow.run(async ({ step, deps }) =>
   *   step.withTimeout('apiCall', () => deps.apiCall(), {
   *     ms: 5000,
   *     onTimeout: () => ({ type: 'API_TIMEOUT' }),
   *   })
   * );
   * ```
   */
  onTimeout?: TimeoutBehavior<TErr>;
};

// =============================================================================
// RunStep Interface
// =============================================================================

/**
 * The `step` object passed to the function in `run(async ({ step }) => { ... })`.
 * acts as the bridge between your business logic and the workflow engine.
 *
 * It provides methods to:
 * 1. Execute operations that return `Result` types.
 * 2. safely wrap operations that might throw exceptions (using `step.try`).
 * 3. Assign names and keys to operations for tracing and caching.
 *
 * @template E - The union of all known error types expected in this workflow.
 */
export interface RunStep<E = unknown> {
  /**
   * Execute a Result-returning operation with explicit step ID.
   *
   * The ID is used for:
   * - Static analysis visualization
   * - Error flow tracking
   * - Step identification in diagrams
   * - Caching and resume (ID is used as the cache key)
   *
   * @param id - Unique step identifier (string literal for static analysis)
   * @param operation - A function that returns a Result or AsyncResult
   * @param options - Step options
   * @returns The success value (unwrapped)
   * @throws {EarlyExit} If the result is an error (stops execution safely)
   *
   * @example
   * ```typescript
   * const cart = await step('getCart', () => getCart(ctx.input.cartId), {
   *   errors: ['CART_NOT_FOUND', 'CART_EMPTY'],
   *   out: 'cart',
   * });
   * ```
   */
  // `R` captures the callback's whole return type. Inferring the value and
  // error separately (`() => Result<T, StepE>`) pinned `StepE` to the first
  // `Err` member of a multi-branch callback and rejected the rest, so a step
  // that returns two of the workflow's declared errors failed to compile.
  <R extends MaybeAsyncResult<unknown, E>>(
    id: string,
    operation: () => R,
    options?: StepOptions
  ): Promise<ExtractValue<Awaited<R>>>;

  /**
   * Execute a standard throwing operation safely.
   * Catches exceptions and maps them to a typed error.
   *
   * Use this when integrating with libraries that throw exceptions.
   * Supports retry, timeout, and compensate options inline.
   *
   * @param id - Unique identifier for this step (required for analysis and caching)
   * @param operation - A function that returns a value or Promise (may throw)
   * @param options - Configuration including error mapping, retry, timeout, compensate
   * @returns The success value
   * @throws {EarlyExit} If the operation throws (stops execution safely)
   *
   * @example
   * ```typescript
   * // Basic
   * const data = await step.try("db-query", () => db.query(), {
   *   onError: (e) => ({ type: "DB_ERROR", cause: e }),
   * });
   *
   * // With retry + timeout
   * const data = await step.try("api-call", () => callApi(), {
   *   onError: (e) => ({ type: "API_ERROR" }),
   *   retry: { attempts: 3, initialDelay: 100 },
   *   timeout: { ms: 5000 },
   * });
   * ```
   */
  try: <T, const Err extends E & ErrorValue>(
    id: string,
    operation: () => T | Promise<T>,
    options:
      | {
          error: Err;
          key?: string;
          ttl?: number;
          retry?: RetryOptions<Err>;
          timeout?: TimeoutOptions;
          compensate?: CompensationAction<T>;
        }
      | {
          onError: (cause: unknown) => Err;
          key?: string;
          ttl?: number;
          retry?: RetryOptions<Err>;
          timeout?: TimeoutOptions;
          compensate?: CompensationAction<T>;
        }
  ) => Promise<T>;

  /**
   * Execute a Result-returning function and map its error to a typed error.
   *
   * Use this when calling functions that return Result<T, E> and you want to
   * map their typed errors to your workflow's error type. Unlike step.try(),
   * the error passed to onError is typed (not unknown).
   *
   * @param id - Unique identifier for this step (required for analysis and caching)
   * @param operation - A function that returns a Result or AsyncResult
   * @param options - Configuration including error mapping
   * @returns The success value (unwrapped)
   * @throws {EarlyExit} If the result is an error (stops execution safely)
   *
   * @example
   * ```typescript
   * const response = await step.fromResult(
   *   "call-provider",
   *   () => callProvider(input),
   *   {
   *     onError: (providerError) => ({
   *       type: "PROVIDER_FAILED",
   *       provider: providerError.provider,
   *       cause: providerError
   *     })
   *   }
   * );
   * ```
   */
  fromResult: <T, ResultE, const Err extends E & ErrorValue>(
    id: string,
    operation: () => Result<T, ResultE> | AsyncResult<T, ResultE>,
    options:
      | { error: Err; key?: string; ttl?: number }
      | { onError: (resultError: ResultE) => Err; key?: string; ttl?: number }
  ) => Promise<T>;

  /**
   * Execute an operation that may return null/undefined and convert to a typed error.
   *
   * Shorthand for wrapping `fromNullable()` in a step — avoids boilerplate when
   * looking up optional values (database finds, map lookups, etc.).
   *
   * @param id - Unique step identifier
   * @param operation - A function that returns `T | null | undefined` (or a Promise thereof)
   * @param onNull - Returns the typed error when operation returns null/undefined
   *
   * @example
   * ```typescript
   * const user = await step.fromNullable(
   *   'getUser',
   *   () => db.users.findById(id),
   *   () => ({ type: 'NOT_FOUND', id })
   * );
   * ```
   */
  fromNullable: <T, const Err extends E & ErrorValue>(
    id: string,
    operation: () => T | null | undefined | Promise<T | null | undefined>,
    onNull: () => Err,
    options?: { key?: string; ttl?: number }
  ) => Promise<T>;

  /**
   * Execute parallel operations with scope events for visualization.
   *
   * This wraps the operations with scope_start and scope_end events, enabling
   * visualization of parallel execution branches.
   *
   * @overload Object form - step.all(name, { key: () => ... })
   * @overload Array form - step.all(name, () => allAsync([...]))
   *
   * @example Object form
   * ```typescript
   * const { user, posts } = await step.all('Fetch user data', {
   *   user: () => fetchUser(id),
   *   posts: () => fetchPosts(id),
   * });
   * ```
   *
   * @example Canonical form (strict mode)
   * ```typescript
   * const { user, posts } = await step.all('Fetch user data', {
   *   user: { fn: () => fetchUser(id), errors: ['NOT_FOUND'] },
   *   posts: { fn: () => fetchPosts(id), errors: ['FETCH_ERROR'] },
   * });
   * ```
   *
   * @example Array form
   * ```typescript
   * const [user, posts] = await step.all('Fetch all data', () =>
   *   allAsync([fetchUser(id), fetchPosts(id)])
   * );
   * ```
   */
  all: {
    // Object form: step.all(name, { key: () => ... })
    <
      TOperations extends Record<
        string,
        () => MaybeAsyncResult<unknown, E>
      >
    >(
      name: string,
      operations: TOperations
    ): Promise<{
      [K in keyof TOperations]: TOperations[K] extends () => MaybeAsyncResult<
        infer V,
        E
      >
        ? V
        : never;
    }>;

    // Object form canonical: step.all(name, { key: { fn, errors } })
    <
      TOperations extends Record<
        string,
        ParallelOperationDescriptor<unknown, readonly string[]>
      >
    >(
      name: string,
      operations: TOperations
    ): Promise<{
      [K in keyof TOperations]: TOperations[K] extends ParallelOperationDescriptor<
        infer V,
        readonly string[]
      >
        ? V
        : never;
    }>;

    // Array form: step.all(name, () => allAsync([...]))
    // `R` captures the callback's whole return type — see the note on the
    // `step()` call signature above.
    <R extends MaybeAsyncResult<unknown[], E>>(
      name: string,
      operation: () => R
    ): Promise<ExtractValue<Awaited<R>>>;
  };

  /**
   * Run every operation in parallel and keep every failure.
   *
   * Each operation is a step with the id `name.key`. An `err` it returns goes
   * into `errors` (in declaration order) and the run continues, so these errors
   * stay out of the run's own error union. An operation that throws still ends
   * the run, once every operation has finished.
   *
   * @param name - Name for this group, and the prefix of each step id
   * @param operations - Object of thunks returning Results
   * @param options.key - Replaces `name` in the step cache keys, for a group inside a raw loop
   *
   * @example
   * ```typescript
   * const { values, errors } = await step.allSettled('checks', {
   *   name: () => checkName(user.name),
   *   age: () => checkAge(user.age),
   * });
   * return { allowed: errors.length === 0, blockers: errors.map((e) => e.type) };
   * ```
   */
  allSettled: <
    TOperations extends Record<string, () => MaybeAsyncResult<unknown, unknown>>
  >(
    name: string,
    operations: TOperations,
    options?: { key?: string }
  ) => Promise<AllSettledSteps<TOperations>>;

  /**
   * Execute a race operation (anyAsync) with scope events for visualization.
   *
   * This wraps the operation with scope_start and scope_end events, enabling
   * visualization of racing execution branches.
   *
   * @param name - Name for this race block (used in visualization)
   * @param operation - A function that returns a Result from anyAsync
   * @returns The success value (first to succeed)
   *
   * @example
   * ```typescript
   * const data = await step.race('Fastest API', () =>
   *   anyAsync([fetchFromPrimary(id), fetchFromFallback(id)])
   * );
   * ```
   */
  race: <R extends MaybeAsyncResult<unknown, E>>(
    name: string,
    operation: () => R
  ) => Promise<ExtractValue<Awaited<R>>>;

  /**
   * Execute a primary operation with a fallback if the primary fails.
   *
   * If the primary operation returns an error, the fallback is executed instead.
   * When `on` is specified, the fallback only runs for that specific error;
   * other errors propagate without invoking the fallback.
   *
   * Returns `Promise<T>` — errors escape via earlyExit into the workflow's error channel.
   * The error union `E1 | E2` is the generic constraint propagated to the workflow.
   *
   * @overload Fallback on ANY error from primary
   * @overload Fallback on SPECIFIC error literal only (via `on`)
   *
   * @param id - Unique step identifier (single step ID for events)
   * @param operation - Primary operation that returns AsyncResult
   * @param options - Fallback configuration
   * @returns The success value from primary or fallback
   *
   * @example
   * ```typescript
   * const user = await step.withFallback(
   *   'getUser',
   *   () => fetchFromPrimary(id),
   *   { fallback: () => fetchFromCache(id) }
   * );
   *
   * // With specific error filter
   * const data = await step.withFallback(
   *   'getData',
   *   () => fetchFromApi(id),
   *   { on: 'NOT_FOUND', fallback: () => getDefault(id) }
   * );
   * ```
   */
  withFallback: {
    // Overload 1: fallback on ANY error from primary
    <T, E1 extends E, E2 extends E>(
      id: string,
      operation: () => AsyncResult<T, E1>,
      options: { fallback: () => AsyncResult<T, E2>; key?: string }
    ): Promise<T>;

    // Overload 2: fallback on SPECIFIC error literal only
    <T, E1 extends E & string, E2 extends E>(
      id: string,
      operation: () => AsyncResult<T, E1>,
      options: { on: E1; fallback: () => AsyncResult<T, E2>; key?: string }
    ): Promise<T>;
  };

  /**
   * Execute an operation with automatic resource lifecycle management.
   *
   * Acquires a resource, uses it, and guarantees release regardless of outcome.
   * Release always runs after use completes (even on error or throw).
   * Release errors are logged via console.warn but never override the use result.
   *
   * Under `createWorkflow` or `durable.run` the step is keyed by its id like
   * any other, so a resumed run restores the value `use` returned rather than
   * acquiring the resource again. The resource itself is never restored:
   * `acquire` and `release` run only on the attempt that does the work.
   *
   * @param id - Unique step identifier
   * @param options - Resource lifecycle configuration
   * @returns The success value from the use function
   *
   * @example
   * ```typescript
   * const data = await step.withResource('useDb', {
   *   acquire: () => connectToDb(),
   *   use: (db) => db.query('SELECT * FROM users'),
   *   release: (db) => db.close(),
   * });
   * ```
   */
  withResource: <T, R, AcquireE extends E, UseE extends E>(
    id: string,
    options: {
      acquire: () => AsyncResult<R, AcquireE>;
      use: (resource: R) => AsyncResult<T, UseE>;
      release: (resource: R) => void | Promise<void>;
    }
  ) => Promise<T>;

  /**
   * Execute an operation with retry and optional timeout.
   *
   * Use this for operations that may fail transiently (network issues, rate limits)
   * and benefit from automatic retry with backoff.
   *
   * @param id - Unique identifier for this step (required for analysis and caching)
   * @param operation - A function that returns a Result or AsyncResult
   * @param options - Retry configuration and optional timeout
   * @returns The success value (unwrapped)
   * @throws {EarlyExit} If all retries are exhausted (stops execution safely)
   *
   * @example
   * ```typescript
   * const data = await step.retry(
   *   "fetch-external",
   *   () => fetchFromExternalApi(id),
   *   {
   *     attempts: 3,
   *     backoff: 'exponential',
   *     initialDelay: 200,
   *     shouldRetry: (error) => error.type === 'RATE_LIMITED' || error.type === 'TRANSIENT',
   *     onRetry: (error, attempt, delay) => {
   *       console.log(`Retry ${attempt} after ${delay}ms`);
   *     },
   *   }
   * );
   * ```
   */
  retry: <R extends MaybeAsyncResult<unknown, E>>(
    id: string,
    operation: () => R,
    options: RetryOptions<ExtractError<Awaited<R>>> & {
      key?: string;
      timeout?: TimeoutOptions;
      errors?: readonly string[];
    }
  ) => Promise<ExtractValue<Awaited<R>>>;

  /**
   * Execute an operation with a timeout.
   *
   * Use this for operations that may hang indefinitely (external APIs, connections)
   * and need to be aborted after a certain duration.
   *
   * When `signal: true` is set, an AbortSignal is passed to your operation,
   * which you can use with APIs like fetch() for proper cancellation.
   *
   * @param id - Unique identifier for this step (required for analysis and caching)
   * @param operation - A function that returns a Result (may receive AbortSignal)
   * @param options - Timeout configuration
   * @returns The success value (unwrapped)
   * @throws {EarlyExit} If the operation times out (stops execution safely)
   *
   * @example
   * ```typescript
   * // Without AbortSignal
   * const data = await step.withTimeout(
   *   "fetch-data",
   *   () => fetchData(id),
   *   { ms: 5000 }
   * );
   *
   * // With AbortSignal for fetch()
   * const data = await step.withTimeout(
   *   "fetch-url",
   *   (signal) => fetch(url, { signal }).then(r => ok(r.json())),
   *   { ms: 5000, signal: true }
   * );
   * ```
   */
  withTimeout: <
    R extends MaybeAsyncResult<unknown, E>,
    const TErr extends E = never
  >(
    id: string,
    operation: (() => R) | ((signal: AbortSignal) => R),
    options: TimeoutOptions<TErr> & { key?: string; errors?: readonly string[] }
  ) => Promise<ExtractValue<Awaited<R>>>;

  /**
   * Pause execution for a specified duration.
   *
   * Use this for intentional delays between operations (rate limiting,
   * polling intervals, debouncing). Respects workflow cancellation.
   *
   * @param id - Unique identifier for this step (required for analysis and caching)
   * @param duration - Duration as string ("5s", "100ms") or Duration object
   * @param options - Optional key for per-iteration identity, ttl, description
   * @returns Promise that resolves after the duration
   * @throws {AbortError} If the workflow is cancelled during sleep
   *
   * @example
   * ```typescript
   * // String duration
   * await step.sleep("rate-limit-delay", "5s");
   *
   * // Duration object
   * await step.sleep("my-sleep", seconds(5));
   * ```
   */
  sleep(
    id: string,
    duration: DurationInput,
    options?: { key?: string; ttl?: number; description?: string; signal?: AbortSignal }
  ): Promise<void>;

  // ===========================================================================
  // Streaming Methods
  // ===========================================================================

  /**
   * Get a writable stream for this workflow.
   *
   * Use this to write values that can be consumed by readers
   * (e.g., HTTP response streaming, AI token streaming).
   *
   * @param options - Stream options (namespace, highWaterMark)
   * @returns StreamWriter for writing values
   *
   * @example
   * ```typescript
   * const writer = step.getWritable<string>({ namespace: 'ai-response' });
   *
   * await step(() => generateAI({
   *   prompt: 'Hello',
   *   onToken: async (token) => { await writer.write(token); }
   * }), { key: 'generate' });
   *
   * await writer.close();
   * ```
   */
  getWritable: <T>(options?: StreamWritableOptions) => StreamWriterInterface<T>;

  /**
   * Get a readable stream for this workflow.
   *
   * Use this to consume values from a stream, with support for
   * resuming from a specific position.
   *
   * @param options - Read options (namespace, startIndex)
   * @returns StreamReader for reading values
   *
   * @example
   * ```typescript
   * const reader = step.getReadable<string>({ namespace: 'ai-response' });
   *
   * let result = await reader.read();
   * while (result.ok) {
   *   response.write(result.value);
   *   result = await reader.read();
   * }
   * ```
   */
  getReadable: <T>(options?: StreamReadableOptions) => StreamReaderInterface<T>;

  /**
   * Process stream items with checkpointing.
   *
   * Combines streaming with batch processing - each item is processed
   * and checkpointed, enabling resume from the last successful item.
   *
   * @param source - StreamReader or AsyncIterable to process
   * @param processor - Function to process each item
   * @param options - Processing options
   * @returns Results from all processed items
   *
   * @example
   * ```typescript
   * const reader = step.getReadable<Message>({ namespace: 'messages' });
   *
   * const result = await step.streamForEach(
   *   reader,
   *   async (message, index) => {
   *     const processed = await processMessage(message);
   *     return ok(processed);
   *   },
   *   { name: 'process-messages', checkpointInterval: 10 }
   * );
   *
   * console.log(`Processed ${result.value.processedCount} messages`);
   * ```
   */
  streamForEach: <T, R extends AsyncResult<unknown, E>>(
    source: StreamReaderInterface<T> | AsyncIterable<T>,
    processor: (item: T, index: number) => R,
    options?: StreamForEachStepOptions
  ) => Promise<StreamForEachResultType<ExtractValue<Awaited<R>>>>;

  // ===========================================================================
  // Static Analysis Methods
  // ===========================================================================

  /**
   * Mark a conditional for static analysis with a stable ID and condition label.
   * Runtime: returns the boolean result of condition().
   * Analysis: emits a DecisionNode with stable id and conditionLabel, and attaches
   * the then/else subgraphs from the if/else branches.
   *
   * @param id - Stable identifier for this decision point (string literal for static analysis)
   * @param conditionLabel - Human-readable label describing the condition
   * @param condition - Function that returns the boolean condition
   * @returns The result of the condition function
   *
   * @example
   * ```typescript
   * if (step.if('payment', 'cart.total > 0', () => ctx.ref('cart').total > 0)) {
   *   await step('chargeCard', () => deps.chargeCard(ctx.ref('cart').total), {
   *     errors: ['CARD_DECLINED'],
   *   });
   * } else {
   *   await step('skipPayment', async () => ({ skipped: true }), {
   *     errors: [],
   *   });
   * }
   * ```
   */
  if: <T extends boolean>(
    id: string,
    conditionLabel: string,
    condition: () => T
  ) => T;

  /**
   * Alias for `step.if()`. Mark a conditional for static analysis with a stable ID.
   * Use this to label conditionals in strict mode when they contain step calls.
   *
   * @param id - Stable identifier for this decision point
   * @param conditionLabel - Human-readable label describing the condition
   * @param condition - Function that returns the boolean condition
   * @returns The result of the condition function
   *
   * @example
   * ```typescript
   * if (step.label('email-type', 'user.isPremium', () => user.isPremium)) {
   *   await step('premium', () => sendPriorityEmail(user), { errors: ['EMAIL_FAILED'] });
   * } else {
   *   await step('free', () => sendRegularEmail(user), { errors: ['EMAIL_FAILED'] });
   * }
   * ```
   */
  label: <T extends boolean>(
    id: string,
    conditionLabel: string,
    condition: () => T
  ) => T;

  /**
   * Execute a branch with explicit metadata for static analysis.
   * Use when you want richer analyzer metadata (conditionLabel, per-arm errors).
   * For most cases, use natural if/else with step.label() instead.
   *
   * @param id - Stable identifier for this branch point
   * @param options - Branch configuration with condition, then/else arms, and errors
   * @returns The result from the executed arm
   *
   * @example
   * ```typescript
   * const charge = await step.branch('payment', {
   *   conditionLabel: 'cart.total > 0',
   *   condition: () => ctx.ref('cart').total > 0,
   *   out: 'charge',
   *   then: () => chargeCard(ctx.ref('cart').total),
   *   thenErrors: ['CARD_DECLINED'],
   *   else: () => ok({ skipped: true }),
   *   elseErrors: [],
   * });
   * ```
   */
  branch: <
    T,
    const ThenErrs extends readonly string[] = readonly [],
    const ElseErrs extends readonly string[] = readonly [],
    const Out extends string | undefined = undefined,
  >(
    id: string,
    options: BranchOptions<T, ThenErrs, ElseErrs, Out>
  ) => Promise<T>;

  /**
   * Create an arm definition for use with step.branch().
   * Runtime: returns the arm definition unchanged.
   * Analyzer: extracts arm metadata for visualization.
   *
   * @param fn - The arm function
   * @param errors - Declared errors for this arm
   * @returns The arm definition
   *
   * @example
   * ```typescript
   * const thenArm = step.arm(() => chargeCard(total), ['CARD_DECLINED']);
   * const elseArm = step.arm(() => ok({ skipped: true }), []);
   * ```
   */
  arm: <T, const Errs extends readonly string[] = readonly []>(
    fn: () => T | Promise<T>,
    errors?: Errs
  ) => ArmDefinition<T, Errs>;

  /**
   * Execute a forEach loop with static analysis support.
   * Supports both simple (run) and complex (item) forms.
   *
   * @param id - Stable identifier for this loop
   * @param items - Iterable to loop over
   * @param options - Loop configuration
   * @returns Array of results from each iteration
   *
   * @example Simple form:
   * ```typescript
   * await step.forEach('process-items', items, {
   *   maxIterations: 100,
   *   stepIdPattern: 'process-{i}',
   *   errors: ['PROCESS_ERROR'],
   *   run: (item) => processItem(item),
   * });
   * ```
   *
   * @example Complex form with multiple steps:
   * ```typescript
   * await step.forEach('process-items', items, {
   *   maxIterations: 100,
   *   item: step.item((item, i, innerStep) => {
   *     await innerStep('validate', () => validate(item), { errors: ['INVALID'] });
   *     await innerStep('process', () => process(item), { errors: ['FAILED'] });
   *   }),
   * });
   * ```
   */
  forEach: {
    // Simple form with run callback
    <T, R, const Errs extends readonly string[] = readonly []>(
      id: string,
      items: Iterable<T> | AsyncIterable<T>,
      options: ForEachRunOptions<T, R, Errs>
    ): Promise<Array<R extends Result<infer V, unknown> ? V : R>>;

    // Complex form with item callback
    <T, R>(
      id: string,
      items: Iterable<T> | AsyncIterable<T>,
      options: ForEachItemOptions<T, R>
    ): Promise<R[]>;
  };

  /**
   * Create an item handler for use with step.forEach().
   * Runtime: returns the handler unchanged.
   * Analyzer: extracts the inner step structure.
   *
   * @param handler - Function to process each item
   * @returns The item handler
   *
   * @example
   * ```typescript
   * step.item((item, index, innerStep) => {
   *   await innerStep('validate', () => validate(item));
   *   await innerStep('process', () => process(item));
   * });
   * ```
   */
  item: <T, R>(
    handler: (item: T, index: number, step: RunStep<E>) => R | Promise<R>
  ) => ForEachItemHandler<T, R>;

  /**
   * Wrap a dependency function for static analysis tracking.
   * Returns the function unchanged but marks it for the analyzer.
   *
   * @param name - Name of the dependency (for analyzer tracking)
   * @param fn - The dependency function to wrap
   * @returns The same function, unchanged
   *
   * @example
   * ```typescript
   * await step('getCart', step.dep('getCart', () => deps.getCart(ctx.input.cartId)), {
   *   errors: ['CART_NOT_FOUND'],
   *   out: 'cart',
   * });
   * ```
   */
  dep: <T extends (...args: unknown[]) => unknown>(name: string, fn: T) => T;

  // ===========================================================================
  // Effect-Style Ergonomics
  // ===========================================================================

  /**
   * Run a sub-workflow (or any AsyncResult-returning operation) as a step.
   *
   * The sub-workflow must fail only in ways this workflow already declares —
   * `SubE extends E`. A child that introduces a *new* error cannot widen the
   * parent's union from here: `E` is fixed before the callback is typed, and
   * TypeScript cannot infer it back out of the callback body.
   *
   * To call a child that fails in its own ways, pass it as a dep instead. Deps
   * are what determine `E`, so the child's errors join the union with no casts
   * and no type arguments:
   *
   * ```typescript
   * const parent = createWorkflow("parent", {
   *   fetchUser,
   *   enrichUser: (id: string) => childWorkflow.run(fn),
   * });
   * // inside the callback: deps.enrichUser(id) — ENRICH_ERROR is part of E
   * ```
   *
   * @param id - Unique step identifier
   * @param getter - Function that returns AsyncResult (e.g. () => subWorkflow.run(fn))
   * @param options - Step options (key, ttl, etc.)
   * @returns The success value (unwrapped)
   * @throws {EarlyExit} If the result is an error
   *
   * @example
   * ```typescript
   * const authResult = await step.workflow("authorize", () => authorizeWorkflow.run(fn));
   * ```
   */
  workflow: <T, SubE extends E>(
    id: string,
    getter: () => AsyncResult<T, SubE>,
    options?: StepOptions
  ) => Promise<T>;

  /**
   * Map over an array with parallel execution and error tracking.
   *
   * Similar to Effect.forEach - executes mapper function for each item
   * in parallel and collects results.
   *
   * @param id - Unique step identifier
   * @param items - Array of items to process
   * @param mapper - Function to process each item (returns AsyncResult)
   * @param options - Optional concurrency limit and cache key
   * @returns Array of results in original order
   *
   * @example
   * ```typescript
   * const users = await step.map('fetchUsers', userIds, (id) =>
   *   fetchUser(id)
   * );
   * // Automatic parallel execution with error union
   * ```
   */
  map: <T, R extends AsyncResult<unknown, E>>(
    id: string,
    items: T[],
    mapper: (item: T, index: number) => R,
    options?: { concurrency?: number; key?: string }
  ) => Promise<ExtractValue<Awaited<R>>[]>;

}

// =============================================================================
// Parallel Types
// =============================================================================

/** The step call `step.allSettled` runs each operation through. @internal */
export type SettledStepRunner = (
  id: string,
  operation: () => AsyncResult<unknown, unknown>,
  options: StepOptions
) => Promise<unknown>;

/** What `step.allSettled` resolves to: the values that succeeded by key, and every failure. */
export type AllSettledSteps<
  TOperations extends Record<string, () => MaybeAsyncResult<unknown, unknown>>
> = {
  values: {
    [K in keyof TOperations]?: ExtractValue<Awaited<ReturnType<TOperations[K]>>>;
  };
  errors: ExtractError<Awaited<ReturnType<TOperations[keyof TOperations]>>>[];
};

/**
 * Operation descriptor for canonical parallel form.
 * Use this for analyzable parallel operations with explicit error declarations.
 */
export type ParallelOperationDescriptor<
  T,
  Errs extends readonly string[] = readonly [],
> = {
  /** The operation function */
  fn: () => MaybeAsyncResult<T, unknown>;
  /** Declared errors for this operation (for static analysis) */
  errors?: Errs;
};

// =============================================================================
// Branch and ForEach Types
// =============================================================================

/**
 * Options for step.branch().
 */
export type BranchOptions<
  T,
  ThenErrs extends readonly string[] = readonly [],
  ElseErrs extends readonly string[] = readonly [],
  Out extends string | undefined = undefined,
> = {
  /** Human-readable label describing the condition */
  conditionLabel: string;
  /** Function that evaluates the condition */
  condition: () => boolean;
  /** Output key for data flow (writes result to ctx[out]) */
  out?: Out;
  /** Function to execute when condition is true */
  then: () => T | Promise<T>;
  /** Declared errors for the then arm */
  thenErrors?: ThenErrs;
  /** Function to execute when condition is false */
  else?: () => T | Promise<T>;
  /** Declared errors for the else arm */
  elseErrors?: ElseErrs;
};

/**
 * Arm definition for step.branch().
 */
export type ArmDefinition<T, Errs extends readonly string[] = readonly []> = {
  fn: () => T | Promise<T>;
  errors?: Errs;
};

/**
 * Options for step.forEach() with simple run form.
 */
export type ForEachRunOptions<T, R, Errs extends readonly string[] = readonly []> = {
  /** Maximum iterations (for bounded analysis) */
  maxIterations?: number;
  /**
   * What to do when the collection is longer than `maxIterations`.
   *
   * `'error'` (default) throws an `IterationLimitError`, because stopping
   * quietly leaves the tail unprocessed while the workflow returns Ok.
   * `'stop'` truncates, for the cases that want a bounded prefix.
   *
   * @default 'error'
   */
  onMaxIterations?: "error" | "stop";
  /** Step ID pattern for iterations (e.g., 'process-{i}') */
  stepIdPattern?: string;
  /** Declared errors for the loop body */
  errors?: Errs;
  /** Output key for results (requires collect option in strict mode) */
  out?: string;
  /** How to collect results when out is specified */
  collect?: "array" | "last";
  /** Simple callback for each item */
  run: (item: T, index: number) => R | Promise<R>;
};

/**
 * Options for step.forEach() with complex item form.
 */
export type ForEachItemOptions<T, R> = {
  /** Maximum iterations (for bounded analysis) */
  maxIterations?: number;
  /**
   * What to do when the collection is longer than `maxIterations`.
   *
   * `'error'` (default) throws an `IterationLimitError`, because stopping
   * quietly leaves the tail unprocessed while the workflow returns Ok.
   * `'stop'` truncates, for the cases that want a bounded prefix.
   *
   * @default 'error'
   */
  onMaxIterations?: "error" | "stop";
  /** Step ID pattern for iterations (e.g., 'process-{i}') */
  stepIdPattern?: string;
  /** Output key for results (requires collect option in strict mode) */
  out?: string;
  /** How to collect results when out is specified */
  collect?: "array" | "last";
  /** Complex item handler with inner step access */
  item: ForEachItemHandler<T, R>;
};

/**
 * Item handler for step.forEach() with inner step access.
 */
export type ForEachItemHandler<T, R> = {
  __forEachItemHandler: true;
  handler: (item: T, index: number, step: RunStep<unknown>) => R | Promise<R>;
};

// =============================================================================
// Streaming Types (minimal interfaces for RunStep)
// =============================================================================

/**
 * Options for getWritable.
 */
export interface StreamWritableOptions {
  /** Named streams (default: 'default') */
  namespace?: string;
  /** Backpressure threshold (default: 16) */
  highWaterMark?: number;
}

/**
 * Options for getReadable.
 */
export interface StreamReadableOptions {
  /** Named streams (default: 'default') */
  namespace?: string;
  /** Resume from position (0-indexed) */
  startIndex?: number;
  /** Poll interval in ms when waiting for new items (default: 10) */
  pollInterval?: number;
  /** Stop polling after this many ms with no new items (default: 30000) */
  pollTimeout?: number;
}

/**
 * Options for streamForEach.
 */
export interface StreamForEachStepOptions {
  /** Checkpoint after every N items (default: 1) */
  checkpointInterval?: number;
  /** Maximum concurrent processors (default: 1 = sequential) */
  concurrency?: number;
}

/**
 * Result from streamForEach operation.
 */
export interface StreamForEachResultType<R> {
  /** Results from each processed item */
  results: R[];
  /** Total items processed */
  processedCount: number;
  /** Position of last processed item */
  lastPosition: number;
}

/**
 * Writable stream interface used in RunStep.
 * @see StreamWriter in awaitly/streaming for full interface
 */
export interface StreamWriterInterface<T> {
  write(value: T): AsyncResult<void, StreamWriteErrorType>;
  close(): AsyncResult<void, StreamCloseErrorType>;
  abort(reason: unknown): void;
  readonly writable: boolean;
  readonly position: number;
  readonly namespace: string;
}

/**
 * Readable stream interface used in RunStep.
 * @see StreamReader in awaitly/streaming for full interface
 */
export interface StreamReaderInterface<T> {
  read(): AsyncResult<T, StreamReadErrorType | StreamEndedMarkerType>;
  close(): void;
  readonly readable: boolean;
  readonly position: number;
  readonly namespace: string;
}

/**
 * Stream write error type.
 */
export interface StreamWriteErrorType {
  type: "STREAM_WRITE_ERROR";
  reason: "closed" | "aborted" | "store_error";
  message: string;
  cause?: unknown;
}

/**
 * Stream read error type.
 */
export interface StreamReadErrorType {
  type: "STREAM_READ_ERROR";
  reason: "closed" | "store_error";
  message: string;
  cause?: unknown;
}

/**
 * Stream close error type.
 */
export interface StreamCloseErrorType {
  type: "STREAM_CLOSE_ERROR";
  reason: "already_closed" | "store_error";
  message: string;
  cause?: unknown;
}

/**
 * Stream ended marker type.
 */
export interface StreamEndedMarkerType {
  type: "STREAM_ENDED";
  finalPosition: number;
}

// =============================================================================
// Event Types (for run() optional event support)
// =============================================================================

/**
 * Unified event stream for workflow execution.
 *
 * Note: step_complete.result uses Result<unknown, unknown> because events
 * aggregate results from heterogeneous steps. At runtime, the actual Result object
 * preserves its original types, but the event type cannot statically represent them.
 * Use runtime checks or the meta field to interpret cause values.
 */
/**
 * Scope types for parallel and race operations.
 */
export type ScopeType = "parallel" | "race" | "allSettled";

export type WorkflowEvent<E, C = unknown> =
  | { type: "workflow_start"; workflowId: string; workflowName?: string; ts: number; context?: C }
  | { type: "workflow_success"; workflowId: string; workflowName?: string; ts: number; durationMs: number; context?: C }
  | { type: "workflow_error"; workflowId: string; workflowName?: string; ts: number; durationMs: number; error: E; context?: C }
  | { type: "step_start"; workflowId: string; workflowName?: string; stepId: string; stepKey?: string; name?: string; description?: string; ts: number; metadata?: StepMetadata; context?: C }
  | { type: "step_success"; workflowId: string; workflowName?: string; stepId: string; stepKey?: string; name?: string; description?: string; ts: number; durationMs: number; metadata?: StepMetadata; context?: C }
  | { type: "step_error"; workflowId: string; workflowName?: string; stepId: string; stepKey?: string; name?: string; description?: string; ts: number; durationMs: number; error: E; metadata?: StepMetadata; diagnostics?: StepErrorDiagnostics; context?: C }
  | { type: "step_aborted"; workflowId: string; workflowName?: string; stepId: string; stepKey?: string; name?: string; description?: string; ts: number; durationMs: number; metadata?: StepMetadata; context?: C }
  | { type: "step_complete"; workflowId: string; workflowName?: string; stepKey: string; name?: string; description?: string; ts: number; durationMs: number; result: Result<unknown, unknown>; meta?: StepFailureMeta; metadata?: StepMetadata; context?: C }
  | { type: "step_cache_hit"; workflowId: string; workflowName?: string; stepKey: string; name?: string; ts: number; metadata?: StepMetadata; context?: C }
  | { type: "step_cache_miss"; workflowId: string; workflowName?: string; stepKey: string; name?: string; ts: number; metadata?: StepMetadata; context?: C }
  | { type: "step_skipped"; workflowId: string; workflowName?: string; stepKey?: string; name?: string; reason?: string; decisionId?: string; ts: number; metadata?: StepMetadata; context?: C }
  | { type: "decision"; workflowId: string; workflowName?: string; decisionId: string; label?: string; branch: string; value: unknown; phase?: "start" | "end"; durationMs?: number; ts: number; context?: C }
  | { type: "scope_start"; workflowId: string; workflowName?: string; scopeId: string; scopeType: ScopeType; name?: string; ts: number; context?: C }
  | { type: "scope_end"; workflowId: string; workflowName?: string; scopeId: string; ts: number; durationMs: number; winnerId?: string; context?: C }
  // A saga compensation ran after the workflow failed: `name` is the step it undoes
  | { type: "step_compensate"; workflowId: string; workflowName?: string; name: string; ts: number; durationMs: number; ok: boolean; error?: unknown; context?: C }
  // Retry events
  | {
      type: "step_retry";
      workflowId: string;
      workflowName?: string;
      stepId: string;
      stepKey?: string;
      name?: string;
      ts: number;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      error: E;
      metadata?: StepMetadata;
      diagnostics?: StepErrorDiagnostics;
      context?: C;
    }
  | {
      type: "step_retries_exhausted";
      workflowId: string;
      workflowName?: string;
      stepId: string;
      stepKey?: string;
      name?: string;
      ts: number;
      durationMs: number;
      attempts: number;
      lastError: E;
      metadata?: StepMetadata;
      diagnostics?: StepErrorDiagnostics;
      context?: C;
    }
  // Timeout event
  | {
      type: "step_timeout";
      workflowId: string;
      workflowName?: string;
      stepId: string;
      stepKey?: string;
      name?: string;
      ts: number;
      timeoutMs: number;
      attempt?: number;
      metadata?: StepMetadata;
      diagnostics?: StepErrorDiagnostics;
      context?: C;
    }
  // Hook events
  | {
      type: "hook_should_run";
      workflowId: string;
      workflowName?: string;
      ts: number;
      durationMs: number;
      result: boolean;
      skipped: boolean;
      context?: C;
    }
  | {
      type: "hook_should_run_error";
      workflowId: string;
      workflowName?: string;
      ts: number;
      durationMs: number;
      error: E;
      context?: C;
    }
  | {
      type: "hook_before_start";
      workflowId: string;
      workflowName?: string;
      ts: number;
      durationMs: number;
      result: boolean;
      skipped: boolean;
      context?: C;
    }
  | {
      type: "hook_before_start_error";
      workflowId: string;
      workflowName?: string;
      ts: number;
      durationMs: number;
      error: E;
      context?: C;
    }
  | {
      type: "hook_after_step";
      workflowId: string;
      workflowName?: string;
      stepKey: string;
      ts: number;
      durationMs: number;
      context?: C;
    }
  | {
      type: "hook_after_step_error";
      workflowId: string;
      workflowName?: string;
      stepKey: string;
      ts: number;
      durationMs: number;
      error: E;
      context?: C;
    }
  // Stream events
  | {
      type: "stream_created";
      workflowId: string;
      workflowName?: string;
      namespace: string;
      ts: number;
      context?: C;
    }
  | {
      type: "stream_write";
      workflowId: string;
      workflowName?: string;
      namespace: string;
      position: number;
      ts: number;
      context?: C;
    }
  | {
      type: "stream_read";
      workflowId: string;
      workflowName?: string;
      namespace: string;
      position: number;
      ts: number;
      context?: C;
    }
  | {
      type: "stream_close";
      workflowId: string;
      workflowName?: string;
      namespace: string;
      finalPosition: number;
      ts: number;
      context?: C;
    }
  | {
      type: "stream_error";
      workflowId: string;
      workflowName?: string;
      namespace: string;
      error: unknown;
      position: number;
      ts: number;
      context?: C;
    }
  | {
      type: "stream_backpressure";
      workflowId: string;
      workflowName?: string;
      namespace: string;
      bufferedCount: number;
      state: "paused" | "flowing";
      ts: number;
      context?: C;
    }
  // Workflow cancellation event
  | {
      type: "workflow_cancelled";
      workflowId: string;
      workflowName?: string;
      ts: number;
      durationMs: number;
      /** Reason from AbortSignal.reason (if provided) */
      reason?: string;
      /** Last successfully completed keyed step before cancellation (for resume purposes) */
      lastStepKey?: string;
      context?: C;
    };

// =============================================================================
// Run Options
// =============================================================================

/**
 * A declared workflow graph for strict runtime validation.
 *
 * Pass either a list of step/decision ids or a WorkflowDiagramDSL-shaped
 * object (`{ states: [{ id }] }`, as produced by awaitly-analyze).
 * When provided, any runtime step or decision id not present in the graph
 * fails the workflow immediately — so the static diagram is guaranteed to
 * match what actually runs. Ids containing `{...}` placeholders
 * (e.g. "item-{i}") match any value in that position.
 */
export type DeclaredGraph =
  | readonly string[]
  | {
      readonly states: ReadonlyArray<{
        readonly id: string;
        /** Authored id when the unique diagram id needed a collision suffix. */
        readonly semanticId?: string;
      }>;
    };

export type RunOptionsWithCatch<E, C = void> = {
  /**
   * Handler for expected errors.
   * Called when a step fails with a known error type.
   */
  onError?: ((error: E, stepName?: string, ctx?: C) => void) | undefined;
  /**
   * Listener for workflow events (start, success, error, step events).
   * Use this for logging, telemetry, or debugging.
   *
   * Context is automatically included in `event.context` when provided via the `context` option.
   * The separate `ctx` parameter is provided for convenience.
   */
  onEvent?: ((event: WorkflowEvent<E | UnexpectedError, C>, ctx: C) => void) | undefined;
  /**
   * Catch-all mapper for unexpected exceptions.
   * Converts unknown exceptions (and cancellation) into your typed error union E.
   */
  catchUnexpected: (cause: unknown) => E & ErrorValue;
  /**
   * Unique ID for this workflow execution.
   * Defaults to a random UUID.
   * Useful for correlating logs across distributed systems.
   */
  workflowId?: string | undefined;
  /**
   * Human-readable workflow name included on emitted events.
   * Useful for observability and visualization.
   */
  workflowName?: string | undefined;
  /**
   * Arbitrary context object passed to onEvent and onError.
   * Useful for passing request IDs, user IDs, or loggers.
   */
  context?: C | undefined;
  /**
   * Declared workflow graph for strict runtime validation.
   * Undeclared step/decision ids fail the workflow immediately.
   */
  graph?: DeclaredGraph | undefined;
  /** Disable automatic OpenTelemetry spans for this run. Enabled by default. */
  telemetry?: boolean | undefined;
  /**
   * OpenTelemetry attributes for this run's span and every span inside it,
   * nested runs included. Use for request-scoped ids: `{ 'tenant.id': id }`.
   */
  attributes?: Attributes | undefined;
  /**
   * Clock for retry delays, `step.sleep`, and `step.withTimeout`.
   * Defaults to the system clock. Pass `createTestClock()` in tests.
   */
  clock?: Clock | undefined;
  /**
   * @internal External signal for workflow-level cancellation.
   * Used by createWorkflow() to pass the workflow signal to steps.
   */
  _workflowSignal?: AbortSignal | undefined;
  /** @internal The workflow wrapper owns the run span when false. */
  _traceRunSpan?: boolean | undefined;
};

export type RunOptionsWithoutCatch<E, C = void> = {
  /**
   * Handler for expected errors AND unexpected errors.
   * Unexpected errors will be wrapped in `UnexpectedError`.
   */
  onError?: ((error: E | UnexpectedError, stepName?: string, ctx?: C) => void) | undefined;
  /**
   * Listener for workflow events (start, success, error, step events).
   *
   * Note: Context is available both on `event.context` and as the separate `ctx` parameter.
   * The `ctx` parameter is provided for convenience and backward compatibility.
   */
  onEvent?: ((event: WorkflowEvent<E | UnexpectedError, C>, ctx: C) => void) | undefined;
  catchUnexpected?: undefined;
  workflowId?: string | undefined;
  /**
   * Human-readable workflow name included on emitted events.
   * Useful for observability and visualization.
   */
  workflowName?: string | undefined;
  context?: C | undefined;
  /**
   * Declared workflow graph for strict runtime validation.
   * Undeclared step/decision ids fail the workflow immediately.
   */
  graph?: DeclaredGraph | undefined;
  /** Disable automatic OpenTelemetry spans for this run. Enabled by default. */
  telemetry?: boolean | undefined;
  /**
   * OpenTelemetry attributes for this run's span and every span inside it,
   * nested runs included. Use for request-scoped ids: `{ 'tenant.id': id }`.
   */
  attributes?: Attributes | undefined;
  /**
   * Clock for retry delays, `step.sleep`, and `step.withTimeout`.
   * Defaults to the system clock. Pass `createTestClock()` in tests.
   */
  clock?: Clock | undefined;
  /**
   * @internal External signal for workflow-level cancellation.
   * Used by createWorkflow() to pass the workflow signal to steps.
   */
  _workflowSignal?: AbortSignal | undefined;
  /** @internal The workflow wrapper owns the run span when false. */
  _traceRunSpan?: boolean | undefined;
};

export type RunOptions<E, C = void> = RunOptionsWithCatch<E, C> | RunOptionsWithoutCatch<E, C>;

// =============================================================================
// Early Exit Mechanism (exported for caching layer)
// =============================================================================

/** Holder for the current step.forEach iteration scope. @internal */
export type ForEachScopeHolder = { current: string | undefined };

/** Shares the per-run iteration scope with the workflow caching layer. @internal */
export const FOR_EACH_SCOPE: unique symbol = Symbol("awaitly.forEachScope");

/** Key a step gets inside a forEach iteration when it declares no key of its own. */
export function scopedStepKey(id: string, scope: string | undefined): string {
  return scope === undefined ? id : `${id}@${scope}`;
}

/**
 * Symbol to mark exceptions thrown by catchUnexpected mappers.
 * These should propagate without being re-processed.
 * @internal
 */
const MAPPER_EXCEPTION_SYMBOL: unique symbol = Symbol("mapper-exception");

type MapperException = {
  [MAPPER_EXCEPTION_SYMBOL]: true;
  thrown: unknown;
};

function createMapperException(thrown: unknown): MapperException {
  return { [MAPPER_EXCEPTION_SYMBOL]: true, thrown };
}

function isMapperException(e: unknown): e is MapperException {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as Record<PropertyKey, unknown>)[MAPPER_EXCEPTION_SYMBOL] === true
  );
}

// =============================================================================
// Retry and Timeout Utilities
// =============================================================================

/** @internal A retry delay, and how to wait for it. */
interface RetryDelay {
  delay: number;
  wait: () => Promise<void>;
}

/**
 * Calculate the delay for a retry attempt based on the backoff strategy.
 * @internal
 */
function calculateRetryDelay(
  clock: Clock,
  attempt: number,
  options: {
    backoff: BackoffStrategy;
    initialDelay: number;
    maxDelay: number;
    jitter: boolean;
  }
): RetryDelay {
  const { backoff, initialDelay, maxDelay, jitter } = options;

  let delay: number;

  switch (backoff) {
    case "fixed":
      delay = initialDelay;
      break;
    case "linear":
      delay = initialDelay * attempt;
      break;
    case "exponential":
      delay = initialDelay * Math.pow(2, attempt - 1);
      break;
  }

  // Apply max cap
  delay = Math.min(delay, maxDelay);

  const min = Math.floor(delay);

  if (!jitter) {
    return { delay: min, wait: () => clock.sleep(min) };
  }

  // Jitter adds 0-25% of the delay. Math.random() is below 1, so the full 25% is never reached.
  const range: DelayRange = { min, max: Math.max(min, Math.ceil(delay * 1.25) - 1) };
  const picked = clock.pickDelay?.(range) ?? Math.floor(delay + delay * 0.25 * Math.random());

  return { delay: picked, wait: () => clock.sleep(picked, undefined, range) };
}

/**
 * Sleep for a specified number of milliseconds.
 * @internal
 */
function abortError(): Error {
  const e = new Error("Sleep aborted");
  e.name = "AbortError";
  return e;
}

const DEFAULT_RETRY_ASYNC_CONFIG = {
  backoff: "exponential" as BackoffStrategy,
  initialDelay: 100,
  maxDelay: 30000,
  jitter: true,
  onRetry: (_error: unknown, _attempt: number, _delayMs: number) => {},
} as const;

/**
 * Run an async function with retry. Reuses the same backoff and shouldRetry semantics as step.retry.
 * Use this when you want retries without the workflow/step machinery (e.g. in fetch).
 *
 * @param fn - Function that returns a Promise<Result<T, E>>
 * @param options - Retry configuration (attempts, backoff, shouldRetry, etc.)
 * @returns Promise that resolves to the last Result (ok or err). Rejects only if fn throws and shouldRetry returns false.
 */
export async function retryAsync<T, E>(
  fn: () => Promise<Result<T, E>>,
  options: RetryOptions
): Promise<Result<T, E>> {
  const attempts = Math.max(1, options.attempts);
  const clock = options.clock ?? systemClock;
  const effective = {
    backoff: options.backoff ?? DEFAULT_RETRY_ASYNC_CONFIG.backoff,
    initialDelay:
      options.initialDelay ?? options.delay ?? DEFAULT_RETRY_ASYNC_CONFIG.initialDelay,
    maxDelay: options.maxDelay ?? DEFAULT_RETRY_ASYNC_CONFIG.maxDelay,
    jitter: options.jitter ?? DEFAULT_RETRY_ASYNC_CONFIG.jitter,
    shouldRetry: options.shouldRetry ?? options.retryIf,
    onRetry: options.onRetry ?? DEFAULT_RETRY_ASYNC_CONFIG.onRetry,
  };

  let lastResult: Result<T, E> | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const result = await fn();
      if (result.ok) return result;
      lastResult = result;
      if (
        attempt < attempts &&
        (effective.shouldRetry?.(result.error, attempt) ??
          isRetryableResultFailure(result.error))
      ) {
        const { delay, wait } = calculateRetryDelay(clock, attempt, effective);
        effective.onRetry(result.error, attempt, delay);
        await wait();
        continue;
      }
      return result;
    } catch (thrown) {
      if (
        attempt < attempts &&
        (effective.shouldRetry?.(thrown, attempt) ?? isRetryableFailure(thrown))
      ) {
        const { delay, wait } = calculateRetryDelay(clock, attempt, effective);
        effective.onRetry(thrown, attempt, delay);
        await wait();
        continue;
      }
      throw thrown;
    }
  }
  return lastResult!;
}

/**
 * Symbol used internally to identify timeout rejection.
 */
const TIMEOUT_SYMBOL: unique symbol = Symbol("timeout");
const TIMEOUT_OPTION_SYMBOL: unique symbol = Symbol("timeout-option");

/**
 * Check if an error is a timeout option marker (should return undefined instead of error).
 * @internal
 */
function isTimeoutOptionMarker(
  value: unknown
): value is { [TIMEOUT_OPTION_SYMBOL]: true; ms: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[TIMEOUT_OPTION_SYMBOL] === true
  );
}

/**
 * Execute an operation with a timeout using Promise.race.
 * @internal
 */
async function executeWithTimeout<T>(
  operation: (() => Promise<T>) | ((signal: AbortSignal) => Promise<T>),
  options: TimeoutOptions,
  stepInfo: { name?: string; key?: string; attempt?: number },
  /** External signal (e.g., workflow cancellation) to combine with timeout signal */
  externalSignal?: AbortSignal,
  clock: Clock = systemClock
): Promise<T> {
  const controller = new AbortController();
  const behavior = options.onTimeout ?? "error";

  // Create the timeout error based on behavior
  const createTimeoutError = (): unknown => {
    // For function behavior, call the handler to generate the error
    if (typeof behavior === "function") {
      return behavior({
        name: stepInfo.name,
        key: stepInfo.key,
        ms: options.ms,
      });
    }

    // For other behaviors, use custom error or default StepTimeoutError
    return (
      (options.error as StepTimeoutError) ?? {
        type: "STEP_TIMEOUT",
        stepName: stepInfo.name,
        stepKey: stepInfo.key,
        timeoutMs: options.ms,
        attempt: stepInfo.attempt,
      }
    );
  };

  const timeoutCtl = new AbortController();

  // If external signal is already aborted, abort immediately
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  }

  // Forward external signal abort to internal controller
  let externalAbortHandler: (() => void) | undefined;
  if (externalSignal && !externalSignal.aborted) {
    externalAbortHandler = () => controller.abort(externalSignal.reason);
    externalSignal.addEventListener("abort", externalAbortHandler, { once: true });
  }

  // Create a timeout promise that rejects after the specified duration
  const timeoutPromise = new Promise<never>((_, reject) => {
    void clock.sleep(options.ms, timeoutCtl.signal).then(() => {
      if (timeoutCtl.signal.aborted) return;

      // For 'disconnect', don't abort - let operation continue in background
      if (behavior !== "disconnect") {
        controller.abort();
      }

      // For 'option', throw special marker to return undefined
      if (behavior === "option") {
        reject({ [TIMEOUT_OPTION_SYMBOL]: true, ms: options.ms });
        return;
      }

      // For all other behaviors, throw the timeout error
      reject({ [TIMEOUT_SYMBOL]: true, error: createTimeoutError() });
    });
  });

  // Execute the operation
  let operationPromise: Promise<T>;
  if (options.signal) {
    // Operation expects an AbortSignal
    // Pass the internal controller's signal which is linked to both timeout and external signal
    operationPromise = Promise.resolve(
      (operation as (signal: AbortSignal) => Promise<T>)(controller.signal)
    );
  } else {
    // Standard operation
    operationPromise = Promise.resolve((operation as () => Promise<T>)());
  }

  try {
    // Race between operation and timeout
    const result = await Promise.race([operationPromise, timeoutPromise]);
    return result;
  } catch (error) {
    // Check if this was an 'option' timeout - return undefined as success
    if (
      typeof error === "object" &&
      error !== null &&
      (error as Record<symbol, unknown>)[TIMEOUT_OPTION_SYMBOL] === true
    ) {
      // Throw special marker that step handler will convert to ok(undefined)
      throw { [TIMEOUT_OPTION_SYMBOL]: true, ms: options.ms };
    }

    // Check if this was our timeout
    if (
      typeof error === "object" &&
      error !== null &&
      (error as Record<symbol, unknown>)[TIMEOUT_SYMBOL] === true
    ) {
      // For 'disconnect' behavior, the operation continues in the background
      // Attach a catch handler to prevent unhandled rejection if it fails later
      if (behavior === "disconnect") {
        operationPromise.catch(() => {
          // Intentionally swallowed - operation was disconnected
        });
      }

      const errorToThrow = (error as { error: unknown }).error;

      // Mark the error with STEP_TIMEOUT_MARKER if it's a custom error (not already a StepTimeoutError)
      // This allows isStepTimeoutError() and getStepTimeoutMeta() to work with custom errors
      // Note: Always update metadata to reflect the current attempt (same error may be reused across retries)
      if (
        typeof errorToThrow === "object" &&
        errorToThrow !== null &&
        (errorToThrow as StepTimeoutError).type !== "STEP_TIMEOUT"
      ) {
        const meta: StepTimeoutMarkerMeta = {
          timeoutMs: options.ms,
          stepName: stepInfo.name,
          stepKey: stepInfo.key,
          attempt: stepInfo.attempt,
        };

        if (STEP_TIMEOUT_MARKER in errorToThrow) {
          // Update existing marker with current attempt's metadata
          (errorToThrow as Record<symbol, StepTimeoutMarkerMeta>)[STEP_TIMEOUT_MARKER] = meta;
        } else {
          // Define new marker (writable so it can be updated on retry)
          Object.defineProperty(errorToThrow, STEP_TIMEOUT_MARKER, {
            value: meta,
            enumerable: false,
            writable: true,
            configurable: false,
          });
        }
      }

      throw errorToThrow;
    }
    // Re-throw other errors
    throw error;
  } finally {
    timeoutCtl.abort();
    // Clean up external signal listener
    if (externalAbortHandler && externalSignal) {
      externalSignal.removeEventListener("abort", externalAbortHandler);
    }
  }
}

/**
 * Default retry configuration values.
 * @internal
 */
const DEFAULT_RETRY_CONFIG = {
  backoff: "exponential" as BackoffStrategy,
  initialDelay: 100,
  maxDelay: 30000,
  jitter: true,
  onRetry: () => {},
} as const;

// =============================================================================
// run() Function
// =============================================================================

/**
 * Execute a workflow with step-based error handling.
 *
 * ## When to Use run()
 *
 * Use `run()` when:
 * - Dependencies are dynamic (passed at runtime, not known at compile time)
 * - You don't need step caching or resume state
 * - Error types are known upfront and can be specified manually
 * - Building lightweight, one-off workflows
 *
 * For automatic error type inference from static dependencies, use `createWorkflow()`.
 *
 * ## Error union
 *
 * `run()` returns:
 * - **`catchUnexpected`**: Maps uncaught exceptions to your type E → `Result<T, E>`
 * - **No catchUnexpected**: Step errors pass through + `UnexpectedError` for exceptions → `Result<T, E | UnexpectedError>`
 *
 * When `E` is not specified, it defaults to `never`, giving `Result<T, UnexpectedError>`.
 *
 * @see createWorkflow - For static dependencies with auto error inference
 */

/**
 * run() with catchUnexpected: closed union Result<T, E>.
 */
function runFn<T, E, C = void>(
  fn: (context: { step: RunStep<E> }) => Promise<T> | T,
  options: RunOptionsWithCatch<E, C>
): AsyncResult<T, E>;

/**
 * run() without catchUnexpected.
 * Always adds UnexpectedError to the error union so callers know
 * uncaught exceptions are possible. Step errors pass through as-is.
 * When E is never (default), step is RunStep<unknown> so any operation is allowed.
 *
 * ⚠️ Called with neither deps nor type parameters — `run(async ({ step }) => …)` —
 * E stays `never`, so `result.error` types as `UnexpectedError` alone. Step
 * errors are still returned at runtime; the compiler simply has nothing to
 * infer them from, and this reads identically to the form that infers
 * everything. For typed errors use `run(deps, fn)` or `run<T, E>(fn)`.
 */
function runFn<T, E = never, C = void>(
  fn: (context: {
    step: [E] extends [never] ? RunStep<unknown> : RunStep<E>;
  }) => Promise<T> | T,
  options?: {
    onError?: (error: E | UnexpectedError, stepName?: string, ctx?: C) => void;
    onEvent?: (event: WorkflowEvent<E | UnexpectedError, C>, ctx: C) => void;
    workflowId?: string;
    workflowName?: string;
    context?: C;
    graph?: DeclaredGraph;
    telemetry?: boolean;
    attributes?: Attributes;
    /** Clock for retry delays, `step.sleep`, and `step.withTimeout`. */
    clock?: Clock;
    /** @internal External signal for workflow-level cancellation. */
    _workflowSignal?: AbortSignal;
    /** @internal */
    _traceRunSpan?: boolean;
  }
): AsyncResult<T, E | UnexpectedError>;

/**
 * run() with dependencies: auto-bound steps and automatic error inference.
 *
 * Pass your functions as the first argument; the callback receives a steps
 * object mirroring them. Calling `s.getUser(id)` behaves exactly like
 * `step('getUser', () => getUser(id))` — unwraps ok, early-exits on err —
 * and the result's error union is inferred from the deps. No type
 * parameters, no string IDs, no thunks.
 *
 * Plain (non-Result) functions are valid deps: their values pass through
 * and their throws become UnexpectedError, so existing code works unchanged
 * and can adopt typed errors incrementally.
 *
 * @example
 * ```typescript
 * const result = await run({ getOrder, getUser, charge }, async (s) => {
 *   const order = await s.getOrder(orderId);
 *   const user = await s.getUser(order.userId);
 *   return s.charge(order.total);
 * });
 * // result.error: OrderNotFound | UserNotFound | ChargeDeclined | UnexpectedError
 * ```
 */
function runFn<
  const Deps extends Record<string, AnyFunction>,
  T,
  // `const` so a catchUnexpected returning an object literal keeps its literal
  // tag — matches createWorkflow, and means no caller writes `as const`.
  const U,
  C = void,
  E = { [K in keyof Deps]: ErrorOf<Deps[K]> }[keyof Deps]
>(
  deps: Deps,
  fn: (
    steps: BoundSteps<Deps>,
    context: {
      step: [NoInfer<E>] extends [never]
        ? RunStep<unknown>
        : RunStep<NoInfer<E>>;
    }
  ) => Promise<T> | T,
  options: {
    /**
     * Maps uncaught exceptions to your own type, replacing `UnexpectedError`
     * in the result union. Deps errors are still inferred as usual.
     */
    catchUnexpected: (cause: unknown) => U & ErrorValue;
    onError?: (error: NoInfer<E> | U, stepName?: string, ctx?: C) => void;
    onEvent?: (event: WorkflowEvent<NoInfer<E> | U, C>, ctx: C) => void;
    workflowId?: string;
    workflowName?: string;
    context?: C;
    graph?: DeclaredGraph;
    telemetry?: boolean;
    attributes?: Attributes;
    /** Clock for retry delays, `step.sleep`, and `step.withTimeout`. */
    clock?: Clock;
    /** @internal External signal for workflow-level cancellation. */
    _workflowSignal?: AbortSignal;
    /** @internal */
    _traceRunSpan?: boolean;
  }
): AsyncResult<T, E | U>;

/**
 * run() with dependencies, no catchUnexpected: auto-bound steps, automatic
 * error inference, and `UnexpectedError` added for uncaught exceptions.
 */
function runFn<
  const Deps extends Record<string, AnyFunction>,
  T,
  C = void,
  // Error union inferred from the deps. Hoisted to a defaulted type param and
  // written INLINE (not `ErrorsOf<Deps>`) on purpose: a named alias over a
  // generic renders in hovers/errors as the opaque
  // `ErrorsOf<{ ...whole deps object... }>`, whereas a type parameter is shown
  // as its resolved value. So every position below (return, `step`, `onError`,
  // `onEvent`) displays the concrete literal union, e.g.
  // `{ type: "NOT_FOUND" } | { type: "FETCH_ERROR" } | UnexpectedError`. Structurally identical to
  // `ErrorsOf<Deps>`; defined once here instead of repeated at each use site.
  // `NoInfer` pins it to the default so it can't be widened by an annotated
  // `onError`/`onEvent` callback parameter.
  E = { [K in keyof Deps]: ErrorOf<Deps[K]> }[keyof Deps]
>(
  deps: Deps,
  fn: (
    steps: BoundSteps<Deps>,
    context: {
      step: [NoInfer<E>] extends [never]
        ? RunStep<unknown>
        : RunStep<NoInfer<E>>;
    }
  ) => Promise<T> | T,
  options?: {
    onError?: (
      error: NoInfer<E> | UnexpectedError,
      stepName?: string,
      ctx?: C
    ) => void;
    onEvent?: (
      event: WorkflowEvent<NoInfer<E> | UnexpectedError, C>,
      ctx: C
    ) => void;
    workflowId?: string;
    workflowName?: string;
    context?: C;
    graph?: DeclaredGraph;
    telemetry?: boolean;
    attributes?: Attributes;
    /** Clock for retry delays, `step.sleep`, and `step.withTimeout`. */
    clock?: Clock;
    /** @internal External signal for workflow-level cancellation. */
    _workflowSignal?: AbortSignal;
    /** @internal */
    _traceRunSpan?: boolean;
  }
): AsyncResult<T, E | UnexpectedError>;

// Implementation
async function runFn<T, E, C = void>(
  fnOrDeps:
    | ((context: { step: RunStep<E> }) => Promise<T> | T)
    | Record<string, AnyFunction>,
  optionsOrFn?:
    | RunOptions<E, C>
    | ((
        steps: BoundSteps<Record<string, AnyFunction>>,
        context: { step: RunStep<E> }
      ) => Promise<T> | T),
  maybeOptions?: RunOptions<E, C>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): AsyncResult<T, any> {
  // Deps-first form: run(deps, fn, options?) — bind deps as steps and
  // re-enter through the classic form.
  if (typeof fnOrDeps !== "function") {
    const deps = fnOrDeps;
    const boundFn = optionsOrFn as (
      steps: BoundSteps<Record<string, AnyFunction>>,
      context: { step: RunStep<E> }
    ) => Promise<T> | T;
    if (typeof boundFn !== "function") {
      throw new TypeError(
        "[awaitly] run(deps, fn) requires a callback as the second argument. " +
          "Example: run({ getUser }, async (s) => s.getUser(id))"
      );
    }
    // Re-enter the implementation with the classic (fn, options) shape;
    // cast past the public overloads (same approach as runInternal).
    const classicRun = runFn as unknown as (
      fn: (context: { step: RunStep<E> }) => Promise<T> | T,
      options?: RunOptions<E, C>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ) => AsyncResult<T, any>;
    const classicFn = ({ step }: { step: RunStep<E> }) =>
      boundFn(bindSteps(deps, step as StepCallable), { step });
    // Keep the callback's name so the run span can be named after it.
    Object.defineProperty(classicFn, "name", { value: boundFn.name });
    return classicRun(classicFn, maybeOptions);
  }

  const fn = fnOrDeps;
  const options = optionsOrFn as RunOptions<E, C> | undefined;
  const {
    onError,
    onEvent,
    catchUnexpected,
    workflowId: providedWorkflowId,
    workflowName,
    context,
    graph,
    telemetry,
    attributes,
    _workflowSignal,
    _traceRunSpan = true,
    clock: optionsClock,
  } = options && typeof options === "object"
    ? (options as RunOptions<E, C>)
    : ({} as RunOptions<E, C>);

  const clock = optionsClock ?? systemClock;

  const workflowId = providedWorkflowId ?? crypto.randomUUID();

  // Strict graph validation: when a declared graph is provided, every runtime
  // step/decision id must be one of its state ids. Ids with {placeholder}
  // segments (e.g. step.forEach's "item-{i}") match any value in that slot.
  const declaredIds = graph
    ? new Set(
        Array.isArray(graph)
          ? (graph as readonly string[])
          : (graph as {
              states: ReadonlyArray<{ id: string; semanticId?: string }>;
            }).states.map((state) => state.semanticId ?? state.id)
      )
    : undefined;
  const declaredPatterns = declaredIds
    ? [...declaredIds]
        .filter((id) => id.includes("{"))
        .map(
          (id) =>
            new RegExp(
              `^${id.replaceAll(/[.*+?^$()[\]\\|]/g, String.raw`\$&`).replaceAll(/\{[^}]*\}/g, ".+")}$`
            )
        )
    : undefined;
  const assertDeclared = (id: string, kind: "step" | "decision"): void => {
    if (!declaredIds || declaredIds.has(id)) return;
    if (declaredPatterns?.some((re) => re.test(id))) return;
    throw new Error(
      `[awaitly] ${kind} id "${id}" is not in the declared workflow graph. ` +
        `Declared ids: ${[...declaredIds].join(", ")}. ` +
        `Either add it to the graph or remove the graph option.`
    );
  };
  const effectiveCatchUnexpected = catchUnexpected ?? defaultCatchUnexpected;

  // Track active scopes as a stack for proper nesting
  // When a step succeeds, only the innermost race scope gets the winner
  const activeScopeStack: Array<{ scopeId: string; type: ScopeType; winnerId?: string }> = [];

  // Counter for generating unique step IDs
  let stepIdCounter = 0;

  // Generate a unique step ID
  // Uses stepKey when provided (for cache stability), otherwise generates a unique ID.
  // Note: name is NOT used for stepId because multiple concurrent steps may share a name,
  // which would cause them to collide in activeSteps tracking and race winner detection.
  const generateStepId = (stepKey?: string): string => {
    return stepKey ?? `step_${++stepIdCounter}`;
  };

  // Sequential forEach callbacks share this per-run holder with the workflow
  // cache wrapper. Nested loops concatenate their iteration identities.
  const forEachScope: ForEachScopeHolder = { current: undefined };

  const deriveStepKey = (id: string, explicitKey?: string): string =>
    explicitKey ?? scopedStepKey(id, forEachScope.current);

  const withForEachScope = async <R>(
    iteration: string,
    body: () => Promise<R>
  ): Promise<R> => {
    const previous = forEachScope.current;
    forEachScope.current = previous === undefined ? iteration : `${previous}.${iteration}`;
    try {
      return await body();
    } finally {
      forEachScope.current = previous;
    }
  };

  const emitEvent = (event: WorkflowEvent<E | UnexpectedError, C>) => {
    // Add context to event only if:
    // 1. Event doesn't already have context (preserves replayed events or per-step overrides)
    // 2. Workflow actually has a context (don't add context: undefined property)
    const eventWithContext =
      event.context !== undefined || context === undefined
        ? event
        : ({ ...event, context: context as C } as WorkflowEvent<E | UnexpectedError, C>);

    const eventWithName =
      workflowName !== undefined && eventWithContext.workflowName === undefined
        ? ({ ...eventWithContext, workflowName } as WorkflowEvent<E | UnexpectedError, C>)
        : eventWithContext;

    recordWorkflowEvent(traceEnabled, eventWithName);

    // Track first successful step in the innermost race scope for winnerId
    if (eventWithName.type === "step_success") {
      // Use the stepId from the event (already generated at step start)
      const stepId = eventWithName.stepId;

      // Find innermost race scope (search from end of stack)
      for (let i = activeScopeStack.length - 1; i >= 0; i--) {
        const scope = activeScopeStack[i];
        if (scope.type === "race" && !scope.winnerId) {
          scope.winnerId = stepId;
          break; // Only update innermost race scope
        }
      }
    }
    onEvent?.(eventWithName, context as C);
  };

  // Tracing: a per-run `telemetry` option wins over the process-wide setting.
  // These closures carry the run-level fields so the ~10 traced sites below
  // stay one call each.
  const traceEnabled = resolveTelemetry(telemetry);

  const traceStep = <V>(
    stepId: string,
    stepKey: string,
    stepName: string,
    operation: () => Promise<V>
  ): Promise<V> =>
    withStepSpan(
      { enabled: traceEnabled, workflowId, stepId, stepKey, stepName, signal: _workflowSignal },
      operation
    );

  const traceScope = <V>(
    scopeId: string,
    scopeName: string,
    scopeType: "parallel" | "race" | "allSettled",
    operation: () => Promise<V>
  ): Promise<V> =>
    withScopeSpan(
      { enabled: traceEnabled, workflowId, scopeId, scopeName, scopeType, signal: _workflowSignal },
      operation
    );

  // Use the exported early exit function with proper type parameter
  const earlyExit = createEarlyExit<E>;

  // Local type guard that narrows to EarlyExit<E> specifically
  const isEarlyExitE = (e: unknown): e is EarlyExit<E> => isEarlyExit(e);

  // Step errors always pass through — they are typed Result errors.
  // Only truly uncaught exceptions get mapped via effectiveCatchUnexpected.
  const wrapForStep = (
    error: unknown,
    _meta?: StepFailureMeta
  ): E => {
    return error as E;
  };

  // Helper to check if a value is a Result (has ok property) vs a function
  const isResultLike = (value: unknown): value is Result<unknown, unknown> | Promise<Result<unknown, unknown>> => {
    if (typeof value === 'function') return false;
    if (value && typeof value === 'object' && 'ok' in value) return true;
    // Check for Promise<Result> - it will have a then method
    if (value && typeof value === 'object' && 'then' in value && typeof (value as Promise<unknown>).then === 'function') return true;
    return false;
  };

  const execute = async (): AsyncResult<T, E | UnexpectedError> => {
    try {
      // Step function: requires step('id', fn, opts) or step('id', result, opts)
      const stepFn = <T, StepE, StepC = unknown>(
        id: string,
        operationOrResult: (() => Result<T, StepE> | AsyncResult<T, StepE>) | Result<T, StepE> | AsyncResult<T, StepE>,
        stepOptions?: StepOptions
      ): Promise<T> => {
        return (async () => {
          // Validate required string ID
          if (typeof id !== 'string' || id.length === 0) {
            throw new Error(
              '[awaitly] step() requires an explicit string ID as the first argument. ' +
              'Example: step("fetchUser", () => fetchUser(id))'
            );
          }
          assertDeclared(id, "step");

          const parsedOptions: StepOptions = stepOptions ?? {};
          const stepMetadata = extractStepMetadata(parsedOptions);

          // Name is always derived from ID
          const stepName = id;
          const stepKey = deriveStepKey(id, parsedOptions.key);  // For general events (step_start, step_success, etc.)
          const { description: stepDescription, retry: retryConfig, timeout: timeoutConfig } = parsedOptions;
          const stepId = generateStepId(stepKey);
          const executeStep = async (): Promise<T> => {
          const hasEventListeners = onEvent;
          const overallStartTime = hasEventListeners ? performance.now() : 0;

          // Determine if this is a direct Result or a function
          const isDirectResult = isResultLike(operationOrResult);
          const operation = isDirectResult
            ? () => operationOrResult as Result<T, StepE> | AsyncResult<T, StepE>
            : operationOrResult as () => Result<T, StepE> | AsyncResult<T, StepE>;

          // Build effective retry config with defaults
          // Ensure at least 1 attempt (0 would skip the loop entirely and crash)
          const maxAttempts = Math.max(1, retryConfig?.attempts ?? 1);
          const effectiveRetry = {
            attempts: maxAttempts,
            backoff: retryConfig?.backoff ?? DEFAULT_RETRY_CONFIG.backoff,
            initialDelay:
              retryConfig?.initialDelay ??
              retryConfig?.delay ??
              DEFAULT_RETRY_CONFIG.initialDelay,
            maxDelay: retryConfig?.maxDelay ?? DEFAULT_RETRY_CONFIG.maxDelay,
            jitter: retryConfig?.jitter ?? DEFAULT_RETRY_CONFIG.jitter,
            shouldRetry:
              retryConfig?.shouldRetry ??
              retryConfig?.retryIf,
            onRetry: retryConfig?.onRetry ?? DEFAULT_RETRY_CONFIG.onRetry,
          };

          // Emit step_start only once (before first attempt)
          if (onEvent) {
            emitEvent({
              type: "step_start",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              description: stepDescription,
              ts: Date.now(),
              ...(stepMetadata && { metadata: stepMetadata }),
            });
          }

          let lastResult: Result<T, StepE> | undefined;

          for (let attempt = 1; attempt <= effectiveRetry.attempts; attempt++) {
            const attemptStartTime = hasEventListeners ? performance.now() : 0;

            try {
              // Execute operation with optional timeout
              const executeAttempt = async (): Promise<Result<T, StepE>> => {
                if (timeoutConfig) {
                  return executeWithTimeout(
                    operation as () => Promise<Result<T, StepE>>,
                    timeoutConfig,
                    { name: stepName, key: stepKey, attempt },
                    _workflowSignal,
                    clock
                  );
                }
                return operation();
              };
              // Only worth a span when a retry could produce more than one.
              const result = effectiveRetry.attempts > 1
                ? await withAttemptSpan(
                    {
                      enabled: traceEnabled,
                      workflowId,
                      stepId,
                      stepName,
                      attempt,
                      maxAttempts: effectiveRetry.attempts,
                      signal: _workflowSignal,
                    },
                    executeAttempt
                  )
                : await executeAttempt();

              // Success case
              if (result.ok) {
                const durationMs = performance.now() - overallStartTime;
                emitEvent({
                  type: "step_success",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  description: stepDescription,
                  ts: Date.now(),
                  durationMs,
                  ...(stepMetadata && { metadata: stepMetadata }),
                });
                if (stepKey) {
                  emitEvent({
                    type: "step_complete",
                    workflowId,
                    stepKey,
                    name: stepName,
                    description: stepDescription,
                    ts: Date.now(),
                    durationMs,
                    result,
                    ...(stepMetadata && { metadata: stepMetadata }),
                  });
                }
                return result.value;
              }

              // Result error case - check if we should retry
              lastResult = result;

              if (
                attempt < effectiveRetry.attempts &&
                (effectiveRetry.shouldRetry?.(result.error, attempt) ??
                  isRetryableResultFailure(result.error))
              ) {
                const { delay, wait } = calculateRetryDelay(clock, attempt, effectiveRetry);

                // Emit retry event
                emitEvent({
                  type: "step_retry",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  attempt: attempt + 1,
                  maxAttempts: effectiveRetry.attempts,
                  delayMs: delay,
                  error: result.error as unknown as E,
                  ...(stepMetadata && { metadata: stepMetadata }),
                  diagnostics: buildStepErrorPayload(result.error, parsedOptions.errorMeta, 'result', attempt, performance.now() - overallStartTime),
                });

                effectiveRetry.onRetry(result.error, attempt, delay);
                await wait();
                continue;
              }

              // No more retries or shouldRetry returned false - emit exhausted event if we retried
              if (effectiveRetry.attempts > 1) {
                emitEvent({
                  type: "step_retries_exhausted",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  durationMs: performance.now() - overallStartTime,
                  attempts: attempt,
                  lastError: result.error as unknown as E,
                  ...(stepMetadata && { metadata: stepMetadata }),
                  diagnostics: buildStepErrorPayload(result.error, parsedOptions.errorMeta, 'result', attempt, performance.now() - overallStartTime),
                });
              }

              // Fall through to final error handling below
              break;

            } catch (thrown) {
              const durationMs = performance.now() - attemptStartTime;

              // Handle timeout with 'option' behavior - return undefined as success
              if (isTimeoutOptionMarker(thrown)) {
                const timeoutMs = thrown.ms;
                emitEvent({
                  type: "step_timeout",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  timeoutMs,
                  attempt,
                  ...(stepMetadata && { metadata: stepMetadata }),
                  diagnostics: buildStepErrorPayload(thrown, parsedOptions.errorMeta, 'timeout', attempt),
                });
                emitEvent({
                  type: "step_success",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  description: stepDescription,
                  ts: Date.now(),
                  durationMs: performance.now() - overallStartTime,
                  ...(stepMetadata && { metadata: stepMetadata }),
                });
                if (stepKey) {
                  emitEvent({
                    type: "step_complete",
                    workflowId,
                    stepKey,
                    name: stepName,
                    description: stepDescription,
                    ts: Date.now(),
                    durationMs: performance.now() - overallStartTime,
                    result: ok(undefined),
                    ...(stepMetadata && { metadata: stepMetadata }),
                  });
                }
                // Return undefined as success value (timeout was treated as optional)
                return undefined as T;
              }

              // Handle early exit - propagate immediately
              if (isEarlyExitE(thrown)) {
                emitEvent({
                  type: "step_aborted",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  description: stepDescription,
                  ts: Date.now(),
                  durationMs,
                  ...(stepMetadata && { metadata: stepMetadata }),
                });
                throw thrown;
              }

              // Handle timeout error
              if (isStepTimeoutError(thrown)) {
                // Get timeout metadata from the error (works for both standard and custom errors)
                const timeoutMeta = getStepTimeoutMeta(thrown);
                const timeoutMs = timeoutConfig?.ms ?? timeoutMeta?.timeoutMs ?? 0;
                emitEvent({
                  type: "step_timeout",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  timeoutMs,
                  attempt,
                  ...(stepMetadata && { metadata: stepMetadata }),
                  diagnostics: buildStepErrorPayload(thrown, parsedOptions.errorMeta, 'timeout', attempt),
                });

                // Check if we should retry after timeout
                if (
                  attempt < effectiveRetry.attempts &&
                  (effectiveRetry.shouldRetry?.(thrown, attempt) ??
                    isRetryableFailure(thrown))
                ) {
                  const { delay, wait } = calculateRetryDelay(clock, attempt, effectiveRetry);

                  emitEvent({
                    type: "step_retry",
                    workflowId,
                    stepId,
                    stepKey,
                    name: stepName,
                    ts: Date.now(),
                    attempt: attempt + 1,
                    maxAttempts: effectiveRetry.attempts,
                    delayMs: delay,
                    error: thrown as unknown as E,
                    ...(stepMetadata && { metadata: stepMetadata }),
                    diagnostics: buildStepErrorPayload(thrown, parsedOptions.errorMeta, 'timeout', attempt, performance.now() - overallStartTime),
                  });

                  effectiveRetry.onRetry(thrown, attempt, delay);
                  await wait();
                  continue;
                }

                // No more retries - emit exhausted if we retried
                if (effectiveRetry.attempts > 1) {
                  emitEvent({
                    type: "step_retries_exhausted",
                    workflowId,
                    stepId,
                    stepKey,
                    name: stepName,
                    ts: Date.now(),
                    durationMs: performance.now() - overallStartTime,
                    attempts: attempt,
                    lastError: thrown as unknown as E,
                    ...(stepMetadata && { metadata: stepMetadata }),
                    diagnostics: buildStepErrorPayload(thrown, parsedOptions.errorMeta, 'timeout', attempt, performance.now() - overallStartTime),
                  });
                }

                // Treat STEP_TIMEOUT as a typed error - exit directly without UnexpectedError wrapper
                // This provides better DX: users get STEP_TIMEOUT directly in result.error
                const totalDurationMs = performance.now() - overallStartTime;
                emitEvent({
                  type: "step_error",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  description: stepDescription,
                  ts: Date.now(),
                  durationMs: totalDurationMs,
                  error: thrown as unknown as E,
                  ...(stepMetadata && { metadata: stepMetadata }),
                  diagnostics: buildStepErrorPayload(thrown, parsedOptions.errorMeta, 'timeout', attempt, totalDurationMs),
                });
                if (stepKey) {
                  emitEvent({
                    type: "step_complete",
                    workflowId,
                    stepKey,
                    name: stepName,
                    description: stepDescription,
                    ts: Date.now(),
                    durationMs: totalDurationMs,
                    result: errAny(thrown as unknown as E, { cause: thrown }),
                    meta: { origin: "throw", thrown },
                    ...(stepMetadata && { metadata: stepMetadata }),
                  });
                }
                onError?.(thrown as unknown as E, stepName, context);
                throw earlyExit(thrown as unknown as E, { origin: "throw", thrown });
              }

              // Handle other thrown errors (continue to error handling below)

              // Check if we should retry thrown errors
              if (
                attempt < effectiveRetry.attempts &&
                (effectiveRetry.shouldRetry?.(thrown, attempt) ??
                  isRetryableFailure(thrown))
              ) {
                const { delay, wait } = calculateRetryDelay(clock, attempt, effectiveRetry);

                emitEvent({
                  type: "step_retry",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  attempt: attempt + 1,
                  maxAttempts: effectiveRetry.attempts,
                  delayMs: delay,
                  error: thrown as unknown as E,
                  ...(stepMetadata && { metadata: stepMetadata }),
                  diagnostics: buildStepErrorPayload(thrown, parsedOptions.errorMeta, 'throw', attempt, performance.now() - overallStartTime),
                });

                effectiveRetry.onRetry(thrown, attempt, delay);
                await wait();
                continue;
              }

              // No more retries for thrown errors - emit exhausted if we retried
              if (effectiveRetry.attempts > 1 && !isStepTimeoutError(thrown)) {
                emitEvent({
                  type: "step_retries_exhausted",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  durationMs: performance.now() - overallStartTime,
                  attempts: attempt,
                  lastError: thrown as unknown as E,
                  ...(stepMetadata && { metadata: stepMetadata }),
                  diagnostics: buildStepErrorPayload(thrown, parsedOptions.errorMeta, 'throw', attempt, performance.now() - overallStartTime),
                });
              }

              // Handle the error using effectiveCatchUnexpected
              const totalDurationMs = performance.now() - overallStartTime;

              let mappedError: E | UnexpectedError;
              try {
                mappedError = effectiveCatchUnexpected(thrown) as E | UnexpectedError;
              } catch (mapperError) {
                throw createMapperException(mapperError);
              }
              emitEvent({
                type: "step_error",
                workflowId,
                stepId,
                stepKey,
                name: stepName,
                description: stepDescription,
                ts: Date.now(),
                durationMs: totalDurationMs,
                error: mappedError,
                ...(stepMetadata && { metadata: stepMetadata }),
                diagnostics: buildStepErrorPayload(thrown, parsedOptions.errorMeta, 'throw', attempt, totalDurationMs),
              });
              if (stepKey) {
                emitEvent({
                  type: "step_complete",
                  workflowId,
                  stepKey,
                  name: stepName,
                  description: stepDescription,
                  ts: Date.now(),
                  durationMs: totalDurationMs,
                  result: errAny(mappedError, { cause: thrown }),
                  meta: { origin: "throw", thrown },
                  ...(stepMetadata && { metadata: stepMetadata }),
                });
              }
              onError?.(mappedError as E, stepName, context);
              throw earlyExit(mappedError as E, { origin: "throw", thrown });
            }
          }

          // All retries exhausted with Result error - handle final error
          // At this point lastResult must be an error result (we only reach here on error)
          const errorResult = lastResult as Err<StepE, StepC>;
          const totalDurationMs = performance.now() - overallStartTime;
          const failureMeta = metaOf(errorResult);
          const wrappedError = wrapForStep(errorResult.error, failureMeta);
          emitEvent({
            type: "step_error",
            workflowId,
            stepId,
            stepKey,
            name: stepName,
            description: stepDescription,
            ts: Date.now(),
            durationMs: totalDurationMs,
            error: wrappedError,
            ...(stepMetadata && { metadata: stepMetadata }),
            diagnostics: buildStepErrorPayload(errorResult.error, parsedOptions.errorMeta, 'result', effectiveRetry.attempts, totalDurationMs),
          });
          if (stepKey) {
            emitEvent({
              type: "step_complete",
              workflowId,
              stepKey,
              name: stepName,
              description: stepDescription,
              ts: Date.now(),
              durationMs: totalDurationMs,
              result: errorResult,
              meta: metaForEvent(failureMeta),
              ...(stepMetadata && { metadata: stepMetadata }),
            });
          }
          onError?.(wrappedError as unknown as E, stepName, context);
          throw earlyExit(wrappedError as unknown as E, failureMeta);
          };
          return traceStep(stepId, stepKey, stepName, executeStep);
        })();
      };

      stepFn.try = <T, Err>(
        id: string,
        operation: () => T | Promise<T>,
        opts:
          | {
              error: Err;
              key?: string;
              ttl?: number;
              retry?: RetryOptions<Err>;
              timeout?: TimeoutOptions;
              compensate?: CompensationAction<T>;
            }
          | {
              onError: (cause: unknown) => Err;
              key?: string;
              ttl?: number;
              retry?: RetryOptions<Err>;
              timeout?: TimeoutOptions;
              compensate?: CompensationAction<T>;
            }
      ): Promise<T> => {
        // Validate required string ID
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(
            '[awaitly] step.try() requires an explicit string ID as the first argument. ' +
            'Example: step.try("parse", () => JSON.parse(str), { error: { type: "PARSE_ERROR" } })'
          );
        }
        assertDeclared(id, "step");

        const mapToError = "error" in opts ? () => opts.error : opts.onError;

        // If retry or timeout is requested, delegate to step.retry (which handles both).
        if (opts.retry || opts.timeout) {
          return stepFn.retry(
            id,
            async () => {
              try {
                return ok(await operation());
              } catch (cause) {
                return rememberThrow(errAny(mapToError(cause), { cause }), cause);
              }
            },
            {
              attempts: opts.retry?.attempts ?? 1,
              ...(opts.retry ?? {}),
              key: opts.key,
              timeout: opts.timeout,
            }
          );
        }

        const stepKey = deriveStepKey(id, opts.key); // Use id as key if not provided
        const stepName = id; // Name is always the id
        const stepId = id;
        const hasEventListeners = onEvent;

        const executeStep = async () => {
          const startTime = hasEventListeners ? performance.now() : 0;

          if (onEvent) {
            emitEvent({
              type: "step_start",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
            });
          }

          try {
            const value = await operation();
            const durationMs = performance.now() - startTime;
            emitEvent({
              type: "step_success",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
            });
            // Emit step_complete for keyed steps (for state persistence)
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: ok(value),
              });
            }
            return value;
          } catch (error) {
            const mapped = mapToError(error);
            const durationMs = performance.now() - startTime;
            const wrappedError = wrapForStep(mapped, { origin: "throw", thrown: error });
            emitEvent({
              type: "step_error",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              error: wrappedError,
            });
            // Emit step_complete for keyed steps (for state persistence)
            // Note: For step.try errors, we encode the mapped error, not the original thrown
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: errAny(mapped, { cause: error }),
                meta: { origin: "throw", thrown: error },
              });
            }
            onError?.(wrappedError as unknown as E, stepName, context);
            throw earlyExit(wrappedError as unknown as E, { origin: "throw", thrown: error });
          }
        };
        return traceStep(stepId, stepKey, stepName, executeStep);
      };

      // step.fromResult: Execute a Result-returning function and map its typed error
      stepFn.fromResult = <T, ResultE, Err>(
        id: string,
        operation: () => Result<T, ResultE> | AsyncResult<T, ResultE>,
        opts:
          | { error: Err; key?: string }
          | { onError: (resultError: ResultE) => Err; key?: string }
      ): Promise<T> => {
        // Validate required string ID
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(
            '[awaitly] step.fromResult() requires an explicit string ID as the first argument. ' +
            'Example: step.fromResult("callProvider", () => callProvider(input), { onError: (e) => ({ type: "FAILED" }) })'
          );
        }
        assertDeclared(id, "step");

        const stepKey = deriveStepKey(id, opts.key); // Use id as key if not provided
        const stepName = id; // Name is always the id
        const stepId = id;
        const mapToError = "error" in opts ? () => opts.error : opts.onError;
        const hasEventListeners = onEvent;

        const executeStep = async () => {
          const startTime = hasEventListeners ? performance.now() : 0;

          if (onEvent) {
            emitEvent({
              type: "step_start",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
            });
          }

          const result = await operation();

          if (result.ok) {
            const durationMs = performance.now() - startTime;
            emitEvent({
              type: "step_success",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
            });
            // Emit step_complete for keyed steps (for state persistence)
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: ok(result.value),
              });
            }
            return result.value;
          } else {
            const mapped = mapToError(result.error);
            const durationMs = performance.now() - startTime;
            // For fromResult, the cause is the original result.error (what got mapped)
            // This is analogous to step.try using thrown exception as cause
            const meta: StepFailureMeta = rememberRemap(result, {
              origin: "result",
              resultCause: result.error,
            });
            const wrappedError = wrapForStep(mapped, meta);
            emitEvent({
              type: "step_error",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              error: wrappedError,
            });
            // Emit step_complete for keyed steps (for state persistence)
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: errAny(mapped, { cause: result.error }),
                meta: metaForEvent(meta),
              });
            }
            onError?.(wrappedError as unknown as E, stepName, context);
            throw earlyExit(wrappedError as unknown as E, meta);
          }
        };
        return traceStep(stepId, stepKey, stepName, executeStep);
      };

      // step.fromNullable: Execute an operation returning T | null/undefined and convert to typed error
      stepFn.fromNullable = <T, Err>(
        id: string,
        operation: () => T | null | undefined | Promise<T | null | undefined>,
        onNull: () => Err,
        options?: { key?: string; ttl?: number }
      ): Promise<T> => {
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(
            '[awaitly] step.fromNullable() requires an explicit string ID as the first argument. ' +
            'Example: step.fromNullable("getUser", () => db.find(id), () => ({ type: "NOT_FOUND" }))'
          );
        }
        return stepFn(
          id,
          async () => {
            const value = await operation();
            return value != null ? ok(value) : errAny(onNull());
          },
          options
        );
      };

      // step.retry: Execute an operation with retry and optional timeout
      stepFn.retry = <T, StepE = unknown>(
        id: string,
        operation: () => Result<T, StepE> | AsyncResult<T, StepE>,
        options: RetryOptions<StepE> & {
          key?: string;
          timeout?: TimeoutOptions;
          errors?: readonly string[];
        }
      ): Promise<T> => {
        // Validate required string ID
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(
            '[awaitly] step.retry() requires an explicit string ID as the first argument. ' +
            'Example: step.retry("fetchData", () => fetchData(), { attempts: 3 })'
          );
        }

        // Delegate to stepFn with retry options merged into StepOptions
        // Use key for caching if provided, otherwise use id
        return stepFn(id, operation, {
          key: options.key,
            retry: {
              attempts: options.attempts,
              backoff: options.backoff,
              initialDelay: options.initialDelay ?? options.delay,
              maxDelay: options.maxDelay,
              jitter: options.jitter,
              shouldRetry: (options.shouldRetry ?? options.retryIf) as RetryOptions["shouldRetry"],
              onRetry: options.onRetry as RetryOptions["onRetry"],
          },
          timeout: options.timeout,
          errors: options.errors,
        });
      };

      // step.withTimeout: Execute an operation with a timeout
      stepFn.withTimeout = <T, StepE = unknown>(
        id: string,
        operation:
          | (() => Result<T, StepE> | AsyncResult<T, StepE>)
          | ((signal: AbortSignal) => Result<T, StepE> | AsyncResult<T, StepE>),
        options: TimeoutOptions & { key?: string; errors?: readonly string[] }
      ): Promise<T> => {
        // Validate required string ID
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(
            '[awaitly] step.withTimeout() requires an explicit string ID as the first argument. ' +
            'Example: step.withTimeout("slowOp", () => slowOp(), { ms: 5000 })'
          );
        }

        // Delegate to stepFn with timeout options
        // The signal handling happens in executeWithTimeout when timeout.signal is true
        // Use key for caching if provided, otherwise use id
        return stepFn(
          id,
          operation as () => Result<T, StepE> | AsyncResult<T, StepE>,
          {
            key: options.key,
            timeout: options,
            errors: options.errors,
          }
        );
      };

      // step.sleep: Pause execution for a specified duration
      stepFn.sleep = (
        id: string,
        duration: DurationInput,
        options?: { key?: string; ttl?: number; description?: string; signal?: AbortSignal }
      ): Promise<void> => {
        // Validate required string ID
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(
            '[awaitly] step.sleep() requires an explicit string ID as the first argument. ' +
            'Example: step.sleep("delay", "5s")'
          );
        }

        // Parse duration - inline to avoid importing duration module
        const d = typeof duration === "string" ? parseDurationString(duration) : duration;
        if (!d) {
          throw new Error(`step.sleep: invalid duration '${duration}'`);
        }
        const ms = d.millis;
        const userSignal = options?.signal;

        // Delegate to stepFn with a cancellation-aware sleep operation
        // Use key for caching if provided, otherwise use id
        return stepFn(
          id,
          async (): AsyncResult<void, never> => {
            const signals = [_workflowSignal, userSignal].filter(
              (s): s is AbortSignal => s != null
            );
            if (signals.some((s) => s.aborted)) {
              throw abortError();
            }
            const combined =
              signals.length === 0
                ? undefined
                : signals.length === 1
                  ? signals[0]
                  : AbortSignal.any(signals);
            await clock.sleep(ms, combined);
            if (combined?.aborted) {
              throw abortError();
            }
            return ok(undefined);
          },
          {
            key: options?.key,
            description: options?.description,
          }
        );
      };

      // step.all: Execute parallel operations with scope events
      // 1. Object form: step.all(name, { key: fn | { fn, errors } })
      // 2. Array form: step.all(name, () => allAsync([...]))
      stepFn.all = ((...args: unknown[]): Promise<unknown> => {
        if (typeof args[0] !== "string") {
          throw new TypeError(
            "step.all(name, ...): first argument must be a string (step name). Example: step.all('Fetch data', { user: () => fetchUser(), posts: () => fetchPosts() })"
          );
        }
        const name = args[0] as string;
        const second = args[1];
        if (typeof second === "function") {
          return executeParallelArray(name, second as () => MaybeAsyncResult<unknown[], unknown>);
        }
        if (second && typeof second === "object" && !Array.isArray(second)) {
          const rawOperations = second as Record<string, (() => MaybeAsyncResult<unknown, unknown>) | ParallelOperationDescriptor<unknown, readonly string[]>>;
          const normalizedOperations = normalizeParallelOperations(rawOperations);
          return executeParallelNamed(normalizedOperations, { name });
        }
        throw new TypeError(
          "step.all(name, ...): second argument must be a function (array form) or an object of operations (object form)."
        );
      }) as RunStep<E>["all"];

      function normalizeParallelOperations(
        rawOperations: Record<string, (() => MaybeAsyncResult<unknown, unknown>) | ParallelOperationDescriptor<unknown, readonly string[]>>
      ): Record<string, () => MaybeAsyncResult<unknown, unknown>> {
        const out: Record<string, () => MaybeAsyncResult<unknown, unknown>> = {};
        for (const [key, value] of Object.entries(rawOperations)) {
          if (typeof value === "function") {
            out[key] = value;
          } else if (value && typeof value === "object" && "fn" in value) {
            out[key] = value.fn;
          } else {
            throw new TypeError(`step.all: operation "${key}" must be a function or { fn, errors? } object`);
          }
        }
        return out;
      }

      // Array form implementation
      function executeParallelArray<T>(
        name: string,
        operation: () => MaybeAsyncResult<T[], unknown>
      ): Promise<T[]> {
        const scopeId = `scope_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        const executeScope = async () => {
          const startTime = performance.now();
          let scopeEnded = false;

          // Push this scope onto the stack for proper nesting tracking
          activeScopeStack.push({ scopeId, type: "parallel" });

          // Helper to emit scope_end exactly once
          const emitScopeEnd = () => {
            if (scopeEnded) return;
            scopeEnded = true;
            // Pop this scope from the stack
            const idx = activeScopeStack.findIndex(s => s.scopeId === scopeId);
            if (idx !== -1) activeScopeStack.splice(idx, 1);
            emitEvent({
              type: "scope_end",
              workflowId,
              scopeId,
              ts: Date.now(),
              durationMs: performance.now() - startTime,
            });
          };

          // Emit scope_start event
          emitEvent({
            type: "scope_start",
            workflowId,
            scopeId,
            scopeType: "parallel",
            name,
            ts: Date.now(),
          });

          try {
            const result = await operation();

            // Emit scope_end before processing result
            emitScopeEnd();

            if (!result.ok) {
              onError?.(result.error as unknown as E, name, context);
              throw earlyExit(result.error as unknown as E, metaOf(result));
            }

            return result.value;
          } catch (error) {
            // Always emit scope_end in finally-like fashion
            emitScopeEnd();
            throw error;
          }
        };
        return traceScope(scopeId, name, "parallel", executeScope);
      }

      // Named object form implementation - execute each operation in parallel
      function executeParallelNamed<T extends Record<string, unknown>>(
        operations: Record<string, () => MaybeAsyncResult<unknown, unknown>>,
        options: { name?: string }
      ): Promise<T> {
        const keys = Object.keys(operations);
        const name = options.name ?? `Parallel(${keys.join(", ")})`;
        const scopeId = `scope_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        const executeScope = async () => {
          const startTime = performance.now();
          let scopeEnded = false;

          // Push this scope onto the stack for proper nesting tracking
          activeScopeStack.push({ scopeId, type: "parallel" });

          // Helper to emit scope_end exactly once
          const emitScopeEnd = () => {
            if (scopeEnded) return;
            scopeEnded = true;
            const idx = activeScopeStack.findIndex(s => s.scopeId === scopeId);
            if (idx !== -1) activeScopeStack.splice(idx, 1);
            emitEvent({
              type: "scope_end",
              workflowId,
              scopeId,
              ts: Date.now(),
              durationMs: performance.now() - startTime,
            });
          };

          // Emit scope_start event with operation names in metadata
          emitEvent({
            type: "scope_start",
            workflowId,
            scopeId,
            scopeType: "parallel",
            name,
            ts: Date.now(),
          });

          try {
            // The step's own exit for each failed operation: its error was already reported once.
            const failures = new Map<string, EarlyExit<E>>();
            // Execute all operations in parallel, fail-fast on first error
            const results = await new Promise<{ key: string; result: Result<unknown, unknown> }[]>((resolve) => {
              if (keys.length === 0) {
                resolve([]);
                return;
              }

              let settled = false;
              let pendingCount = keys.length;
              const resultArray: { key: string; result: Result<unknown, unknown> }[] = new Array(keys.length);

              for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                const index = i;

                // Each operation is a step named `name.key`, as in step.allSettled, so it emits its own events.
                stepFn(`${name}.${key}`, () => operations[key]())
                  .then(
                    (value): Result<unknown, unknown> => ok(value),
                    (thrown: unknown): Result<unknown, unknown> => {
                      if (isEarlyExitE(thrown)) {
                        failures.set(key, thrown);

                        return errAny(thrown.error);
                      }

                      return err(
                        { type: "PROMISE_REJECTED" as const, cause: thrown },
                        { cause: { type: "PROMISE_REJECTION" as const, reason: thrown } }
                      );
                    }
                  )
                  .then((result) => {
                    if (settled) return;

                    // Fail-fast: if any operation fails, resolve immediately with just the failed entry
                    if (!result.ok) {
                      settled = true;
                      resolve([{ key, result }]);
                      return;
                    }

                    resultArray[index] = { key, result };
                    pendingCount--;

                    if (pendingCount === 0) {
                      resolve(resultArray);
                    }
                  });
              }
            });

            // Emit scope_end before processing results
            emitScopeEnd();

            // Check for errors and build result object
            const output: Record<string, unknown> = {};
            for (const { key, result } of results) {
              if (!result.ok) {
                // A step's own exit already reported its error; anything else is reported here.
                const exit = failures.get(key);
                const error = result.error as unknown as E;

                if (exit === undefined) {
                  onError?.(error, key, context);
                }

                throw exit ?? earlyExit(error, metaOf(result));
              }
              output[key] = result.value;
            }

            return output as T;
          } catch (error) {
            // Always emit scope_end in finally-like fashion
            emitScopeEnd();
            throw error;
          }
        };
        return traceScope(scopeId, name, "parallel", executeScope);
      }

      // step.allSettled: run every operation as its own step and keep the errors.
      // `runStep` is the workflow layer's cached step, so each operation is
      // cached and checkpointed on its own.
      stepFn.allSettled = ((
        name: string,
        operations: Record<string, () => MaybeAsyncResult<unknown, unknown>>,
        options?: { key?: string },
        runStep: SettledStepRunner = stepFn
      ): Promise<{ values: Record<string, unknown>; errors: unknown[] }> => {
        if (typeof name !== "string" || name.length === 0) {
          throw new TypeError(
            "step.allSettled(name, ...): first argument must be a string (step name). Example: step.allSettled('checks', { name: () => checkName(n), age: () => checkAge(a) })"
          );
        }
        if (!operations || typeof operations !== "object" || Array.isArray(operations)) {
          throw new TypeError("step.allSettled(name, ...): second argument must be an object of operations.");
        }
        const scopeId = `scope_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        const settle = async (key: string) => {
          let nestedExit: unknown;
          try {
            const value = await runStep(
              `${name}.${key}`,
              async () => {
                try {
                  return await operations[key]();
                } catch (thrown) {
                  if (!isEarlyExitE(thrown)) throw thrown;
                  // A step inside the operation exited. Recorded as a throw, so a
                  // replay from the cache does not read it as a returned err.
                  nestedExit = thrown;
                  throw earlyExit(thrown.error, { origin: "throw", thrown });
                }
              },
              options?.key === undefined ? {} : { key: `${options.key}.${key}` }
            );
            return { key, value };
          } catch (thrown) {
            if (isEarlyExitE(thrown) && thrown.meta.origin === "result") {
              return { key, error: thrown.error };
            }
            return { key, fatal: nestedExit ?? thrown };
          }
        };

        return traceScope(scopeId, name, "allSettled", async () => {
          const startTime = performance.now();
          activeScopeStack.push({ scopeId, type: "allSettled" });
          emitEvent({
            type: "scope_start",
            workflowId,
            scopeId,
            scopeType: "allSettled",
            name,
            ts: Date.now(),
          });

          let outcomes: Awaited<ReturnType<typeof settle>>[];
          try {
            outcomes = await Promise.all(Object.keys(operations).map(settle));
          } finally {
            const idx = activeScopeStack.findIndex(s => s.scopeId === scopeId);
            if (idx !== -1) activeScopeStack.splice(idx, 1);
            emitEvent({
              type: "scope_end",
              workflowId,
              scopeId,
              ts: Date.now(),
              durationMs: performance.now() - startTime,
            });
          }

          const values: Record<string, unknown> = {};
          const errors: unknown[] = [];
          for (const outcome of outcomes) {
            if ("fatal" in outcome) throw outcome.fatal;
            if ("error" in outcome) errors.push(outcome.error);
            else values[outcome.key] = outcome.value;
          }
          return { values, errors };
        });
      }) as unknown as RunStep<E>["allSettled"];

      // step.race: Execute a race operation with scope events
      stepFn.race = <T, StepE>(
        name: string,
        operation: () => Result<T, StepE> | AsyncResult<T, StepE>
      ): Promise<T> => {
        const scopeId = `scope_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        const executeScope = async () => {
          const startTime = performance.now();
          let scopeEnded = false;

          // Push this race scope onto the stack to track the first successful step as winner
          const scopeEntry = { scopeId, type: "race" as const, winnerId: undefined as string | undefined };
          activeScopeStack.push(scopeEntry);

          // Helper to emit scope_end exactly once, including winnerId
          const emitScopeEnd = () => {
            if (scopeEnded) return;
            scopeEnded = true;
            // Pop this scope from the stack
            const idx = activeScopeStack.findIndex(s => s.scopeId === scopeId);
            if (idx !== -1) activeScopeStack.splice(idx, 1);
            emitEvent({
              type: "scope_end",
              workflowId,
              scopeId,
              ts: Date.now(),
              durationMs: performance.now() - startTime,
              winnerId: scopeEntry.winnerId,
            });
          };

          // Emit scope_start event
          emitEvent({
            type: "scope_start",
            workflowId,
            scopeId,
            scopeType: "race",
            name,
            ts: Date.now(),
          });

          try {
            const result = await operation();

            // Emit scope_end before processing result
            emitScopeEnd();

            if (!result.ok) {
              onError?.(result.error as unknown as E, name, context);
              throw earlyExit(result.error as unknown as E, metaOf(result));
            }

            return result.value;
          } catch (error) {
            // Always emit scope_end in finally-like fashion
            emitScopeEnd();
            throw error;
          }
        };
        return traceScope(scopeId, name, "race", executeScope);
      };

      // step.if: Mark a conditional for static analysis
      // Runtime: executes the condition and emits a decision event so
      // visualizers see which branch fired without manual instrumentation
      // Analyzer: extracts the id and conditionLabel for DecisionNode
      stepFn.if = <T extends boolean>(
        id: string,
        conditionLabel: string,
        condition: () => T
      ): T => {
        assertDeclared(id, "decision");
        const value = condition();
        emitEvent({
          type: "decision",
          workflowId,
          decisionId: id,
          label: conditionLabel,
          branch: value ? "then" : "else",
          value,
          ts: Date.now(),
        });
        return value;
      };

      // step.label: Alias for step.if - mark a conditional for static analysis
      // Use step.label for strict mode when conditionals contain step calls
      stepFn.label = stepFn.if;

      // step.branch: Execute a branch with explicit metadata for static analysis
      // Runtime: evaluates condition and executes appropriate arm
      // Analyzer: extracts branch metadata (conditionLabel, per-arm errors, out)
      stepFn.branch = async <
        T,
        const ThenErrs extends readonly string[] = readonly [],
        const ElseErrs extends readonly string[] = readonly [],
        const Out extends string | undefined = undefined,
      >(
        id: string,
        options: BranchOptions<T, ThenErrs, ElseErrs, Out>
      ): Promise<T> => {
        const { condition, then: thenFn, else: elseFn } = options;
        assertDeclared(id, "decision");
        const conditionResult = condition();
        const branch = conditionResult ? "then" : "else";
        const startTime = performance.now();
        // step.branch owns arm execution, so the decision is a real scope:
        // phase "start" before the arm runs, phase "end" after it settles.
        // Visualizers nest the arm's steps inside the taken branch.
        emitEvent({
          type: "decision",
          workflowId,
          decisionId: id,
          label: options.conditionLabel,
          branch,
          value: conditionResult,
          phase: "start",
          ts: Date.now(),
        });
        const emitEnd = () => {
          emitEvent({
            type: "decision",
            workflowId,
            decisionId: id,
            label: options.conditionLabel,
            branch,
            value: conditionResult,
            phase: "end",
            durationMs: performance.now() - startTime,
            ts: Date.now(),
          });
        };
        try {
          if (conditionResult) {
            return await thenFn();
          } else if (elseFn) {
            return await elseFn();
          }
          return undefined as T;
        } finally {
          emitEnd();
        }
      };

      // step.arm: Create an arm definition for use with step.branch
      // Runtime: returns the arm definition unchanged
      // Analyzer: extracts arm metadata
      stepFn.arm = <T, const Errs extends readonly string[] = readonly []>(
        fn: () => T | Promise<T>,
        errors?: Errs
      ): ArmDefinition<T, Errs> => {
        return { fn, errors };
      };

      // step.forEach: Execute a forEach loop with static analysis support
      // Supports both simple (run) and complex (item) forms
      stepFn.forEach = async <T, R>(
        _id: string,
        items: Iterable<T> | AsyncIterable<T>,
        options: ForEachRunOptions<T, R, readonly string[]> | ForEachItemOptions<T, R>
      ): Promise<R[]> => {
        const results: R[] = [];
        const maxIterations = options.maxIterations;
        // Reaching the bound and stopping quietly loses the tail of the
        // collection while the workflow still returns Ok, so the default is to
        // report it. Pass 'stop' when truncation is the intent.
        const onMaxIterations = options.onMaxIterations ?? 'error';
        let index = 0;

        // Check if this is the run form or item form
        const isRunForm = 'run' in options;

        // Convert items to async iterable for uniform handling
        const asyncItems = Symbol.asyncIterator in (items as object)
          ? (items as AsyncIterable<T>)
          : (async function* () { yield* items as Iterable<T>; })();

        for await (const item of asyncItems) {
          if (maxIterations !== undefined && index >= maxIterations) {
            if (onMaxIterations === 'error') {
              throw new IterationLimitError({ stepId: _id, maxIterations });
            }
            break;
          }

          const iteration = options.stepIdPattern
            ? options.stepIdPattern.replace("{i}", String(index))
            : String(index);

          const result: R = await withForEachScope(iteration, async () => {
            if (isRunForm) {
              const runOptions = options as ForEachRunOptions<T, R, readonly string[]>;

              // Each item runs as a step under the loop id, keyed per iteration. A Result
              // the body returns is unwrapped, so an err fails the loop like any step.
              const value = stepFn(_id, async (): Promise<Result<unknown, unknown>> => {
                const returned: unknown = await runOptions.run(item, index);

                return isCompleteResult(returned) ? returned : ok(returned);
              });

              // SAFETY: the run-form signature types each element as the body's value, with a Result unwrapped, which is what the step returns.
              return value as Promise<R>;
            }
            const itemOptions = options as ForEachItemOptions<T, R>;
            return itemOptions.item.handler(item, index, stepFn as unknown as RunStep<unknown>);
          });

          results.push(result);
          index++;
        }

        return results;
      };

      // Share the current iteration with the workflow cache wrapper. This is
      // attached per run, so concurrent workflows cannot leak scope.
      (stepFn as unknown as { [FOR_EACH_SCOPE]: ForEachScopeHolder })[FOR_EACH_SCOPE] = forEachScope;

      // step.item: Create an item handler for use with step.forEach
      // Runtime: returns the handler wrapped in a marker object
      // Analyzer: extracts the inner step structure
      stepFn.item = <T, R>(
        handler: (item: T, index: number, step: RunStep<unknown>) => R | Promise<R>
      ): ForEachItemHandler<T, R> => {
        return {
          __forEachItemHandler: true as const,
          handler,
        };
      };

      // step.dep: Wrap a dependency function for static analysis tracking
      // Runtime: returns the function unchanged
      // Analyzer: records the dependency name
      stepFn.dep = <T extends (...args: unknown[]) => unknown>(
        _name: string,
        fn: T
      ): T => {
        return fn;
      };

      // ===========================================================================
      // Effect-Style Ergonomics
      // ===========================================================================

      // step.workflow: Run sub-workflow (or any AsyncResult getter) as a step; same engine as step(id, getter, opts)
      stepFn.workflow = <T, SubE = unknown>(
        id: string,
        getter: () => AsyncResult<T, SubE>,
        options?: StepOptions
      ): Promise<T> => {
        return stepFn(id, getter as () => AsyncResult<T, E>, options);
      };

      // step.map: Map over array with parallel execution
      stepFn.map = async <T, U, StepE = unknown>(
        id: string,
        items: T[],
        mapper: (item: T, index: number) => AsyncResult<U, StepE>,
        options?: { concurrency?: number; key?: string }
      ): Promise<U[]> => {
        const concurrency = options?.concurrency ?? items.length;

        // Use allAsync for parallel execution with fail-fast
        return stepFn(
          id,
          () => {
            if (concurrency >= items.length) {
              // Full parallelism - execute all at once
              return allAsync(items.map((item, index) => mapper(item, index)));
            } else {
              // Limited concurrency - batch execution
              return (async () => {
                const results: U[] = [];
                for (let i = 0; i < items.length; i += concurrency) {
                  const batch = items.slice(i, i + concurrency);
                  const batchResult = await allAsync(
                    batch.map((item, batchIndex) => mapper(item, i + batchIndex))
                  );
                  // allAsync returns Result<U[], E>, so we need to check if it's ok
                  if (!batchResult.ok) {
                    return batchResult; // Propagate the error
                  }
                  results.push(...batchResult.value);
                }
                return ok(results);
              })();
            }
          },
          { key: options?.key }
        );
      };

      // step.withFallback: Execute primary with fallback on error
      stepFn.withFallback = <T, E1, E2>(
        id: string,
        operation: () => AsyncResult<T, E1>,
        options: { on?: E1 & string; fallback: () => AsyncResult<T, E2>; key?: string }
      ): Promise<T> => {
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(
            '[awaitly] step.withFallback() requires an explicit string ID as the first argument. ' +
            'Example: step.withFallback("getUser", () => fetchUser(id), { fallback: () => fetchFromCache(id) })'
          );
        }
        assertDeclared(id, "step");

        const stepKey = deriveStepKey(id, options.key);
        const stepName = id;
        const stepId = generateStepId(stepKey);
        const hasEventListeners = onEvent;

        const executeStep = async () => {
          const startTime = hasEventListeners ? performance.now() : 0;

          if (onEvent) {
            emitEvent({
              type: "step_start",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
            });
          }

          // Try the primary operation
          let primaryResult: Result<T, E1>;
          try {
            primaryResult = await operation();
          } catch (thrown) {
            // If it's an earlyExit from a nested step, propagate
            if (isEarlyExitE(thrown)) {
              emitEvent({
                type: "step_aborted",
                workflowId,
                stepId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs: performance.now() - startTime,
              });
              throw thrown;
            }

            // Primary threw — map to UnexpectedError
            let mappedError: E | UnexpectedError;
            try {
              mappedError = effectiveCatchUnexpected(thrown) as E | UnexpectedError;
            } catch (mapperError) {
              throw createMapperException(mapperError);
            }

            // If `on` is specified, only run fallback if it matches the mapped error
            if (options.on !== undefined && options.on !== mappedError) {
              const durationMs = performance.now() - startTime;
              emitEvent({
                type: "step_error",
                workflowId,
                stepId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                error: mappedError,
              });
              if (stepKey) {
                emitEvent({
                  type: "step_complete",
                  workflowId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  durationMs,
                  result: errAny(mappedError, { cause: thrown }),
                  meta: { origin: "throw", thrown },
                });
              }
              onError?.(mappedError as E, stepName, context);
              throw earlyExit(mappedError as E, { origin: "throw", thrown });
            }

            // Run fallback for thrown error
            let fallbackResultFromThrow: Result<T, E2>;
            try {
              fallbackResultFromThrow = await options.fallback();
            } catch (fallbackThrown) {
              if (isEarlyExitE(fallbackThrown)) {
                emitEvent({
                  type: "step_aborted",
                  workflowId,
                  stepId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  durationMs: performance.now() - startTime,
                });
                throw fallbackThrown;
              }
              let fallbackMappedError: E | UnexpectedError;
              try {
                fallbackMappedError = effectiveCatchUnexpected(fallbackThrown) as E | UnexpectedError;
              } catch (mapperError) {
                throw createMapperException(mapperError);
              }
              const durationMs = performance.now() - startTime;
              emitEvent({
                type: "step_error",
                workflowId,
                stepId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                error: fallbackMappedError,
              });
              if (stepKey) {
                emitEvent({
                  type: "step_complete",
                  workflowId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  durationMs,
                  result: errAny(fallbackMappedError, { cause: fallbackThrown }),
                  meta: { origin: "throw", thrown: fallbackThrown },
                });
              }
              onError?.(fallbackMappedError as E, stepName, context);
              throw earlyExit(fallbackMappedError as E, { origin: "throw", thrown: fallbackThrown });
            }

            if (fallbackResultFromThrow.ok) {
              const durationMs = performance.now() - startTime;
              emitEvent({
                type: "step_success",
                workflowId,
                stepId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
              });
              if (stepKey) {
                emitEvent({
                  type: "step_complete",
                  workflowId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  durationMs,
                  result: fallbackResultFromThrow,
                  meta: { origin: "fallback" as const, fallbackUsed: true as const, fallbackReason: String(mappedError) },
                });
              }
              return fallbackResultFromThrow.value;
            } else {
              // Fallback also failed
              const durationMs = performance.now() - startTime;
              const failureMeta = metaOf(fallbackResultFromThrow);
              const wrappedError = wrapForStep(fallbackResultFromThrow.error, failureMeta);
              emitEvent({
                type: "step_error",
                workflowId,
                stepId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                error: wrappedError,
              });
              if (stepKey) {
                emitEvent({
                  type: "step_complete",
                  workflowId,
                  stepKey,
                  name: stepName,
                  ts: Date.now(),
                  durationMs,
                  result: fallbackResultFromThrow,
                  meta: metaForEvent(failureMeta),
                });
              }
              onError?.(wrappedError as unknown as E, stepName, context);
              throw earlyExit(wrappedError as unknown as E, failureMeta);
            }
          }

          // Primary returned a result (didn't throw)
          if (primaryResult.ok) {
            const durationMs = performance.now() - startTime;
            emitEvent({
              type: "step_success",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
            });
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: primaryResult,
              });
            }
            return primaryResult.value;
          }

          // Primary returned an error
          const primaryError = primaryResult.error;

          // If `on` is specified and doesn't match, earlyExit with primary error (no fallback)
          if (options.on !== undefined && options.on !== primaryError) {
            const durationMs = performance.now() - startTime;
            const failureMeta = metaOf(primaryResult);
            const wrappedError = wrapForStep(primaryError, failureMeta);
            emitEvent({
              type: "step_error",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              error: wrappedError,
            });
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: primaryResult,
                meta: metaForEvent(failureMeta),
              });
            }
            onError?.(wrappedError as unknown as E, stepName, context);
            throw earlyExit(wrappedError as unknown as E, failureMeta);
          }

          // Run fallback
          let fallbackResult: Result<T, E2>;
          try {
            fallbackResult = await options.fallback();
          } catch (thrown) {
            if (isEarlyExitE(thrown)) {
              emitEvent({
                type: "step_aborted",
                workflowId,
                stepId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs: performance.now() - startTime,
              });
              throw thrown;
            }
            // Fallback threw — map via effectiveCatchUnexpected
            let mappedError: E | UnexpectedError;
            try {
              mappedError = effectiveCatchUnexpected(thrown) as E | UnexpectedError;
            } catch (mapperError) {
              throw createMapperException(mapperError);
            }
            const durationMs = performance.now() - startTime;
            emitEvent({
              type: "step_error",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              error: mappedError,
            });
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: errAny(mappedError, { cause: thrown }),
                meta: { origin: "throw", thrown },
              });
            }
            onError?.(mappedError as E, stepName, context);
            throw earlyExit(mappedError as E, { origin: "throw", thrown });
          }

          if (fallbackResult.ok) {
            const durationMs = performance.now() - startTime;
            emitEvent({
              type: "step_success",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
            });
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: fallbackResult,
                meta: { origin: "fallback" as const, fallbackUsed: true as const, fallbackReason: String(primaryError) },
              });
            }
            return fallbackResult.value;
          }

          // Fallback also returned an error
          const durationMs = performance.now() - startTime;
          const failureMeta = metaOf(fallbackResult);
          const wrappedError = wrapForStep(fallbackResult.error, failureMeta);
          emitEvent({
            type: "step_error",
            workflowId,
            stepId,
            stepKey,
            name: stepName,
            ts: Date.now(),
            durationMs,
            error: wrappedError,
          });
          if (stepKey) {
            emitEvent({
              type: "step_complete",
              workflowId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              result: fallbackResult,
              meta: metaForEvent(failureMeta),
            });
          }
          onError?.(wrappedError as unknown as E, stepName, context);
          throw earlyExit(wrappedError as unknown as E, failureMeta);
        };
        return traceStep(stepId, stepKey, stepName, executeStep);
      };

      // step.withResource: Acquire/use/release lifecycle with guaranteed release
      stepFn.withResource = <T, R, AcquireE, UseE>(
        id: string,
        options: {
          acquire: () => AsyncResult<R, AcquireE>;
          use: (resource: R) => AsyncResult<T, UseE>;
          release: (resource: R) => void | Promise<void>;
        }
      ): Promise<T> => {
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error(
            '[awaitly] step.withResource() requires an explicit string ID as the first argument. ' +
            'Example: step.withResource("useDb", { acquire: () => connect(), use: (db) => query(db), release: (db) => db.close() })'
          );
        }
        assertDeclared(id, "step");

        const stepKey = deriveStepKey(id);
        const stepName = id;
        const stepId = generateStepId(stepKey);
        const hasEventListeners = onEvent;

        const executeStep = async () => {
          const startTime = hasEventListeners ? performance.now() : 0;

          if (onEvent) {
            emitEvent({
              type: "step_start",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
            });
          }

          // Acquire
          let acquireResult: Result<R, AcquireE>;
          try {
            acquireResult = await options.acquire();
          } catch (thrown) {
            if (isEarlyExitE(thrown)) {
              emitEvent({
                type: "step_aborted",
                workflowId,
                stepId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs: performance.now() - startTime,
              });
              throw thrown;
            }
            let mappedError: E | UnexpectedError;
            try {
              mappedError = effectiveCatchUnexpected(thrown) as E | UnexpectedError;
            } catch (mapperError) {
              throw createMapperException(mapperError);
            }
            const durationMs = performance.now() - startTime;
            emitEvent({
              type: "step_error",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              error: mappedError,
            });
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: errAny(mappedError, { cause: thrown }),
                meta: { origin: "throw", thrown },
              });
            }
            onError?.(mappedError as E, stepName, context);
            throw earlyExit(mappedError as E, { origin: "throw", thrown });
          }

          if (!acquireResult.ok) {
            // Acquire failed — no release needed
            const durationMs = performance.now() - startTime;
            const failureMeta = metaOf(acquireResult);
            const wrappedError = wrapForStep(acquireResult.error, failureMeta);
            emitEvent({
              type: "step_error",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              error: wrappedError,
            });
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: acquireResult,
                meta: metaForEvent(failureMeta),
              });
            }
            onError?.(wrappedError as unknown as E, stepName, context);
            throw earlyExit(wrappedError as unknown as E, failureMeta);
          }

          const resource = acquireResult.value;
          let useResult: Result<T, UseE> | undefined;
          let useThrown: unknown;
          let useThrewNonResult = false;

          // Use
          try {
            useResult = await options.use(resource);
          } catch (thrown) {
            if (isEarlyExitE(thrown)) {
              // Release before propagating
              try {
                await options.release(resource);
              } catch (releaseErr) {
                console.warn(
                  `[awaitly] step.withResource("${id}"): release threw after earlyExit:`,
                  releaseErr
                );
              }
              throw thrown;
            }
            useThrown = thrown;
            useThrewNonResult = true;
          }

          // Release — ALWAYS runs after use (unless acquire failed)
          try {
            await options.release(resource);
          } catch (releaseErr) {
            console.warn(
              `[awaitly] step.withResource("${id}"): release threw:`,
              releaseErr
            );
          }

          // Emit events AFTER release completes
          if (useThrewNonResult) {
            let mappedError: E | UnexpectedError;
            try {
              mappedError = effectiveCatchUnexpected(useThrown) as E | UnexpectedError;
            } catch (mapperError) {
              throw createMapperException(mapperError);
            }
            const durationMs = performance.now() - startTime;
            emitEvent({
              type: "step_error",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              error: mappedError,
            });
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result: errAny(mappedError, { cause: useThrown }),
                meta: { origin: "throw", thrown: useThrown },
              });
            }
            onError?.(mappedError as E, stepName, context);
            throw earlyExit(mappedError as E, { origin: "throw", thrown: useThrown });
          }

          // useResult is defined if useThrewNonResult is false
          const result = useResult!;
          if (result.ok) {
            const durationMs = performance.now() - startTime;
            emitEvent({
              type: "step_success",
              workflowId,
              stepId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
            });
            if (stepKey) {
              emitEvent({
                type: "step_complete",
                workflowId,
                stepKey,
                name: stepName,
                ts: Date.now(),
                durationMs,
                result,
              });
            }
            return result.value;
          }

          // Use returned an error
          const durationMs = performance.now() - startTime;
          const failureMeta = metaOf(result);
          const wrappedError = wrapForStep(result.error, failureMeta);
          emitEvent({
            type: "step_error",
            workflowId,
            stepId,
            stepKey,
            name: stepName,
            ts: Date.now(),
            durationMs,
            error: wrappedError,
          });
          if (stepKey) {
            emitEvent({
              type: "step_complete",
              workflowId,
              stepKey,
              name: stepName,
              ts: Date.now(),
              durationMs,
              result,
              meta: metaForEvent(failureMeta),
            });
          }
          onError?.(wrappedError as unknown as E, stepName, context);
          throw earlyExit(wrappedError as unknown as E, failureMeta);
        };
        return traceStep(stepId, stepKey, stepName, executeStep);
      };

      const step = stepFn as unknown as RunStep<E | UnexpectedError>;
      const value = await fn({ step });

      // Dev-only warning: Detect common mistake of returning ok() or err() from executor
      if (
        process.env.NODE_ENV !== "production" &&
        value !== null &&
        typeof value === "object" &&
        "ok" in value &&
        typeof (value as { ok: unknown }).ok === "boolean"
      ) {
        const maybeResult = value as { ok: boolean; value?: unknown; error?: unknown };
        if (
          (maybeResult.ok === true && "value" in maybeResult) ||
          (maybeResult.ok === false && "error" in maybeResult)
        ) {
          console.warn(
            `awaitly: Workflow executor returned a Result-like object. ` +
              `Return raw values, not ok() or err().\n\n` +
              `  Incorrect: return ok({ data });\n` +
              `  Correct:   return { data };\n\n` +
              `See: https://jagreehal.github.io/awaitly/guides/troubleshooting/#returning-ok-from-workflow-executor-double-wrapping`
          );
        }
      }

      return ok(value);
    } catch (error) {
      // If a catchUnexpected mapper threw, propagate without re-processing
      if (isMapperException(error)) {
        throw error.thrown;
      }

      if (isEarlyExitE(error)) {
        return exitTo(error, errAny(error.error, { cause: causeOf(error.meta) }));
      }

      // A stream the workflow was reading failed. `reader.read()` models that as
      // a Result; iterating it (via for-await, a transformer, or collect) turns
      // it back into a throw, and wrapping that in UnexpectedError would file
      // infrastructure failing under "bug in your code". Surface it as a typed
      // error instead — same treatment STEP_TIMEOUT gets, matched at the
      // boundary with `result.error.type ?? result.error`.
      if (isStreamError(error)) {
        onError?.(error as E, "stream", context);
        return errAny(error as E, { cause: error });
      }

      const mapped = effectiveCatchUnexpected(error);
      onError?.(mapped as E, "unexpected", context);
      return rememberThrow(errAny(mapped, { cause: error }), error);
    }
  };

  // createWorkflow opens the run span itself and passes _traceRunSpan: false,
  // because its saga compensations run *after* run() returns. A span opened
  // here would already have ended by then, orphaning every compensate span.
  return withRunSpan(
    {
      enabled: traceEnabled && _traceRunSpan,
      workflowId,
      // Span-only: events keep the name the caller gave, or none.
      workflowName: workflowName ?? inferRunName(fn),
      attributes,
      signal: _workflowSignal,
    },
    execute
  );
}

/**
 * Non-overloaded re-typing of `run()`. Same function at runtime — just
 * exposed with one signature so other awaitly modules (e.g. `awaitly/flow`)
 * can call the engine without dancing through TS overload resolution.
 *
 * End-users should call `run()` instead; the overloads give better inference
 * at call sites.
 *
 * @internal
 */
export const runInternal: <T, E, U = UnexpectedError, C = void>(
  fn: (context: { step: RunStep<E> }) => Promise<T> | T,
  options?: {
    catchUnexpected?: (cause: unknown) => U;
    onEvent?: (event: WorkflowEvent<E | U, C>, ctx: C) => void;
    onError?: (error: E | U, stepName?: string, ctx?: C) => void;
    workflowId?: string;
    workflowName?: string;
    telemetry?: boolean;
    context?: C;
  }
) => Promise<Result<T, E | U>> = runFn as never;

/**
 * Convenience for run() with catchUnexpected: closed union Result<T, E>.
 * You must provide catchUnexpected to map uncaught exceptions to E.
 */
const runStrict = <T, E, C = void>(
  fn: (context: { step: RunStep<E> }) => Promise<T> | T,
  options: {
    onError?: (error: E, stepName?: string, ctx?: C) => void;
    /**
     * Listener for workflow events (start, success, error, step events).
     *
     * Note: Context is available both on `event.context` and as the separate `ctx` parameter.
     * The `ctx` parameter is provided for convenience and backward compatibility.
     */
    onEvent?: (event: WorkflowEvent<E | UnexpectedError, C>, ctx: C) => void;
    catchUnexpected: (cause: unknown) => E & ErrorValue;
    workflowId?: string;
    context?: C;
    /** @internal External signal for workflow-level cancellation. */
    _workflowSignal?: AbortSignal;
  }
): AsyncResult<T, E> => {
  return runFn<T, E, C>(fn, options as RunOptionsWithCatch<E, C>);
};

/**
 * The public run(): the engine with `.strict` attached.
 *
 * Assembled with a PURE-annotated Object.assign instead of a top-level
 * `run.strict = ...` mutation — a top-level property assignment is a side
 * effect that pins run (and the whole step engine) into every consumer
 * bundle even when only Result primitives are imported.
 */
export const run = /* @__PURE__ */ Object.assign(runFn, { strict: runStrict });

// =============================================================================
// Unwrap Utilities
// =============================================================================

/**
 * Error thrown when `unwrap()` is called on an error Result.
 *
 * This error is thrown to prevent silent failures when using `unwrap()`.
 * Prefer using `unwrapOr`, `unwrapOrElse`, or pattern matching with `match` or `isOk`/`isErr`.
 */
export class UnwrapError<E = unknown, C = unknown> extends Error {
  constructor(
    public readonly error: E,
    public readonly cause?: C
  ) {
    super(`Unwrap called on an error result: ${String(error)}`);
    this.name = "UnwrapError";
  }
}

/**
 * Unwraps a Result, throwing an error if it's a failure.
 *
 * @remarks When to use: Only at boundaries or tests where a failure should be fatal.
 *
 * ## When to Use
 *
 * Use `unwrap()` when:
 * - You're certain the Result is successful (e.g., after checking with `isOk`)
 * - You're in a context where errors should crash (e.g., tests, initialization)
 * - You need the value immediately and can't handle errors gracefully
 *
 * ## Why Avoid This
 *
 * **Prefer alternatives** in production code:
 * - `unwrapOr(defaultValue)` - Provide a fallback value
 * - `unwrapOrElse(fn)` - Compute fallback from error
 * - `match()` - Handle both cases explicitly
 * - `isOk()` / `isErr()` - Type-safe pattern matching
 *
 * Throwing errors makes error handling harder and can crash your application.
 *
 * @param r - The Result to unwrap
 * @returns The success value if the Result is successful
 * @throws {UnwrapError} If the Result is an error (includes the error and cause)
 *
 * @example
 * ```typescript
 * // Safe usage after checking
 * const result = someOperation();
 * if (isOk(result)) {
 *   const value = unwrap(result); // Safe - we know it's ok
 * }
 *
 * // Unsafe usage (not recommended)
 * const value = unwrap(someOperation()); // May throw!
 * ```
 */
export const unwrap = <T, E>(r: Result<T, E>): T => {
  if (r.ok) return r.value;
  throw new UnwrapError<E, unknown>(r.error, r.cause);
};

/**
 * Unwraps a Result, returning a default value if it's a failure.
 *
 * @remarks When to use: Provide a safe fallback without branching.
 *
 * ## When to Use
 *
 * Use `unwrapOr()` when:
 * - You have a sensible default value for errors
 * - You want to continue execution even on failure
 * - The default value is cheap to compute (use `unwrapOrElse` if expensive)
 *
 * ## Why Use This
 *
 * - **Safe**: Never throws, always returns a value
 * - **Simple**: One-liner for common error handling
 * - **Type-safe**: TypeScript knows you'll always get a `T`
 *
 * @param r - The Result to unwrap
 * @param defaultValue - The value to return if the Result is an error
 * @returns The success value if successful, otherwise the default value
 *
 * @example
 * ```typescript
 * // Provide default for missing data
 * const user = unwrapOr(fetchUser(id), { id: 'anonymous', name: 'Guest' });
 *
 * // Provide default for numeric operations
 * const count = unwrapOr(parseCount(input), 0);
 *
 * // Provide default for optional features
 * const config = unwrapOr(loadConfig(), getDefaultConfig());
 * ```
 */
export const unwrapOr = <T, E>(r: Result<T, E>, defaultValue: T): T =>
  r.ok ? r.value : defaultValue;

/**
 * Unwraps a Result, computing a default value from the error if it's a failure.
 *
 * @remarks When to use: Compute a fallback from the error (logging, metrics, or derived defaults).
 *
 * ## When to Use
 *
 * Use `unwrapOrElse()` when:
 * - The default value is expensive to compute (lazy evaluation)
 * - You need to log or handle the error before providing a default
 * - The default depends on the error type or cause
 * - You want to transform the error into a success value
 *
 * ## Why Use This Instead of `unwrapOr`
 *
 * - **Lazy**: Default is only computed if needed (better performance)
 * - **Error-aware**: You can inspect the error before providing default
 * - **Flexible**: Default can depend on error type or cause
 *
 * @param r - The Result to unwrap
 * @param fn - Function that receives the error and optional cause, returns the default value
 * @returns The success value if successful, otherwise the result of calling `fn(error, cause)`
 *
 * @example
 * ```typescript
 * // Compute default based on error type
 * const port = unwrapOrElse(parsePort(env.PORT), (error) => {
 *   if (error.type === 'INVALID_FORMAT') return 3000;
 *   if (error.type === 'OUT_OF_RANGE') return 8080;
 *   return 4000; // default
 * });
 *
 * // Log error before providing default
 * const data = unwrapOrElse(fetchData(), (error, cause) => {
 *   console.error('Failed to fetch:', error, cause);
 *   return getCachedData();
 * });
 *
 * // Transform error into success value
 * const result = unwrapOrElse(operation(), (error) => {
 *   return { success: false, reason: error.type };
 * });
 * ```
 */
export const unwrapOrElse = <T, E>(  r: Result<T, E>,
  fn: (error: E, cause?: unknown) => T
): T => (r.ok ? r.value : fn(r.error, r.cause));

/**
 * Alias for `unwrap`. Returns the success value or throws.
 *
 * The Result is already computed; use when you want the value or throw (e.g. at boundaries or in tests).
 *
 * @param r - The Result to unwrap
 * @returns The success value if the Result is successful
 * @throws {UnwrapError} If the Result is an error (includes the error and cause)
 */
export const runOrThrow = <T, E>(r: Result<T, E>): T => unwrap(r);

/**
 * Awaits a Promise of a Result, then returns the success value or rejects.
 *
 * The returned promise **resolves with T** on success and **rejects with UnwrapError** on failure.
 * UnwrapError extends Error and carries the original `error` and `cause` from the Err.
 *
 * @param ar - A Promise or thenable that resolves to a Result
 * @returns A Promise that resolves with the success value or rejects with UnwrapError
 */
export const runOrThrowAsync = <T, E>(  ar: PromiseLike<Result<T, E>>
): Promise<T> => Promise.resolve(ar).then(unwrap);

/**
 * Convenience alias for `unwrapOr(r, null)`. Returns the success value or null.
 *
 * @param r - The Result to unwrap
 * @returns The success value if successful, otherwise null
 */
export const runOrNull = <T, E>(r: Result<T, E>): T | null =>
  r.ok ? r.value : null;

/**
 * Convenience alias for `unwrapOr(r, undefined)`. Returns the success value or undefined.
 *
 * @param r - The Result to unwrap
 * @returns The success value if successful, otherwise undefined
 */
export const runOrUndefined = <T, E>(r: Result<T, E>): T | undefined =>
  r.ok ? r.value : undefined;

// =============================================================================
// Wrapping Functions
// =============================================================================

/**
 * Wraps a synchronous throwing function in a Result.
 *
 * @remarks When to use: Wrap sync code that might throw so exceptions become Err values.
 *
 * ## When to Use
 *
 * Use `from()` when:
 * - You have a synchronous function that throws exceptions
 * - You want to convert exceptions to typed errors
 * - You're integrating with libraries that throw (e.g., JSON.parse, fs.readFileSync)
 * - You need to handle errors without try/catch blocks
 *
 * ## Why Use This
 *
 * - **Type-safe errors**: Convert thrown exceptions to typed Result errors
 * - **No try/catch**: Cleaner code without nested try/catch blocks
 * - **Composable**: Results can be chained with `andThen`, `map`, etc.
 * - **Explicit errors**: Forces you to handle errors explicitly
 *
 * @param fn - The synchronous function to execute (may throw)
 * @returns A Result with the function's return value or the thrown error
 *
 * @example
 * ```typescript
 * // Wrap JSON.parse
 * const parsed = from(() => JSON.parse('{"key": "value"}'));
 * // parsed: { ok: true, value: { key: "value" } }
 *
 * const error = from(() => JSON.parse('invalid'));
 * // error: { ok: false, error: SyntaxError }
 * ```
 */
export function from<T>(fn: () => T): Ok<T> | Err<unknown, unknown>;
/**
 * Wraps a synchronous throwing function in a Result with custom error mapping.
 *
 * Use this overload when you want to map thrown exceptions to your typed error union.
 *
 * @param fn - The synchronous function to execute (may throw)
 * @param onError - Function to map the thrown exception to a typed error
 * @returns A Result with the function's return value or the mapped error
 *
 * @example
 * ```typescript
 * // Map exceptions to typed errors
 * const parsed = from(
 *   () => JSON.parse(input),
 *   (cause) => ({ type: 'PARSE_ERROR', cause })
 * );
 * // parsed.error: { type: 'PARSE_ERROR', cause: SyntaxError }
 *
 * // Map to simple error codes
 * const value = from(
 *   () => riskyOperation(),
 *   () => ({ type: 'OPERATION_FAILED' })
 * );
 * ```
 */
export function from<T, const E extends ErrorValue>(fn: () => T, onError: (cause: unknown) => E): Ok<T> | Err<E, unknown>;
export function from<T, const E extends ErrorValue>(fn: () => T, onError?: (cause: unknown) => E) {
  try {
    return ok(fn());
  } catch (cause) {
    return onError ? errAny(onError(cause), { cause }) : errAny(cause);
  }
}

/**
 * Wraps a Promise in a Result, converting rejections to errors.
 *
 * @remarks When to use: Wrap a Promise and keep the raw rejection as Err; use tryAsync to map errors.
 *
 * ## When to Use
 *
 * Use `fromPromise()` when:
 * - You have an existing Promise that might reject
 * - You want to convert Promise rejections to typed errors
 * - You're working with libraries that return Promises (fetch, database clients)
 * - You need to handle rejections without .catch() chains
 *
 * ## Why Use This
 *
 * - **Type-safe errors**: Convert Promise rejections to typed Result errors
 * - **Composable**: Results can be chained with `andThen`, `map`, etc.
 * - **Explicit handling**: Forces you to handle errors explicitly
 * - **No .catch() chains**: Cleaner than Promise.catch() patterns
 *
 * @param promise - The Promise to await (may reject)
 * @returns A Promise resolving to a Result with the resolved value or rejection reason
 *
 * @example
 * ```typescript
 * // Wrap fetch
 * const result = await fromPromise(
 *   fetch('/api').then(r => r.json())
 * );
 * // result.ok: true if fetch succeeded, false if rejected
 * ```
 */
export function fromPromise<T>(promise: Promise<T>): Promise<Ok<T> | Err<unknown, unknown>>;
/**
 * Wraps a Promise in a Result with custom error mapping.
 *
 * Use this overload when you want to map Promise rejections to your typed error union.
 *
 * @param promise - The Promise to await (may reject)
 * @param onError - Function to map the rejection reason to a typed error
 * @returns A Promise resolving to a Result with the resolved value or mapped error
 *
 * @example
 * ```typescript
 * // Map fetch errors to typed errors
 * const result = await fromPromise(
 *   fetch('/api').then(r => {
 *     if (!r.ok) throw new Error(`HTTP ${r.status}`);
 *     return r.json();
 *   }),
 *   () => ({ type: 'FETCH_FAILED' })
 * );
 * // result.error: { type: 'FETCH_FAILED' } if fetch failed
 *
 * // Map with error details
 * const data = await fromPromise(
 *   db.query(sql),
 *   (cause) => ({ type: 'DB_ERROR', message: String(cause) })
 * );
 * ```
 */
export function fromPromise<T, const E extends ErrorValue>(
  promise: Promise<T>,
  onError: (cause: unknown) => E
): Promise<Ok<T> | Err<E, unknown>>;
export async function fromPromise<T, E>(
  promise: Promise<T>,
  onError?: (cause: unknown) => E
): Promise<Ok<T> | Err<E, unknown> | Err<unknown, unknown>> {
  try {
    return ok(await promise);
  } catch (cause) {
    return onError ? errAny(onError(cause), { cause }) : errAny(cause);
  }
}

/**
 * Wraps an async function in a Result, catching both thrown exceptions and Promise rejections.
 *
 * @remarks When to use: Wrap async work and map thrown/rejected values into your typed error union.
 *
 * ## When to Use
 *
 * Use `tryAsync()` when:
 * - You have an async function that might throw or reject
 * - You want to convert both exceptions and rejections to typed errors
 * - You're creating new async functions (use `fromPromise` for existing Promises)
 * - You need to handle errors without try/catch or .catch()
 *
 * ## Why Use This Instead of `fromPromise`
 *
 * - **Function form**: Takes a function, not a Promise (lazy evaluation)
 * - **Catches both**: Handles both thrown exceptions and Promise rejections
 * - **Cleaner syntax**: No need to wrap in Promise manually
 *
 * @param fn - The async function to execute (may throw or reject)
 * @returns A Promise resolving to a Result with the function's return value or error
 *
 * @example
 * ```typescript
 * // Wrap async function
 * const result = await tryAsync(async () => {
 *   const data = await fetchData();
 *   return processData(data);
 * });
 * ```
 */
export function tryAsync<T>(fn: () => Promise<T>): AsyncResult<T, unknown>;
/**
 * Wraps an async function in a Result with custom error mapping.
 *
 * Use this overload when you want to map errors to your typed error union.
 *
 * @param fn - The async function to execute (may throw or reject)
 * @param onError - Function to map the error (exception or rejection) to a typed error
 * @returns A Promise resolving to a Result with the function's return value or mapped error
 *
 * @example
 * ```typescript
 * // Map errors to typed errors
 * const result = await tryAsync(
 *   async () => await fetchData(),
 *   () => ({ type: 'FETCH_ERROR' })
 * );
 *
 * // Map with error details
 * const data = await tryAsync(
 *   async () => await processFile(path),
 *   (cause) => ({ type: 'PROCESSING_ERROR', cause })
 * );
 * ```
 */
export function tryAsync<T, const E extends ErrorValue>(
  fn: () => Promise<T>,
  onError: (cause: unknown) => E
): AsyncResult<T, E>;
export async function tryAsync<T, E>(
  fn: () => Promise<T>,
  onError?: (cause: unknown) => E
): AsyncResult<T, E | unknown> {
  try {
    return ok(await fn());
  } catch (cause) {
    return onError ? errAny(onError(cause), { cause }) : errAny(cause);
  }
}

/**
 * Converts a nullable value to a Result.
 *
 * @remarks When to use: Turn null/undefined into a typed error before continuing.
 *
 * ## When to Use
 *
 * Use `fromNullable()` when:
 * - You have a value that might be `null` or `undefined`
 * - You want to treat null/undefined as an error case
 * - You're working with APIs that return nullable values (DOM APIs, optional properties)
 * - You want to avoid null checks scattered throughout your code
 *
 * ## Why Use This
 *
 * - **Type-safe**: Converts nullable types to non-nullable Results
 * - **Explicit errors**: Forces you to handle null/undefined cases
 * - **Composable**: Results can be chained with `andThen`, `map`, etc.
 * - **No null checks**: Eliminates need for `if (value == null)` checks
 *
 * @param value - The value that may be null or undefined
 * @param onNull - Function that returns an error when value is null/undefined
 * @returns A Result with the value if not null/undefined, otherwise the error from `onNull`
 *
 * @example
 * ```typescript
 * // Convert DOM element lookup
 * const element = fromNullable(
 *   document.getElementById('app'),
 *   () => ({ type: 'ELEMENT_NOT_FOUND' })
 * );
 *
 * // Convert optional property
 * const userId = fromNullable(
 *   user.id,
 *   () => ({ type: 'USER_ID_MISSING' })
 * );
 *
 * // Convert database query result
 * const record = fromNullable(
 *   await db.find(id),
 *   () => ({ type: 'NOT_FOUND', id })
 * );
 * ```
 */
export function fromNullable<T, const E extends ErrorValue>(
  value: T | null | undefined,
  onNull: () => E
): Result<T, E> {
  return value != null ? ok(value) : err(onNull());
}

// =============================================================================
// Transformers
// =============================================================================

/**
 * Transforms the success value of a Result.
 *
 * @remarks When to use: Transform only the Ok value while leaving Err untouched.
 *
 * ## When to Use
 *
 * Use `map()` when:
 * - You need to transform a success value to another type
 * - You want to apply a pure function to the value
 * - You're building a pipeline of transformations
 * - The transformation cannot fail (use `andThen` if it can fail)
 *
 * ## Why Use This
 *
 * - **Functional style**: Composable, chainable transformations
 * - **Error-preserving**: Errors pass through unchanged
 * - **Type-safe**: TypeScript tracks the transformation
 * - **No unwrapping**: Avoids manual `if (r.ok)` checks
 *
 * @param r - The Result to transform
 * @param fn - Pure function that transforms the success value (must not throw)
 * @returns A new Result with the transformed value, or the original error if `r` was an error
 *
 * @example
 * ```typescript
 * // Transform numeric value
 * const doubled = map(ok(21), n => n * 2);
 * // doubled: { ok: true, value: 42 }
 *
 * // Transform object property
 * const name = map(fetchUser(id), user => user.name);
 *
 * // Chain transformations
 * const formatted = map(
 *   map(parseNumber(input), n => n * 2),
 *   n => `Result: ${n}`
 * );
 * ```
 */
export function map<T, U>(r: Ok<T>, fn: (value: T) => U): Ok<U>;
export function map<T, U, E, C>(r: Err<E, C>, fn: (value: T) => U): Err<E, C>;
export function map<T, U, E>(r: Result<T, E>, fn: (value: T) => U): Result<U, E>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function map(r: any, fn: any): any {
  return r.ok ? ok(fn(r.value)) : r;
}

/**
 * Transforms the error value of a Result.
 *
 * @remarks When to use: Retype or normalize errors while leaving Ok values unchanged.
 *
 * ## When to Use
 *
 * Use `mapError()` when:
 * - You need to normalize or transform error types
 * - You want to convert errors to a different error type
 * - You're building error handling pipelines
 * - You need to format error messages or codes
 *
 * ## Why Use This
 *
 * - **Error normalization**: Convert errors to a common format
 * - **Type transformation**: Change error type while preserving value type
 * - **Composable**: Can be chained with other transformers
 * - **Success-preserving**: Success values pass through unchanged
 *
 * @param r - The Result to transform
 * @param fn - Function that transforms the error value (must not throw)
 * @returns A new Result with the original value, or the transformed error if `r` was an error
 *
 * @example
 * ```typescript
 * // Normalize error codes
 * const normalized = mapError(err({ type: 'not_found' }), e => ({ type: e.type.toUpperCase() }));
 * // normalized: { ok: false, error: { type: 'NOT_FOUND' } }
 *
 * // Convert error types
 * const typed = mapError(
 *   err({ type: 'HTTP', code: '404' }),
 *   e => ({ type: 'HTTP_ERROR', status: parseInt(e.code) })
 * );
 *
 * // Format error messages
 * const formatted = mapError(
 *   err({ type: 'PARSE_ERROR' }),
 *   e => ({ type: 'FORMATTED_ERROR', message: `Failed to parse: ${e.type}` })
 * );
 * ```
 */
export function mapError<T, E, const F extends ErrorValue>(
  r: Result<T, E>,
  fn: (error: E) => F
): Result<T, F> {
  return r.ok ? r : err(fn(r.error), { cause: r.cause });
}

/**
 * Pattern matches on a Result, calling the appropriate handler.
 *
 * @remarks When to use: Handle both Ok and Err in a single expression that returns a value.
 *
 * ## When to Use
 *
 * Use `match()` when:
 * - You need to handle both success and error cases
 * - You want to transform a Result to a different type
 * - You need exhaustive handling (both cases must be handled)
 * - You're building user-facing messages or responses
 *
 * ## Why Use This
 *
 * - **Exhaustive**: Forces you to handle both success and error cases
 * - **Type-safe**: TypeScript ensures both handlers are provided
 * - **Functional**: Pattern matching style, similar to Rust's `match` or Haskell's `case`
 * - **Single expression**: Can be used in expressions, not just statements
 *
 * @param r - The Result to match
 * @param handlers - Object with `ok` and `err` handler functions
 * @param handlers.ok - Function called with the success value
 * @param handlers.err - Function called with the error and optional cause
 * @returns The return value of the appropriate handler (both must return the same type `R`)
 *
 * @example
 * ```typescript
 * // Build user-facing messages
 * const message = match(result, {
 *   ok: (user) => `Hello ${user.name}`,
 *   err: (error) => `Error: ${error.type}`,
 * });
 *
 * // Transform to API response
 * const response = match(operation(), {
 *   ok: (data) => ({ status: 200, body: data }),
 *   err: (error) => ({ status: 400, error: error.type }),
 * });
 *
 * // Handle with cause
 * const response = match(result, {
 *   ok: (value) => ({ status: 'success', data: value }),
 *   err: (error, cause) => ({ status: 'error', error, cause }),
 * });
 * ```
 */
export function match<T, E, R>(handlers: { ok: (value: T) => R; err: (error: E, cause?: unknown) => R }): (r: Result<T, E>) => R;
export function match<T, E, R>(r: Ok<T>, handlers: { ok: (value: T) => R; err: (error: E, cause?: unknown) => R }): R;
export function match<T, E, C, R>(r: Err<E, C>, handlers: { ok: (value: T) => R; err: (error: E, cause?: unknown) => R }): R;
export function match<T, E, R>(r: Result<T, E>, handlers: { ok: (value: T) => R; err: (error: E, cause?: unknown) => R }): R;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function match(r: any, handlers?: any): any {
  if (handlers === undefined) {
    const h = r;
    return (result: Result<unknown, unknown>) => match(result, h);
  }
  return r.ok ? handlers.ok(r.value) : handlers.err(r.error, r.cause);
}

/**
 * Chains Results together (flatMap/monadic bind).
 *
 * @remarks When to use: Chain dependent operations that return Result without nested branching.
 *
 * ## When to Use
 *
 * Use `andThen()` when:
 * - You need to chain operations that can fail
 * - The next operation depends on the previous success value
 * - You're building a pipeline of dependent operations
 * - You want to avoid nested `if (r.ok)` checks
 *
 * ## Why Use This Instead of `map`
 *
 * - **Can fail**: The chained function returns a Result (can fail)
 * - **Short-circuits**: If first Result fails, second operation never runs
 * - **Error accumulation**: Errors from both operations are in the union
 * - **Composable**: Can chain multiple operations together
 *
 * ## Common Pattern
 *
 * This is the fundamental building block for Result pipelines:
 * ```typescript
 * andThen(operation1(), value1 =>
 *   andThen(operation2(value1), value2 =>
 *     ok({ value1, value2 })
 *   )
 * )
 * ```
 *
 * @param r - The first Result
 * @param fn - Function that takes the success value and returns a new Result (may fail)
 * @returns The Result from `fn` if `r` was successful, otherwise the original error
 *
 * @example
 * ```typescript
 * // Chain dependent operations
 * const userPosts = andThen(
 *   fetchUser('1'),
 *   user => fetchPosts(user.id)
 * );
 *
 * // Build complex pipelines
 * const result = andThen(parseInput(input), parsed =>
 *   andThen(validate(parsed), validated =>
 *     process(validated)
 *   )
 * );
 *
 * // Chain with different error types
 * const data = andThen(
 *   fetchUser(id), // Returns Result<User, { type: 'FETCH_ERROR' }>
 *   user => fetchPosts(user.id) // Returns Result<Post[], { type: 'NOT_FOUND' }>
 * );
 * // data.error: { type: 'FETCH_ERROR' } | { type: 'NOT_FOUND' }
 * ```
 */
export function andThen<T, U>(r: Ok<T>, fn: (value: T) => Ok<U>): Ok<U>;
export function andThen<T, F, C2>(r: Ok<T>, fn: (value: T) => Err<F, C2>): Err<F, C2>;
export function andThen<T, U, F>(r: Ok<T>, fn: (value: T) => Result<U, F>): Result<U, F>;
export function andThen<T, U, E, F, C1>(r: Err<E, C1>, fn: (value: T) => Result<U, F>): Err<E, C1>;
export function andThen<T, U, E, F>(r: Result<T, E>, fn: (value: T) => Result<U, F>): Result<U, E | F>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function andThen(r: any, fn: any): any {
  return r.ok ? fn(r.value) : r;
}

/**
 * Executes a side effect on a successful Result without changing it.
 *
 * @remarks When to use: Add side effects (logging, metrics) on Ok without changing the Result.
 *
 * ## When to Use
 *
 * Use `tap()` when:
 * - You need to log, debug, or observe success values
 * - You want to perform side effects in a pipeline
 * - You need to mutate external state based on success
 * - You're debugging and want to inspect values without breaking the chain
 *
 * ## Why Use This
 *
 * - **Non-breaking**: Doesn't change the Result, just performs side effect
 * - **Composable**: Can be inserted anywhere in a pipeline
 * - **Type-preserving**: Returns the same Result type
 * - **Lazy**: Side effect only runs if Result is successful
 *
 * @param r - The Result to tap
 * @param fn - Side effect function called with the success value (return value ignored)
 * @returns The original Result unchanged (for chaining)
 *
 * @example
 * ```typescript
 * // Log success values
 * const logged = tap(result, user => console.log('Got user:', user.name));
 * // logged === result, but console.log was called
 *
 * // Debug in pipeline
 * const debugged = pipe(
 *   fetchUser(id),
 *   r => tap(r, user => console.log('Fetched:', user)),
 *   r => map(r, user => user.name)
 * );
 *
 * // Mutate external state
 * const tracked = tap(result, data => {
 *   analytics.track('operation_success', data);
 * });
 * ```
 */
export function tap<T, E>(  r: Result<T, E>,
  fn: (value: T) => void
): Result<T, E> {
  if (r.ok) fn(r.value);
  return r;
}

/**
 * Executes a side effect on an error Result without changing it.
 *
 * @remarks When to use: Add side effects (logging, metrics) on Err without changing the Result.
 *
 * ## When to Use
 *
 * Use `tapError()` when:
 * - You need to log, debug, or observe error values
 * - You want to perform side effects on errors in a pipeline
 * - You need to report errors to external systems (logging, monitoring)
 * - You're debugging and want to inspect errors without breaking the chain
 *
 * ## Why Use This
 *
 * - **Non-breaking**: Doesn't change the Result, just performs side effect
 * - **Composable**: Can be inserted anywhere in a pipeline
 * - **Type-preserving**: Returns the same Result type
 * - **Lazy**: Side effect only runs if Result is an error
 *
 * @param r - The Result to tap
 * @param fn - Side effect function called with the error and optional cause (return value ignored)
 * @returns The original Result unchanged (for chaining)
 *
 * @example
 * ```typescript
 * // Log errors
 * const logged = tapError(result, (error, cause) => {
 *   console.error('Error:', error, cause);
 * });
 *
 * // Report to error tracking
 * const tracked = tapError(result, (error, cause) => {
 *   errorTracker.report(error, cause);
 * });
 *
 * // Debug in pipeline
 * const debugged = pipe(
 *   operation(),
 *   r => tapError(r, (err, cause) => console.error('Failed:', err)),
 *   r => mapError(r, err => ({ type: 'FORMATTED_ERROR' }))
 * );
 * ```
 */
export function tapError<T, E>(  r: Result<T, E>,
  fn: (error: E, cause?: unknown) => void
): Result<T, E> {
  if (!r.ok) fn(r.error, r.cause);
  return r;
}

/**
 * Transforms the success value of a Result, catching any errors thrown by the transform.
 *
 * @remarks When to use: Transform Ok values with a function that might throw and capture the failure.
 *
 * ## When to Use
 *
 * Use `mapTry()` when:
 * - Your transform function might throw exceptions
 * - You want to convert transform errors to typed errors
 * - You're working with libraries that throw (e.g., JSON.parse, Date parsing)
 * - You need to handle both Result errors and transform exceptions
 *
 * ## Why Use This Instead of `map`
 *
 * - **Exception-safe**: Catches exceptions from the transform function
 * - **Error mapping**: Converts thrown exceptions to typed errors
 * - **Dual error handling**: Handles both Result errors and transform exceptions
 *
 * @param result - The Result to transform
 * @param transform - Function to transform the success value (may throw exceptions)
 * @param onError - Function to map thrown exceptions to a typed error
 * @returns A Result with:
 *   - Transformed value if both Result and transform succeed
 *   - Original error if Result was an error
 *   - Transform error if transform threw an exception
 *
 * @example
 * ```typescript
 * // Safe JSON parsing
 * const parsed = mapTry(
 *   ok('{"key": "value"}'),
 *   JSON.parse,
 *   () => ({ type: 'PARSE_ERROR' })
 * );
 *
 * // Safe date parsing
 * const date = mapTry(
 *   ok('2024-01-01'),
 *   str => new Date(str),
 *   () => ({ type: 'INVALID_DATE' })
 * );
 *
 * // Transform with error details
 * const processed = mapTry(
 *   result,
 *   value => riskyTransform(value),
 *   (cause) => ({ type: 'TRANSFORM_ERROR', cause })
 * );
 * ```
 */
export function mapTry<T, U, E, const F extends ErrorValue>(
  result: Result<T, E>,
  transform: (value: T) => U,
  onError: (cause: unknown) => F
): Result<U, E | F> {
  if (!result.ok) return result;
  try {
    return ok(transform(result.value));
  } catch (error) {
    return err(onError(error), { cause: error });
  }
}

/**
 * Transforms the error value of a Result, catching any errors thrown by the transform.
 *
 * @remarks When to use: Transform errors when the mapping might throw and you want that captured.
 *
 * ## When to Use
 *
 * Use `mapErrorTry()` when:
 * - Your error transform function might throw exceptions
 * - You're doing complex error transformations (e.g., string formatting, object construction)
 * - You want to handle both Result errors and transform exceptions
 * - You need to safely normalize error types
 *
 * ## Why Use This Instead of `mapError`
 *
 * - **Exception-safe**: Catches exceptions from the error transform function
 * - **Error mapping**: Converts thrown exceptions to typed errors
 * - **Dual error handling**: Handles both Result errors and transform exceptions
 *
 * @param result - The Result to transform
 * @param transform - Function to transform the error value (may throw exceptions)
 * @param onError - Function to map thrown exceptions to a typed error
 * @returns A Result with:
 *   - Original value if Result was successful
 *   - Transformed error if both Result was error and transform succeeded
 *   - Transform error if transform threw an exception
 *
 * @example
 * ```typescript
 * // Safe error formatting
 * const formatted = mapErrorTry(
 *   err({ type: 'not_found' }),
 *   e => ({ type: e.type.toUpperCase() }), // Might throw if e.type is not a string
 *   () => ({ type: 'FORMAT_ERROR' })
 * );
 *
 * // Complex error transformation
 * const normalized = mapErrorTry(
 *   result,
 *   error => ({ type: 'NORMALIZED', message: String(error) }),
 *   () => ({ type: 'TRANSFORM_ERROR' })
 * );
 * ```
 */
export function mapErrorTry<T, E, const F extends ErrorValue, const G extends ErrorValue>(
  result: Result<T, E>,
  transform: (error: E) => F,
  onError: (cause: unknown) => G
): Result<T, F | G> {
  if (result.ok) return result;
  try {
    return err(transform(result.error), { cause: result.cause });
  } catch (error) {
    return err(onError(error), { cause: error });
  }
}

/**
 * Transforms both the success value and error value of a Result simultaneously.
 *
 * ## When to Use
 *
 * Use `bimap()` when:
 * - You need to transform both success and error in one operation
 * - You're normalizing Results to a common format
 * - You want symmetric transformation of both cases
 * - You're building adapters between different Result types
 *
 * ## Why Use This Instead of `map` + `mapError`
 *
 * - **Single operation**: Transforms both cases in one call
 * - **Clearer intent**: Shows you're handling both cases symmetrically
 * - **Less code**: Avoids chaining map and mapError
 *
 * @param r - The Result to transform
 * @param onOk - Function that transforms the success value
 * @param onErr - Function that transforms the error value
 * @returns A new Result with transformed value or transformed error
 *
 * @example
 * ```typescript
 * // Normalize to API response format
 * const response = bimap(
 *   fetchUser(id),
 *   user => ({ status: 'success', data: user }),
 *   error => ({ status: 'error', code: error })
 * );
 *
 * // Transform types
 * const stringified = bimap(
 *   parseNumber(input),
 *   n => `Value: ${n}`,
 *   e => `Error: ${e.type}`
 * );
 *
 * // Adapt between error types
 * const adapted = bimap(
 *   externalResult,
 *   value => internalValue(value),
 *   error => internalError(error)
 * );
 * ```
 */
export function bimap<T, U, E, const F extends ErrorValue>(
  r: Result<T, E>,
  onOk: (value: T) => U,
  onErr: (error: E) => F
): Result<U, F> {
  return r.ok ? ok(onOk(r.value)) : errAny(onErr(r.error), { cause: r.cause });
}

/**
 * Recovers from an error by returning a new Result.
 * Similar to neverthrow's `.orElse()`.
 *
 * @remarks When to use: Recover from Err by returning a fallback Result or retyping the error.
 *
 * ## When to Use
 *
 * Use `orElse()` when:
 * - You want to recover from errors with fallback operations
 * - The recovery might also fail (returns a Result)
 * - You need to chain fallback strategies
 * - You're implementing retry or fallback patterns
 *
 * ## Why Use This
 *
 * - **Fallback chains**: Try alternative operations on failure
 * - **Error recovery**: Convert errors to success with fallback values
 * - **Composable**: Can chain multiple orElse calls for cascading fallbacks
 * - **Type-safe**: TypeScript tracks the error union through recovery
 *
 * @param r - The Result to potentially recover from
 * @param fn - Function that takes the error and returns a new Result (may succeed or fail)
 * @returns The original Result if successful, or the result of the recovery function
 *
 * @example
 * ```typescript
 * // Fallback to default user
 * const user = orElse(
 *   fetchUser(id),
 *   error => error.type === 'NOT_FOUND' ? ok(defaultUser) : err(error)
 * );
 *
 * // Try cache, then database, then fail
 * const data = orElse(
 *   orElse(
 *     fetchFromCache(key),
 *     () => fetchFromDatabase(key)
 *   ),
 *   () => err({ type: 'DATA_UNAVAILABLE' })
 * );
 *
 * // Convert specific errors to success
 * const result = orElse(
 *   riskyOperation(),
 *   error => error.code === 'RETRY' ? ok(defaultValue) : err(error)
 * );
 * ```
 */
export function orElse<T, E, E2>(
  r: Result<T, E>,
  fn: (error: E, cause?: unknown) => Result<T, E2>
): Result<T, E2> {
  return r.ok ? r : fn(r.error, r.cause);
}

/**
 * Async version of orElse for recovering from errors with async operations.
 *
 * @param r - The Result or AsyncResult to potentially recover from
 * @param fn - Async function that takes the error and returns a new Result
 * @returns Promise of the original Result if successful, or the result of the recovery function
 *
 * @example
 * ```typescript
 * // Try primary API, fall back to secondary
 * const data = await orElseAsync(
 *   await fetchFromPrimaryApi(),
 *   async (error) => {
 *     if (error.type === 'UNAVAILABLE') {
 *       return await fetchFromSecondaryApi();
 *     }
 *     return err(error);
 *   }
 * );
 * ```
 */
export async function orElseAsync<T, E, E2>(
  r: Result<T, E> | Promise<Result<T, E>>,
  fn: (error: E, cause?: unknown) => Result<T, E2> | Promise<Result<T, E2>>
): Promise<Result<T, E2>> {
  const resolved = await r;
  return resolved.ok ? resolved : fn(resolved.error, resolved.cause);
}

/**
 * Recovers from an error by returning a plain value (not a Result).
 * Useful when you want to provide a default value on error.
 *
 * ## When to Use
 *
 * Use `recover()` when:
 * - You want to provide a fallback value on error
 * - Recovery cannot fail (unlike orElse which returns a Result)
 * - You're implementing default value patterns
 * - You want to guarantee a successful Result
 *
 * ## Why Use This Instead of `orElse`
 *
 * - **Simpler**: Recovery function returns plain value, not Result
 * - **Guaranteed success**: Always returns ok() after recovery
 * - **Clearer intent**: Shows recovery cannot fail
 *
 * @param r - The Result to potentially recover from
 * @param fn - Function that takes the error and returns a recovery value
 * @returns The original Result if successful, or ok(recoveryValue) if error
 *
 * @example
 * ```typescript
 * // Provide default user on NOT_FOUND
 * const user = recover(
 *   fetchUser(id),
 *   error => error.type === 'NOT_FOUND' ? defaultUser : guestUser
 * );
 *
 * // Convert all errors to default
 * const config = recover(
 *   loadConfig(),
 *   () => defaultConfig
 * );
 *
 * // Recover with error-based defaults
 * const value = recover(
 *   parseNumber(input),
 *   error => error.type === 'EMPTY' ? 0 : -1
 * );
 * ```
 */
export function recover<T, E>(  r: Result<T, E>,
  fn: (error: E, cause?: unknown) => T
): Ok<T> {
  return r.ok ? ok(r.value) : ok(fn(r.error, r.cause));
}

/**
 * Async version of recover for recovering with async operations.
 *
 * @param r - The Result or AsyncResult to potentially recover from
 * @param fn - Async function that takes the error and returns a recovery value
 * @returns Promise of ok(value) - either original or recovered
 *
 * @example
 * ```typescript
 * // Recover by fetching default from API
 * const user = await recoverAsync(
 *   await fetchUser(id),
 *   async (error) => await fetchDefaultUser()
 * );
 * ```
 */
export async function recoverAsync<T, E>(  r: Result<T, E> | Promise<Result<T, E>>,
  fn: (error: E, cause?: unknown) => T | Promise<T>
): Promise<Ok<T>> {
  const resolved = await r;
  if (resolved.ok) return ok(resolved.value);
  return ok(await fn(resolved.error, resolved.cause));
}

// =============================================================================
// Result Hydration (Serialization)
// =============================================================================

/**
 * Validates and type-narrows a value to a Result.
 *
 * Since this library uses plain objects for Results, serialization is trivial -
 * the serialized form IS the Result. This function validates the structure and
 * provides type-safe narrowing.
 *
 * ## When to Use
 *
 * Use `hydrate()` when:
 * - Receiving Results over RPC/network
 * - Deserializing Results from storage
 * - Validating untrusted data as Results
 *
 * @param value - The unknown value to validate as a Result
 * @returns The value as a typed Result, or null if invalid
 *
 * @example
 * ```typescript
 * // Deserialize from JSON
 * const parsed = JSON.parse(jsonString);
 * const result = hydrate<User, ApiError>(parsed);
 * if (result) {
 *   // result is Result<User, ApiError>
 * }
 *
 * // Validate RPC response
 * const rpcResponse = await fetchFromService();
 * const result = hydrate<Data, ServiceError>(rpcResponse);
 * ```
 */
export function hydrate<T, E = unknown>(value: unknown): Result<T, E> | null {
  if (
    value !== null &&
    typeof value === "object" &&
    "ok" in value &&
    typeof value.ok === "boolean"
  ) {
    if (value.ok === true && "value" in value) {
      return value as Result<T, E>;
    }
    if (value.ok === false && "error" in value) {
      return value as Result<T, E>;
    }
  }
  return null;
}

/**
 * Type guard to check if a value is a valid serialized Result.
 *
 * @param value - The value to check
 * @returns True if the value is a valid Result structure
 *
 * @example
 * ```typescript
 * if (isSerializedResult(data)) {
 *   // data is Result<unknown, unknown>
 *   if (data.ok) {
 *     console.log(data.value);
 *   }
 * }
 * ```
 */
export function isSerializedResult(
  value: unknown
): value is Result<unknown, unknown> {
  return hydrate(value) !== null;
}

// =============================================================================
// Batch Operations
// =============================================================================

type AllValues<T extends readonly Result<unknown, unknown>[]> = {
  [K in keyof T]: T[K] extends Ok<infer V>
    ? V
    : T[K] extends Err<unknown, unknown>
      ? never
      : T[K] extends Result<infer V, unknown>
        ? V
        : never;
};
type AllErrors<T extends readonly Result<unknown, unknown>[]> = {
  [K in keyof T]: T[K] extends Ok<unknown>
    ? never
    : T[K] extends Err<infer E, unknown>
      ? E
      : T[K] extends Result<unknown, infer E>
        ? E
        : never;
}[number];
// Conditional type: returns Ok<...> when there are no errors, Result<...> otherwise
type AllResult<T extends readonly Result<unknown, unknown>[]> =
  [AllErrors<T>] extends [never]
    ? Ok<AllValues<T>>
    : Result<AllValues<T>, AllErrors<T>>;

/**
 * Combines multiple Results into one, requiring all to succeed.
 *
 * ## When to Use
 *
 * Use `all()` when:
 * - You have multiple independent operations that all must succeed
 * - You want to short-circuit on the first error (fail-fast)
 * - You need all values together (e.g., combining API responses)
 * - Performance matters (stops on first error, doesn't wait for all)
 *
 * ## Why Use This
 *
 * - **Fail-fast**: Stops immediately on first error (better performance)
 * - **Type-safe**: TypeScript infers the array type from input
 * - **Short-circuit**: Doesn't evaluate remaining Results after error
 * - **Composable**: Can be chained with other operations
 *
 * ## Important
 *
 * - **Short-circuits**: Returns first error immediately, doesn't wait for all Results
 * - **All must succeed**: If any Result fails, the entire operation fails
 * - **Use `allSettled`**: If you need to collect all errors (e.g., form validation)
 *
 * @param results - Array of Results to combine (all must succeed)
 * @returns A Result with an array of all success values, or the first error encountered
 *
 * @example
 * ```typescript
 * // Combine multiple successful Results
 * const combined = all([ok(1), ok(2), ok(3)]);
 * // combined: { ok: true, value: [1, 2, 3] }
 *
 * // Short-circuits on first error
 * const error = all([ok(1), err({ type: 'ERROR' }), ok(3)]);
 * // error: { ok: false, error: { type: 'ERROR' } }
 * // Note: ok(3) is never evaluated
 *
 * // Combine API responses
 * const data = all([
 *   fetchUser(id),
 *   fetchPosts(id),
 *   fetchComments(id)
 * ]);
 * // data.value: [user, posts, comments] if all succeed
 * ```
 */
export function all<const T extends readonly Result<unknown, unknown>[]>(
  results: T
): AllResult<T> {
  const values: unknown[] = [];
  for (const result of results) {
    if (!result.ok) {
      return result as unknown as AllResult<T>;
    }
    values.push(result.value);
  }
  return ok(values) as AllResult<T>;
}

/**
 * Combines multiple Results or Promises of Results into one (async version of `all`).
 *
 * ## When to Use
 *
 * Use `allAsync()` when:
 * - You have multiple async operations that all must succeed
 * - You want to run operations in parallel (better performance)
 * - You want to short-circuit on the first error (fail-fast)
 * - You need all values together from parallel operations
 *
 * ## Why Use This Instead of `all`
 *
 * - **Parallel execution**: All Promises start immediately (faster)
 * - **Async support**: Works with Promises and AsyncResults
 * - **Promise rejection handling**: Converts Promise rejections to `PromiseRejectedError`
 *
 * ## Important
 *
 * - **Short-circuits**: Returns first error immediately, cancels remaining operations
 * - **Parallel**: All operations start simultaneously (unlike sequential `andThen`)
 * - **Use `allSettledAsync`**: If you need to collect all errors
 *
 * @param results - Array of Results or Promises of Results to combine (all must succeed)
 * @returns A Promise resolving to a Result with an array of all success values, or the first error
 *
 * @example
 * ```typescript
 * // Parallel API calls
 * const combined = await allAsync([
 *   fetchUser('1'),
 *   fetchPosts('1'),
 *   fetchComments('1')
 * ]);
 * // All three calls start simultaneously
 * // combined: { ok: true, value: [user, posts, comments] } if all succeed
 *
 * // Mix Results and Promises
 * const data = await allAsync([
 *   ok(cachedUser), // Already resolved
 *   fetchPosts(userId), // Promise
 * ]);
 * ```
 */
export async function allAsync<
  const T extends readonly (Result<unknown, unknown> | Promise<Result<unknown, unknown>>)[]
>(
  results: T
): Promise<
  Result<
    { [K in keyof T]: T[K] extends Result<infer V, unknown> | Promise<Result<infer V, unknown>> ? V : never },
    { [K in keyof T]: T[K] extends Result<unknown, infer E> | Promise<Result<unknown, infer E>> ? E : never }[number]
  >
> {
  type Values = { [K in keyof T]: T[K] extends Result<infer V, unknown> | Promise<Result<infer V, unknown>> ? V : never };
  type Errors = { [K in keyof T]: T[K] extends Result<unknown, infer E> | Promise<Result<unknown, infer E>> ? E : never }[number];

  if (results.length === 0) {
    return ok([]) as Result<Values, Errors>;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let pendingCount = results.length;
    const values: unknown[] = new Array(results.length);

    for (let i = 0; i < results.length; i++) {
      const index = i;
      Promise.resolve(results[index])
        .then((result) => {
          if (settled) return;

          if (!result.ok) {
            settled = true;
            resolve(result as Result<Values, Errors>);
            return;
          }

          values[index] = result.value;
          pendingCount--;

          if (pendingCount === 0) {
            resolve(ok(values) as Result<Values, Errors>);
          }
        },
        // A rejection is a thrown exception rather than a modelled failure, so it
        // propagates to whatever handles unexpected errors — `catchUnexpected`
        // inside a workflow — instead of becoming an error every caller declares.
        (reason) => {
          if (settled) return;
          settled = true;
          reject(reason);
        });
    }
  });
}

export type SettledError<E, C = unknown> = { error: E; cause?: C };

// Conditional type: returns Ok<...> when there are no errors, Result<...> otherwise
type AllSettledResult<T extends readonly Result<unknown, unknown>[]> =
  [AllErrors<T>] extends [never]
    ? Ok<AllValues<T>>
    : Result<AllValues<T>, SettledError<AllErrors<T>>[]>;

/**
 * Combines multiple Results, collecting all errors instead of short-circuiting.
 *
 * ## When to Use
 *
 * Use `allSettled()` when:
 * - You need to see ALL errors, not just the first one
 * - You're doing form validation (show all field errors)
 * - You want to collect partial results (some succeed, some fail)
 * - You need to process all Results regardless of failures
 *
 * ## Why Use This Instead of `all`
 *
 * - **Collects all errors**: Returns array of all errors, not just first
 * - **No short-circuit**: Evaluates all Results even if some fail
 * - **Partial success**: Can see which operations succeeded and which failed
 * - **Better UX**: Show users all validation errors at once
 *
 * ## Important
 *
 * - **No short-circuit**: All Results are evaluated (slower if many fail early)
 * - **Error array**: Returns array of `{ error, cause }` objects, not single error
 * - **Use `all`**: If you want fail-fast behavior (better performance)
 *
 * @param results - Array of Results to combine (all are evaluated)
 * @returns A Result with:
 *   - Array of all success values if all succeed
 *   - Array of `{ error, cause }` objects if any fail
 *
 * @example
 * ```typescript
 * // Form validation - show all errors
 * const validated = allSettled([
 *   validateEmail(email),
 *   validatePassword(password),
 *   validateAge(age),
 * ]);
 * // If email and password fail:
 * // { ok: false, error: [
 * //   { error: { type: 'INVALID_EMAIL' } },
 * //   { error: { type: 'WEAK_PASSWORD' } }
 * // ]}
 *
 * // Collect partial results
 * const results = allSettled([
 *   fetchUser('1'), // succeeds
 *   fetchUser('2'), // fails
 *   fetchUser('3'), // succeeds
 * ]);
 * // Can see which succeeded and which failed
 * ```
 */
export function allSettled<const T extends readonly Result<unknown, unknown>[]>(
  results: T
): AllSettledResult<T> {
  const values: unknown[] = [];
  const errors: SettledError<unknown>[] = [];

  for (const result of results) {
    if (result.ok) {
      values.push(result.value);
    } else {
      errors.push({ error: result.error, cause: result.cause });
    }
  }

  if (errors.length > 0) {
    return errAny(errors) as unknown as AllSettledResult<T>;
  }

  return ok(values) as unknown as AllSettledResult<T>;
}

/**
 * Splits an array of Results into separate arrays of success values and errors.
 *
 * ## When to Use
 *
 * Use `partition()` when:
 * - You have an array of Results and need to separate successes from failures
 * - You want to process successes and errors separately
 * - You're collecting results from multiple operations (some may fail)
 * - You need to handle partial success scenarios
 *
 * ## Why Use This
 *
 * - **Simple separation**: One call splits successes and errors
 * - **Type-safe**: TypeScript knows `values` is `T[]` and `errors` is `E[]`
 * - **No unwrapping**: Doesn't require manual `if (r.ok)` checks
 * - **Preserves order**: Maintains original array order in both arrays
 *
 * ## Common Pattern
 *
 * Often used after `Promise.all()` with Results:
 * ```typescript
 * const results = await Promise.all(ids.map(id => fetchUser(id)));
 * const { values: users, errors } = partition(results);
 * // Process successful users, handle errors separately
 * ```
 *
 * @param results - Array of Results to partition
 * @returns An object with:
 *   - `values`: Array of all success values (type `T[]`)
 *   - `errors`: Array of all error values (type `E[]`)
 *
 * @example
 * ```typescript
 * // Split successes and errors
 * const results = [ok(1), err({ type: 'ERROR_1' }), ok(3), err({ type: 'ERROR_2' })];
 * const { values, errors } = partition(results);
 * // values: [1, 3]
 * // errors: ['ERROR_1', 'ERROR_2']
 *
 * // Process batch operations
 * const userResults = await Promise.all(userIds.map(id => fetchUser(id)));
 * const { values: users, errors: fetchErrors } = partition(userResults);
 *
 * // Process successful users
 * users.forEach(user => processUser(user));
 *
 * // Handle errors
 * fetchErrors.forEach(error => logError(error));
 * ```
 */
export function partition<R extends Result<unknown, unknown>>(
  results: readonly R[]
): { values: ExtractValue<R>[]; errors: ExtractError<R>[] };
export function partition<T, E>(results: readonly Result<T, E>[]): { values: T[]; errors: E[] };
export function partition(results: readonly Result<unknown, unknown>[]): { values: unknown[]; errors: unknown[] } {
  const values: unknown[] = [];
  const errors: unknown[] = [];

  for (const result of results) {
    if (result.ok) {
      values.push(result.value);
    } else {
      errors.push(result.error);
    }
  }

  return { values, errors };
}

type AnyValue<T extends readonly Result<unknown, unknown>[]> =
  T[number] extends Result<infer U, unknown> ? U : never;
type AnyErrors<T extends readonly Result<unknown, unknown>[]> = {
  -readonly [K in keyof T]: T[K] extends Result<unknown, infer E> ? E : never;
}[number];
/**
 * Returns the first successful Result from an array (succeeds fast).
 *
 * ## When to Use
 *
 * Use `any()` when:
 * - You have multiple fallback options and need the first that succeeds
 * - You're trying multiple strategies (e.g., cache → DB → API)
 * - You want fail-fast success (stops on first success)
 * - You have redundant data sources and any one will do
 *
 * ## Why Use This
 *
 * - **Succeeds fast**: Returns immediately on first success (better performance)
 * - **Fallback pattern**: Perfect for trying multiple options
 * - **Short-circuits**: Stops evaluating after first success
 * - **Type-safe**: TypeScript infers the success type
 *
 * ## Important
 *
 * - **First success wins**: Returns first successful Result, ignores rest
 * - **All errors**: If all fail, returns first error (not all errors)
 * - **Empty array**: rejected by the type — at least one Result is required, so
 *   there is no empty-input error for callers to handle
 * - **Use `all`**: If you need ALL to succeed
 *
 * @param results - Non-empty array of Results to check (evaluated in order)
 * @returns The first successful Result, or the first error if all fail
 *
 * @example
 * ```typescript
 * // Try multiple fallback strategies
 * const data = any([
 *   fetchFromCache(id),
 *   fetchFromDB(id),
 *   fetchFromAPI(id)
 * ]);
 * // Returns first that succeeds
 *
 * // Try multiple formats
 * const parsed = any([
 *   parseJSON(input),
 *   parseXML(input),
 *   parseYAML(input)
 * ]);
 *
 * // All errors case
 * const allErrors = any([err({ type: 'A' }), err({ type: 'B' }), err({ type: 'C' })]);
 * // allErrors: { ok: false, error: { type: 'A' } } (first error)
 * ```
 */
export function any<
  const T extends readonly [
    Result<unknown, unknown>,
    ...Result<unknown, unknown>[]
  ],
>(
  results: T
): Result<AnyValue<T>, AnyErrors<T>> {
  type ReturnErr = Result<never, AnyErrors<T>>;
  type ReturnOk = Result<AnyValue<T>, never>;

  if (results.length === 0) {
    return err({
      type: "EMPTY_INPUT",
      message: "any() requires at least one Result",
    }) as ReturnErr;
  }
  let firstError: Result<never, unknown> | null = null;
  for (const result of results) {
    if (result.ok) return result as ReturnOk;
    if (!firstError) firstError = result;
  }
  return firstError as ReturnErr;
}

type AnyAsyncValue<T extends readonly MaybeAsyncResult<unknown, unknown>[]> =
  Awaited<T[number]> extends Result<infer U, unknown> ? U : never;
type AnyAsyncErrors<T extends readonly MaybeAsyncResult<unknown, unknown>[]> = {
  -readonly [K in keyof T]: Awaited<T[K]> extends Result<unknown, infer E>
    ? E
    : never;
}[number];
/**
 * Returns the first successful Result from an array of Results or Promises (async version of `any`).
 *
 * ## When to Use
 *
 * Use `anyAsync()` when:
 * - You have multiple async fallback options and need the first that succeeds
 * - You're trying multiple async strategies in parallel (cache → DB → API)
 * - You want fail-fast success from parallel operations
 * - You have redundant async data sources and any one will do
 *
 * ## Why Use This Instead of `any`
 *
 * - **Parallel execution**: All Promises start immediately (faster)
 * - **Async support**: Works with Promises and AsyncResults
 * - **Promise rejection handling**: Converts Promise rejections to `PromiseRejectedError`
 *
 * ## Important
 *
 * - **First success wins**: Returns first successful Result (from any Promise)
 * - **Parallel**: All operations run simultaneously
 * - **All errors**: If all fail, returns first error encountered
 *
 * @param results - Array of Results or Promises of Results to check (all start in parallel)
 * @returns A Promise resolving to the first successful Result, or first error if all fail
 *
 * @example
 * ```typescript
 * // Try multiple async fallbacks in parallel
 * const data = await anyAsync([
 *   fetchFromCache(id), // Fastest wins
 *   fetchFromDB(id),
 *   fetchFromAPI(id)
 * ]);
 *
 * // Try multiple API endpoints
 * const response = await anyAsync([
 *   fetch('/api/v1/data'),
 *   fetch('/api/v2/data'),
 *   fetch('/backup-api/data')
 * ]);
 * ```
 */
export async function anyAsync<
  const T extends readonly [
    MaybeAsyncResult<unknown, unknown>,
    ...MaybeAsyncResult<unknown, unknown>[]
  ],
>(
  results: T
): Promise<Result<AnyAsyncValue<T>, AnyAsyncErrors<T>>> {
  type ReturnErr = Result<never, AnyAsyncErrors<T>>;
  type ReturnOk = Result<AnyAsyncValue<T>, never>;

  if (results.length === 0) {
    return err({
      type: "EMPTY_INPUT",
      message: "anyAsync() requires at least one Result",
    }) as ReturnErr;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let pendingCount = results.length;
    let firstTypedError: Result<never, unknown> | null = null;
    let firstRejection: { reason: unknown } | null = null;

    const finish = (): void => {
      settled = true;
      // A modelled failure always wins over a rejection. Previously whichever
      // settled first was reported, so a thrown racer could mask another racer's
      // real error depending on timing. Only when every racer threw is there
      // nothing in the domain to report, and the exception propagates.
      if (firstTypedError) resolve(firstTypedError as ReturnErr);
      else reject(firstRejection?.reason);
    };

    for (const item of results) {
      Promise.resolve(item).then(
        (result) => {
          if (settled) return;

          if (result.ok) {
            settled = true;
            resolve(result as ReturnOk);
            return;
          }

          if (!firstTypedError) firstTypedError = result;
          if (--pendingCount === 0) finish();
        },
        (reason) => {
          if (settled) return;
          if (!firstRejection) firstRejection = { reason };
          if (--pendingCount === 0) finish();
        }
      );
    }
  });
}

type AllAsyncValues<T extends readonly MaybeAsyncResult<unknown, unknown>[]> = {
  [K in keyof T]: Awaited<T[K]> extends Result<infer V, unknown> ? V : never;
};
type AllAsyncErrors<T extends readonly MaybeAsyncResult<unknown, unknown>[]> = {
  [K in keyof T]: Awaited<T[K]> extends Result<unknown, infer E> ? E : never;
}[number];
/**
 * Combines multiple Results or Promises of Results, collecting all errors (async version of `allSettled`).
 *
 * ## When to Use
 *
 * Use `allSettledAsync()` when:
 * - You have multiple async operations and need ALL errors reported
 * - You're doing async form validation (show all field errors at once)
 * - You want to run operations in parallel and collect all results
 *
 * ## Behavior
 *
 * **Note:** Unlike `Promise.allSettled()`, this returns a Result:
 * - `ok(values[])` if ALL succeed
 * - `err(SettledError[])` if ANY fail (with all collected errors)
 *
 * This is consistent with awaitly's philosophy - all functions return Results.
 * `Promise.allSettled()` always succeeds with per-item status objects; this function
 * returns a single Result indicating overall success or failure.
 *
 * ## Why Use This Instead of `allSettled`
 *
 * - **Parallel execution**: All Promises start immediately (faster)
 * - **Async support**: Works with Promises and AsyncResults
 * - **Promise rejection handling**: Converts Promise rejections to `PromiseRejectedError`
 *
 * ## Important
 *
 * - **No short-circuit**: All operations complete (even if some fail)
 * - **Parallel**: All operations run simultaneously
 * - **Error array**: Returns array of `SettledError` objects (`{ error, cause? }`)
 *
 * @param results - Array of Results or Promises of Results to combine (all are evaluated)
 * @returns A Promise resolving to a Result with:
 *   - `ok(values[])` - Array of all success values if ALL succeed
 *   - `err(errors[])` - Array of `SettledError` objects if ANY fail
 *
 * @example
 * ```typescript
 * // Async form validation - see all errors at once
 * const validated = await allSettledAsync([
 *   validateEmailAsync(email),
 *   validatePasswordAsync(password),
 *   checkUsernameAvailableAsync(username),
 * ]);
 *
 * if (!validated.ok) {
 *   // validated.error is array of all validation failures
 *   console.log('Errors:', validated.error.map(e => e.error));
 * }
 *
 * // Parallel API calls with error collection
 * const results = await allSettledAsync([
 *   fetchUser('1'),
 *   fetchUser('2'),
 *   fetchUser('3'),
 * ]);
 * ```
 */
export async function allSettledAsync<
  const T extends readonly MaybeAsyncResult<unknown, unknown>[],
>(
  results: T
): Promise<Result<AllAsyncValues<T>, SettledError<AllAsyncErrors<T> | PromiseRejectedError>[]>> {
  const settled = await Promise.all(
    results.map((item) =>
      Promise.resolve(item)
        .then((result) => ({ status: "result" as const, result }))
        .catch((reason) => ({
          status: "rejected" as const,
          error: { type: "PROMISE_REJECTED" as const, cause: reason } as PromiseRejectedError,
          cause: { type: "PROMISE_REJECTION" as const, reason } as PromiseRejectionCause,
        }))
    )
  );

  const values: unknown[] = [];
  const errors: SettledError<unknown, unknown>[] = [];

  for (const item of settled) {
    if (item.status === "rejected") {
      errors.push({ error: item.error, cause: item.cause });
    } else if (item.result.ok) {
      values.push(item.result.value);
    } else {
      errors.push({ error: item.result.error, cause: item.result.cause });
    }
  }

  if (errors.length > 0) {
    return errAny(errors) as unknown as Result<AllAsyncValues<T>, SettledError<AllAsyncErrors<T> | PromiseRejectedError>[]>;
  }
  return ok(values) as unknown as Result<AllAsyncValues<T>, SettledError<AllAsyncErrors<T> | PromiseRejectedError>[]>;
}

/**
 * Combines two Results into a tuple Result.
 *
 * ## When to Use
 *
 * Use `zip()` when:
 * - You have two independent Results and need both values together
 * - You want to combine validation results before processing
 * - You need a pair/tuple from two separate operations
 *
 * ## Why Use This Instead of `all()`
 *
 * - **Simpler types**: Returns `[A, B]` instead of array inference
 * - **Two-argument**: Cleaner API for common case of combining two Results
 * - **Compose with andThen**: Chain multiple zips for complex combinations
 *
 * ## Important
 *
 * - **Short-circuits**: Returns first error if either fails
 * - **Order matters**: If both fail, returns error from first argument
 * - **Use `all()`**: For more than 2 Results
 *
 * @param a - First Result
 * @param b - Second Result
 * @returns A Result containing a tuple `[A, B]` if both succeed, or the first error
 *
 * @example
 * ```typescript
 * // Combine two Results
 * const userResult = await fetchUser('1');
 * const postsResult = await fetchPosts('1');
 * const combined = zip(userResult, postsResult);
 * // combined: Result<[User, Post[]]>
 *
 * // Use with andThen for chaining
 * const result = andThen(
 *   zip(fetchUser('1'), fetchPosts('1')),
 *   ([user, posts]) => createDashboard(user, posts)
 * );
 *
 * // Validation combination
 * const validated = zip(
 *   validateEmail(email),
 *   validatePassword(password)
 * );
 * if (validated.ok) {
 *   const [email, password] = validated.value;
 *   createAccount(email, password);
 * }
 * ```
 */
export function zip<A, EA, B, EB>(
  a: Result<A, EA>,
  b: Result<B, EB>
): Result<[A, B], EA | EB> {
  if (!a.ok) return a as Result<never, EA>;
  if (!b.ok) return b as Result<never, EB>;
  return ok([a.value, b.value]) as Result<[A, B], never>;
}

/**
 * Async version of `zip()` - combines two Results or Promises of Results into a tuple.
 *
 * ## When to Use
 *
 * Use `zipAsync()` when:
 * - You have two async operations and need both results together
 * - You want to run two fetches in parallel and combine results
 * - You need to combine Promises of Results into a single Result
 *
 * ## Why Use This Instead of `allAsync()`
 *
 * - **Simpler types**: Returns `[A, B]` instead of array inference
 * - **Two-argument**: Cleaner API for common case of combining two async Results
 * - **Parallel execution**: Both Promises start immediately
 *
 * ## Important
 *
 * - **Parallel**: Both operations run simultaneously (faster than sequential)
 * - **Short-circuits result**: Returns first argument's error if it fails, else second's
 * - **Waits for both**: Both Promises complete before returning (unlike `allAsync` fail-fast)
 * - **Rejection handling**: Promise rejections are wrapped as `PromiseRejectedError`
 * - **Use `allAsync()`**: For more than 2 Results
 *
 * @param a - First Result or Promise of Result
 * @param b - Second Result or Promise of Result
 * @returns A Promise of Result containing a tuple `[A, B]` if both succeed
 *
 * @example
 * ```typescript
 * // Parallel async operations
 * const result = await zipAsync(
 *   fetchUser('1'),
 *   fetchPosts('1')
 * );
 * // Both fetches run in parallel
 * // result: Result<[User, Post[]]>
 *
 * // Mix sync and async
 * const combined = await zipAsync(
 *   ok({ cached: true }), // Already resolved
 *   fetchFromAPI(id),     // Async fetch
 * );
 *
 * // With chaining
 * const dashboard = await zipAsync(fetchUser('1'), fetchPosts('1'))
 *   .then(result => andThen(result, ([user, posts]) => createDashboard(user, posts)));
 * ```
 */
export async function zipAsync<A, EA, B, EB>(
  a: Result<A, EA> | Promise<Result<A, EA>>,
  b: Result<B, EB> | Promise<Result<B, EB>>
): AsyncResult<[A, B], EA | EB | PromiseRejectedError> {
  // Wrap rejections into PromiseRejectedError (consistent with allAsync)
  const wrapRejection = <T, E>(    p: Result<T, E> | Promise<Result<T, E>>
  ): Promise<Result<T, E | PromiseRejectedError>> =>
    Promise.resolve(p).catch((reason) =>
      err(
        { type: "PROMISE_REJECTED" as const, cause: reason } as PromiseRejectedError,
        { cause: { type: "PROMISE_REJECTION" as const, reason } as PromiseRejectionCause }
      )
    );

  const [ra, rb] = await Promise.all([wrapRejection(a), wrapRejection(b)]);
  return zip(ra, rb);
}
