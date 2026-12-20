import type { PersistenceError } from "../durable/errors";
import { startHeartbeat, withKeyLease } from "../durable/lease";
import { leasedViewOf, viewOf } from "../durable/runs";
import { hasWorkflowLock } from "../durable/store";
import type { DurableStore, WorkflowLock } from "../durable/store";
import type { DurableOptions } from "../durable/types";
import type { WorkflowSnapshot } from "../persistence";

/** A lease this engine took on a job. */
export interface HeldLease {
  ownerToken: string;
  /** When it ends, for a store that cannot renew it */
  endsAt?: number;
  /** Extend the lease. False when another worker has taken the job, or could have. */
  keep: () => Promise<boolean>;
  /** Save a row, or delete it when `snapshot` is null. False, with nothing changed, when the lease is gone. */
  write: (id: string, snapshot: WorkflowSnapshot | null) => Promise<boolean>;
  /** Whether the store refused or took the writes so far under the lease. If not, one that stalls can land after it is gone. */
  isAtomic: () => boolean;
  release: () => Promise<void>;
}

const put = (store: DurableStore, id: string, snapshot: WorkflowSnapshot | null): Promise<void> =>
  snapshot ? store.save(id, snapshot) : store.delete(id);

/** Take the lease on `id`, and on `key` if the job has one, and renew it until it is released. Null when another worker has it. */
export async function takeJobLease(
  store: DurableStore & WorkflowLock,
  { id, key }: { id: string; key: string | undefined },
  { lockTtlMs: ttlMs = 60_000, heartbeatIntervalMs = Math.floor(ttlMs / 3) }: Pick<DurableOptions, "lockTtlMs" | "heartbeatIntervalMs">
): Promise<HeldLease | null> {
  const lock = key === undefined ? store : withKeyLease(store, key);
  const expiresAt = Date.now() + ttlMs;
  const lease = await lock.tryAcquire(id, { ttlMs });

  if (!lease) {
    return null;
  }

  const { ownerToken } = lease;
  const renew = lock.renew?.bind(lock);
  let isAtomic = true;

  const keep = async () => (renew ? renew(id, ownerToken, { ttlMs }) : Date.now() < expiresAt);

  // A failed renewal shows at the next `keep`, before anything is written.
  const heartbeat = renew && startHeartbeat(() => { keep().catch(() => {}); }, heartbeatIntervalMs);

  return {
    ownerToken,
    ...(!renew && { endsAt: expiresAt }),
    keep,
    async write(rowId, snapshot) {
      const written = await lock.writeUnderLease?.({ id, ownerToken }, rowId, snapshot);

      if (written !== undefined) {
        return written;
      }

      isAtomic = false;

      if (!(await keep())) {
        return false;
      }

      await put(store, rowId, snapshot);

      return true;
    },
    isAtomic: () => isAtomic,
    release() {
      clearInterval(heartbeat);

      return lock.release(id, ownerToken);
    },
  };
}

/** Leases for a store that has none. They hold within one engine, as only one may use such a store. */
export function createLocalLeases(store: DurableStore): (id: string) => HeldLease | null {
  const held = new Set<string>();

  return (id) => {
    if (held.has(id)) {
      return null;
    }

    held.add(id);

    return {
      ownerToken: "",
      keep: () => Promise.resolve(true),
      // No other engine writes to this store, and this one waits for its own writes.
      isAtomic: () => true,
      async write(rowId, snapshot) {
        await put(store, rowId, snapshot);

        return true;
      },
      release() {
        held.delete(id);

        return Promise.resolve();
      },
    };
  };
}

/** What stores failed with during runs. Jobs that share a key can share a run, and then its error too. */
const storeFailures = new WeakSet<object>();

/** Whether a run could not go on because of its store. */
export const isStoreFailure = ({ cause }: PersistenceError): boolean => cause instanceof Object && storeFailures.has(cause);

async function attempt<T>(act: () => Promise<T>): Promise<T> {
  try {
    return await act();
  } catch (error) {
    // A store can reject with a string, which a WeakSet does not take.
    const failure = error instanceof Error ? error : new Error("The store failed", { cause: error });
    storeFailures.add(failure);
    throw failure;
  }
}

/** `store`, for a run of `job` whose leases, on the job and on its key, the engine already holds. */
export function storeFor(job: string, store: DurableStore, { ownerToken, keep, write }: HeldLease): DurableStore {
  const view: DurableStore = {
    save: (id, snapshot) => attempt(() => store.save(id, snapshot)),
    load: (id) => attempt(() => store.load(id)),
    // The engine deletes the job itself, after it has recorded that it ended.
    delete: async (id) => (id === job ? undefined : attempt(() => store.delete(id))),
    list: (options) => store.list(options),
    close: () => store.close(),
  };

  if (!hasWorkflowLock(store)) {
    return viewOf(store, view);
  }

  const leased: DurableStore & WorkflowLock = {
    ...view,
    tryAcquire: async () => ((await attempt(keep)) ? { ownerToken } : null),
    // The engine releases them, once the job's final state is saved.
    release: async () => {},
    renew: () => attempt(keep),
    writeUnderLease: (_lease, rowId, snapshot) => attempt(() => (rowId === job && !snapshot ? keep() : write(rowId, snapshot))),
  };

  return leasedViewOf(store, leased);
}
