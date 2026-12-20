/**
 * Lease heartbeat and idempotency guards.
 *
 * Mutation testing found this whole region unmutated: deleting the
 * `if (!renewed) abort` block, or flipping the idempotency conflict checks,
 * left the entire suite green. These are the guards that stop two workers
 * paying the same batch, so they are the last place to accept that.
 */

import { describe, it, expect, vi } from "vitest";
import { ok } from "./core";
import {
  durable,
  isConcurrentExecution,
  isLeaseExpired,
  isIdempotencyConflict,
  type SnapshotStore,
  type WorkflowLock,
} from "./durable";
import { deps, idemSnapshot, lockedBy, memoryStore } from "./durable/test-helpers";
import { isWorkflowSnapshot } from "./persistence";
import type { WorkflowSnapshot } from "./persistence";

interface Loop {
  self?: Loop;
}

describe("idempotency guards", () => {
  it("keeps a new workflow ID from removing an idempotency marker", async () => {
    const store = memoryStore();

    const work = vi.fn(() => {
      throw new Error("failed after starting work");
    });

    const options = { store, idempotencyKey: "payment" };
    await durable.run({}, work, { ...options, id: "first" });

    await durable.run({}, () => "unrelated", { store, id: "__awaitly_idem_running__:payment" });
    await durable.run({}, work, { ...options, id: "second" });

    expect(work).toHaveBeenCalledOnce();
  });

  it("does not redo completed keyed work when the result lookup fails", async () => {
    const store = memoryStore();
    const load = store.load;
    const work = vi.fn(() => "paid");
    const options = { store, id: "payment", idempotencyKey: "payment" };
    expect(await durable.run({}, work, options)).toEqual(ok("paid"));

    store.load = (id) => id === "idem:payment" ? Promise.reject(new Error("result lookup failed")) : load(id);
    await durable.run({}, work, options);

    expect(work).toHaveBeenCalledOnce();
  });

  it("cleans up completed checkpoints when the caller retries after a failed delete", async () => {
    const store = memoryStore();
    const remove = store.delete;
    const work = vi.fn(() => Promise.resolve(ok("paid")));
    const options = { store, id: "payment", idempotencyKey: "payment" };
    const run = () => durable.run({ work }, ({ step }) => step("charge", work), options);

    store.delete = (id) => id === options.id ? Promise.reject(new Error("delete failed")) : remove(id);
    expect(await run()).toMatchObject({ error: { type: "PERSISTENCE_ERROR", operation: "delete" } });

    store.delete = remove;
    expect(await run()).toEqual(ok("paid"));
    expect(work).toHaveBeenCalledOnce();
    expect(await store.load(options.id)).toBeNull();
  });

  it("leaves the checkpoints of a later run with the same id when it replays an answer", async () => {
    const store = memoryStore();
    const { delete: remove } = store;
    const options = { store, id: "payment", idempotencyKey: "payment" };
    const run = () => durable.run({}, ({ step }) => step("charge", () => ok("paid")), options);
    store.delete = (id) => id === options.id ? Promise.reject(new Error("delete failed")) : remove(id);
    await run();
    store.delete = remove;
    const later = idemSnapshot("running", { run: "later" });
    store.seed(options.id, later);

    expect(await run()).toEqual(ok("paid"));
    expect(await store.load(options.id)).toBe(later);
  });

  it("does fresh work for a new key after the previous result was saved but checkpoint deletion failed", async () => {
    const store = memoryStore();
    const { delete: remove } = store;
    const options = { store, id: "payment" };
    const charge = vi.fn(() => Promise.resolve(ok("second payment")));

    store.delete = (id) => id === options.id ? Promise.reject(new Error("delete failed")) : remove(id);
    await durable.run({}, ({ step }) => step("charge", () => ok("first payment")), {
      ...options, idempotencyKey: "first",
    });
    expect(await store.load("idem:first")).toMatchObject({ execution: { status: "completed" } });
    store.delete = remove;

    expect(await durable.run({ charge }, ({ step }) => step("charge", charge), {
      ...options, idempotencyKey: "second",
    })).toEqual(ok("second payment"));
    expect(charge).toHaveBeenCalledOnce();
  });

  it("discards the last stored checkpoint after a later save and cleanup both fail", async () => {
    const store = memoryStore();
    const { save, delete: remove } = store;
    const id = "payment";
    const charge = vi.fn(() => ok("second payment"));

    store.save = (row, snapshot) => row === id && isWorkflowSnapshot(snapshot) && Object.hasOwn(snapshot.steps, "receipt")
      ? Promise.reject(new Error("receipt checkpoint failed"))
      : save(row, snapshot);
    store.delete = (row) => row === id ? Promise.reject(new Error("cleanup failed")) : remove(row);

    vi.useFakeTimers({ toFake: ["Date"], now: 0 });

    try {
      await durable.run({}, async ({ step }) => {
        await step("charge", () => ok("first payment"));
        vi.setSystemTime(1000);

        return step("receipt", () => ok("receipt"));
      }, { id, store, idempotencyKey: "first" });
    } finally {
      vi.useRealTimers();
    }

    expect(await store.load("idem:first")).toMatchObject({ execution: { status: "completed" } });

    store.save = save;
    store.delete = remove;
    expect(await durable.run({}, ({ step }) => step("charge", charge), {
      id, store, idempotencyKey: "second",
    })).toEqual(ok("second payment"));
    expect(charge).toHaveBeenCalledOnce();
  });

  it("does fresh work after a keyed run completes using only unkeyed checkpoints", async () => {
    const store = memoryStore();
    const { delete: remove } = store;
    const options = { store, id: "payment" };
    const charge = vi.fn(() => ok("fresh payment"));

    await durable.run({}, async ({ step }) => {
      await step("charge", () => ok("first payment"));
      throw new Error("interrupted after charging");
    }, options);

    store.delete = (id) => id === options.id ? Promise.reject(new Error("delete failed")) : remove(id);
    await durable.run({}, ({ step }) => step("charge", charge), {
      ...options, idempotencyKey: "first",
    });
    expect(await store.load("idem:first")).toMatchObject({
      metadata: { finalResult: ok("first payment") },
    });
    store.delete = remove;

    expect(await durable.run({}, ({ step }) => step("charge", charge), {
      ...options, idempotencyKey: "second",
    })).toEqual(ok("fresh payment"));
    expect(charge).toHaveBeenCalledOnce();
  });

  it("does not replay a result for null input when the caller passes NaN", async () => {
    const options = { store: memoryStore(), id: "payment", idempotencyKey: "payment" };

    expect(await durable.run({}, () => "null payment", { ...options, input: null })).toEqual(ok("null payment"));
    expect(await durable.run({}, () => "NaN payment", { ...options, input: Number.NaN })).toMatchObject({
      error: { type: "IDEMPOTENCY_CONFLICT" },
    });
  });

  it.each([
    ["its fields in another order", { b: [{ d: 2, c: 1 }], a: 1 }, ok("saved")],
    ["another input", { b: [{ d: 1, c: 2 }], a: 1 }, { error: { type: "IDEMPOTENCY_CONFLICT" } }],
  ])("compares an older version's record, which has no inputJson, with %s", async (_kind, input, expected) => {
    const store = memoryStore();
    const options = { store, id: "payment", idempotencyKey: "payment" };
    await durable.run({}, () => "saved", { ...options, input });

    const saved = await store.load("idem:payment");
    const { inputJson: _left, ...metadata } = saved?.metadata ?? {};
    await store.save("idem:payment", { ...saved!, metadata });

    expect(await durable.run({}, () => "again", { ...options, input: { a: 1, b: [{ c: 1, d: 2 }] } })).toMatchObject(expected);
  });

  it("distinguishes bigint fields when an omitted field shifts their traversal positions", async () => {
    const options = { store: memoryStore(), id: "payment", idempotencyKey: "payment" };

    expect(await durable.run({}, () => "first payment", {
      ...options, input: { omitted: undefined, debit: 1n, credit: "1" },
    })).toEqual(ok("first payment"));

    expect(await durable.run({}, () => "second payment", {
      ...options, input: { debit: "1", credit: 1n },
    })).toMatchObject({ error: { type: "IDEMPOTENCY_CONFLICT" } });
  });

  it("leaves the key available when its initial claim could not be saved", async () => {
    const store = memoryStore();
    const { save } = store;
    store.save = (id, snapshot) =>
      snapshot.metadata?.idempotencyKey === "payment" && snapshot.execution.status === "running"
        ? Promise.reject(new Error("claim write failed"))
        : save(id, snapshot);
    const work = vi.fn(() => "paid");
    const options = { store, idempotencyKey: "payment" };

    expect(await durable.run({}, work, { ...options, id: "first" })).toMatchObject({
      error: { type: "PERSISTENCE_ERROR" },
    });
    expect(work).not.toHaveBeenCalled();

    store.save = save;
    expect(await durable.run({}, work, { ...options, id: "second" })).toEqual(ok("paid"));
    expect(work).toHaveBeenCalledOnce();
  });

  it("replays the saved result after the first caller mutates its copy", async () => {
    const store = memoryStore();
    const options = { store, id: "payment", idempotencyKey: "payment" };
    const work = vi.fn(() => ({ amount: 10 }));
    const first = await durable.run({}, work, options);

    if (!first.ok) {
      throw new Error("The first run should succeed");
    }

    first.value.amount = 20;

    expect(await durable.run({}, work, options)).toEqual(ok({ amount: 10 }));
    expect(work).toHaveBeenCalledOnce();
  });

  it.each([undefined, "payment", "other"])("refuses an id where the result for a key goes, with the key %s", async (idempotencyKey) => {
    const store = memoryStore();
    const work = vi.fn(() => "done");
    await durable.run({}, work, { store, id: "payment", idempotencyKey: "payment" });

    expect(await durable.run({}, work, { store, id: "idem:payment", idempotencyKey })).toMatchObject({ error: { type: "PERSISTENCE_ERROR" } });
    expect(await durable.run({}, work, { store, id: "payment", idempotencyKey: "payment" })).toEqual(ok("done"));
    expect(work).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a bigint", 100n],
    ["an object with a function", { callback: () => "value" }],
    ["a symbol", { tag: Symbol("tag") }],
    ["a symbol key", { [Symbol("tag")]: 1 }],
    ["a Date", { orders: [{ placedAt: new Date(0) }] }],
    ["a Map", new Map([["a", 1]])],
    ["a class instance", new (class Money { amount = 1; })()],
    ["a custom JSON representation", Object.defineProperty({ amount: 1 }, "toJSON", { value: () => ({ amount: 0 }) })],
    ["a field that is not enumerable", Object.defineProperty({ a: 1 }, "b", { value: 2 })],
    ["NaN", { total: Number.NaN }],
    ["undefined in an array", [1, undefined]],
  ] as const)("returns a persistence error for a keyed result containing %s", async (_, value) => {
    const store = memoryStore();

    const result = await durable.run({}, () => Promise.resolve(value), {
      id: "payment",
      idempotencyKey: "key",
      store,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { type: "PERSISTENCE_ERROR", operation: "save" },
    });
  });

  it("accepts a keyed result that JSON gives back as it is", async () => {
    const line = { sku: "a", note: undefined };
    // -0 comes back as 0, which is equal to it: no reason to fail a run that has done its work.
    const value = { lines: [line, line], total: 1.5, change: -0, paid: true, refund: null, extra: Object.assign(Object.create(null), { a: "b" }) };
    const store = memoryStore();
    const options = { id: "payment", idempotencyKey: "key", store };

    expect(await durable.run({}, () => Promise.resolve(value), options)).toEqual(ok(value));
    expect(await durable.run({}, () => Promise.resolve(undefined), { ...options, idempotencyKey: "none" })).toEqual(ok(undefined));
  });

  it("rejects a keyed result with inherited data on a null-rooted prototype", async () => {
    const prototype = { currency: "GBP" };
    Reflect.setPrototypeOf(prototype, null);
    const value = { amount: 10 };
    Reflect.setPrototypeOf(value, prototype);
    const store = memoryStore();

    const result = await durable.run({}, () => value, {
      id: "payment",
      idempotencyKey: "key",
      store,
    });

    expect(result).toMatchObject({ ok: false, error: { type: "PERSISTENCE_ERROR", operation: "save" } });
  });

  it("keeps an older run active after an overlapping allowConcurrent run finishes", async () => {
    const store = memoryStore();
    const options = { id: "job", store };

    const result = await durable.run({}, async () => {
      const overlap = await durable.run({}, () => Promise.resolve("overlap"), {
        ...options,
        allowConcurrent: true,
      });

      expect(overlap).toMatchObject({ ok: true });

      const guarded = await durable.run({}, () => Promise.resolve("guarded"), options);

      return !guarded.ok && isConcurrentExecution(guarded.error);
    }, options);

    expect(result).toEqual(ok(true));
  });

  it("allows a keyed retry after an active workflow with the same ID finishes", async () => {
    const store = memoryStore();

    const retry = () => durable.run({}, () => Promise.resolve("retried"), {
      id: "job",
      store,
      idempotencyKey: "retry",
    });

    await durable.run({}, async () => {
      expect(await retry()).toMatchObject({ error: { type: "CONCURRENT_EXECUTION" } });

      return "done";
    }, { id: "job", store });

    expect(await retry()).toMatchObject({ ok: true, value: "retried" });
  });

  it("keeps the original input when a workflow mutates it before completing", async () => {
    const store = memoryStore();

    const start = (input: { amount: number }) =>
      durable.run(deps, async ({ step }) => {
        input.amount += 150;

        return step("work", () => deps.work());
      }, { id: "payment", store, idempotencyKey: "amount", input });

    expect(await start({ amount: 100 })).toMatchObject({ ok: true });
    // Older versions compare this field.
    expect(await store.load("idem:amount")).toMatchObject({ metadata: { input: { amount: 100 } } });
    expect(await start({ amount: 100 })).toMatchObject({ ok: true, value: "done" });
    expect(await start({ amount: 250 })).toMatchObject({ error: { type: "IDEMPOTENCY_CONFLICT" } });
  });

  it("deduplicates bigint input when the snapshot store requires JSON", async () => {
    const base = memoryStore();

    const store: SnapshotStore = {
      ...base,
      async save(id, snapshot) {
        JSON.stringify(snapshot);
        await base.save(id, snapshot);
      },
    };

    const work = vi.fn(async () => ok("done"));

    const start = (id: string) =>
      durable.run({ work }, async ({ step }) => step("work", () => work()), {
        id,
        store,
        idempotencyKey: "amount",
        input: { amount: 100n },
      });

    expect(await start("first")).toMatchObject({ ok: true });
    expect(await start("second")).toMatchObject({ ok: true });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["without leases", () => memoryStore()],
    ["with leases", () => lockedBy(memoryStore(), new Map())],
  ])("resumes a failed run under its key, but refuses another workflow, on a store %s", async (_, createStore) => {
    const store = createStore();
    const charge = vi.fn(async () => ok("charged"));
    const ship = vi.fn(async () => ok("shipped")).mockRejectedValueOnce(new Error("down"));

    const start = (id: string) =>
      durable.run({ charge, ship }, async ({ step }) => {
        await step("charge", () => charge());

        return step("ship", () => ship());
      }, { id, store, idempotencyKey: "key" });

    expect(await start("job")).toMatchObject({ ok: false });
    // It could charge again.
    expect(await start("other")).toMatchObject({ error: { type: "CONCURRENT_EXECUTION" } });
    expect(charge).toHaveBeenCalledTimes(1);

    expect(await start("job")).toMatchObject({ ok: true, value: "shipped" });
    expect(charge).toHaveBeenCalledTimes(1);
    expect(ship).toHaveBeenCalledTimes(2);
    expect((await store.list()).map((row) => row.id)).toEqual(["idem:key"]);
  });

  it("can retry a run whose checkpoints could not be loaded", async () => {
    const base = memoryStore();
    let down = true;

    const store: SnapshotStore = {
      ...base,
      load: async (id) => {
        if (id === "job" && down) {
          throw new Error("down");
        }

        return base.load(id);
      },
    };

    const start = () =>
      durable.run(deps, async ({ step }) => step("work", () => deps.work()), { id: "job", store, idempotencyKey: "key" });

    expect(await start()).toMatchObject({ error: { type: "PERSISTENCE_ERROR" } });
    down = false;
    expect(await start()).toMatchObject({ ok: true });
  });

  it("accepts the same input from a store that reorders keys", async () => {
    const base = memoryStore();

    const store: SnapshotStore = {
      ...base,
      // As JSONB does.
      async save(id, snapshot) {
        const { input, ...metadata } = snapshot.metadata ?? {};
        const reordered = input === undefined ? {} : { input: { amount: 100, userId: "u1" } };
        await base.save(id, { ...snapshot, metadata: { ...metadata, ...reordered } });
      },
    };

    const work = vi.fn(async () => ok("done"));

    const start = (id: string) =>
      durable.run({ work }, async ({ step }) => step("work", () => work()), {
        id,
        store,
        idempotencyKey: "order",
        input: { userId: "u1", amount: 100 },
      });

    expect(await start("first")).toMatchObject({ ok: true });
    expect(await start("second")).toMatchObject({ ok: true });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("records that an input cannot be compared when the snapshot store requires JSON", async () => {
    const base = memoryStore();

    const store: SnapshotStore = {
      ...base,
      async save(id, snapshot) {
        JSON.stringify(snapshot);
        await base.save(id, snapshot);
      },
    };

    const work = vi.fn(async () => ok("done"));
    const loop: Loop = {};
    loop.self = loop;

    const start = (id: string) =>
      durable.run({ work }, async ({ step }) => step("work", () => work()), { id, store, idempotencyKey: "loop", input: loop });

    expect(await start("first")).toMatchObject({ ok: true });
    expect(await start("second")).toMatchObject({ error: { type: "IDEMPOTENCY_CONFLICT" } });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a bigint input from a string that looks like it", async () => {
    const store = memoryStore();
    store.seed("idem:amount", idemSnapshot("completed", {
      input: { amount: "100n" },
      finalResult: { ok: true, value: "earlier" },
    }));

    const result = await durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
      id: "payment",
      store,
      idempotencyKey: "amount",
      input: { amount: 100n },
    });

    expect(!result.ok && isIdempotencyConflict(result.error)).toBe(true);
  });

  it("runs with non-JSON input when no idempotency key is supplied", async () => {
    const result = await durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
      id: "unkeyed-job",
      store: memoryStore(),
      input: { amount: 100n },
    });

    expect(result).toMatchObject({ ok: true, value: "done" });
  });

  it.each([
    [{ a: 1n, b: "1" }, { a: "1", b: 1n }],
    [[1n], ["1"]],
    [1n, "1"],
    [1n, "1 numbers: 1"],
    [1n, 1],
  ])("tells %o from %o", async (first, second) => {
    const store = memoryStore();

    const start = (input: typeof first | typeof second) =>
      durable.run(deps, async ({ step }) => step("work", () => deps.work()), { id: "job", store, idempotencyKey: "key", input });

    expect(await start(first)).toMatchObject({ ok: true });
    expect(await start(first)).toMatchObject({ ok: true });
    expect(await start(second)).toMatchObject({ error: { type: "IDEMPOTENCY_CONFLICT" } });
  });

  it("compares inputs that JSON cannot hold", async () => {
    const store = memoryStore();
    const loop: Loop = {};
    loop.self = loop;

    const start = (key: string, input: Loop | { amount: bigint }) =>
      durable.run(deps, async ({ step }) => step("work", () => deps.work()), { id: "job", store, idempotencyKey: key, input });

    expect(await start("big", { amount: 100n })).toMatchObject({ ok: true });
    expect(await start("big", { amount: 100n })).toMatchObject({ ok: true });
    expect(await start("big", { amount: 250n })).toMatchObject({ error: { type: "IDEMPOTENCY_CONFLICT" } });
    expect(await start("loop", loop)).toMatchObject({ ok: true });
    expect(await start("loop", loop)).toMatchObject({ error: { type: "IDEMPOTENCY_CONFLICT" } });
  });

  it("gives callers that share a key the same error when their run throws", async () => {
    const store = memoryStore();
    store.seed("job", { ...idemSnapshot("running"), metadata: { version: 2 } });

    const options = {
      id: "job",
      store,
      idempotencyKey: "key",
      onVersionMismatch: () => { throw new Error("cannot migrate"); },
    };

    const runs = [1, 2].map(() => durable.run(deps, ({ step }) => step("work", () => deps.work()), options));

    for (const outcome of await Promise.allSettled(runs)) {
      expect(outcome).toMatchObject({ status: "rejected", reason: { message: "cannot migrate" } });
    }
  });

  it("rejects a key already used with a different input", async () => {
    const store = memoryStore();
    store.seed("idem:key-1", idemSnapshot("completed", { input: { amount: 100 } }));

    const result = await durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
      id: "payment-1",
      store,
      idempotencyKey: "key-1",
      input: { amount: 250 },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.error as { type: string }).type).toBe("IDEMPOTENCY_CONFLICT");
    expect((result.error as { message: string }).message).toContain("key-1");
  });

  it("accepts the same key with the identical input", async () => {
    const store = memoryStore();
    store.seed("idem:key-2", idemSnapshot("failed", { input: { amount: 100 } }));

    const result = await durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
      id: "payment-2",
      store,
      idempotencyKey: "key-2",
      input: { amount: 100 },
    });

    expect(result.ok).toBe(true);
  });

  it("reports a key whose run is still in flight as concurrent", async () => {
    const store = memoryStore();
    store.seed("idem:key-3", idemSnapshot("running", { input: { amount: 100 } }));

    const result = await durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
      id: "payment-3",
      store,
      idempotencyKey: "key-3",
      input: { amount: 100 },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(isConcurrentExecution(result.error)).toBe(true);
    expect((result.error as { reason: string }).reason).toBe("cross-process");
  });
});

describe("lease heartbeat", () => {
  /** A store whose lock behaviour each test dictates. */
  function lockingStore(renew: WorkflowLock["renew"]): SnapshotStore & WorkflowLock {
    return {
      ...memoryStore(),
      tryAcquire: async () => ({ ownerToken: "owner-1" }),
      release: async () => {},
      renew,
    };
  }

  it("renews the lease while the workflow runs", async () => {
    const renew = vi.fn(async () => true);
    const store = lockingStore(renew);

    const result = await durable.run(
      deps,
      async ({ step }) => step("slow", async () => {
        await vi.waitFor(() => { expect(renew).toHaveBeenCalled(); });

        return ok("done");
      }),
      { id: "batch-1", store, lockTtlMs: 90 }
    );

    expect(result.ok).toBe(true);
    expect(renew).toHaveBeenCalled();
    // Renewal must carry the token acquired, or it extends nobody's lease.
    expect(renew).toHaveBeenCalledWith("batch-1", "owner-1", { ttlMs: 90 });
  });

  it("aborts the run when a renewal reports the lease lost", async () => {
    const renew = vi.fn(async () => false);
    const store = lockingStore(renew);

    const result = await durable.run(
      deps,
      async ({ step }) => step("slow", async () => {
        await vi.waitFor(() => { expect(renew).toHaveBeenCalled(); });

        return ok("done");
      }),
      { id: "batch-2", store, lockTtlMs: 60 }
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(isLeaseExpired(result.error)).toBe(true);
  });

  it("aborts the run when a renewal throws", async () => {
    const renew = vi.fn(async () => {
      throw new Error("connection reset");
    });

    const store = lockingStore(renew);

    const result = await durable.run(
      deps,
      async ({ step }) => step("slow", async () => {
        await vi.waitFor(() => { expect(renew).toHaveBeenCalled(); });

        return ok("done");
      }),
      { id: "batch-3", store, lockTtlMs: 60 }
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(isLeaseExpired(result.error)).toBe(true);
  });

  it("honours an explicit heartbeat interval over the ttl-derived default", async () => {
    const renew = vi.fn(async () => true);
    const store = lockingStore(renew);

    await durable.run(
      deps,
      async ({ step }) => step("slow", async () => {
        await vi.waitFor(() => { expect(renew.mock.calls.length).toBeGreaterThan(1); });

        return ok("done");
      }),
      // ttl/3 would be 10 seconds, longer than the step waits.
      { id: "batch-4", store, lockTtlMs: 30_000, heartbeatIntervalMs: 25 }
    );

    expect(renew.mock.calls.length).toBeGreaterThan(1);
  });

  it("keeps running when the store offers no renew", async () => {
    const store = { ...memoryStore(), tryAcquire: async () => ({ ownerToken: "o" }), release: async () => {} };

    const result = await durable.run(
      deps,
      async ({ step }) => step("slow", async () => {
        const leaseEnd = Date.now() + 60;
        await vi.waitFor(() => { expect(Date.now()).toBeGreaterThan(leaseEnd); });

        return ok("done");
      }),
      { id: "batch-5", store, lockTtlMs: 60 }
    );

    expect(result.ok).toBe(true);
  });
});

describe("corrupt snapshots and cancellation", () => {
  /** A store returning whatever the test seeds, valid or not. */
  function storeReturning(value: unknown): SnapshotStore {
    return {
      ...memoryStore(),
      async load() {
        return value as WorkflowSnapshot | null;
      },
    };
  }

  it("reports a malformed snapshot rather than starting the workflow over", async () => {
    // Caught by assertValidSnapshot on load. A snapshot restarted instead of
    // reported is a batch paid twice, so the one thing this must not do is
    // fall through to a fresh run. The deeper decode guards inside
    // createWorkflow and run remain unpinned; they need a snapshot that passes
    // validation and fails decode, which no test builds yet.
    const ran = vi.fn(async () => ok("done"));

    const result = await durable.run(
      { ran },
      async ({ step }) => step("work", () => ran()),
      { id: "corrupt-1", store: storeReturning({ formatVersion: 99, nonsense: true }) }
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.error as { type: string }).type).toBe("PERSISTENCE_ERROR");
    expect(ran).not.toHaveBeenCalled();
  });

  it("reports a snapshot that is not an object", async () => {
    const result = await durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
      id: "corrupt-2",
      store: storeReturning("not a snapshot"),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.error as { type: string }).type).toBe("PERSISTENCE_ERROR");
  });

  it("honours an external abort signal alongside the lease", async () => {
    const controller = new AbortController();

    const store: SnapshotStore & WorkflowLock = {
      ...memoryStore(),
      tryAcquire: async () => ({ ownerToken: "owner-1" }),
      release: async () => {},
      renew: async () => true,
    };

    const result = await durable.run(
      deps,
      async ({ step }) => step("slow", async () => {
        controller.abort();

        return ok("done");
      }),
      { id: "cancel-1", store, lockTtlMs: 5000, signal: controller.signal }
    );

    // Both signals feed one combined signal; the caller's must still land.
    expect(result.ok).toBe(false);
  });
});

describe("error guards", () => {
  it("isIdempotencyConflict recognises its own error and nothing else", async () => {
    const store = memoryStore();
    store.seed("idem:guard", idemSnapshot("completed", { input: { amount: 1 } }));

    const result = await durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
      id: "guard-1",
      store,
      idempotencyKey: "guard",
      input: { amount: 2 },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(isIdempotencyConflict(result.error)).toBe(true);
    expect(isIdempotencyConflict({ type: "PERSISTENCE_ERROR" })).toBe(false);
    expect(isIdempotencyConflict(null)).toBe(false);
    expect(isIdempotencyConflict("IDEMPOTENCY_CONFLICT")).toBe(false);
  });
});

it("persists a completed step whose key is __proto__", async () => {
  const store = memoryStore();
  const id = "prototype-step";

  await durable.run({}, async ({ step }) => {
    await step("__proto__", () => Promise.resolve(ok("written")));
    throw new Error("stop after checkpoint");
  }, { store, id });

  const snapshot = await store.load(id);

  expect(snapshot?.metadata?.stepOrder).toEqual(["__proto__"]);
  expect(Object.hasOwn(snapshot?.steps ?? {}, "__proto__")).toBe(true);
});

it("keeps both parallel checkpoints when the first save finishes last", async () => {
  const base = memoryStore();
  const firstSave = checkpointGate();

  const store: SnapshotStore = {
    ...base,
    async save(id, snapshot) {
      if (!Object.hasOwn(snapshot.steps, "second")) {
        firstSave.open();
        await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      }

      await base.save(id, snapshot);
    },
  };

  await durable.run({}, async ({ step }) => {
    await Promise.all([
      step("first", () => Promise.resolve(ok("first"))),
      firstSave.opened.then(() => step("second", () => Promise.resolve(ok("second")))),
    ]);
    throw new Error("stop after both checkpoints");
  }, { store, id: "parallel-checkpoints" });

  expect((await base.load("parallel-checkpoints"))?.steps).toHaveProperty("second");
});

function checkpointGate() {
  const controller = new AbortController();

  return {
    open: () => controller.abort(),
    opened: new Promise<void>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(), { once: true });
    }),
  };
}

it("does not treat an explicit non-JSON input as an omitted input", async () => {
  const store = memoryStore();
  const options = { store, id: "job", idempotencyKey: "key" };

  expect(await durable.run({}, () => "original", { ...options, input: "first" })).toEqual(ok("original"));

  const retry = await durable.run({}, () => "different", { ...options, input: Symbol("second") });

  expect(retry).toMatchObject({ ok: false, error: { type: "IDEMPOTENCY_CONFLICT" } });
});
