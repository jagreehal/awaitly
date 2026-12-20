import { ok } from "../core";
import type { AsyncResult } from "../core";
import type { JSONValue, SnapshotStore, WorkflowSnapshot } from "../persistence";
import { createMemorySnapshotStore } from "./memory-store";
import type { WorkflowLock } from "./store";

export function memoryStore(): SnapshotStore & { seed: (id: string, snapshot: WorkflowSnapshot) => void } {
  const store = createMemorySnapshotStore();

  return { ...store, seed: (id, snapshot) => { void store.save(id, snapshot); } };
}

/** A snapshot as the idempotency marker writes it. */
export const idemSnapshot = (status: "running" | "completed" | "failed", metadata: Record<string, JSONValue> = {}): WorkflowSnapshot => ({
  formatVersion: 1,
  steps: {},
  execution: { status, lastUpdated: new Date().toISOString() },
  metadata,
});

export const deps = {
  work: (): AsyncResult<string, never> => Promise.resolve(ok("done")),
};

type RenewableLock = Required<Omit<WorkflowLock, "writeUnderLease">>;

/** `store`, with its leases in `leases`. */
export const lockedBy = (store: SnapshotStore, leases: Map<string, string>): RenewableLock & SnapshotStore => ({
  ...store,
  tryAcquire(id) {
    if (leases.has(id)) {
      return Promise.resolve(null);
    }

    leases.set(id, `token-${id}`);

    return Promise.resolve({ ownerToken: `token-${id}` });
  },
  release(id, ownerToken) {
    if (leases.get(id) === ownerToken) {
      leases.delete(id);
    }

    return Promise.resolve();
  },
  renew: (id, ownerToken) => Promise.resolve(leases.get(id) === ownerToken),
});
