import type { DurableStore } from "./store";

/** What this process is running on one store. The same id or key in another store is another run. */
interface RunsInProgress {
  /** How many runs each id has: `allowConcurrent` lets one have several. */
  ids: Map<string, number>;
  /** By idempotency key, so that callers with the same key get the first run's result. */
  byKey: Map<string, SharedRun>;
  /** By id, what a step of a failed run is saving. The next run waits for it, as it needs the same lease. */
  lateSaves: Map<string, Promise<void>>;
}

interface SharedRun {
  inputJson: string | undefined;
  result: Promise<unknown>;
}

/** Views whose runs have the lease on their key already, so that no other run in progress can be the one to join. */
const leasedViews = new WeakSet<DurableStore>();

/** `view`, a wrapper around `store` as `viewOf` makes, for a run whose leases the caller holds. */
export function leasedViewOf<S extends DurableStore>(store: DurableStore, view: S): S {
  leasedViews.add(view);

  return viewOf(store, view);
}

/** The run in progress with this key, for another one to share its result. */
export const runToJoin = (store: DurableStore, key: string): SharedRun | undefined =>
  leasedViews.has(store) ? undefined : runsOn(store).byKey.get(key);

/** Let others join `run` by its key until it is over. */
export async function shareRun<R>(store: DurableStore, key: string, run: { inputJson: string | undefined; result: Promise<R> }): Promise<R> {
  const { byKey } = runsOn(store);
  byKey.set(key, run);

  try {
    return await run.result;
  } finally {
    // One with the lease can have taken its place.
    if (byKey.get(key) === run) {
      byKey.delete(key);
    }
  }
}

const runsByStore = new WeakMap<DurableStore, RunsInProgress>();

const storeBehind = new WeakMap<DurableStore, DurableStore>();

/** `view`, a wrapper around `store`, whose runs join the ones in progress on `store`. */
export function viewOf<S extends DurableStore>(store: DurableStore, view: S): S {
  storeBehind.set(view, store);

  return view;
}

export function runsOn(store: DurableStore): RunsInProgress {
  const owner = storeBehind.get(store) ?? store;
  const runs = runsByStore.get(owner) ?? { ids: new Map(), byKey: new Map(), lateSaves: new Map() };
  runsByStore.set(owner, runs);

  return runs;
}
