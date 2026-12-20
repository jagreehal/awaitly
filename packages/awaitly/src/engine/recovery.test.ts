import { afterEach, describe, expect, it, vi } from "vitest";
import { createEngine } from ".";
import { err, ok } from "../core";
import { durable } from "../durable";
import type { SnapshotStore, WorkflowSnapshot } from "../persistence";
import { createLockedStore, createTestStore, expiringStore, failDeps, failFn, gate, jobWith, left, pass, testDeps, testFn } from "./test-helpers";
import type { EngineEvent } from "./types";

let engine: ReturnType<typeof createEngine> | undefined;

afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

const refuse = () => Promise.reject(new Error("down"));

it("does not load saved results to look for jobs", async () => {
  const store = createTestStore();
  await durable.run({}, () => "done", { id: "run", store, idempotencyKey: "key" });
  const load = vi.spyOn(store, "load");

  await createEngine({ store, workflows: {} }).tick();

  expect(load).not.toHaveBeenCalled();
});

it("ends a job whose key belongs to a workflow that failed, after the store was down once", async () => {
  const store = createTestStore();
  const events: Array<string> = [];
  engine = createEngine({ store, workflows: { fail: { deps: failDeps, fn: failFn } }, onEvent: (event) => events.push("id" in event ? `${event.type} ${event.id}` : event.type) });
  await engine.enqueue("fail", { id: "first", idempotencyKey: "order" });
  await engine.tick();
  await engine.enqueue("fail", { id: "second", idempotencyKey: "order" });

  const { load } = store;
  store.load = (id) => (id === "idem:order" ? refuse() : load(id));
  await engine.tick();
  store.load = load;
  expect(events).not.toContain("workflow_failed second");

  await engine.tick();
  expect(events).toContain("workflow_failed second");
  expect((await store.load("second"))?.metadata?.engineState).toBe("failed");
});

describe("jobs left behind", () => {
  it("runs a job that was still queued when its workflow version changed", async () => {
    const store = createLockedStore();
    const fn = vi.fn(() => "done");

    const producer = createEngine({
      store,
      workflows: { greet: { deps: {}, fn, durableDefaults: { version: 2 } } },
    });

    const worker = createEngine({ store, workflows: { greet: { deps: {}, fn } } });
    await producer.enqueue("greet", { id: "queued-before-rollback" });

    await worker.tick();

    expect(fn).toHaveBeenCalledOnce();
  });

  it("runs both legacy jobs when their caller metadata has the same enqueueId", async () => {
    const store = createLockedStore();
    const fn = vi.fn(() => "done");
    const worker = createEngine({ store, concurrency: 1, workflows: { greet: { deps: {}, fn } } });
    const job = left("greet", "queued");
    const legacy = { ...job, metadata: { ...job.metadata, enqueueId: "caller-reference" } };
    await store.save("first", legacy);
    await store.save("second", legacy);

    await worker.tick();
    await worker.tick();

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("runs a legacy queued job registered at version two", async () => {
    const store = createLockedStore();
    const fn = vi.fn(() => "done");
    await store.save("legacy", left("greet", "queued"));

    const worker = createEngine({
      store,
      workflows: { greet: { deps: {}, fn, durableDefaults: { version: 2 } } },
    });

    await worker.tick();

    expect(fn).toHaveBeenCalledOnce();
  });

  it("does not rerun an unkeyed legacy job when a second worker retries cleanup", async () => {
    const store = createLockedStore();
    const fn = vi.fn(() => "done");
    const options = { store, workflows: { greet: { deps: {}, fn } } };
    const remove = store.delete;
    await store.save("legacy", left("greet", "queued"));
    store.delete = (id) => (id === "legacy" ? refuse() : remove(id));

    await createEngine(options).tick();
    expect(fn).toHaveBeenCalledOnce();

    store.delete = remove;
    await createEngine(options).tick();
    expect(await store.load("legacy")).toBeNull();
    expect(fn).toHaveBeenCalledOnce();
  });

  it("protects a direct run's new checkpoint from another job's cached-answer cleanup", async () => {
    const store = createLockedStore();
    const original = { id: "original", store };

    store.writeUnderLease = async ({ id, ownerToken }, rowId, snapshot) => {
      if (store.leases.get(id) !== ownerToken) {
        return false;
      }

      if (!snapshot && rowId === original.id) {
        if (id === original.id) {
          throw new Error("initial cleanup failed");
        }

        await durable.run({}, async ({ step }) => {
          await step("new-checkpoint", () => ok("new work"));
          throw new Error("interrupted after checkpoint");
        }, original);
      }

      await (snapshot ? store.save(rowId, snapshot) : store.delete(rowId));

      return true;
    };

    await durable.run({}, ({ step }) => step("old-checkpoint", () => ok("old work")), {
      ...original, idempotencyKey: "old-key",
    });

    const worker = createEngine({ store, workflows: jobWith(() => Promise.resolve(ok("unexpected"))) });
    await worker.enqueue("greet", { id: "reader", idempotencyKey: "old-key" });
    await worker.tick();

    expect(await store.load(original.id)).not.toBeNull();
  });

  it("does not delete a later job when reading the answer of a same-millisecond job", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      const store = createTestStore();
      const work = vi.fn(() => "done");
      const worker = createEngine({ store, workflows: { work: { deps: {}, fn: work } } });
      await worker.enqueue("work", { id: "job", idempotencyKey: "first" });
      await worker.tick();
      await worker.enqueue("work", { id: "job" });

      const result = await durable.run({}, () => "unexpected", {
        id: "reader",
        store,
        idempotencyKey: "first",
        input: null,
      });

      expect(result).toEqual(ok("done"));
      expect(await worker.tick()).toBe(1);
      expect(work).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a pending engine job for recovery when a direct run reads its saved answer", async () => {
    const store = createLockedStore();
    const { save } = store;
    const greet = vi.fn(async () => ok("hi"));
    const onEvent = vi.fn();
    const worker = createEngine({ store, workflows: jobWith(greet), onEvent });
    const id = await worker.enqueue("greet", { idempotencyKey: "order" });
    store.save = (rowId, snapshot) =>
      rowId.startsWith("__awaitly_engine_ended__:") ? refuse() : save(rowId, snapshot);

    store.writeUnderLease = async ({ id: leaseId, ownerToken }, rowId, snapshot) => {
      if (store.leases.get(leaseId) !== ownerToken) {
        return false;
      }

      await (snapshot ? store.save(rowId, snapshot) : store.delete(rowId));

      return true;
    };

    await worker.tick();
    expect(await store.load(id)).not.toBeNull();
    store.save = save;

    const result = await durable.run({}, () => "unexpected", {
      id: "reader",
      store,
      idempotencyKey: "order",
      input: null,
    });

    expect(result).toEqual(ok("hi"));

    await worker.tick();
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow_completed", id }));
    expect(greet).toHaveBeenCalledOnce();
  });

  it("finishes a keyed job whose result can be serialized to JSON", async () => {
    const store = createTestStore();
    const work = vi.fn(() => new Proxy({ total: 42 }, {}));
    const worker = createEngine({ store, workflows: { work: { deps: {}, fn: work } } });
    const id = await worker.enqueue("work", { idempotencyKey: "order" });

    await worker.tick();
    await worker.tick();

    expect(work).toHaveBeenCalledOnce();
    expect(await store.load(id)).toBeNull();
  });

  it("runs unrelated jobs while a keyed answer cannot be saved", async () => {
    const store = createTestStore();
    const { save } = store;

    store.save = (id, snapshot) => id === "idem:blocked" ? refuse() : save(id, snapshot);
    const healthy = vi.fn(() => "healthy");

    const worker = createEngine({
      store,
      concurrency: 1,
      workflows: { blocked: { deps: {}, fn: () => "done" }, healthy: { deps: {}, fn: healthy } },
    });

    await worker.enqueue("blocked", { idempotencyKey: "blocked" });
    await worker.tick();
    await worker.enqueue("healthy");
    await worker.tick();
    await worker.tick();

    expect(healthy).toHaveBeenCalledOnce();
  });

  it("retries deleting a completed job without running it again on a store without leases", async () => {
    const store = createTestStore();
    const { delete: remove } = store;
    const work = vi.fn(() => "done");
    const worker = createEngine({ store, workflows: { work: { deps: {}, fn: work } } });
    const id = await worker.enqueue("work");
    store.delete = refuse;

    await worker.tick();
    expect(work).toHaveBeenCalledOnce();

    store.delete = remove;
    await worker.tick();

    expect(await store.load(id)).toBeNull();
    expect(work).toHaveBeenCalledOnce();
  });

  it("does not rerun a legacy queued job after a transient delete failure", async () => {
    const store = createLockedStore();
    const work = vi.fn(() => "done");
    const worker = createEngine({ store, workflows: { work: { deps: {}, fn: work } } });
    await store.save("legacy", {
      ...left("work"),
      metadata: { workflowName: "work", engineState: "queued" },
    });

    const remove = store.delete;
    store.delete = refuse;
    await worker.tick();

    store.delete = remove;
    await worker.tick();

    expect(work).toHaveBeenCalledOnce();
    expect(await store.load("legacy")).toBeNull();
  });

  it("runs a claimed job when a direct caller races it for the same key", async () => {
    const store = createLockedStore();
    const work = vi.fn(() => "done");
    const direct = vi.fn(() => "direct");

    const worker = createEngine({
      store,
      workflows: { work: { deps: {}, fn: work } },
      onEvent(event) {
        if (event.type === "workflow_started") {
          void durable.run({}, direct, { id: "direct", store, idempotencyKey: "order", input: null });
        }
      },
    });

    const id = await worker.enqueue("work", { idempotencyKey: "order" });
    await worker.tick();

    expect(work).toHaveBeenCalledOnce();
    expect(direct).not.toHaveBeenCalled();
    expect(await store.load(id)).toBeNull();
  });

  it("settles jobs whose reused IDs belonged to different keys", async () => {
    const store = createLockedStore();
    const onEvent = vi.fn();

    const worker = createEngine({
      store,
      workflows: { fail: { deps: failDeps, fn: failFn }, greet: { deps: testDeps, fn: testFn } },
      onEvent,
    });

    await worker.enqueue("fail", { id: "first", idempotencyKey: "one" });
    await worker.enqueue("fail", { id: "second", idempotencyKey: "two" });
    expect(await worker.tick()).toBe(2);

    await worker.enqueue("greet", { id: "first", idempotencyKey: "two" });
    await worker.enqueue("greet", { id: "second", idempotencyKey: "one" });
    expect(await worker.tick()).toBe(2);
    expect(onEvent.mock.calls.filter(([event]) => event.type === "workflow_failed")).toHaveLength(4);
  });

  it("tries a job again later when its lease expired but this process still runs it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = expiringStore(createTestStore(), false);
    const [started, finish] = [gate(), gate()];

    const greet = vi.fn(async () => ok("again")).mockImplementationOnce(async () => {
      started.open();
      await finish.opened;

      return ok("first");
    });

    const events: Array<string> = [];
    const options = { store, workflows: jobWith(greet), onEvent: ({ type }: { type: string }) => { events.push(type); } };
    const first = createEngine(options);
    const second = createEngine(options);

    try {
      await first.enqueue("greet", { id: "job" });
      const original = first.tick();
      await started.opened;
      pass(60_001);
      await second.tick();
      expect(events).not.toContain("workflow_failed");

      finish.open();
      await original;
      pass(60_001);
      await second.tick();

      expect(events.filter((type) => type === "workflow_completed")).toHaveLength(1);
      expect(await store.load("job")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a job whose workflow returns CONCURRENT_EXECUTION from a run of its own", async () => {
    const store = createLockedStore();
    const onEvent = vi.fn();
    const error = { type: "CONCURRENT_EXECUTION" as const, workflowId: "nested", reason: "in-process" as const, message: "busy" };
    const worker = createEngine({ store, workflows: jobWith(async () => err(error)), onEvent });
    await worker.enqueue("greet", { id: "job" });
    await worker.tick();

    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow_failed", id: "job" }));
    expect(await worker.tick()).toBe(0);
  });

  it("does not retry a job whose dependency reports a nested lease loss", async () => {
    const store = createLockedStore();

    const greet = vi.fn(async () =>
      err({ type: "LEASE_EXPIRED" as const, workflowId: "nested", message: "lease lost" })
    );

    const worker = createEngine({ store, workflows: jobWith(greet) });
    await worker.enqueue("greet", { id: "job" });
    await worker.tick();
    await worker.tick();

    expect(greet).toHaveBeenCalledTimes(1);
    expect((await store.load("job"))?.metadata?.engineState).toBe("failed");
  });

  it("runs other queued jobs when one job's lease lookup fails", async () => {
    const store = createLockedStore();
    const greet = vi.fn(async () => ok("hi"));
    const onError = vi.fn();
    const worker = createEngine({ store, workflows: jobWith(greet), onError });
    await store.save("broken", left("greet", "queued"));
    await store.save("healthy", left("greet", "queued"));
    const updatedAt = new Date().toISOString();
    store.list = () => Promise.resolve([{ id: "broken", updatedAt }, { id: "healthy", updatedAt }]);
    const acquire = store.tryAcquire;
    store.tryAcquire = (id, options) => (id === "broken" ? refuse() : acquire(id, options));

    expect(await worker.tick()).toBe(1);
    expect(greet).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(new Error("down"));
    expect(await store.load("broken")).not.toBeNull();
  });

  it("does not run a job that an older engine left in processing, as that can be one that failed", async () => {
    const store = createLockedStore();
    const greet = vi.fn(async () => ok("hi"));
    const worker = createEngine({ store, workflows: jobWith(greet) });
    await store.save("job", left("greet", "processing"));

    expect(await worker.tick()).toBe(0);
    expect(greet).not.toHaveBeenCalled();
  });

  it.each([
    ["with leases", "workflow_completed", createLockedStore],
    ["without leases", "workflow_completed", createTestStore],
    ["with leases", "workflow_failed", createLockedStore],
    ["without leases", "workflow_failed", createTestStore],
  ] as const)("on a store %s, reports %s once when putting the job away fails at first", async (_name, reported, createStore) => {
    const store = createStore();
    const { delete: remove, save } = store;
    const events: Array<string> = [];
    store.delete = refuse;
    store.save = async (id, snapshot) => (snapshot.metadata?.engineState === "failed" && id === "job" ? refuse() : save(id, snapshot));
    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn }, fail: { deps: failDeps, fn: failFn } },
      onEvent: ({ type }) => { events.push(type); },
    });

    // Not through `enqueue`, which deletes a row as well.
    const snapshot = left(reported === "workflow_failed" ? "fail" : "greet", "queued");
    await save("job", { ...snapshot, metadata: { ...snapshot.metadata, __awaitly_enqueue_id: "first" } });
    await engine.tick();
    Object.assign(store, { delete: remove, save });
    await engine.tick();
    await engine.tick();

    expect(events.filter((type) => type === reported)).toHaveLength(1);
    expect((await store.load("job"))?.metadata?.engineState).toBe(reported === "workflow_failed" ? "failed" : undefined);
  });

  it("runs a crashed worker's job once its lease is free", async () => {
    const store = createLockedStore();
    await store.save("crashed", left("greet"));
    store.leases.set("crashed", "other-worker");
    engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn } } });

    expect(await engine.tick()).toBe(0);
    store.leases.clear();
    expect(await engine.tick()).toBe(1);
    expect(await store.load("crashed")).toBeNull();
    expect(store.leases.size).toBe(0);
  });

  it("leaves a running job alone when the store has no leases", async () => {
    const store = createTestStore();
    await store.save("maybe-running", left("greet"));
    engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn } } });

    expect(await engine.tick()).toBe(0);
  });

  it("resumes a crashed job that already saved its idempotency marker", async () => {
    const store = createLockedStore();
    const snapshot = left("greet");
    await store.save("crashed", {
      ...snapshot,
      metadata: { ...snapshot.metadata, idempotencyKey: "crashed-key" },
    });
    await store.save("idem:crashed-key", {
      ...snapshot,
      metadata: { workflowId: "crashed", idempotencyKey: "crashed-key", input: null },
    });
    const events: Array<EngineEvent> = [];
    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
      onEvent: (event) => events.push(event),
    });

    await engine.tick();

    expect(events.map((event) => event.type)).toContain("workflow_completed");
    expect(await store.load("crashed")).toBeNull();
  });

  it("does not run the job again when it crashed before removing it", async () => {
    const store = createLockedStore();
    const snapshot = left("greet");
    let greeted = 0;
    const deps = { greet: async () => ok(String(++greeted)) };
    await store.save("crashed", { ...snapshot, metadata: { ...snapshot.metadata, idempotencyKey: "key" } });
    const remove = store.delete;
    store.delete = () => Promise.reject(new Error("crashed"));
    engine = createEngine({ store, workflows: { greet: { deps, fn: testFn } } });
    await engine.tick();

    store.delete = remove;
    await store.save("crashed", { ...snapshot, metadata: { ...snapshot.metadata, idempotencyKey: "key" } });
    await engine.tick();

    expect(greeted).toBe(1);
    expect(await store.load("crashed")).toBeNull();
  });

  it("does not forget a completion record while the finished job still needs cleanup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = createLockedStore();
    const fn = vi.fn(() => "done");
    const remove = store.delete;
    const worker = createEngine({ store, workflows: { greet: { deps: {}, fn } } });

    try {
      await worker.enqueue("greet", { id: "job" });
      store.delete = (id) => (id === "job" ? refuse() : remove(id));
      await worker.tick();
      expect(fn).toHaveBeenCalledOnce();

      pass(61 * 60_000);
      const lease = await store.tryAcquire("job");

      if (!lease) {
        throw new Error("Expected the cleanup lease to be available");
      }

      await worker.tick();
      await store.release("job", lease.ownerToken);
      store.delete = remove;
      await worker.tick();

      expect(fn).toHaveBeenCalledOnce();
      expect(await store.load("job")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not recreate a completed job when a stale claim finishes saving", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      const store = expiringStore(createTestStore(), false);
      const saving = gate();
      const resume = gate();

      const slowStore = {
        ...store,
        async save(id: string, snapshot: WorkflowSnapshot) {
          saving.open();
          await resume.opened;
          await store.save(id, snapshot);
        },
      };

      const greet = vi.fn(async () => ok("hello"));
      const workflows = { greet: { deps: { greet }, fn: testFn, durableDefaults: { lockTtlMs: 100 } } };
      const slow = createEngine({ store: slowStore, workflows });
      const fast = createEngine({ store, workflows });
      await fast.enqueue("greet", { id: "job" });

      const staleTick = slow.tick();
      await saving.opened;
      vi.setSystemTime(Date.now() + 101);

      try {
        expect(await fast.tick()).toBe(1);
        expect(await store.load("job")).toBeNull();
      } finally {
        resume.open();
        await staleTick;
      }

      await fast.tick();
      expect(greet).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["completed", "failed"] as const)("reports once that a job %s when its worker loses the lease at the end", async (ending) => {
    const store = createLockedStore();
    let takeOver = true;

    const fenced = {
      ...store,
      async writeUnderLease(lease: { id: string; ownerToken: string }, rowId: string, snapshot: WorkflowSnapshot | null) {
        if (takeOver && rowId.startsWith("__awaitly_engine_ended__:")) {
          takeOver = false;
          store.leases.delete("job");
        }

        if (store.leases.get(lease.id) !== lease.ownerToken) {
          return false;
        }

        await (snapshot ? store.save(rowId, snapshot) : store.delete(rowId));

        return true;
      },
    };

    const events: Array<string> = [];
    const greet = async () => (ending === "completed" ? ok("hi") : err({ type: "DOWN" }));
    engine = createEngine({ store: fenced, workflows: jobWith(greet), onEvent: ({ type }) => { events.push(type); } });
    await engine.enqueue("greet", { id: "job" });

    await engine.tick();
    expect(events).not.toContain(`workflow_${ending}`);
    await engine.tick();
    await engine.tick();
    expect(events.filter((type) => type === `workflow_${ending}`)).toHaveLength(1);
  });

  it("finishes jobs on a store that finds out it cannot check the lease as it writes", async () => {
    const store = { ...createLockedStore(), writeUnderLease: async () => undefined };
    const events: Array<string> = [];
    engine = createEngine({ store, workflows: jobWith(async () => ok("hi")), onEvent: ({ type }) => { events.push(type); } });
    await engine.enqueue("greet", { id: "job" });
    await engine.tick();

    expect(events).toContain("workflow_completed");
    expect(await store.load("job")).toBeNull();
  });

  it("looks for a job it lost behind newer rows in the next tick", async () => {
    const base = createTestStore();
    // Newest first, as a real store lists them.
    let order: Array<string> = [];

    const ordered: SnapshotStore = {
      ...base,
      async save(id, snapshot) {
        order = [id, ...order.filter((other) => other !== id)];
        await base.save(id, snapshot);
      },
      async list(options) {
        const rows = new Map((await base.list()).map((row) => [row.id, row]));

        return order.flatMap((id) => rows.get(id) ?? []).slice(0, options?.limit);
      },
    };

    const store = expiringStore(ordered, false);

    const greet = vi.fn(async () => {
      if (greet.mock.calls.length === 1) {
        await new Promise((resolve) => { setTimeout(resolve, 60); });

        for (let row = 0; row < 30; row++) {
          await ordered.save(`idem:${row}`, left("other"));
        }
      }

      return ok("hi");
    });

    engine = createEngine({ store, workflows: { greet: { deps: { greet }, fn: testFn, durableDefaults: { lockTtlMs: 40 } } } });
    await engine.enqueue("greet", { id: "job" });
    await engine.tick();
    expect(await store.load("job")).not.toBeNull();
    await engine.tick();
    expect(await store.load("job")).toBeNull();
  });

  it("does not fail a job because the worker that took over its key is running", async () => {
    const base = expiringStore(createTestStore(), false);

    const store = {
      ...base,
      // Nobody else has taken the lease on the job itself, so the store lets this worker write.
      async writeUnderLease(_lease: { id: string }, rowId: string, snapshot: WorkflowSnapshot | null) {
        await (snapshot ? base.save(rowId, snapshot) : base.delete(rowId));

        return true;
      },
    };

    const takenOver = { workflowId: "other", idempotencyKey: "key", input: null };
    const { load } = store;
    let looks = 0;

    // The worker freezes after it has taken its leases, and another job takes the key meanwhile.
    store.load = async (id) => {
      if (id === "__awaitly_idem_running__:key" && ++looks === 2) {
        await new Promise((resolve) => { setTimeout(resolve, 60); });
        await store.save(id, { ...left("greet"), metadata: takenOver });
      }

      return load(id);
    };

    const events: Array<string> = [];
    engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn, durableDefaults: { lockTtlMs: 40 } } }, onEvent: ({ type }) => { events.push(type); } });
    await engine.enqueue("greet", { id: "job", idempotencyKey: "key" });
    await engine.tick();

    expect(events).not.toContain("workflow_failed");
    expect((await store.load("job"))?.metadata?.engineState).toBe("running");
  });

  it("runs the registered workflow of a job replaced during lease acquisition", async () => {
    const store = createLockedStore();
    const oldWorkflow = vi.fn(async () => "old");
    const newWorkflow = vi.fn(async () => "new");

    const worker = createEngine({
      store,
      workflows: {
        old: { deps: {}, fn: oldWorkflow },
        replacement: { deps: {}, fn: newWorkflow },
      },
    });

    await worker.enqueue("old", { id: "job" });
    const { tryAcquire } = store;
    store.tryAcquire = async (id) => {
      store.tryAcquire = tryAcquire;
      await worker.enqueue("replacement", { id: "job" });

      return tryAcquire(id);
    };

    await worker.tick();
    await worker.tick();

    expect(oldWorkflow).not.toHaveBeenCalled();
    expect(newWorkflow).toHaveBeenCalledTimes(1);
  });

  it("finishes a job whose idempotency key is empty", async () => {
    const store = createLockedStore();
    const greet = vi.fn(async () => ok("hi"));
    engine = createEngine({ store, workflows: jobWith(greet) });
    const id = await engine.enqueue("greet", { idempotencyKey: "" });

    expect(await engine.tick()).toBe(1);
    expect(await store.load(id)).toBeNull();
    expect(await engine.tick()).toBe(0);
    expect(greet).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["only the answer", ["idem:key"]],
    ["nothing about the key", ["idem:key", "__awaitly_idem_running__:key"]],
  ])("without leases, finishes the job once the store works again after it could not save %s", async (_name, refused) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = createTestStore();
    const { save } = store;
    const events: Array<string> = [];
    const greet = vi.fn(async () => ok("hi"));
    let down = false;

    store.save = async (id, snapshot) => {
      if (down && refused.includes(id)) {
        throw new Error("down");
      }

      return save(id, snapshot);
    };

    greet.mockImplementation(async () => {
      down = true;

      return ok("hi");
    });

    engine = createEngine({ store, workflows: jobWith(greet), onEvent: ({ type }) => { events.push(type); } });
    const id = await engine.enqueue("greet", { idempotencyKey: "key" });

    await engine.tick();
    expect(events).not.toContain("workflow_completed");
    down = false;
    await engine.tick();
    pass(61_000);
    await engine.tick();

    expect(events.filter((type) => type === "workflow_completed")).toHaveLength(1);
    expect(events).not.toContain("workflow_failed");
    expect(await store.load(id)).toBeNull();
    expect((await store.load("idem:key"))?.execution.status).toBe("completed");
    expect(greet).toHaveBeenCalledTimes(1);
  });

  it("works through a burst of jobs without waiting for the next full look", async () => {
    const store = createLockedStore();
    engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn }, fail: { deps: failDeps, fn: failFn } }, concurrency: 1 });
    await engine.tick();

    for (let i = 0; i < 10; i++) {
      await engine.enqueue(i % 2 === 0 ? "greet" : "fail");
    }

    let ran = 0;

    for (let i = 0; i < 10; i++) {
      ran += await engine.tick();
    }

    expect(ran).toBe(10);
  });

  it("finds new jobs behind the rows the last tick left", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      const store = createLockedStore();
      let waiting = 3;

      const fail = async () => {
        for (; waiting > 0; waiting--) {
          await engine?.enqueue("greet");
        }

        pass(1);

        return err({ type: "FAIL" as const });
      };

      engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn }, fail: { deps: { fail }, fn: failFn } }, concurrency: 3 });
      await engine.enqueue("fail");
      await engine.enqueue("fail");

      expect(await engine.tick()).toBe(2);
      expect(await engine.tick()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishes the job on a later tick when its answer could not be saved", async () => {
    const store = createLockedStore();
    const { save } = store;
    let greeted = 0;
    let saves = true;

    store.save = async (id, snapshot) => {
      if (!saves && snapshot.execution.status === "completed") {
        throw new Error("down");
      }

      await save(id, snapshot);
    };

    const deps = { greet: async () => ok(String(++greeted)) };
    engine = createEngine({ store, workflows: { greet: { deps, fn: testFn } } });
    const id = await engine.enqueue("greet", { idempotencyKey: "key" });
    saves = false;
    await engine.tick();
    saves = true;
    await engine.tick();

    expect(greeted).toBe(1);
    expect(await store.load(id)).toBeNull();
    expect((await store.load("idem:key"))?.execution.status).toBe("completed");
  });

  it("does not run a failed job again", async () => {
    const store = createLockedStore();
    engine = createEngine({ store, workflows: { fail: { deps: failDeps, fn: failFn } } });
    await engine.enqueue("fail", { id: "fails" });

    expect(await engine.tick()).toBe(1);
    expect((await store.load("fails"))?.metadata?.engineState).toBe("failed");
    expect(store.leases.size).toBe(0);
    expect(await engine.tick()).toBe(0);
  });

  it("runs unrelated jobs after a failed job leaves its key in use", async () => {
    const store = createLockedStore();
    engine = createEngine({
      store,
      workflows: { fail: { deps: failDeps, fn: failFn }, greet: { deps: testDeps, fn: testFn } },
      concurrency: 1,
    });
    await engine.enqueue("fail", { id: "owner", idempotencyKey: "key" });
    await engine.tick();
    await engine.enqueue("greet", { id: "contender", idempotencyKey: "key" });
    await engine.tick();
    await engine.enqueue("greet", { id: "unrelated" });

    await engine.tick();
    await engine.tick();

    expect(await store.load("unrelated")).toBeNull();
  });

  it("recovers an older job while fresh jobs fill each tick", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      const store = createLockedStore();
      await store.save("crashed", left("greet"));
      engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn } }, concurrency: 1 });

      for (let tick = 0; tick < 5; tick++) {
        pass(60_000);
        await engine.enqueue("greet");
        await engine.tick();
      }

      expect(await store.load("crashed")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds a job behind more rows than a tick lists", async () => {
    const store = createLockedStore();
    await store.save("crashed", left("greet"));

    for (let i = 0; i < 20; i++) {
      await store.save(`failed-${i}`, left("greet", "failed"));
    }

    engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn } }, concurrency: 1 });

    expect(await engine.tick()).toBe(1);
  });

  it("finishes a job its idempotency key already answers", async () => {
    const store = createLockedStore();
    engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn } } });
    await engine.enqueue("greet", { id: "first", idempotencyKey: "key" });
    await engine.tick();
    await engine.enqueue("greet", { id: "second", idempotencyKey: "key" });
    await engine.tick();

    expect(await store.load("second")).toBeNull();
  });

  it.each([
    ["with", createLockedStore],
    ["without", createTestStore],
  ])("runs a job once its idempotency result can be read again, %s leases", async (_kind, create) => {
    const store: SnapshotStore = create();
    const load = store.load;
    let resultUnavailable = false;
    let firstStart = true;
    store.load = (id) => id === "idem:retry-key" && resultUnavailable ? refuse() : load(id);
    const fn = vi.fn(() => "done");

    const onEvent = (event: EngineEvent) => {
      if (event.type === "workflow_started" && firstStart) {
        firstStart = false;
        resultUnavailable = true;
      }
    };

    const worker = createEngine({ store, workflows: { greet: { deps: {}, fn } }, onEvent });
    await worker.enqueue("greet", { id: "job", idempotencyKey: "retry-key" });

    await worker.tick();
    expect(fn).not.toHaveBeenCalled();

    resultUnavailable = false;
    await worker.tick();

    expect(fn).toHaveBeenCalledOnce();
  });

  it("retries when a store load rejects with a string", async () => {
    const store = createLockedStore();
    const load = vi.spyOn(store, "load");
    let failedOnce = false;
    const fn = vi.fn(() => "done");

    const worker = createEngine({
      store,
      workflows: { greet: { deps: {}, fn } },
      onEvent(event) {
        if (event.type === "workflow_started" && !failedOnce) {
          failedOnce = true;
          load.mockRejectedValueOnce("connection reset");
        }
      },
    });

    await worker.enqueue("greet", { id: "job", idempotencyKey: "retry-key" });

    await worker.tick();
    expect(fn).not.toHaveBeenCalled();

    await worker.tick();
    expect(fn).toHaveBeenCalledOnce();
  });

  it("keeps checkpoints when saving the completed idempotency marker fails", async () => {
    const store = createLockedStore();
    const save = store.save;
    store.save = async (id, snapshot) => {
      if (id === "idem:retry-key" && snapshot.execution.status === "completed") {
        throw new Error("marker write failed");
      }

      await save(id, snapshot);
    };

    engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn } } });
    const id = await engine.enqueue("greet", { idempotencyKey: "retry-key" });

    await engine.tick();

    expect((await store.load(id))?.steps.greet).toMatchObject({ ok: true });
  });

  it("fails a job that an older version queued under an id that is reserved now", async () => {
    const store = createLockedStore();
    const onEvent = vi.fn();
    engine = createEngine({ store, workflows: jobWith(async () => ok("hi")), onEvent });
    await store.save("__awaitly_mine", left("greet", "queued"));
    await engine.tick();

    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow_failed", id: "__awaitly_mine" }));
  });

  it("waits for the job that has its key when an older version noted that", async () => {
    const store = createLockedStore();
    const onEvent = vi.fn();
    engine = createEngine({ store, workflows: jobWith(async () => ok("hi")), onEvent });
    const queued = left("greet", "queued");
    const withKey = { ...queued, metadata: { ...queued.metadata, idempotencyKey: "key" } };
    await store.save("owner", withKey);
    await store.save("contender", withKey);
    await store.save("idem:key", { ...queued, metadata: { workflowId: "owner", idempotencyKey: "key" } });
    const updatedAt = new Date().toISOString();
    const { list } = store;
    store.list = async () => [{ id: "contender", updatedAt }, { id: "owner", updatedAt }];
    await engine.tick();
    store.list = list;
    await engine.tick();
    await engine.tick();

    expect(onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "workflow_failed" }));
    expect(await store.load("owner")).toBeNull();
    expect(await store.load("contender")).toBeNull();
  });

  it("runs a workflow whose version is not 1", async () => {
    const store = createTestStore();
    const events: Array<EngineEvent> = [];
    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn, durableDefaults: { version: 2 } } },
      onEvent: (e) => events.push(e),
    });
    await engine.enqueue("greet");
    await engine.tick();

    expect(events.map((e) => e.type)).toContain("workflow_completed");
  });
});
