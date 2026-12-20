import type { SnapshotStore, WorkflowSnapshot } from "../persistence";
import type { StoreLoadResult, StoreSaveInput } from "../workflow/store-contract";

/**
 * The persistence contract `durable.run` accepts.
 *
 * Wider than `SnapshotStore`: the shipped adapters (awaitly-mongo,
 * awaitly-postgres, awaitly-libsql) save a snapshot *or* a ResumeState and
 * load either, which is what their doc comments have always promised. Typing
 * the option narrowly made every adapter need a cast at the call site.
 *
 * `durable.run` itself only ever writes snapshots. A value loaded under a
 * durable id that is not a snapshot is rejected by snapshot validation rather
 * than silently discarded, so a colliding id fails loudly instead of starting
 * the workflow over.
 */
export type DurableStore = Omit<SnapshotStore, "save" | "load"> & {
  save(id: string, state: StoreSaveInput): Promise<void>;
  load(id: string): Promise<StoreLoadResult>;
};

/**
 * Optional cross-process lock interface.
 * When a store implements this, durable.run uses it to ensure only one process
 * runs a given workflow ID at a time (when allowConcurrent is false).
 *
 * Uses a lease (TTL) + owner token so a crashed worker does not wedge a workflow
 * indefinitely. Release must verify the owner token so one process never
 * unlocks another's lease.
 *
 * Mid-run lock loss (e.g. lease expires during a long workflow) is handled
 * adapter-side; core assumes the lock is held until release in finally.
 * Adapters may implement heartbeats/renewal.
 */
export interface WorkflowLock {
  /**
   * Try to acquire a lease for the workflow ID.
   * @param id - Workflow execution ID
   * @param options - Optional TTL for the lease (adapter default if omitted)
   * @returns Owner token if acquired, null if already held by another
   */
  tryAcquire(
    id: string,
    options?: { ttlMs?: number }
  ): Promise<{ ownerToken: string } | null>;

  /**
   * Release the lease. Must verify owner token; no-op or ignore if token
   * does not match (e.g. lease already expired or taken by another).
   */
  release(id: string, ownerToken: string): Promise<void>;

  /**
   * Extend the lease for an already-held lock.
   * Returns true if renewed, false if lost.
   * Optional — when not implemented, no heartbeat runs. An engine then stops a job
   * that outlasts its lease. `durable.run` goes on, but changes nothing in the store
   * while another worker has the lease. Set `lockTtlMs` longer than the workflow takes.
   */
  renew?(id: string, ownerToken: string, options?: { ttlMs?: number }): Promise<boolean>;

  /**
   * Save `snapshot` under `rowId`, or delete that row when it is null, but only while `lease`
   * still belongs to its owner. Returns false, and changes nothing, when it does not. The check and
   * the write must be one operation, so that a write that was held up cannot land after another
   * worker has taken over. Optional: without it, such a late write can land. A store that finds out only
   * once it is connected that it cannot do this returns undefined, having changed nothing.
   */
  writeUnderLease?(
    lease: { id: string; ownerToken: string },
    rowId: string,
    snapshot: WorkflowSnapshot | null
  ): Promise<boolean | undefined>;
}

/** Rows with this prefix are awaitly's own, so an engine takes no job with such an id. */
export const RESERVED_ID_PREFIX = "__awaitly_";

/** What `id` starts with that awaitly keeps for its own rows. Results are kept under "idem:" and their key. */
export const reservedIn = (id: string): string | undefined =>
  [RESERVED_ID_PREFIX, "idem:"].find((prefix) => id.startsWith(prefix));

/**
 * Check if a store implements the optional WorkflowLock interface.
 */
export function hasWorkflowLock<S extends SnapshotStore | DurableStore>(
  store: S
): store is S & WorkflowLock {
  return (
    "tryAcquire" in store &&
    typeof store.tryAcquire === "function" &&
    "release" in store &&
    typeof store.release === "function"
  );
}
