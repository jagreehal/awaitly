import { afterEach, describe, expect, it, vi } from "vitest";
import { createEngine } from ".";
import { ok } from "../core";
import { durable } from "../durable";
import { createLockedStore, createTestStore, gate, jobWith, left, testDeps, testFn } from "./test-helpers";
import type { EngineEvent } from "./types";

let engine: ReturnType<typeof createEngine> | undefined;

afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

describe("when jobs share an idempotency key", () => {
  it("runs one, and the other worker's job waits for its answer", async () => {
    vi.resetModules();
    const { createEngine: createOtherEngine } = await import(".");
    const store = createLockedStore();
    const [started, finish] = [gate(), gate()];

    const greet = vi.fn(async () => {
      started.open();
      await finish.opened;

      return ok("hi");
    });

    const events: Array<string> = [];
    const onEvent = ({ type }: EngineEvent) => { events.push(type); };

    engine = createEngine({ store, workflows: jobWith(greet), onEvent });
    const other = createOtherEngine({ store, workflows: jobWith(greet), onEvent });
    await engine.enqueue("greet", { id: "a", idempotencyKey: "key" });
    const first = engine.tick();
    await started.opened;
    await other.enqueue("greet", { id: "b", idempotencyKey: "key" });

    expect(await other.tick()).toBe(0);
    finish.open();
    expect(await first).toBe(1);
    expect(await other.tick()).toBe(1);
    expect(greet).toHaveBeenCalledTimes(1);
    expect(events).not.toContain("workflow_failed");
    expect(await store.load("b")).toBeNull();
    expect(store.leases.size).toBe(0);
  });

  it("runs one for both in the same tick, on a store without leases", async () => {
    const greet = vi.fn(async () => ok("hi"));
    const store = createTestStore();
    engine = createEngine({ store, workflows: jobWith(greet) });
    await engine.enqueue("greet", { id: "a", idempotencyKey: "key" });
    await engine.enqueue("greet", { id: "b", idempotencyKey: "key" });

    expect(await engine.tick()).toBe(2);
    expect(greet).toHaveBeenCalledTimes(1);
    expect(await store.load("a")).toBeNull();
    expect(await store.load("b")).toBeNull();
  });

  it("retries both jobs when their shared run cannot read the store", async () => {
    const store = createTestStore();
    const secondStarted = gate();
    const { load } = store;

    store.load = async (id) => {
      if (id === "idem:key") {
        store.load = load;
        await secondStarted.opened;
        throw new Error("store unavailable");
      }

      return load(id);
    };

    const completed: Array<string> = [];
    engine = createEngine({
      store,
      workflows: jobWith(async () => ok("hi")),
      onEvent(event) {
        if (event.type === "workflow_started" && event.id === "b") {
          secondStarted.open();
        }

        if (event.type === "workflow_completed") {
          completed.push(event.id);
        }
      },
    });
    await engine.enqueue("greet", { id: "a", idempotencyKey: "key" });
    await engine.enqueue("greet", { id: "b", idempotencyKey: "key" });

    await engine.tick();
    await engine.tick();

    expect(new Set(completed)).toEqual(new Set(["a", "b"]));
  });

  it("blocks a direct run of a job that the engine is running, on a store without leases", async () => {
    const store = createTestStore();
    const [started, finish] = [gate(), gate()];

    const greet = vi.fn(async () => {
      started.open();
      await finish.opened;

      return ok("hi");
    });

    engine = createEngine({ store, workflows: jobWith(greet) });
    await engine.enqueue("greet", { id: "job" });
    const tick = engine.tick();
    await started.opened;

    const direct = await durable.run({ greet }, ({ step }) => step("greet", () => greet()), { id: "job", store });

    expect(direct).toMatchObject({ error: { type: "CONCURRENT_EXECUTION" } });
    finish.open();
    expect(await tick).toBe(1);
    expect(greet).toHaveBeenCalledTimes(1);
  });

  it("leaves a job waiting while another with its key is still to be recovered", async () => {
    const store = createLockedStore();
    const crashedJob = left("greet");
    await store.save("crashed", { ...crashedJob, metadata: { ...crashedJob.metadata, idempotencyKey: "key" } });

    await store.save("__awaitly_idem_running__:key", {
      ...left("greet"),
      metadata: { workflowId: "crashed", idempotencyKey: "key", input: null },
    });

    const greet = vi.fn(async () => ok("hi"));
    const events: Array<string> = [];
    engine = createEngine({ store, workflows: jobWith(greet), onEvent: ({ type }) => { events.push(type); } });
    await engine.enqueue("greet", { id: "new", idempotencyKey: "key" });
    // The new job first, as a store that lists the newest first has it.
    const { list } = store;
    store.list = async () => {
      const rows = await list();

      return [...rows.filter(({ id }) => id === "new"), ...rows.filter(({ id }) => id !== "new")];
    };

    await engine.tick();
    await engine.tick();
    expect(events.filter((type) => type === "workflow_completed")).toHaveLength(2);
    expect(events).not.toContain("workflow_failed");
    expect(greet).toHaveBeenCalledTimes(1);
  });

  it("waits for the key of a crashed job, and then recovers it", async () => {
    const store = createLockedStore();
    const job = left("greet");

    await store.save("job", { ...job, metadata: { ...job.metadata, idempotencyKey: "key" } });
    store.leases.set("__awaitly_idem_running__:key", "crashed");
    engine = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn } } });

    expect(await engine.tick()).toBe(0);
    store.leases.clear();
    expect(await engine.tick()).toBe(1);
    expect(await store.load("job")).toBeNull();
  });

  it("does not run a new job with the same id under the lease of another key", async () => {
    const store = createLockedStore();
    const greet = vi.fn(async () => ok("hi"));
    engine = createEngine({ store, workflows: jobWith(greet) });
    await engine.enqueue("greet", { id: "job", idempotencyKey: "old" });
    const { tryAcquire } = store;

    store.tryAcquire = async (id) => {
      store.tryAcquire = tryAcquire;
      await engine?.enqueue("greet", { id: "job", idempotencyKey: "new" });

      return tryAcquire(id);
    };

    expect(await engine.tick()).toBe(0);
    expect(await engine.tick()).toBe(1);
    expect((await store.load("idem:new"))?.execution.status).toBe("completed");
    expect(await store.load("idem:old")).toBeNull();
  });
});

it("settles a job sharing the key of an ended job whose cleanup failed", async () => {
  const store = createLockedStore();

  const first = createEngine({
    store,
    workflows: { first: { deps: {}, fn: () => { throw new Error("workflow failed"); } } },
  });

  const other = createEngine({ store, workflows: jobWith(async () => ok("hi")) });
  const save = store.save;

  store.save = (id, snapshot) =>
    id === "first" && snapshot.metadata?.engineState === "failed"
      ? Promise.reject(new Error("could not update the job row"))
      : save(id, snapshot);

  await first.enqueue("first", { id: "first", idempotencyKey: "key" });
  expect(await first.tick()).toBe(1);
  expect((await store.load("first"))?.metadata?.engineState).toBe("running");
  store.save = save;

  await other.enqueue("greet", { id: "other", idempotencyKey: "key" });
  await other.tick();

  expect((await store.load("other"))?.metadata?.engineState).toBe("failed");
});
