import { randomUUID } from "node:crypto";
import { hasLostLease, isConcurrentExecution, isLeaseExpired, isPersistenceError } from "../durable/errors";
import { runningMarkerOf } from "../durable/lease";
import { runsOn } from "../durable/runs";
import { hasWorkflowLock, RESERVED_ID_PREFIX } from "../durable/store";
import type { DurableStore } from "../durable/store";
import type { JSONValue, WorkflowSnapshot } from "../persistence";
import { isResumeState } from "../workflow/guards";
import { isText } from "../durable/checkpoint";
import { createLocalLeases, isStoreFailure, storeFor, takeJobLease } from "./job-lease";
import type { HeldLease } from "./job-lease";
import type { EngineEvent, EngineOptions, WorkflowRegistration } from "./types";

/**
 * A store cannot refuse a save from a worker that lost its lease, so one that lands late can bring an
 * ended job back as "running". A record with this prefix and the job's enqueue id says that it has ended.
 */
const ENDED = `${RESERVED_ID_PREFIX}engine_ended__:`;

/**
 * A job enqueued while another with its id was running waits in a row of its own until that one has ended.
 * Nothing replaces that row, so it needs no lease.
 */
const NEXT = `${RESERVED_ID_PREFIX}engine_next__:`;

/** What the ids of awaitly's own rows start with. Older versions let a job have another id with the reserved prefix. */
const NOT_JOBS = [ENDED, NEXT, runningMarkerOf(""), "idem:"];

/** The metadata that tells a job from an earlier one with the same id. */
export const ENQUEUE_ID = `${RESERVED_ID_PREFIX}enqueue_id`;

/** The metadata that names the row a job waited in. Jobs carry the caller's metadata too, so it has a reserved name, which `enqueue` does not let them set. */
export const WAITED_IN = `${RESERVED_ID_PREFIX}waited_in`;

/** The metadata that says a job had to wait for an earlier one. Once it has its place, later jobs still wait for it. */
export const HAD_TO_WAIT = `${RESERVED_ID_PREFIX}had_to_wait`;

/** What the rows that jobs with this id wait in start with. Once encoded, the id has no ":". Any text can be an id, so nothing else is encoded. */
const waitingRows = (id: string): string => `${NEXT}${id.replaceAll(/[%:]/g, encodeURIComponent)}:`;

/** The id of the job in a waiting row. */
const waitingId = (rowId: string): string =>
  rowId.slice(NEXT.length, rowId.lastIndexOf(":")).replaceAll(/%(?:25|3A)/g, decodeURIComponent);

/** How long a record of an ended job is kept: longer than any save can take. */
const ENDED_KEPT_MS = 60 * 60_000;

/** The `limit` that lists every row. Without one, stores give the newest 100. */
export const EVERY_ENTRY = 2 ** 31 - 1;

type EndState = "completed" | "failed";

type FailedRun = Pick<Extract<EngineEvent, { type: "workflow_failed" }>, "error">;

const isFromStore = (error: FailedRun["error"]): boolean => isPersistenceError(error) && isStoreFailure(error);

type StoreEntries = Awaited<ReturnType<DurableStore["list"]>>;

/** A job to take. Its row can change until this engine has its lease. */
interface Candidate {
  id: string;
  workflowName: string;
  key: string | undefined;
  /** The row of the job that is next under this id */
  waitsIn: string | undefined;
  /** The job in its place is one that no engine will finish, so the next one takes that. */
  isAbandoned: boolean;
}

/** A job this engine may run. */
export interface Claim extends Omit<Candidate, "waitsIn" | "isAbandoned">, Pick<HeldLease, "endsAt" | "keep" | "write" | "release"> {
  snapshot: WorkflowSnapshot;
  store: DurableStore;
}

/** The job's idempotency key. An empty one is none, as in `durable.run`. */
function keyOf(snapshot: WorkflowSnapshot | null): string | undefined {
  const key = snapshot?.metadata?.idempotencyKey;

  return isText(key) && key !== "" ? key : undefined;
}

function endedRow({ metadata }: WorkflowSnapshot): string {
  const enqueueId = metadata?.[ENQUEUE_ID];

  // Older versions did not save one, so `upToDate` does, before the job runs.
  return `${ENDED}${isText(enqueueId) ? enqueueId : ""}`;
}

/** Whether a stored job is still to be run to its end, by this engine or another. */
const isPending = (snapshot: WorkflowSnapshot | null): boolean =>
  snapshot?.metadata?.engineState === "queued" || snapshot?.metadata?.engineState === "running";

/**
 * A job as this engine runs it. One without steps can run as any `version` of its workflow, so it gets this
 * engine's. Older versions did not save what tells it from other jobs.
 */
const upToDate = ({ metadata, ...job }: WorkflowSnapshot, version: number | undefined): WorkflowSnapshot => ({
  ...job,
  metadata: {
    ...metadata,
    ...(Object.keys(job.steps).length === 0 && { version }),
    [ENQUEUE_ID]: metadata?.[ENQUEUE_ID] ?? randomUUID(),
  },
});

const hasItsTurn = (job: WorkflowSnapshot | null): boolean => isPending(job) && job?.metadata?.[HAD_TO_WAIT] === true;

export const withEngineState = (snapshot: WorkflowSnapshot, engineState: string): WorkflowSnapshot => ({
  ...snapshot,
  metadata: { ...snapshot.metadata, engineState },
});

/** The row that job `id` waited in, if it did. In an older version's job the name can be the caller's, for anything. */
function waitedIn(id: string, job: WorkflowSnapshot | null): string | undefined {
  const rowId = job?.metadata?.[WAITED_IN];

  return isText(rowId) && rowId.startsWith(waitingRows(id)) ? rowId : undefined;
}

async function leaveWaitingRow(id: string, job: WorkflowSnapshot | null, write: HeldLease["write"]): Promise<void> {
  const rowId = waitedIn(id, job);

  if (rowId !== undefined) {
    await write(rowId, null);
  }
}

/** Whether the job in its place is the one to run, and not only there because it was running in a crash. */
const isToBeRun = (candidate: Candidate, stored: WorkflowSnapshot | null): boolean =>
  isPending(stored) && !(candidate.isAbandoned && stored?.metadata?.engineState === "running");

interface JobQueue {
  /** Save a new job, in place of one with the same id that has not started, or has ended. */
  add: (id: string, snapshot: WorkflowSnapshot) => Promise<void>;
  claimFrom: (entries: StoreEntries) => AsyncGenerator<Claim, void>;
  /** Remove a job that succeeded. Returns whether this worker is the one to report it. */
  finish: (job: Claim) => Promise<boolean>;
  /** Stop a job whose run failed. Returns whether this worker is the one to report it. */
  stop: (job: Claim, failed: FailedRun) => Promise<boolean>;
  forgetEnded: (entries: StoreEntries) => Promise<void>;
}

/** An engine's jobs, as rows in its store. Decides which one to run next and how each one ends. */
export function createJobQueue(
  { store, workflows }: Pick<EngineOptions, "store" | "workflows">,
  reportError: NonNullable<EngineOptions["onError"]>
): JobQueue {
  /** Jobs this engine saw, but could not take or finish. Newer rows can hide them from the next look. */
  const unfinished = new Set<string>();
  /** Every other look starts with those, so that neither they nor new jobs take every place. */
  let startsWithUnfinished = false;
  /** How jobs ended that are still stored and have no record, by `endedRow`. */
  const endedHere = new Map<string, EndState>();
  const takeLocalLease = createLocalLeases(store);

  /** A stored row. A store can also have the state of `createWorkflow` runs, which are no jobs. */
  async function load(id: string): Promise<WorkflowSnapshot | null> {
    const stored = await store.load(id);

    return isResumeState(stored) ? null : stored;
  }

  /** The lease on a job and on its key. Null when a worker is running either. */
  async function leaseOn(id: string, key?: string, defaults: WorkflowRegistration["durableDefaults"] = {}): Promise<HeldLease | null> {
    return hasWorkflowLock(store) ? takeJobLease(store, { id, key }, defaults) : takeLocalLease(id);
  }

  /**
   * Whether a job that is marked "running", but whose lease is free, was left by a worker that crashed.
   * Without leases it looks the same as one another worker is running, so leave it, unless this
   * engine ran it: that run is over, as a tick waits for its jobs. Engines before this one marked
   * jobs "processing" and kept that for failed ones, so those are not run again.
   */
  const isLeftBehind = (id: string, snapshot: WorkflowSnapshot | null): boolean =>
    snapshot?.metadata?.engineState === "running" && (hasWorkflowLock(store) || unfinished.has(id));

  /** Whether a job was running when this store's only engine crashed. Without leases it is not run again, and must not hold up the next ones. */
  const isAbandoned = (id: string, snapshot: WorkflowSnapshot | null): boolean =>
    snapshot?.metadata?.engineState === "running" && !isLeftBehind(id, snapshot);

  /**
   * Put a new job in its place, unless one that a worker left behind is there: that is finished first,
   * from its last saved step. Jobs that already wait go first too. Returns whether it is there.
   */
  async function place(id: string, snapshot: WorkflowSnapshot, { write, isAtomic }: HeldLease): Promise<boolean> {
    const replaced = await load(id);

    const ownRow = waitedIn(id, replaced);
    const othersWait = (await waitingFor(id)).some((row) => row !== ownRow);

    if (isLeftBehind(id, replaced) || othersWait || (hasItsTurn(replaced) && !isAbandoned(id, replaced))) {
      return false;
    }

    await leaveWaitingRow(id, replaced, write);

    if (!(await write(id, snapshot))) {
      return false;
    }

    if (!isAtomic()) {
      // A late save of an earlier job can still replace this one, so keep a copy where none can land.
      // The job is stored and will run without it, so the caller is not told that enqueueing failed.
      await saveWaiting(id, snapshot).then((rowId) => bringForward(id, rowId, write)).catch(reportError);
    }

    return true;
  }

  /** The rows of the jobs that wait for this id, the first to run first. */
  async function waitingFor(id: string): Promise<Array<string>> {
    const rows = await store.list({ prefix: waitingRows(id), limit: EVERY_ENTRY });

    return rows.map((row) => row.id).toSorted();
  }

  /** Save a job in a row of its own, behind those that wait already. They are counted, as clocks differ and can go back. */
  async function saveWaiting(id: string, snapshot: WorkflowSnapshot): Promise<string> {
    const last = (await waitingFor(id)).at(-1)?.slice(waitingRows(id).length) ?? "";
    const place = (Number.parseInt(last, 10) || 0) + 1;
    const rowId = `${waitingRows(id)}${String(place).padStart(12, "0")}-${randomUUID()}`;
    await store.save(rowId, snapshot);

    return rowId;
  }

  async function add(id: string, snapshot: WorkflowSnapshot): Promise<void> {
    const lease = await leaseOn(id);

    try {
      if (lease && (await place(id, snapshot, lease))) {
        return;
      }
    } finally {
      await lease?.release().catch(reportError);
    }

    await saveWaiting(id, { ...snapshot, metadata: { ...snapshot.metadata, [HAD_TO_WAIT]: true } });
  }

  /** The workflow to run for a stored job, or undefined when there is nothing for this engine to do. */
  function runnable(id: string, snapshot: WorkflowSnapshot | null): string | undefined {
    const { engineState, workflowName } = snapshot?.metadata ?? {};
    const registered = isText(workflowName) && Object.hasOwn(workflows, workflowName) ? workflowName : undefined;

    return engineState === "queued" || isLeftBehind(id, snapshot) ? registered : undefined;
  }

  /**
   * Note that a job has ended, for `endedAs`. Only engines that share a store need it. False when the job
   * is another worker's by now, so exactly one worker reports the end.
   */
  async function recordEnd(job: Claim, engineState: EndState): Promise<boolean> {
    if (!hasWorkflowLock(store)) {
      return job.keep();
    }

    return job.write(endedRow(job.snapshot), {
      formatVersion: 1,
      steps: {},
      execution: { status: "completed", lastUpdated: new Date().toISOString() },
      metadata: { engineState, jobId: job.id },
    });
  }

  /** How a job has ended, if it has. */
  async function endedAs(snapshot: WorkflowSnapshot): Promise<EndState | undefined> {
    const record = await load(endedRow(snapshot));

    if (!record) {
      return endedHere.get(endedRow(snapshot));
    }

    return record.metadata?.engineState === "failed" ? "failed" : "completed";
  }

  /** A new job with the same id can have another key or workflow, and the lease was not taken for that one. */
  const isSameJob = ({ id, workflowName, key }: Candidate, current: WorkflowSnapshot | null): boolean =>
    runnable(id, current) === workflowName && keyOf(current) === key;

  /**
   * The job as it is now that this worker has its lease, or null when there is nothing left to run.
   * A job that a late save brought back is put back as it ended.
   */
  async function currentJob(candidate: Candidate, write: HeldLease["write"]): Promise<WorkflowSnapshot | null> {
    const { id, waitsIn } = candidate;
    const stored = await load(id);
    const ended = stored && isPending(stored) ? await endedAs(stored) : undefined;

    if (stored && ended !== undefined) {
      await putAway({ id, snapshot: stored, write }, ended);
      endedHere.delete(endedRow(stored));
    }

    const current = ended === undefined && isToBeRun(candidate, stored) ? stored : await bringForward(id, waitsIn, write);

    return isSameJob(candidate, current) && !(await mustWaitForKey(id, candidate.key)) ? current : null;
  }

  /**
   * Put the job that waits in `rowId` in its place, now that no other is left to run there. Returns it.
   * It keeps its waiting row until it has ended: if that went now and the process crashed, nothing
   * would say whether the job had been given its place.
   */
  async function bringForward(id: string, rowId: string | undefined, write: HeldLease["write"]): Promise<WorkflowSnapshot | null> {
    const waiting = rowId === undefined ? null : await load(rowId);

    if (rowId === undefined || !waiting) {
      return null;
    }

    // It can have run from its place before this row was saved.
    if ((await endedAs(waiting)) !== undefined) {
      await write(rowId, null);

      return null;
    }

    const next = { ...waiting, metadata: { ...waiting.metadata, [WAITED_IN]: rowId } };

    return (await write(id, next)) ? next : null;
  }

  /** The workflow that the store says is using this key, if it has no answer yet. */
  async function userOfKey(key: string): Promise<JSONValue | undefined> {
    const saved = await load(`idem:${key}`);

    if (saved?.execution.status === "completed") {
      return undefined;
    }

    // Older versions kept the note that a key is in use where its answer goes.
    return ((await load(runningMarkerOf(key))) ?? saved)?.metadata?.workflowId;
  }

  /** Whether the job's key, if it has one, is its own to finish with. One that another workflow has does not come free. */
  const hasKey = async ({ id, key }: Claim): Promise<boolean> => key === undefined || (await userOfKey(key)) === id;

  /** Whether another job with this key crashed, and will be run again. Its answer is for this job too. */
  async function mustWaitForKey(id: string, key: string | undefined): Promise<boolean> {
    // Without leases, a job that crashed is not run again.
    if (!hasWorkflowLock(store) || key === undefined) {
      return false;
    }

    const owner = await userOfKey(key);

    if (!isText(owner) || owner === id) {
      return false;
    }

    // Its id can have been used again since, for a job with another key.
    const job = await load(owner);

    return job !== null && isPending(job) && keyOf(job) === key && (await endedAs(job)) === undefined;
  }

  /** Take the job, unless another worker has it, or has another job with its idempotency key. */
  async function claim(candidate: Candidate): Promise<Claim | null> {
    const { id, workflowName, key } = candidate;
    const { durableDefaults } = workflows[workflowName];
    const lease = await leaseOn(id, key, durableDefaults);

    if (!lease) {
      return null;
    }

    const { endsAt, keep, write, release } = lease;

    try {
      const current = await currentJob(candidate, write);

      if (current) {
        return { id, workflowName, key, snapshot: upToDate(current, durableDefaults?.version), store: storeFor(id, store, lease), endsAt, keep, write, release };
      }
    } catch (error) {
      await release();
      throw error;
    }

    await release();

    return null;
  }

  /** Take a job that has ended off the queue. A failed one keeps its state, so it can be resumed by hand. */
  async function putAway({ id, snapshot: job, write }: Pick<Claim, "id" | "snapshot" | "write">, ended: EndState): Promise<void> {
    await leaveWaitingRow(id, job, write);

    if (ended === "completed") {
      await write(id, null);

      return;
    }

    const snapshot = await load(id);

    if (snapshot) {
      await write(id, withEngineState(snapshot, "failed"));
    }
  }

  /** Record that a job has ended and put it away. Returns whether this worker is the one to report it. */
  async function endJob(job: Claim, ended: EndState): Promise<boolean> {
    // In this order: a crash in between leaves a job that is known to have ended.
    if (!(await recordEnd(job, ended))) {
      return false;
    }

    try {
      // If that outlasted the lease, the row can be a new job's. The record lets any worker clean up this one.
      await putAway(job, ended);
      unfinished.delete(job.id);
    } catch (error) {
      if (!hasWorkflowLock(store)) {
        endedHere.set(endedRow(job.snapshot), ended);
      }

      // The next tick only cleans up, so this is the time to report the end.
      reportError(error);
    }

    return true;
  }

  /**
   * Remove a job that succeeded. It stays, with its checkpoints, when its answer could not be saved
   * under its key: a later run replays them and saves it. Returns whether this worker is the one to
   * report that the job completed.
   */
  async function finish(job: Claim): Promise<boolean> {
    const answered = job.key === undefined || (await load(`idem:${job.key}`))?.execution.status === "completed";

    return answered && endJob(job, "completed");
  }

  /**
   * Without leases, the key can still say that this engine's last run goes on, when its end could not be
   * saved either. Its time runs out, and then a later tick finishes the job.
   */
  async function isRefusedForNow(job: Claim, error: FailedRun["error"]): Promise<boolean> {
    const isRefused = isConcurrentExecution(error) && error.workflowId === job.id;

    return isRefused && !hasWorkflowLock(store) && job.snapshot.metadata?.engineState === "running" && hasKey(job);
  }

  /** Stop a job whose run failed. Returns whether this worker is the one to report it. */
  async function stop(job: Claim, { error }: FailedRun): Promise<boolean> {
    // The workflow can also return these errors from a run of its own, with another id, and that is how it failed.
    if (isLeaseExpired(error) && hasLostLease(job.id, error)) {
      // It is still to be run to its end, and reported then.
      reportError(error);

      return false;
    }

    // That the store could not be read or written says nothing about the job, so it stays to be run again.
    if (isFromStore(error)) {
      reportError(error);

      return false;
    }

    if (await isRefusedForNow(job, error)) {
      return false;
    }

    // Once a lease is lost, the job is another worker's to update and to report. If that is the one on
    // the key, the error can come from the worker that has it now.
    return (await job.keep()) && endJob(job, "failed");
  }

  /** Whether `rowId` has the record of an ended job that is not stored as one to run, in its place or waiting. If it is, only the record says that it has ended. */
  async function canForget(rowId: string): Promise<boolean> {
    const jobId = (await load(rowId))?.metadata?.jobId;

    // Older versions let a workflow have an id like a record's.
    if (!isText(jobId)) {
      return false;
    }

    const jobs = await Promise.all([jobId, ...(await waitingFor(jobId))].map((id) => load(id)));

    return jobs.every((job) => job === null || !isPending(job) || endedRow(job) !== rowId);
  }

  /** Delete the records of jobs that ended too long ago for a late save to matter. */
  async function forgetEnded(entries: StoreEntries): Promise<void> {
    const before = Date.now() - ENDED_KEPT_MS;
    const old = entries.filter(({ id, updatedAt }) => id.startsWith(ENDED) && Date.parse(updatedAt) < before);

    for (const { id } of old) {
      try {
        if (await canForget(id)) {
          await store.delete(id);
        }
      } catch (error) {
        reportError(error);
      }
    }
  }

  /** Whether a stored job is still to be run, as far as needs to be known here: `claim` looks again at one that this engine can run. */
  const isOpen = async (id: string, snapshot: WorkflowSnapshot): Promise<boolean> =>
    isPending(snapshot) && (runnable(id, snapshot) !== undefined || (await endedAs(snapshot)) === undefined);

  /** The first job to run from these rows. Those of ended jobs go, as they would hold up the ones behind them. */
  async function firstWaiting(id: string, rowIds: Array<string>): Promise<{ waitsIn: string; snapshot: WorkflowSnapshot } | undefined> {
    for (const waitsIn of rowIds) {
      const snapshot = await load(waitsIn);

      // Older versions let a workflow have an id like this row's.
      if (!snapshot || !isPending(snapshot)) {
        continue;
      }

      if (await isOpen(id, snapshot)) {
        return { waitsIn, snapshot };
      }

      await store.delete(waitsIn).catch(reportError);
    }

    return undefined;
  }

  /** The job to run next under this id: the one in its place, or else the first that waits for it. */
  async function nextJob(id: string, hasWaitingRows: boolean): Promise<Pick<Candidate, "waitsIn" | "isAbandoned"> & { snapshot: WorkflowSnapshot | null }> {
    const stored = await load(id);
    const abandoned = isAbandoned(id, stored);
    const ownRow = abandoned && hasWaitingRows ? waitedIn(id, stored) : undefined;
    const rowIds = (hasWaitingRows ? await waitingFor(id) : []).filter((row) => row !== ownRow);

    if (ownRow !== undefined) {
      await store.delete(ownRow);
    }

    // One that has ended can still be stored as running, when it could not be deleted.
    const isLeft = stored !== null && !abandoned && (await isOpen(id, stored));
    const next = isLeft ? undefined : await firstWaiting(id, rowIds);

    return { ...(next ?? { waitsIn: rowIds.at(0), snapshot: stored }), isAbandoned: abandoned };
  }

  /** Claim the job with this id, or else the first that waits for it. Null when there is none for this engine. */
  async function claimNext(id: string, hasWaitingRows: boolean): Promise<Claim | null> {
    const { snapshot, ...next } = await nextJob(id, hasWaitingRows);
    const workflowName = runnable(id, snapshot);

    if (!snapshot || workflowName === undefined) {
      unfinished.delete(id);

      return null;
    }

    // Last, so that the next look starts with another one.
    unfinished.delete(id);
    unfinished.add(id);

    // A run can outlast its lease. While it goes on in this process, a second one would only be refused.
    if (runsOn(store).ids.has(id)) {
      return null;
    }

    return claim({ id, workflowName, key: keyOf(snapshot), ...next });
  }

  /** Claim the jobs among `entries`, one each time the caller asks for another. */
  async function* claimFrom(entries: StoreEntries): AsyncGenerator<Claim, void> {
    const waitedFor = new Set(entries.filter(({ id }) => id.startsWith(NEXT)).map(({ id }) => waitingId(id)));
    // Oldest first, or new jobs could take every place. Stores list the newest first.
    const others = [...entries.map((entry) => entry.id).toReversed(), ...waitedFor].filter((id) => !unfinished.has(id));
    startsWithUnfinished = !startsWithUnfinished;
    const ids = new Set(startsWithUnfinished ? [...unfinished, ...others] : [...others, ...unfinished]);

    for (const id of ids) {
      if (NOT_JOBS.some((prefix) => id.startsWith(prefix))) {
        continue;
      }

      let job: Claim | null = null;

      try {
        job = await claimNext(id, waitedFor.has(id));
      } catch (error) {
        // One job that cannot be claimed must not keep the others from running.
        reportError(error);
      }

      if (job) {
        yield job;
      }
    }
  }

  return { add, claimFrom, finish, stop, forgetEnded };
}
