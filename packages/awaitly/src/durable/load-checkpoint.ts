import { err, ok } from "../core";
import type { Err, Result } from "../core";
import { assertValidSnapshot, SnapshotFormatError } from "../persistence";
import type { JSONValue, WorkflowSnapshot } from "../persistence";
import type { StoreLoadResult } from "../workflow/store-contract";
import { isAnswered, isSavedFor, isText, SAVED_BY, SAVED_FOR, saveOf } from "./checkpoint";
import { leaseExpired } from "./errors";
import type { LeaseExpiredError, PersistenceError, VersionMismatchError } from "./errors";
import { LeaseLostError } from "./lease";
import type { RunLease } from "./lease";
import type { DurableStore } from "./store";
import type { DurableOptions } from "./types";

interface Loading extends Pick<DurableOptions, "id" | "onVersionMismatch"> {
  version: number;
  resumeFailedSteps: "crashed" | "all";
  store: DurableStore;
  lease: RunLease;
  /** Names the run that resumes from the checkpoint */
  runId: string;
  /** The name of its idempotency key */
  key: string | undefined;
  /** Gets each state of the checkpoint that is this run's. */
  ownSaves: Set<string | undefined>;
}

type Loaded<E> = Promise<Result<WorkflowSnapshot | null, E>>;

/** A value that is no snapshot is reported, rather than quietly restarting the workflow or being saved. */
function loadError(id: string, error: PersistenceError["cause"]): Err<PersistenceError> {
  const problem = error instanceof SnapshotFormatError ? "Invalid snapshot format" : "Failed to load state";

  return err({
    type: "PERSISTENCE_ERROR",
    operation: "load",
    workflowId: id,
    cause: error,
    message: `${problem} for workflow '${id}': ${error instanceof Error ? error.message : String(error)}`,
  });
}

function asSnapshot(id: string, value: StoreLoadResult): Result<WorkflowSnapshot, PersistenceError> {
  try {
    return ok(assertValidSnapshot(value));
  } catch (error) {
    return loadError(id, error);
  }
}

/** What the store has, unless the run that saved it has completed. */
async function readCheckpoint({ id, store, ownSaves }: Loading): Loaded<PersistenceError> {
  try {
    const stored = await store.load(id);
    ownSaves.add(saveOf(stored));

    if (!stored || (await isAnswered(store, stored))) {
      return ok(null);
    }

    return asSnapshot(id, stored);
  } catch (error) {
    return loadError(id, error);
  }
}

/** Snapshots without a version default to 1. */
const versionOf = ({ metadata }: WorkflowSnapshot): number => (Number.isFinite(metadata?.version) ? Number(metadata?.version) : 1);

/** `snapshot`, not to be migrated again when the run stops before its next save. */
const atVersion = (snapshot: WorkflowSnapshot, version: number): WorkflowSnapshot => ({
  ...snapshot,
  metadata: { ...snapshot.metadata, version },
});

/** The checkpoint as this version of the workflow can use it. */
async function forVersion(
  checkpoint: WorkflowSnapshot,
  { id, version, onVersionMismatch, lease, ownSaves }: Loading
): Loaded<VersionMismatchError | LeaseExpiredError | PersistenceError> {
  const storedVersion = versionOf(checkpoint);

  if (storedVersion === version) {
    return ok(checkpoint);
  }

  const resolution = (await onVersionMismatch?.({ id, storedVersion, requestedVersion: version })) ?? "throw";

  if (resolution === "throw") {
    return err({
      type: "VERSION_MISMATCH",
      workflowId: id,
      storedVersion,
      requestedVersion: version,
      currentVersion: version,
      message: `Workflow '${id}' has stored state at version ${storedVersion} but this run requested version ${version}. Migrate the stored state to the new version, or clear state for this id (e.g. durable.deleteState(store, '${id}')) and re-run.`,
    });
  }

  // Deciding can have outlasted the lease, and then the checkpoints can be another worker's.
  await lease.renew();

  if (lease.isOver()) {
    return leaseExpired(id);
  }

  if (resolution !== "clear") {
    const migrated = asSnapshot(id, resolution.migratedSnapshot);

    return migrated.ok ? ok(atVersion(migrated.value, version)) : migrated;
  }

  try {
    await lease.write(id, null);
    ownSaves.add(saveOf(null));
  } catch {
    // The run starts again all the same, and its first save replaces what is there.
  }

  return ok(null);
}

/** Note the run's key in the checkpoint. Once the run completes, that says it is done with, also if it cannot be deleted. */
async function forKey(
  checkpoint: WorkflowSnapshot,
  { id, key, runId, lease, ownSaves }: Loading
): Loaded<PersistenceError | LeaseExpiredError> {
  if (key === undefined || isSavedFor(checkpoint, key)) {
    return ok(checkpoint);
  }

  const noted = { ...checkpoint, metadata: { ...checkpoint.metadata, [SAVED_BY]: runId, [SAVED_FOR]: key } };

  try {
    await lease.write(id, noted);
    ownSaves.add(saveOf(noted));

    return ok(noted);
  } catch (error) {
    return error instanceof LeaseLostError
      ? leaseExpired(id)
      : err({
          type: "PERSISTENCE_ERROR",
          operation: "save",
          workflowId: id,
          cause: error,
          message: `Workflow '${id}' did not resume, because the store could not record which idempotency key its checkpoint is for (see cause).`,
        });
  }
}

/**
 * Remove the failed steps a resume must not restore.
 *
 * Shape drift is found by each step's place in `metadata.stepOrder` and `metadata.stepArgs`,
 * so a removed step keeps its place while a step after it is kept. Removed steps at the end
 * lose theirs, and the workflow can go on with other steps there.
 */
function pruneFailedSteps(snapshot: WorkflowSnapshot, policy: Loading["resumeFailedSteps"]): WorkflowSnapshot {
  const steps = Object.entries(snapshot.steps);
  const dropped = new Set(steps.filter(([, step]) => !step.ok && step.meta?.origin === "throw").map(([key]) => key));

  if (policy === "all" || dropped.size === 0) {
    return snapshot;
  }

  const { stepOrder, stepArgs } = snapshot.metadata ?? {};
  const length = Array.isArray(stepOrder) ? stepOrder.findLastIndex((key) => !isText(key) || !dropped.has(key)) + 1 : 0;
  const keptOf = (list: JSONValue | undefined) => (Array.isArray(list) ? list.slice(0, length) : list);

  return {
    ...snapshot,
    steps: Object.fromEntries(steps.filter(([key]) => !dropped.has(key))),
    metadata: { ...snapshot.metadata, stepOrder: keptOf(stepOrder), stepArgs: keptOf(stepArgs) },
  };
}

/** The checkpoint for a run to go on from, or null when it starts from the beginning. */
export async function loadCheckpoint(loading: Loading): Loaded<PersistenceError | VersionMismatchError | LeaseExpiredError> {
  const stored = await readCheckpoint(loading);

  if (!stored.ok || !stored.value) {
    return stored;
  }

  const current = await forVersion(stored.value, loading);

  if (!current.ok || !current.value) {
    return current;
  }

  const checkpoint = await forKey(current.value, loading);

  // Before its step order is read, so that shape drift is looked for in what the run uses.
  return checkpoint.ok && checkpoint.value ? ok(pruneFailedSteps(checkpoint.value, loading.resumeFailedSteps)) : checkpoint;
}
