import type { SnapshotStore, WorkflowSnapshot } from "../persistence";

// In-memory store for zero-config usage
let defaultStore: SnapshotStore | undefined;

/**
 * A `SnapshotStore` held in memory, the one `durable.run` uses when no store
 * is given.
 *
 * Exported so it can be driven directly: it backs zero-config development and
 * tests, and it is the store the durable store contract in `awaitly/testing`
 * runs against alongside the database adapters. State lives for the life of
 * the process, so reach for an adapter in production.
 *
 * @example
 * ```typescript
 * const store = createMemorySnapshotStore();
 * await durable.run(deps, fn, { id: 'batch-1', store });
 * ```
 */
export function createMemorySnapshotStore(): SnapshotStore {
  const store = new Map<string, { snapshot: WorkflowSnapshot; updatedAt: Date }>();

  return {
    save(id, snapshot) {
      // Last in the map, so that `list` can tell saves in the same millisecond apart.
      store.delete(id);
      store.set(id, { snapshot, updatedAt: new Date() });

      return Promise.resolve();
    },

    load: (id) => Promise.resolve(store.get(id)?.snapshot ?? null),

    delete(id) {
      store.delete(id);

      return Promise.resolve();
    },

    list({ prefix = "", limit = 100 } = {}) {
      const newestFirst = [...store]
        .filter(([id]) => id.startsWith(prefix))
        .toReversed()
        .toSorted(([, a], [, b]) => b.updatedAt.getTime() - a.updatedAt.getTime());

      return Promise.resolve(newestFirst.slice(0, limit).map(([id, { updatedAt }]) => ({ id, updatedAt: updatedAt.toISOString() })));
    },

    close: () => Promise.resolve(),
  };
}

export function getDefaultStore(): SnapshotStore {
  defaultStore ??= createMemorySnapshotStore();

  return defaultStore;
}
