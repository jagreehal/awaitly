/**
 * Conformance checks every durable store adapter must satisfy.
 *
 * Three adapters ship (awaitly-mongo, awaitly-postgres, awaitly-libsql), each
 * with its own hand-written integration test, and they had drifted: Mongo's
 * `renew` reported a held lease as lost because it counted modified documents
 * rather than matched ones. A store that mis-reports a lease is a store that
 * lets two workers pay the same batch, so the contract is asserted once here
 * and every adapter runs it.
 *
 * The checks use `node:assert` rather than a test framework, so an adapter can
 * mount them under whichever runner it already uses:
 *
 * ```typescript
 * for (const c of durableStoreContract) {
 *   it(c.name, async () => c.run(await makeStore()));
 * }
 * ```
 */

import assert from "node:assert/strict";
import { isWorkflowSnapshot } from "../persistence";
import type { WorkflowSnapshot } from "../persistence";
import type { DurableStore, WorkflowLock } from "../durable";

/** The surface a contract case may use. */
export type ContractStore = DurableStore & Partial<WorkflowLock>;

export interface DurableStoreContractCase {
  /** Test name, unique within the suite. */
  name: string;
  /**
   * `"lock"` cases exercise `WorkflowLock`, which is optional. Skip them when
   * the adapter under test does not implement `tryAcquire`.
   */
  requires: "store" | "lock";
  run(store: ContractStore): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Unique per case so adapters can share one live database. */
const freshId = (label: string) =>
  `contract-${label}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

function snapshot(step: string): WorkflowSnapshot {
  return {
    formatVersion: 1,
    steps: { [step]: { ok: true, value: step } },
    execution: { status: "completed", lastUpdated: new Date().toISOString() },
  } as unknown as WorkflowSnapshot;
}

/** The lease on `id`, once an earlier one has run out. The server's clock decides when that is, and it can differ from this one. */
async function leaseOn(store: ContractStore, id: string, ttlMs: number) {
  let lease = await store.tryAcquire?.(id, { ttlMs });

  for (let waited = 0; !lease && waited < 2000; waited += 20) {
    await sleep(20);
    lease = await store.tryAcquire?.(id, { ttlMs });
  }

  assert.ok(lease, "a lease that is free, or past its ttl, should be granted");

  return { id, ownerToken: lease.ownerToken };
}

/** `writeUnderLease`, or undefined when the store does not have it, or says that it cannot do it. */
async function leasedWriteOf(store: ContractStore) {
  const write = store.writeUnderLease?.bind(store);

  return (await write?.({ id: "", ownerToken: "" }, freshId("probe"), null)) === undefined ? undefined : write;
}

/** Load the snapshot that a case saved. */
async function loadSnapshot(store: ContractStore, id: string): Promise<WorkflowSnapshot | null> {
  const loaded = await store.load(id);
  assert.ok(loaded === null || isWorkflowSnapshot(loaded), "a saved snapshot should load as a snapshot");

  return loaded;
}

const stepsOf = async (store: ContractStore, id: string) => Object.keys((await loadSnapshot(store, id))?.steps ?? {});

export const durableStoreContract: DurableStoreContractCase[] = [
  {
    name: "load returns null for an id that was never saved",
    requires: "store",
    async run(store) {
      assert.equal(await store.load(freshId("missing")), null);
    },
  },
  {
    name: "save then load round-trips the snapshot",
    requires: "store",
    async run(store) {
      const id = freshId("roundtrip");
      await store.save(id, snapshot("first"));
      const loaded = await loadSnapshot(store, id);
      assert.ok(loaded, "expected a snapshot back");
      assert.deepEqual(Object.keys(loaded.steps ?? {}), ["first"]);
    },
  },
  {
    name: "a field that is undefined does not come back as null",
    requires: "store",
    async run(store) {
      const id = freshId("undefined");
      await store.save(id, { ...snapshot("first"), metadata: { note: undefined } });
      assert.equal((await loadSnapshot(store, id))?.metadata?.note, undefined);
    },
  },
  {
    name: "save upserts rather than duplicating",
    requires: "store",
    async run(store) {
      const id = freshId("upsert");
      await store.save(id, snapshot("first"));
      await store.save(id, snapshot("second"));
      const loaded = await store.load(id);
      // A resume reads the newest snapshot. An adapter that inserts a second
      // row and loads the first replays steps that already ran.
      assert.deepEqual(Object.keys(loaded?.steps ?? {}), ["second"]);
    },
  },
  {
    name: "delete removes the snapshot",
    requires: "store",
    async run(store) {
      const id = freshId("delete");
      await store.save(id, snapshot("first"));
      await store.delete(id);
      assert.equal(await store.load(id), null);
    },
  },
  {
    name: "delete of an absent id is a no-op, not an error",
    requires: "store",
    async run(store) {
      await store.delete(freshId("absent"));
    },
  },
  {
    name: "list finds a saved id and honours prefix and limit",
    requires: "store",
    async run(store) {
      const prefix = freshId("list");
      await store.save(`${prefix}-a`, snapshot("a"));
      await store.save(`${prefix}-b`, snapshot("b"));

      const listed = await store.list({ prefix });
      assert.equal(listed.length, 2, "prefix should match exactly the two saved ids");
      for (const row of listed) {
        assert.ok(row.id.startsWith(prefix));
        assert.ok(!Number.isNaN(Date.parse(row.updatedAt)), "updatedAt must parse");
      }

      assert.equal((await store.list({ prefix, limit: 1 })).length, 1);
    },
  },
  {
    name: "list takes the prefix literally",
    requires: "store",
    async run(store) {
      const base = freshId("literal");
      await store.save(`${base}_%a`, snapshot("a"));
      await store.save(`${base}-xa`, snapshot("a"));
      await store.save(`${base}_%A`, snapshot("a"));

      assert.deepEqual((await store.list({ prefix: `${base}_%a` })).map(({ id }) => id), [`${base}_%a`]);
    },
  },
  {
    name: "list says when a row was saved, whatever the time zone",
    requires: "store",
    async run(store) {
      const id = freshId("saved-at");
      await store.save(id, snapshot("a"));
      const [row] = await store.list({ prefix: id });

      assert.ok(Math.abs(Date.parse(row.updatedAt) - Date.now()) < 5 * 60_000, `${row.updatedAt} should be about now`);
    },
  },

  {
    name: "tryAcquire grants a free lease",
    requires: "lock",
    async run(store) {
      const lease = await store.tryAcquire!(freshId("free"), { ttlMs: 30_000 });
      assert.ok(lease?.ownerToken, "expected an owner token");
    },
  },
  {
    name: "tryAcquire refuses a lease another owner holds",
    requires: "lock",
    async run(store) {
      const id = freshId("held");
      assert.ok(await store.tryAcquire!(id, { ttlMs: 30_000 }));
      assert.equal(
        await store.tryAcquire!(id, { ttlMs: 30_000 }),
        null,
        "a held lease must not be granted twice"
      );
    },
  },
  {
    name: "release frees the lease for the next owner",
    requires: "lock",
    async run(store) {
      const id = freshId("release");
      const lease = await store.tryAcquire!(id, { ttlMs: 30_000 });
      await store.release!(id, lease!.ownerToken);
      assert.ok(
        await store.tryAcquire!(id, { ttlMs: 30_000 }),
        "released lease should be acquirable"
      );
    },
  },
  {
    name: "release with the wrong token leaves the lease held",
    requires: "lock",
    async run(store) {
      const id = freshId("release-wrong");
      assert.ok(await store.tryAcquire!(id, { ttlMs: 30_000 }));
      // A worker whose lease already expired must not evict its successor.
      await store.release!(id, "not-the-owner");
      assert.equal(await store.tryAcquire!(id, { ttlMs: 30_000 }), null);
    },
  },
  {
    name: "an expired lease is acquirable again",
    requires: "lock",
    async run(store) {
      const id = freshId("expiry");
      assert.ok(await store.tryAcquire!(id, { ttlMs: 50 }));
      await sleep(120);
      await leaseOn(store, id, 30_000);
    },
  },
  {
    name: "renew extends a lease the caller owns",
    requires: "lock",
    async run(store) {
      const id = freshId("renew");
      const lease = await store.tryAcquire!(id, { ttlMs: 120 });
      if (!store.renew) return; // renew is optional; no heartbeat without it.
      assert.equal(await store.renew(id, lease!.ownerToken, { ttlMs: 30_000 }), true);
      await sleep(200);
      assert.equal(
        await store.tryAcquire!(id, { ttlMs: 30_000 }),
        null,
        "renewed lease must outlive the original ttl"
      );
    },
  },
  {
    name: "renew is idempotent within the same clock tick",
    requires: "lock",
    async run(store) {
      const id = freshId("renew-twice");
      const lease = await store.tryAcquire!(id, { ttlMs: 30_000 });
      if (!store.renew) return;
      // Back-to-back renewals can compute an identical expiry. An adapter that
      // reports "rows changed" rather than "row matched" then calls a held
      // lease lost, and the heartbeat aborts a workflow that owns its lease.
      await store.renew(id, lease!.ownerToken, { ttlMs: 30_000 });
      assert.equal(
        await store.renew(id, lease!.ownerToken, { ttlMs: 30_000 }),
        true,
        "a repeat renewal by the owner still holds the lease"
      );
    },
  },
  {
    name: "renew refuses a lease the caller does not own",
    requires: "lock",
    async run(store) {
      const id = freshId("renew-wrong");
      assert.ok(await store.tryAcquire!(id, { ttlMs: 30_000 }));
      if (!store.renew) return;
      assert.equal(await store.renew(id, "not-the-owner", { ttlMs: 30_000 }), false);
    },
  },
  {
    name: "writeUnderLease saves and deletes for the owner",
    requires: "lock",
    async run(store) {
      const write = await leasedWriteOf(store);

      if (!write) {
        return;
      }

      const lease = await leaseOn(store, freshId("write"), 30_000);
      const row = freshId("write-row");

      assert.equal(await write(lease, row, snapshot("one")), true);
      assert.equal(await write(lease, row, snapshot("two")), true);
      assert.deepEqual(await stepsOf(store, row), ["two"]);
      assert.equal(await write(lease, row, null), true);
      assert.equal(await store.load(row), null);
      assert.equal(await write(lease, row, null), true, "deleting a missing row is not a lost lease");
    },
  },
  {
    name: "writeUnderLease changes nothing once another worker has the lease",
    requires: "lock",
    async run(store) {
      const write = await leasedWriteOf(store);

      if (!write) {
        return;
      }

      const id = freshId("write-late");
      const old = await leaseOn(store, id, 50);
      await sleep(120);
      const next = await leaseOn(store, id, 30_000);

      assert.equal(await write(old, id, snapshot("late")), false);
      assert.equal(await store.load(id), null, "a late save must not bring a row back");

      await write(next, id, snapshot("next"));
      assert.equal(await write(old, id, snapshot("late")), false);
      assert.equal(await write(old, id, null), false);
      assert.deepEqual(await stepsOf(store, id), ["next"]);
    },
  },
  {
    name: "writeUnderLease and a takeover cannot both win",
    requires: "lock",
    async run(store) {
      const write = await leasedWriteOf(store);

      if (!write) {
        return;
      }

      for (let round = 0; round < 10; round++) {
        const id = freshId("write-race");
        const old = await leaseOn(store, id, 1);
        await sleep(5);

        // Whatever the order, what the new owner saves stays.
        const late = Promise.all([1, 2, 3].map(() => write(old, id, snapshot("late"))));
        const next = await leaseOn(store, id, 30_000);
        assert.equal(await write(next, id, snapshot("next")), true);
        await late;
        assert.deepEqual(await stepsOf(store, id), ["next"]);
      }
    },
  },
];

/** True when the adapter implements the optional `WorkflowLock` surface. */
export function supportsLock(store: ContractStore): boolean {
  return typeof store.tryAcquire === "function" && typeof store.release === "function";
}
