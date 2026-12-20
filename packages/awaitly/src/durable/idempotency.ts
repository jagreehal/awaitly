import { err } from "../core";
import type { Result } from "../core";
import { isWorkflowSnapshot } from "../persistence";
import type { JSONValue, WorkflowSnapshot } from "../persistence";
import { removeLeftover } from "./checkpoint";
import type { LeftBy } from "./checkpoint";
import { leaseExpired } from "./errors";
import type { ConcurrentExecutionError, IdempotencyConflictError, LeaseExpiredError, PersistenceError } from "./errors";
import { inputRecord, jsonCopy, NOT_COMPARABLE, recordedInput } from "./json-values";
import { LeaseLostError, runningMarkerOf, startHeartbeat } from "./lease";
import type { RunLease } from "./lease";
import type { DurableStore } from "./store";
import type { DurableOptions } from "./types";

/**
 * Whether `marker` keeps workflow `id` from running. A key belongs to the workflow that first ran
 * with it, until that one completes. The same workflow may run again once its earlier run has ended.
 */
function isInUse({ execution, metadata }: WorkflowSnapshot, { id, usesLease, ttlMs }: Pick<KeyOptions, "id" | "usesLease" | "ttlMs">): boolean {
  const { workflowId, endsAt } = metadata ?? {};

  if (execution.status === "running") {
    // Without leases, a live run keeps moving `endsAt` on. Older versions do not save it, only when they started.
    const hasEnded = usesLease || Date.now() >= Number(endsAt ?? Date.parse(execution.lastUpdated) + ttlMs);

    return workflowId !== id || !hasEnded;
  }

  return execution.status === "failed" && workflowId !== undefined && workflowId !== id;
}

/** Only a run with the same key saves a result under it, so it is one that this run could have had. */
function isResultOf<R>(saved: JSONValue): saved is JSONValue & R {
  return typeof saved === "object" && saved !== null && "ok" in saved;
}

/** What a run returns when its key has been used before. */
type Answer<R> = R | Result<never, ConcurrentExecutionError | IdempotencyConflictError | PersistenceError>;

interface KeyOptions {
  key: string;
  /** The workflow that runs with it */
  id: string;
  input: DurableOptions["input"];
  store: DurableStore;
  usesLease: boolean;
  ttlMs: number;
}

/** One run's idempotency key, as the store has it. `R` is what the run returns. */
export interface RunKey<R> {
  name: string;
  inputJson: string | undefined;
  /** The error for a key that another run has used with another input than this run's. */
  conflictWith: (otherJson: JSONValue | undefined) => Result<never, IdempotencyConflictError> | undefined;
  /** The result a completed run saved under this key, if there is one. */
  savedResult: () => Promise<R | undefined>;
  /** What this run should return without running, or undefined when it should go ahead. */
  answer: () => Promise<Answer<R> | undefined>;
  /** Note that the key is in use, once this run has `lease`. */
  claim: (lease: RunLease, heartbeatMs: number) => KeyClaim<R>;
}

/** A run's note that its key is in use, and the result that replaces it. */
interface KeyClaim<R> {
  /** Returns what the run should return instead of running, if another one came first. */
  start: () => Promise<Answer<R> | Result<never, LeaseExpiredError | PersistenceError> | undefined>;
  /** Save the result, and which checkpoints can be left. When it is not saved and there is no error, running the same id again saves it. */
  finish: (result: Result<unknown, unknown>, left: LeftBy) => Promise<{ isSaved: boolean; error?: LeaseExpiredError | PersistenceError }>;
  /** The run is over. Without a lease, nothing but the note can say so. */
  end: () => Promise<void>;
}

export function runKey<R extends Result<unknown, unknown>>({ key, id, input, store, usesLease, ttlMs }: KeyOptions): RunKey<R> {
  const resultId = `idem:${key}`;
  // Kept apart from the result, so that a save that lands late cannot replace it.
  const markerId = runningMarkerOf(key);
  const ownInput = inputRecord(input);
  const { inputJson } = ownInput;

  const load = async () => {
    const saved = await store.load(resultId);
    const isResult = isWorkflowSnapshot(saved) && saved.execution.status === "completed";
    // Older versions saved both under the first id, so a marker left there says less than a newer one.
    const marker = isResult ? saved : (await store.load(markerId)) ?? saved;

    if (marker !== null && !isWorkflowSnapshot(marker)) {
      throw new TypeError(`The row for idempotency key '${key}' is not a snapshot`);
    }

    return marker;
  };

  const resultIn = (marker: WorkflowSnapshot | null) => {
    if (marker?.execution.status !== "completed" || marker.metadata?.finalResult === undefined) {
      return undefined;
    }

    const saved = marker.metadata.finalResult;

    return isResultOf<R>(saved) ? structuredClone(saved) : undefined;
  };

  const conflictWith: RunKey<R>["conflictWith"] = (otherJson) => {
    if (inputJson === undefined || otherJson === undefined || (otherJson === inputJson && inputJson !== NOT_COMPARABLE)) {
      return undefined;
    }

    return err({
      type: "IDEMPOTENCY_CONFLICT",
      idempotencyKey: key,
      workflowId: id,
      message: `Idempotency key '${key}' already used with different input for workflow '${id}'.`,
    });
  };

  const answerIn = (marker: WorkflowSnapshot | null): Answer<R> | undefined => {
    if (!marker) {
      return undefined;
    }

    const conflict = conflictWith(recordedInput(marker));

    if (conflict) {
      return conflict;
    }

    if (isInUse(marker, { id, usesLease, ttlMs })) {
      return err({
        type: "CONCURRENT_EXECUTION",
        workflowId: id,
        message: `Idempotency key '${key}' is in use by workflow '${marker.metadata?.workflowId ?? id}', which has not completed.`,
        reason: "cross-process",
      });
    }

    return resultIn(marker);
  };

  const loadFailed = (error: PersistenceError["cause"]) =>
    err({
      type: "PERSISTENCE_ERROR" as const,
      operation: "load" as const,
      workflowId: id,
      cause: error,
      message: `Failed to load idempotency record for workflow '${id}': ${error instanceof Error ? error.message : String(error)}`,
    });

  const isOwn = (marker: WorkflowSnapshot | null): boolean =>
    marker !== null && marker.execution.status !== "completed" && marker.metadata?.workflowId === id;

  return {
    name: key,
    inputJson,
    conflictWith,
    savedResult: async () => resultIn(await load()),
    async answer() {
      try {
        const marker = await load();

        // The run that completed can have failed to delete its checkpoints, or crashed first. Those of another id are left to that one.
        if (marker && resultIn(marker) !== undefined && marker.metadata?.workflowId === id) {
          await removeLeftover(store, { id, answer: marker, ttlMs }).catch(() => {});
        }

        return answerIn(marker);
      } catch (error) {
        // The work can have been done before, so it is not done without knowing.
        return loadFailed(error);
      }
    },
    claim(lease, heartbeatMs) {
      let mustEnd = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      let lastSave = Promise.resolve();

      const writeMarker = (status: "running" | "failed" = "running"): Promise<void> =>
        lease.write(markerId, {
          formatVersion: 1,
          steps: {},
          execution: { status, lastUpdated: new Date().toISOString() },
          metadata: {
            workflowId: id,
            idempotencyKey: key,
            ...ownInput,
            ...(!usesLease && { endsAt: Date.now() + ttlMs }),
          },
        });

      /** Best effort, once the key is known to be this run's. */
      const saveMarker = (status?: "running" | "failed"): Promise<void> => writeMarker(status).catch(() => {});

      /** Take the key, or say why the run may not start: after a crash, another workflow could take a key that is not marked, and do the work again. */
      const takeKey = async (): Promise<Result<never, LeaseExpiredError | PersistenceError> | undefined> => {
        try {
          await writeMarker();

          return undefined;
        } catch (error) {
          if (error instanceof LeaseLostError) {
            return leaseExpired(id);
          }

          return err({
            type: "PERSISTENCE_ERROR",
            operation: "save",
            workflowId: id,
            cause: error,
            message: `Workflow '${id}' did not start, because the store could not record that it uses idempotency key '${key}' (see cause).`,
          });
        }
      };

      const stopTimer = async () => {
        clearInterval(timer);
        // So that a save still on its way cannot replace what is written next.
        await lastSave;
      };

      return {
        async start() {
          if (!usesLease) {
            const refusal = await takeKey();

            if (refusal) {
              // The save can have landed all the same, and no run would move its end on.
              const marker = await load().catch(() => null);

              if (isOwn(marker) && marker?.execution.status === "running") {
                await saveMarker("failed");
              }
            } else {
              mustEnd = true;
              timer = startHeartbeat(() => { lastSave = lastSave.then(() => saveMarker()); }, heartbeatMs);
            }

            return refusal;
          }

          try {
            // Another worker can have run it between our first look and our lease.
            const marker = await load();
            const answer = answerIn(marker);

            if (answer) {
              return answer;
            }

            // The look can have outlasted the lease, so another worker can have run it by now.
            await lease.renew();

            if (lease.isOver()) {
              return leaseExpired(id);
            }

            return isOwn(marker) ? undefined : await takeKey();
          } catch (error) {
            return loadFailed(error);
          }
        },
        async finish(result, left) {
          await stopTimer();
          let finalResult: JSONValue;

          // Checked here and not left to the store, as one in memory would take anything.
          try {
            finalResult = jsonCopy(result);
          } catch (error) {
            return {
              isSaved: false,
              error: {
                type: "PERSISTENCE_ERROR",
                operation: "save",
                workflowId: id,
                cause: error,
                message: `Workflow '${id}' finished, but its result cannot be saved under idempotency key '${key}', because JSON cannot hold all of it (see cause). Return JSON values, then run the same id again: its saved steps are not repeated.`,
              },
            };
          }

          const now = new Date().toISOString();

          try {
            await lease.write(resultId, {
              formatVersion: 1,
              steps: {},
              execution: { status: "completed", lastUpdated: now, completedAt: now },
              metadata: { workflowId: id, idempotencyKey: key, ...ownInput, finalResult, ...left },
            });
          } catch (error) {
            // The workflow succeeded, so its caller gets the result unless the work is another worker's now.
            return { isSaved: false, ...(error instanceof LeaseLostError && { error: leaseExpired(id).error }) };
          }

          mustEnd = false;
          // The result is read first, so a row left here does no harm.
          await lease.write(markerId, null).catch(() => {});

          return { isSaved: true };
        },
        async end() {
          await stopTimer();

          if (mustEnd) {
            await saveMarker("failed");
          }
        },
      };
    },
  };
}
