import { isWorkflowSnapshot } from "../persistence";
import type { JSONValue, WorkflowSnapshot } from "../persistence";
import type { StoreLoadResult } from "../workflow/store-contract";
import { takeLease, withoutLease } from "./lease";
import { hasWorkflowLock, RESERVED_ID_PREFIX } from "./store";
import type { DurableStore } from "./store";

export const isText = (value: JSONValue | undefined): value is string => typeof value === "string";

/** The metadata that says which run saved a checkpoint. Two workers can save in the same millisecond. */
export const SAVED_BY = `${RESERVED_ID_PREFIX}saved_by`;

/** Tells one save of a checkpoint from any other. Undefined when there is none. */
export const saveOf = (stored: StoreLoadResult): string | undefined =>
  isWorkflowSnapshot(stored) ? JSON.stringify([stored.metadata?.[SAVED_BY], stored.execution.lastUpdated]) : undefined;

/** The metadata that says which idempotency key a checkpoint's run had. */
export const SAVED_FOR = `${RESERVED_ID_PREFIX}saved_for`;

/** Runs what it is given one at a time, in order. A checkpoint has every step so far, so one that lands late would drop the steps after it. */
export function oneAtATime(): (act: () => Promise<void>) => Promise<void> {
  let last = Promise.resolve();

  return (act) => {
    const turn = last.then(act);
    last = turn.catch(() => {});

    return turn;
  };
}

/** Whether `stored` says that it is for `key`, or has no steps that could be replayed for another. */
export const isSavedFor = ({ steps, metadata }: WorkflowSnapshot, key: string): boolean =>
  metadata?.[SAVED_FOR] === key || Object.keys(steps).length === 0;

/** Says in a run's answer which checkpoints it can have left. It may not have saved any, and then it leaves the one it started from. */
export interface LeftBy {
  savedBy: string;
  /** As `saveOf` gives it */
  startedFrom: string | undefined;
}

/** Whether the run that saved `answer` left `stored`. Any of its saves can be the last that landed. */
function isLeftBy(answer: WorkflowSnapshot, stored: WorkflowSnapshot): boolean {
  const { savedBy, startedFrom } = answer.metadata ?? {};

  return (isText(savedBy) && savedBy === stored.metadata?.[SAVED_BY]) || startedFrom === saveOf(stored);
}

/** Whether the run that saved `stored` has completed, and only failed to delete it. Another run must not replay it. */
export async function isAnswered(store: DurableStore, stored: StoreLoadResult): Promise<boolean> {
  if (!isWorkflowSnapshot(stored)) {
    return false;
  }

  const key = stored.metadata?.[SAVED_FOR];
  const answer = isText(key) ? await store.load(`idem:${key}`) : null;

  return isWorkflowSnapshot(answer) && answer.execution.status === "completed" && isLeftBy(answer, stored);
}

/** Whether `stored` is an engine's job. */
export const isJob = (stored: StoreLoadResult): boolean => isWorkflowSnapshot(stored) && stored.metadata?.engineState !== undefined;

/** Whether `stored` is a checkpoint that the `durable.run` with this answer left. An engine's job is not: the engine removes it, once it has reported its end. */
const isLeftover = (stored: StoreLoadResult, answer: WorkflowSnapshot): boolean =>
  isWorkflowSnapshot(stored) &&
  stored.metadata?.[SAVED_BY] !== undefined &&
  !isJob(stored) &&
  isLeftBy(answer, stored);

/** Delete the checkpoint that the run with this answer left under `id`, unless another run has saved one since. */
export async function removeLeftover(
  store: DurableStore,
  { id, answer, ttlMs }: { id: string; answer: WorkflowSnapshot; ttlMs: number }
): Promise<void> {
  if (!isLeftover(await store.load(id), answer)) {
    return;
  }

  const lease = hasWorkflowLock(store)
    ? await takeLease(store, { id, key: undefined, ttlMs, heartbeatMs: Math.floor(ttlMs / 3), isStillNeeded: () => Promise.resolve(true) })
    : withoutLease(store);

  try {
    // Another run can have gone on from it before the lease was taken.
    if (lease && isLeftover(await store.load(id), answer)) {
      await lease.write(id, null);
    }
  } finally {
    await lease?.release();
  }
}
