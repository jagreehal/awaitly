/**
 * awaitly/durable
 *
 * Durable execution with automatic state persistence.
 * Workflows automatically checkpoint after each keyed step and can resume from any point.
 */

import { err } from "../core";
import type { Result, RunStep, ErrorOf, DeclaredErrors, UnexpectedError } from "../core";
import {
  createWorkflow,
  createResumeStateCollector,
} from "../workflow";
import type {
  AnyResultFn,
  ErrorsOfDeps,
  WorkflowOptions,
  WorkflowContext,
  ResumeStateEntry,
  WorkflowCancelledError,
  Workflow,
} from "../workflow/types";
import { mergeSnapshots, SnapshotFormatError, SnapshotDecodeError, serializeError, serializeThrown } from "../persistence";
import type { WorkflowSnapshot, StepResult, JSONValue } from "../persistence";

import { isJob, oneAtATime, SAVED_BY, SAVED_FOR, saveOf } from "./checkpoint";
import { leaseExpired, isLeaseExpired } from "./errors";
import type {
  ConcurrentExecutionError,
  IdempotencyConflictError,
  LeaseExpiredError,
  PersistenceError,
  VersionMismatchError,
} from "./errors";
import { runKey } from "./idempotency";
import type { RunKey } from "./idempotency";
import { copyOfInput } from "./json-values";
import { LeaseLostError, takeLease, withoutLease } from "./lease";
import { loadCheckpoint } from "./load-checkpoint";
import { getDefaultStore } from "./memory-store";
import { runsOn, runToJoin, shareRun } from "./runs";
import { hasWorkflowLock, reservedIn } from "./store";
import { followStepOrder } from "./step-order";
import type { Drift } from "./step-order";
import type { DurableStore } from "./store";
import type { DurableOptions, DurableWorkflowEvent } from "./types";

// Re-export for convenience
export * from "./errors";
export { createMemorySnapshotStore } from "./memory-store";
export type { DurableStore, WorkflowLock } from "./store";
export type { DurableOptions, DurableWorkflowEvent } from "./types";
export { type SnapshotStore } from "../persistence";
export { isWorkflowCancelled } from "../workflow";
export type { WorkflowCancelledError } from "../workflow/types";

// =============================================================================
// Durable Execution Types
// =============================================================================

/**
 * Build the PersistenceError surfaced to callers for a shape drift.
 */
function shapeDriftError(workflowId: string, drift: Drift): PersistenceError {
  const cause = new WorkflowShapeDriftError(workflowId, drift);

  return {
    type: "PERSISTENCE_ERROR",
    operation: "load",
    workflowId,
    cause,
    message: cause.message,
  };
}

/**
 * Thrown when a resumed workflow's step order no longer matches the order
 * recorded in its checkpoint.
 *
 * Step keys are position-derived (repeat calls to a dep auto-suffix:
 * `getUser`, `getUser#2`, ...), so inserting or reordering a call shifts every
 * later key. Replaying against the old checkpoint would then hand one step's
 * stored value to a different step. This is thrown from `onBeforeStep`, i.e.
 * before the stored value is read.
 */
export class WorkflowShapeDriftError extends Error {
  readonly workflowId: string;
  readonly stepIndex: number;
  readonly expectedStepKey: string;
  readonly actualStepKey: string;

  constructor(
    workflowId: string,
    drift: { index: number; expected: string; actual: string }
  ) {
    super(
      `Workflow '${workflowId}' changed shape since its checkpoint was written: ` +
        `step ${drift.index + 1} was '${drift.expected}' and is now '${drift.actual}'. ` +
        `Resuming would read the wrong checkpoint. Bump the workflow version to ` +
        `migrate, or clear this id (durable.deleteState(store, '${workflowId}')) and re-run.`
    );
    this.name = "WorkflowShapeDriftError";
    this.workflowId = workflowId;
    this.stepIndex = drift.index;
    this.expectedStepKey = drift.expected;
    this.actualStepKey = drift.actual;
  }
}

/**
 * Options for bulk delete of workflow state.
 */
export interface DeleteStatesOptions {
  /**
   * Max number of concurrent delete calls when store has no deleteMany.
   * @default 10
   */
  concurrency?: number;
  /**
   * When true, collect errors and return them; when false, throw on first error.
   * @default true
   */
  continueOnError?: boolean;
}

/**
 * Result of bulk delete of workflow state.
 */
export interface DeleteStatesResult {
  /** Number of entries successfully deleted. */
  deleted: number;
  /** Per-id errors when continueOnError was true and some deletes failed. */
  errors?: Array<{ id: string; error: unknown }>;
}

/** A step's result as a checkpoint has it. */
function savedStep({ result, meta }: ResumeStateEntry): StepResult {
  if (result.ok) {
    return { ok: true, value: copyOfInput(result.value) as JSONValue };
  }

  const { cause, error } = result;

  return {
    ok: false,
    error: copyOfInput(error) as JSONValue,
    cause: cause instanceof Error ? serializeError(cause) : serializeThrown(cause),
    meta: { origin: meta?.origin === "throw" ? "throw" : "result" },
  };
}

type RunResult<T, E> = Result<
  T,
  | E
  | UnexpectedError
  | WorkflowCancelledError
  | VersionMismatchError
  | ConcurrentExecutionError
  | PersistenceError
  | LeaseExpiredError
  | IdempotencyConflictError
>;

/** What `durable.run` works out before a run. */
interface RunSetup<R, C, Errs extends ReadonlyArray<string>> {
  options: DurableOptions<C, Errs>;
  store: DurableStore;
  /** How many runs each id has in this process */
  active: Map<string, number>;
  key?: RunKey<R>;
}

/** One run of a workflow. `durable.run` shares its result between callers with the same idempotency key. */
async function runOnce<
  const Deps extends Readonly<Record<string, AnyResultFn>>,
  T,
  C,
  const Errs extends ReadonlyArray<string>
>(
  deps: Deps,
  fn: (context: {
    step: RunStep<ErrorsOfDeps<Deps> | DeclaredErrors<Errs>>;
    deps: Deps;
    ctx: WorkflowContext<C>;
  }) => T | Promise<T>,
  { options, store, active, key }: RunSetup<Result<T, ErrorsOfDeps<Deps>>, C, Errs>
): Promise<RunResult<T, ErrorsOfDeps<Deps> | DeclaredErrors<Errs>>> {
  const {
    id,
    version = 1,
    allowConcurrent = false,
    lockTtlMs = 60_000,
    heartbeatIntervalMs: heartbeatMs = Math.floor(lockTtlMs / 3),
    abortOnLeaseLoss = true,
    metadata,
    signal,
    createContext,
    onEvent,
    onError,
    onVersionMismatch,
    streamStore,
    errors,
    resumeFailedSteps = "crashed",
  } = options;

  if (key) {
    const answer = await key.answer();

    if (answer) {
      return answer;
    }
  }

  if (!allowConcurrent && active.has(id)) {
    return err({
      type: "CONCURRENT_EXECUTION",
      workflowId: id,
      message: `Workflow '${id}' is already running. Set allowConcurrent: true to allow parallel executions.`,
      reason: "in-process",
    });
  }

  const { lateSaves } = runsOn(store);

  let lease = withoutLease(store);
  /** The result another worker saved under this key after this run's lease ran out. It stands. */
  let savedElsewhere: Result<T, ErrorsOfDeps<Deps>> | undefined;
  const runId = crypto.randomUUID();
  /** The checkpoint that this run started from, and those it has saved since. Any other is another worker's. */
  const ownSaves = new Set([saveOf(null)]);
  const inTurn = oneAtATime();
  let phase: "running" | "failed" | "completed" = "running";
  const isLeased = !allowConcurrent && hasWorkflowLock(store);

  if (isLeased) {
    await lateSaves.get(id);

    try {
      const taken = await takeLease(store, {
        id,
        key: key?.name,
        ttlMs: lockTtlMs,
        heartbeatMs,
        isStillNeeded: async () => {
          savedElsewhere = await key?.savedResult();
          const stored = await store.load(id);

          return savedElsewhere === undefined && ownSaves.has(saveOf(stored));
        },
      });

      if (!taken) {
        return err({
          type: "CONCURRENT_EXECUTION",
          workflowId: id,
          message: `Workflow '${id}' is already running (lease held by another process). Set allowConcurrent: true to allow parallel executions.`,
          reason: "cross-process",
        });
      }

      lease = taken;
    } catch (lockError) {
      return err({
        type: "PERSISTENCE_ERROR",
        operation: "load",
        workflowId: id,
        cause: lockError,
        message: `Failed to acquire lock for workflow '${id}': ${lockError instanceof Error ? lockError.message : String(lockError)}`,
      });
    }
  }

  active.set(id, (active.get(id) ?? 0) + 1);

  const claim = key?.claim(lease, heartbeatMs);

  try {
    // Only now: a run that is turned away must not leave a marker.
    const answer = await claim?.start();

    if (answer) {
      return answer;
    }

    ownSaves.clear();
    const loaded = await loadCheckpoint({ id, version, resumeFailedSteps, onVersionMismatch, store, lease, runId, key: key?.name, ownSaves });

    if (!loaded.ok) {
      return loaded;
    }

    const existingSnapshot = loaded.value;
    const [startedFrom] = ownSaves;

    // Loading can have outlasted the lease, and then another worker can have done the work already.
    await lease.renew();

    if (lease.isOver()) {
      return leaseExpired(id);
    }

    /** What steps in this run may fail with: deps errors plus anything declared via `errors`. */
    type E = ErrorsOfDeps<Deps> | DeclaredErrors<Errs>;

    const emitDurableEvent = (event: DurableWorkflowEvent<E, C>, ctx: C): void => {
      if (onEvent) {
        onEvent(event, ctx);
      }
    };

    // Collect step results via onEvent for snapshot building
    const resumeCollector = createResumeStateCollector();

    const stepOrder = followStepOrder(existingSnapshot);
    const leaseSignal = abortOnLeaseLoss ? lease.signal : undefined;

    /** Each finished step as it was then: the workflow gets the value itself, and can change it. */
    const asFinished = new WeakMap<ResumeStateEntry, StepResult>();

    const finished = (entry: ResumeStateEntry): StepResult => {
      const step = asFinished.get(entry) ?? savedStep(entry);
      asFinished.set(entry, step);

      return step;
    };

    /** Whether this run's checkpoint is still there for a retry. With nothing stored, one can have completed. A failed job is an engine's, which has put it away. */
    const isLeftBehind = (stored: Parameters<typeof saveOf>[0]): boolean =>
      stored !== null && !lease.isLost() && !active.has(id) && ownSaves.has(saveOf(stored)) && !isJob(stored);

    /** Save what a step did after its run failed, for the next run, unless another one has gone on from there. */
    const saveLate = async (snapshot: WorkflowSnapshot): Promise<void> => {
      const late = isLeased
        ? await takeLease(store, { id, key: key?.name, ttlMs: lockTtlMs, heartbeatMs, isStillNeeded: () => Promise.resolve(true) })
        : withoutLease(store);

      if (!late) {
        throw new LeaseLostError(id);
      }

      try {
        const stored = await store.load(id);

        if (!isLeftBehind(stored)) {
          throw new LeaseLostError(id);
        }

        await late.write(id, snapshot);
      } finally {
        await late.release();
      }
    };

    const saveAfterFailure = async (snapshot: WorkflowSnapshot): Promise<void> => {
      const saving = saveLate(snapshot);
      lateSaves.set(id, saving.catch(() => {}));

      try {
        await saving;
      } finally {
        lateSaves.delete(id);
      }
    };

    // Build workflow options with proper types (U = UnexpectedError by default)
    const workflowOptions: WorkflowOptions<E, UnexpectedError, C, Errs> = {
      // Declared errors reach the analyzer and the union alike.
      ...(errors ? { errors } : {}),
      // Restore from existing snapshot
      // A copy, as the workflow can change the values it gets, and the next checkpoint has them again
      snapshot: existingSnapshot && { ...existingSnapshot, steps: copyOfInput(existingSnapshot.steps) },

      // Persist after each keyed step
      onAfterStep: (stepKey, _result, wfId, ctx) => inTurn(async () => {
        // Its state goes, so a step that lost a race must not bring it back.
        if (phase === "completed") {
          return;
        }

        try {
          // Build a snapshot from collected step results
          const collectedState = resumeCollector.getResumeState();
          // Not set on an object, as a step can be called `__proto__`.
          const steps = new Map<string, StepResult>();

          for (const [key, entry] of collectedState.steps) {
            steps.set(key, finished(entry));
          }

          const currentSnapshot: WorkflowSnapshot = {
            formatVersion: 1,
            workflowName: id,
            steps: Object.fromEntries(steps),
            execution: {
              status: "running",
              lastUpdated: new Date().toISOString(),
              currentStepId: stepKey,
            },
            metadata: {
              ...existingSnapshot?.metadata,
              ...metadata,
              version,
              [SAVED_BY]: runId,
              [SAVED_FOR]: key?.name,
              lastStepKey: stepKey,
              ...stepOrder.record(),
            },
          };

          // If we have an existing snapshot, merge it with the current one
          // This preserves steps from previous runs
          let snapshotToSave = existingSnapshot
            ? mergeSnapshots(existingSnapshot, currentSnapshot)
            : currentSnapshot;

          // Clear stale warnings for steps that were re-executed in this run
          if (snapshotToSave.warnings && snapshotToSave.warnings.length > 0) {
            const currentStepKeys = new Set(Object.keys(currentSnapshot.steps));

            const filtered = snapshotToSave.warnings.filter(
              w => !currentStepKeys.has(w.stepId)
            );

            snapshotToSave = {
              ...snapshotToSave,
              warnings: filtered.length > 0 ? filtered : undefined,
            };
          }

          if (phase === "running" && !(await lease.mayWrite())) {
            throw new LeaseLostError(id);
          }

          // Before the write: one that fails can still have landed.
          const save = phase === "running" ? lease.write(id, snapshotToSave) : saveAfterFailure(snapshotToSave);
          ownSaves.add(saveOf(snapshotToSave));
          await save;
          // With a checkpoint saved, none at all means that another worker finished the run.
          ownSaves.delete(saveOf(null));

          emitDurableEvent(
            {
              type: "persist_success",
              workflowId: wfId,
              stepKey,
              ts: Date.now(),
              context: ctx,
            },
            ctx
          );
        } catch (persistError) {
          // Reported, and the workflow goes on.
          emitDurableEvent(
            {
              type: "persist_error",
              workflowId: wfId,
              stepKey,
              error: persistError,
              ts: Date.now(),
              context: ctx,
            },
            ctx
          );
        }
      }),

      // Forward events and collect step results for snapshot building.
      onEvent: (event, ctx) => {
        resumeCollector.handleEvent(event);

        if (event.type === "step_complete" || event.type === "step_cache_hit") {
          stepOrder.settled(event.stepKey);
        }

        emitDurableEvent(event, ctx);
      },

      async onBeforeStep(stepKey, _wfId, _ctx, info) {
        // A retry can be doing the rest by now.
        if (phase === "failed") {
          throw new Error(`Workflow '${id}' has failed already, so its step '${stepKey}' did not start.`);
        }

        const drift = stepOrder.check(stepKey, info.argsFingerprint ?? null);

        if (drift) {
          throw new WorkflowShapeDriftError(id, drift);
        }

        // A busy process can be past the end of its lease before its heartbeat runs, and then the step can be another worker's.
        if (abortOnLeaseLoss && lease.hasEnded()) {
          await lease.renew();

          if (lease.isLost()) {
            throw new LeaseLostError(id);
          }
        }
      },

      onError,
      streamStore,
      signal: leaseSignal && signal ? AbortSignal.any([signal, leaseSignal]) : leaseSignal ?? signal,
      createContext,
    };

    // Create workflow instance (U = UnexpectedError by default)
    let workflowInstance: Workflow<E, UnexpectedError, Deps, C>;

    try {
      // E is passed explicitly: the overload's default writes the deps error
      // union inline (for readable hovers), which does not unify with the
      // `ErrorsOfDeps<Deps>` alias while Deps is still generic here.
      workflowInstance = createWorkflow<Deps, UnexpectedError, C, E, Errs>(id, deps, workflowOptions);
    } catch (createError) {
      if (createError instanceof SnapshotFormatError) {
        const error: PersistenceError = {
          type: "PERSISTENCE_ERROR",
          operation: "load",
          workflowId: id,
          cause: createError,
          message: `Invalid snapshot format for workflow '${id}': ${createError.message}`,
        };

        return err(error);
      }

      throw createError;
    }

    // Execute workflow (snapshot validation may throw SnapshotFormatError at run time)
    let result: Result<T, E | UnexpectedError | PersistenceError>;

    try {
      result = await workflowInstance!.run(fn);
    } catch (runError) {
      if (runError instanceof SnapshotFormatError || runError instanceof SnapshotDecodeError) {
        const error: PersistenceError = {
          type: "PERSISTENCE_ERROR",
          operation: "load",
          workflowId: id,
          cause: runError,
          message: `Invalid snapshot format for workflow '${id}': ${runError.message}`,
        };

        return err(error);
      }

      throw runError;
    }

    const drift = stepOrder.drift();

    if (drift) {
      // Nothing has read a stored value that is another step's. The checkpoint stays as it was.
      return err(shapeDriftError(id, drift));
    }

    // On error/cancellation: state remains for resume
    if (!result.ok) {
      return abortOnLeaseLoss && lease.isLost() ? leaseExpired(id) : result;
    }

    phase = "completed";
    // For a save on its way: what is written next has to stay.
    await inTurn(() => Promise.resolve());

    // A blocked process misses its heartbeats, so ask once more before the final writes.
    await lease.renew();

    if (lease.isLost()) {
      // The key has a lease of its own. While this run has that one, the work is done and its result stands.
      const saved = await claim?.finish(result, { savedBy: runId, startedFrom });

      return saved?.isSaved === true || !abortOnLeaseLoss ? result : leaseExpired(id);
    }

    const mayWrite = await lease.mayWrite();

    if (savedElsewhere) {
      return savedElsewhere;
    }

    // The state is another worker's by now.
    if (!mayWrite) {
      return result;
    }

    if (claim) {
      // The record goes first: after a crash in between, it answers instead of the workflow running again.
      const { isSaved, error } = await claim.finish(result, { savedBy: runId, startedFrom });

      if (error && (abortOnLeaseLoss || !isLeaseExpired(error))) {
        return err(error);
      }

      // Saving the record can have outlasted the lease, and then the checkpoints can be another worker's.
      await lease.renew();

      if (!isSaved || lease.isOver()) {
        return result;
      }
    }

    try {
      await lease.write(id, null);
    } catch (deleteError) {
      if (!(deleteError instanceof LeaseLostError)) {
        return err({
          type: "PERSISTENCE_ERROR",
          operation: "delete",
          workflowId: id,
          cause: deleteError,
          message: `Failed to delete state for workflow '${id}': ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`,
        });
      }

      // With a key, the result is saved, and it stands.
      if (!claim && abortOnLeaseLoss) {
        return leaseExpired(id);
      }
    }

    return result;
  } finally {
    // After the saves on their way. Steps that still run wait with theirs until this is done.
    await inTurn(async () => {
      phase = phase === "completed" ? phase : "failed";
      // First, so that whoever was waiting for this run can retry it.
      await claim?.end();

      const othersActive = (active.get(id) ?? 1) - 1;

      if (othersActive > 0) {
        active.set(id, othersActive);
      } else {
        active.delete(id);
      }

      await lease.release();
    });
  }
}

/**
 * Durable workflow execution namespace.
 */
export const durable = {
  /**
   * Execute a workflow with automatic state persistence.
   *
   * Features:
   * - **Automatic checkpointing**: State is saved after each keyed step
   * - **Crash recovery**: Resume from the last completed step on restart
   * - **Version checking**: Reject resume if workflow logic version changed
   * - **Concurrency control**: Prevent duplicate executions of the same workflow ID
   * - **Cancellation support**: Integrates with AbortSignal for graceful shutdown
   *
   * ## How It Works
   *
   * 1. On start: Load existing state from store (if any)
   * 2. Check version compatibility (reject if mismatch)
   * 3. Pre-populate cache from loaded state (skip completed steps)
   * 4. Execute workflow, persisting state after each keyed step
   * 5. On completion: Delete stored state (clean up)
   * 6. On error/cancellation: State remains for future resume
   *
   * ## Important Notes
   *
   * - **Only keyed steps are durable**: Use `{ key: 'step-name' }` option
   * - **Steps should be idempotent**: They may be retried on resume
   * - **Serialization**: State is JSON-serialized; complex objects may lose fidelity
   *
   * @param deps - Workflow dependencies (Result-returning functions)
   * @param fn - Workflow function receiving ({ step, deps, ctx })
   * @param options - Durable execution options
   * @returns AsyncResult with workflow result or error
   *
   * @example
   * ```typescript
   * import { durable } from "awaitly/durable";
   *
   * // Zero-config: uses in-memory store (per process)
   * const result = await durable.run(
   *   { fetchUser, createOrder, sendEmail },
   *   async ({ step, deps: { fetchUser, createOrder, sendEmail } }) => {
   *     const user = await step(() => fetchUser('123'), { key: 'fetch-user' });
   *     const order = await step(() => createOrder(user), { key: 'create-order' });
   *     await step(() => sendEmail(order), { key: 'send-email' });
   *     return order;
   *   },
   *   { id: 'checkout-123' }
   * );
   *
   * // Persistence across restarts: pass a store adapter
   * import { postgres } from "awaitly-postgres"; // or awaitly-mongo, awaitly-libsql
   * const store = postgres(process.env.DATABASE_URL);
   * await durable.run(deps, fn, { id: 'checkout-123', store });
   *
   * if (result.ok) {
   *   console.log('Order completed:', result.value);
   * } else if (isWorkflowCancelled(result.error)) {
   *   console.log('Workflow cancelled at:', result.error.lastStepKey);
   * }
   * ```
   */
  async run<
    const Deps extends Readonly<Record<string, AnyResultFn>>,
    T,
    C = void,
    // `const` so `errors: ["X"]` stays a literal without `as const`; the empty
    // tuple default means an omitted `errors` widens the union by `never`.
    const Errs extends ReadonlyArray<string> = readonly []
  >(
    deps: Deps,
    fn: (
      // Error union written INLINE (same body as `ErrorsOfDeps<Deps>`) so it
      // renders as the concrete literal union in hovers instead of the opaque
      // `ErrorsOfDeps<{ ...whole deps... }>`. See createWorkflow / run(deps, fn).
      context: {
        step: RunStep<
          { [K in keyof Deps]: ErrorOf<Deps[K]> }[keyof Deps] | DeclaredErrors<Errs>
        >;
        deps: Deps;
        ctx: WorkflowContext<C>;
      }
    ) => T | Promise<T>,
    options: DurableOptions<C, Errs>
  ): Promise<
    Result<
      T,
      | { [K in keyof Deps]: ErrorOf<Deps[K]> }[keyof Deps]
      | DeclaredErrors<Errs>
      | UnexpectedError
      | WorkflowCancelledError
      | VersionMismatchError
      | ConcurrentExecutionError
      | PersistenceError
      | LeaseExpiredError
      | IdempotencyConflictError
    >
  > {
    const store = options.store ?? getDefaultStore();
    const { ids: active } = runsOn(store);
    const { id, idempotencyKey, input, allowConcurrent = false, lockTtlMs: ttlMs = 60_000 } = options;

    const reserved = reservedIn(id);

    if (reserved !== undefined) {
      return err({
        type: "PERSISTENCE_ERROR",
        operation: "save",
        workflowId: id,
        cause: undefined,
        message: `Workflow '${id}' did not start, because awaitly keeps its own rows under ids that start with '${reserved}'. Give the workflow another id.`,
      });
    }

    if (idempotencyKey === undefined || idempotencyKey === "") {
      return runOnce(deps, fn, { options, store, active });
    }

    const usesLease = !allowConcurrent && hasWorkflowLock(store);
    const key = runKey<Result<T, ErrorsOfDeps<Deps>>>({ key: idempotencyKey, id, input, store, usesLease, ttlMs });
    const pending = runToJoin(store, idempotencyKey);

    if (pending) {
      // SAFETY: callers that share a key share a workflow, so they expect the same result.
      return key.conflictWith(pending.inputJson) ?? (pending.result as Promise<RunResult<T, ErrorsOfDeps<Deps>>>);
    }

    // Noted before anything is awaited, so that a second caller cannot miss it.
    const result = runOnce(deps, fn, { options, store, active, key });

    return shareRun(store, idempotencyKey, { inputJson: key.inputJson, result });
  },

  /**
   * Clear all persisted workflow state from the store.
   * Use for admin/testing. If the store implements `clear()`, that is used;
   * otherwise clears by listing and deleting in pages, and rejects if some rows cannot be deleted.
   *
   * @param store - Snapshot store
   */
  async clearState(store: DurableStore): Promise<void> {
    const storeWithClear = store as DurableStore & { clear?(): Promise<void> };

    if (typeof storeWithClear.clear === "function") {
      await storeWithClear.clear();

      return;
    }

    const limit = 100;

    for (;;) {
      const entries = await store.list({ limit });

      if (entries.length === 0) {
        break;
      }

      const ids = entries.map(e => e.id);
      const { deleted, errors: failed } = await this.deleteStates(store, ids, { continueOnError: true });

      // A page with nothing deleted would be listed again for ever.
      if (failed && (deleted === 0 || entries.length < limit)) {
        throw new AggregateError(failed.map(({ error }) => error), `${failed.length} rows could not be deleted.`);
      }

      if (entries.length < limit) {
        break;
      }
    }
  },

  /**
   * Check if a workflow ID has persisted state (can be resumed).
   *
   * @param store - Snapshot store
   * @param id - Workflow execution ID
   * @returns `true` if state exists, `false` otherwise (including on store errors)
   */
  async hasState(store: DurableStore, id: string): Promise<boolean> {
    try {
      const snapshot = await store.load(id);

      return snapshot !== null;
    } catch {
      return false;
    }
  },

  /**
   * Delete persisted state for a workflow (cancel resume capability).
   * Deleting is effectively an ack/reset: the workflow can no longer resume from that state.
   * If you delete while a run is in flight, the run continues; on success it may delete again (no-op) or save (recreating state).
   * For multi-worker safety, prefer deleting only when the workflow is not running or when you hold the lock.
   *
   * @param store - Snapshot store
   * @param id - Workflow execution ID
   * @returns `true` on success, `false` on store errors
   */
  async deleteState(store: DurableStore, id: string): Promise<boolean> {
    try {
      await store.delete(id);

      return true;
    } catch {
      return false;
    }
  },

  /**
   * Bulk delete persisted state for multiple workflow IDs (best-effort).
   * Use for admin/cleanup. Deletes in a loop with optional concurrency.
   *
   * @param store - Snapshot store
   * @param ids - Workflow execution IDs to delete
   * @param options - Optional concurrency and error handling
   * @returns Count of deleted entries and any errors when continueOnError is true
   */
  async deleteStates(
    store: DurableStore,
    ids: Array<string>,
    options: DeleteStatesOptions = {}
  ): Promise<DeleteStatesResult> {
    const { concurrency = 10, continueOnError = true } = options;

    if (ids.length === 0) {
      return { deleted: 0 };
    }

    const errors: Array<{ id: string; error: unknown }> = [];
    let deleted = 0;

    const run = async (id: string): Promise<void> => {
      try {
        await store.delete(id);
        deleted++;
      } catch (error) {
        if (continueOnError) {errors.push({ id, error });}
        else {throw error;}
      }
    };

    const limit = Math.max(1, concurrency || 1);

    for (let i = 0; i < ids.length; i += limit) {
      const batch = ids.slice(i, i + limit);
      await Promise.all(batch.map((id) => run(id)));
    }

    return errors.length > 0 ? { deleted, errors } : { deleted };
  },

  /**
   * List workflow IDs with persisted state.
   *
   * @param store - Snapshot store
   * @param options - Optional prefix and limit
   * @returns Array of { id, updatedAt } entries
   */
  async listPending(
    store: DurableStore,
    options?: { prefix?: string; limit?: number }
  ): Promise<Array<{ id: string; updatedAt: string }>> {
    try {
      return await store.list(options);
    } catch {
      return [];
    }
  },
};
