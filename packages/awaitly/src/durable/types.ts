import type { UnexpectedError, WorkflowEvent } from "../core";
import type { SnapshotStore, WorkflowSnapshot } from "../persistence";
import type { StreamStore } from "../streaming/types";
import type { DurableStore } from "./store";

/**
 * Options for durable workflow execution.
 */
export interface DurableOptions<
  C = void,
  Errs extends ReadonlyArray<string> = ReadonlyArray<string>
> {
  /**
   * Errors this run can produce beyond the ones inferred from its deps.
   *
   * Same contract as `createWorkflow`'s `errors`: each entry joins the run's
   * error union, so a `step.try(id, fn, { error: { type: "X" } })` whose error no dep
   * declares type-checks once `"X"` is listed here, and the analyzer validates
   * the declared list against the computed one.
   *
   * Reach for it to put a system error into the static union too — a stream
   * read failure arrives as a typed value either way, but declaring it lets a
   * boundary `switch` stay exhaustive:
   *
   * ```typescript
   * await durable.run(deps, fn, {
   *   id: `import-${jobId}`,
   *   streamStore,
   *   errors: ["STREAM_READ_ERROR"],
   * });
   * ```
   *
   * No `as const` needed — the option is a `const` type parameter.
   */
  errors?: Errs;

  /**
   * Unique workflow execution ID.
   * Used as the key for state persistence. It cannot start with `idem:` or `__awaitly_`,
   * where awaitly keeps its own rows.
   *
   * @example 'order-checkout-123', 'user-onboarding-abc'
   */
  id: string;

  /**
   * Snapshot store for persistence. Optional. When omitted, an in-memory store is used (per process).
   * Same-process resume/retry works; state is lost on restart. Override with postgres/mongo/libsql for persistence.
   *
   * @example
   * ```typescript
   * // Zero-config: uses in-memory store (per process)
   * await durable.run(deps, fn, { id: 'my-id' });
   *
   * // Override: pass a store for persistence across restarts
   * import { postgres } from "awaitly-postgres";
   * const store = postgres('postgresql://localhost/mydb');
   * await durable.run(deps, fn, { id: 'my-id', store });
   * ```
   */
  store?: SnapshotStore | DurableStore | undefined;

  /**
   * Workflow logic version.
   * If stored state has a different version, workflow will reject resume with VersionMismatchError
   * unless onVersionMismatch is used to clear or migrate.
   *
   * Bump when you change step outputs in a way old checkpoints can't satisfy.
   *
   * Reordering or renaming steps does NOT need a manual bump: the snapshot
   * records the executed step order and a drifted resume is rejected with
   * {@link WorkflowShapeDriftError} before any stored value is read.
   *
   * @default 1
   */
  version?: number | undefined;

  /**
   * When stored state version differs from requested version, either throw (default), clear state and run from scratch, or supply migrated snapshot.
   * Use for migration or one-off clear without wrapping durable.run.
   *
   * @default 'throw'
   */
  onVersionMismatch?: (ctx: {
    id: string;
    storedVersion: number;
    requestedVersion: number;
  }) => "throw" | "clear" | { migratedSnapshot: WorkflowSnapshot } | Promise<"throw" | "clear" | { migratedSnapshot: WorkflowSnapshot }>;

  /**
   * Allow concurrent executions with the same workflow ID.
   * When `false` (default), a second run with the same ID will be rejected while one is active.
   *
   * @default false
   */
  allowConcurrent?: boolean | undefined;

  /**
   * Which failed steps a resume is allowed to restore from the snapshot.
   *
   * A step that failed by *throwing* recorded a crash, not a verdict — the
   * worker died, the socket dropped, the process was killed. Restoring it
   * replays that crash on every resume and the workflow can never move on. A
   * step that failed with a typed `err` did reach a decision (`DECLINED`,
   * `VALIDATION_FAILED`), and re-running it would just fail the same way.
   *
   * - `'crashed'` (default): retry thrown failures, keep typed errors decided.
   * - `'all'`: restore every failed step, including crashes.
   *
   * @default 'crashed'
   */
  resumeFailedSteps?: "crashed" | "all" | undefined;

  /**
   * Lease TTL in milliseconds for cross-process locking.
   * Used when the store implements WorkflowLock and allowConcurrent is false.
   * A crashed worker's lease expires after this duration so the workflow can be picked up again.
   * Without leases, this is how long after a crash the same id can run again with its idempotency key.
   *
   * @default 60000 (1 minute)
   */
  lockTtlMs?: number | undefined;

  /**
   * Heartbeat interval for lease renewal (ms).
   * Active when the store implements WorkflowLock with renew(), or for a run with an
   * idempotency key on a store without leases.
   * @default lockTtlMs / 3
   */
  heartbeatIntervalMs?: number | undefined;

  /**
   * Whether to abort the workflow when lease is lost mid-execution.
   * @default true
   */
  abortOnLeaseLoss?: boolean | undefined;

  /**
   * Metadata to store alongside workflow state.
   * Useful for debugging, auditing, or filtering workflows.
   *
   * @example { userId: 'user-123', source: 'api' }
   */
  metadata?: Record<string, unknown> | undefined;

  /**
   * External AbortSignal for workflow-level cancellation.
   * Cancellation persists state up to the last completed step.
   */
  signal?: AbortSignal | undefined;

  /**
   * Create per-run context for event correlation.
   */
  createContext?: (() => C) | undefined;

  /**
   * Unified event stream for workflow and step lifecycle.
   * Includes durable-specific events: `persist_success` and `persist_error`.
   */
  onEvent?: ((event: DurableWorkflowEvent<unknown, C>, ctx: C) => void) | undefined;

  /**
   * Handler for expected and unexpected errors.
   */
  onError?: ((error: unknown, stepName?: string, ctx?: C) => void) | undefined;

  /**
   * Idempotency key for deduplication.
   * If provided and a completed workflow with this key exists in the store,
   * the stored result is returned without re-execution.
   * If the stored input differs, an IdempotencyConflictError is returned.
   */
  idempotencyKey?: string | undefined;

  /**
   * Workflow input for idempotency conflict detection.
   * When idempotencyKey is set, this is compared against stored input. Pass it on every run
   * with the key: a run without one is not compared, so it shares its result with any input.
   * Use JSON values or bigints. An input that cannot be compared, such as a circular
   * object, conflicts with every later input for the same key.
   */
  input?: unknown;

  /**
   * Stream store backing `step.getReadable()` / `step.getWritable()`.
   *
   * Durable execution and streaming compose: without this, a durable run had
   * no way to open a stream, so "resume a long pipeline" and "stream its
   * items" could not be expressed in one call.
   *
   * @example
   * ```typescript
   * const result = await durable.run(deps, fn, {
   *   id: `import-${jobId}`,
   *   store,
   *   streamStore: createMemoryStreamStore(),
   * });
   * ```
   */
  streamStore?: StreamStore | undefined;
}

/**
 * Extended workflow event type that includes durable-specific events.
 * E is the deps error type - the full error type includes E | UnexpectedError.
 */
export type DurableWorkflowEvent<E, C = void> =
  | WorkflowEvent<E | UnexpectedError, C>
  | {
      type: "persist_success";
      workflowId: string;
      stepKey: string;
      ts: number;
      context?: C;
    }
  | {
      type: "persist_error";
      workflowId: string;
      stepKey: string;
      error: unknown;
      ts: number;
      context?: C;
    };
