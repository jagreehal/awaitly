import { LONGEST_TIMER } from "../clock";
import type { WorkflowSnapshot } from "../persistence";
import { RESERVED_ID_PREFIX } from "./store";
import type { DurableStore, WorkflowLock } from "./store";

/**
 * Where a run notes that its idempotency key is in use. Its lease has the same id. A workflow that was given
 * exactly this id before the prefix was reserved would share the row: the name is there to make that not happen.
 */
export const runningMarkerOf = (key: string): string => `${RESERVED_ID_PREFIX}idem_running__:${key}`;

/**
 * `lock`, for one run that also needs the lease on its idempotency key: another workflow
 * can have the same key. The run has both leases or neither.
 */
export function withKeyLease(lock: WorkflowLock, key: string): WorkflowLock {
  const keyId = runningMarkerOf(key);
  const renew = lock.renew?.bind(lock);
  const write = lock.writeUnderLease?.bind(lock);
  let keyToken = "";

  return {
    async tryAcquire(id, options) {
      const lease = await lock.tryAcquire(id, options);

      if (!lease) {
        return null;
      }

      try {
        const keyLease = await lock.tryAcquire(keyId, options);

        if (keyLease) {
          keyToken = keyLease.ownerToken;

          return lease;
        }
      } catch (error) {
        await lock.release(id, lease.ownerToken).catch(() => {});
        throw error;
      }

      await lock.release(id, lease.ownerToken);

      return null;
    },
    async release(id, ownerToken) {
      const released = await Promise.allSettled([lock.release(keyId, keyToken), lock.release(id, ownerToken)]);
      const failed = released.find((outcome) => outcome.status === "rejected");

      if (failed) {
        throw failed.reason;
      }
    },
    ...(renew && {
      async renew(id: string, ownerToken: string, options?: { ttlMs?: number }) {
        const renewed = await Promise.all([renew(id, ownerToken, options), renew(keyId, keyToken, options)]);

        return renewed.every(Boolean);
      },
    }),
    ...(write && {
      // The key's own rows go with its lease: another workflow can take that one alone.
      writeUnderLease: (lease: { id: string; ownerToken: string }, rowId: string, snapshot: WorkflowSnapshot | null) =>
        write(rowId === keyId || rowId === `idem:${key}` ? { id: keyId, ownerToken: keyToken } : lease, rowId, snapshot),
    }),
  };
}

/** Call `beat` every `ms`, or as rarely as a timer can. */
export const startHeartbeat = (beat: () => void, ms: number): ReturnType<typeof setInterval> =>
  setInterval(beat, Math.min(ms, LONGEST_TIMER));

/** A write that the store refused, or that was not tried, because another worker has the lease. */
export class LeaseLostError extends Error {
  constructor(id: string) {
    super(`Lease lost for workflow '${id}': its state is another worker's to save`);
  }
}

/** What lets one run change the stored state. */
export interface RunLease {
  /** Aborts when another worker has the lease. Only there when the lease can be renewed. */
  signal?: AbortSignal;
  renew: () => Promise<void>;
  isLost: () => boolean;
  /** Whether its time is up, so that it may be another worker's until it has been renewed. */
  hasEnded: () => boolean;
  /** Whether it is lost, or cannot be renewed and its time is up. */
  isOver: () => boolean;
  /** Whether this run may change the stored state. Takes a lease that ran out again, if it is free. */
  mayWrite: () => Promise<boolean>;
  /** Save a row, or delete it when `snapshot` is null. Throws LeaseLostError when the store refuses. */
  write: (rowId: string, snapshot: WorkflowSnapshot | null) => Promise<void>;
  release: () => Promise<void>;
}

const put = (store: DurableStore, rowId: string, snapshot: WorkflowSnapshot | null): Promise<void> =>
  snapshot ? store.save(rowId, snapshot) : store.delete(rowId);

/** For a run that takes no lease, so nothing keeps it from writing. */
export const withoutLease = (store: DurableStore): RunLease => ({
  renew: async () => {},
  isLost: () => false,
  hasEnded: () => false,
  isOver: () => false,
  mayWrite: () => Promise.resolve(true),
  write: (rowId, snapshot) => put(store, rowId, snapshot),
  release: async () => {},
});

interface LeaseOptions {
  id: string;
  key: string | undefined;
  ttlMs: number;
  heartbeatMs: number;
  /** Asked after a lease that ran out is taken again: another worker can have finished the work by then. */
  isStillNeeded: () => Promise<boolean>;
}

/** Take the lease on `id`, and on `key` if there is one, and renew it until it is released. Null when another worker has it. */
export async function takeLease(
  store: DurableStore & WorkflowLock,
  { id, key, ttlMs, heartbeatMs, isStillNeeded }: LeaseOptions
): Promise<RunLease | null> {
  const lock = key === undefined ? store : withKeyLease(store, key);
  const lost = new AbortController();
  let endsAt = Date.now() + ttlMs;
  let isNeeded = true;
  const taken = await lock.tryAcquire(id, { ttlMs });

  if (!taken) {
    return null;
  }

  let { ownerToken } = taken;
  const isLost = () => lost.signal.aborted;
  const hasEnded = () => Date.now() >= endsAt;
  const ranOut = () => !lock.renew && hasEnded();

  const renew = async () => {
    if (!lock.renew || isLost()) {
      return;
    }

    const nextEnd = Date.now() + ttlMs;

    try {
      if (!(await lock.renew(id, ownerToken, { ttlMs }))) {
        lost.abort(new Error("Lease expired"));
      }

      endsAt = nextEnd;
    } catch {
      lost.abort(new Error("Lease renewal failed"));
    }
  };

  /** False when another worker has it, or has already finished. */
  const retake = async () => {
    const nextEnd = Date.now() + ttlMs;

    try {
      // Frees it only if it is still this run's.
      await lock.release(id, ownerToken);
      const again = await lock.tryAcquire(id, { ttlMs });
      ownerToken = again?.ownerToken ?? ownerToken;
      isNeeded = await isStillNeeded();

      if (again) {
        endsAt = nextEnd;
      }

      // The look can have outlasted the new lease too, and then what it saw may be out of date.
      return again !== null && isNeeded && !ranOut();
    } catch {
      return false;
    }
  };

  const heartbeat = lock.renew && startHeartbeat(() => { void renew(); }, heartbeatMs);

  return {
    ...(lock.renew && { signal: lost.signal }),
    renew,
    isLost,
    hasEnded,
    isOver: () => isLost() || ranOut(),
    async mayWrite() {
      if (ranOut()) {
        return retake();
      }

      // A busy process can be past the end of its lease before its heartbeat runs.
      if (hasEnded()) {
        await renew();
      }

      return !isLost() && isNeeded;
    },
    async write(rowId, snapshot) {
      const written = await lock.writeUnderLease?.({ id, ownerToken }, rowId, snapshot);

      if (written === false) {
        // Nothing may be written from here on, unless a lease that cannot be renewed is taken again.
        endsAt = 0;

        if (lock.renew) {
          lost.abort(new Error("Lease expired"));
        }

        throw new LeaseLostError(id);
      }

      if (written === undefined) {
        // The store cannot tell whose lease it is, so go by what is known here.
        if (isLost()) {
          throw new LeaseLostError(id);
        }

        await put(store, rowId, snapshot);
      }
    },
    async release() {
      clearInterval(heartbeat);

      try {
        await lock.release(id, ownerToken);
      } catch {
        // The workflow's result is already known, and a lease that is not released runs out.
      }
    },
  };
}
