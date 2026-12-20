import { afterEach, describe, expect, it, vi } from "vitest";
import { createEngine } from ".";
import { err, ok } from "../core";
import { durable } from "../durable";
import { createLockedStore, createTestStore, gate, jobWith, left, pass, twoSteps } from "./test-helpers";

let engine: ReturnType<typeof createEngine> | undefined;

afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

const refuse = () => Promise.reject(new Error("down"));

it("leaves a failed job as failed when a step of it ends later", async () => {
  const store = createTestStore();
  const slow = gate();
  const deps = { slow: () => slow.opened.then(() => ok("slow")), fail: () => Promise.resolve(err({ type: "DOWN" })) };

  const engine = createEngine({
    store,
    workflows: {
      both: {
        deps,
        fn: async ({ step }) => {
          await step("first", () => ok("first"));

          return Promise.all([step("slow", () => deps.slow()), step("fail", () => deps.fail())]);
        },
      },
    },
  });

  await engine.enqueue("both", { id: "job" });
  await engine.tick();
  slow.open();
  await new Promise((resolve) => { setTimeout(resolve, 5); });

  expect((await store.load("job"))?.metadata?.engineState).toBe("failed");
});

describe("jobs with the same id", () => {
  it.each(["as the first job", "after waiting"])("run after one that crashed on a store without leases, which ran %s", async (how) => {
    const store = createTestStore();
    const hangs = createEngine({ store, workflows: jobWith(() => new Promise(() => {})) });
    await hangs.enqueue("greet", { id: "nightly" });

    if (how === "after waiting") {
      const job = await store.load("nightly");
      const waitedIn = "__awaitly_engine_next__:nightly:000000000001-x";

      if (!job || !("metadata" in job)) {
        throw new Error("The job should be stored");
      }

      await store.save(waitedIn, job);
      await store.save("nightly", { ...job, metadata: { ...job.metadata, __awaitly_waited_in: waitedIn, __awaitly_had_to_wait: true } });
    }

    void hangs.tick();
    await vi.waitFor(async () => { expect(await store.load("nightly")).toMatchObject({ metadata: { engineState: "running" } }); });
    await hangs.enqueue("greet", { id: "nightly" });

    // Another object with the same rows, as a new process would have.
    const reopened = createTestStore();

    for (const { id } of await store.list()) {
      const row = await store.load(id);
      await (row && reopened.save(id, row));
    }

    const greet = vi.fn(async () => ok("hi"));
    const restarted = createEngine({ store: reopened, workflows: jobWith(greet) });
    await restarted.tick();
    expect(greet).toHaveBeenCalledTimes(1);

    await restarted.enqueue("greet", { id: "nightly" });
    await restarted.tick();
    expect(greet).toHaveBeenCalledTimes(2);
    expect(await reopened.list()).toEqual([]);
  });

  it("does not replay a completed job whose backup outlives the end record", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      const store = createLockedStore();
      const greet = vi.fn(async () => ok("hi"));
      const worker = createEngine({ store, workflows: jobWith(greet) });
      const save = store.save;
      store.save = (id, snapshot) =>
        "metadata" in snapshot && snapshot.metadata?.__awaitly_waited_in !== undefined
          ? refuse()
          : save(id, snapshot);
      await worker.enqueue("greet", { id: "job" });
      store.save = save;

      await worker.tick();
      expect(greet).toHaveBeenCalledOnce();
      expect(await store.load("job")).toBeNull();

      pass(61 * 60_000);
      await createEngine({ store, workflows: {} }).tick();
      await worker.tick();

      expect(greet).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs a replacement after a completed job whose workflow was removed", async () => {
    const store = createLockedStore();
    const oldWorker = createEngine({ store, workflows: { old: { deps: {}, fn: () => "done" } } });
    const id = await oldWorker.enqueue("old");
    const remove = store.delete;
    store.delete = (rowId) => (rowId === id ? refuse() : remove(rowId));
    await oldWorker.tick();
    store.delete = remove;

    const greet = vi.fn(async () => ok("hi"));
    const worker = createEngine({ store, workflows: jobWith(greet) });
    await worker.enqueue("greet", { id });
    await worker.tick();

    expect(greet).toHaveBeenCalledOnce();
  });

  it("runs a replacement behind the backup of a completed job whose workflow was removed", async () => {
    const store = createLockedStore();
    const oldWorker = createEngine({ store, workflows: { old: { deps: {}, fn: () => "done" } } });
    await oldWorker.enqueue("old", { id: "job" });

    const remove = store.delete;
    store.delete = (id) => (id.startsWith("__awaitly_engine_next__:") ? refuse() : remove(id));
    await oldWorker.tick();
    store.delete = remove;

    const greet = vi.fn(async () => ok("hi"));
    const worker = createEngine({ store, workflows: jobWith(greet) });
    await worker.enqueue("greet", { id: "job" });
    await worker.tick();
    await worker.tick();

    expect(greet).toHaveBeenCalledOnce();
  });

  it("preserves unrelated job rows named in legacy enqueue metadata", async () => {
    const store = createTestStore();
    const worker = createEngine({ store, workflows: jobWith(async () => ok("hi")) });
    const legacy = left("greet", "queued");

    await store.save("legacy", {
      ...legacy,
      metadata: { ...legacy.metadata, __awaitly_waited_in: "unrelated" },
    });
    await worker.enqueue("greet", { id: "unrelated" });
    await worker.enqueue("greet", { id: "legacy" });

    expect(await store.load("unrelated")).not.toBeNull();
  });

  it("keeps a workflow whose id from an older version looks like a record's", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      const store = createTestStore();
      const id = "__awaitly_engine_ended__:mine";
      await store.save(id, left("other"));
      pass(61 * 60_000);

      await createEngine({ store, workflows: {} }).tick();

      expect(await store.load(id)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("processes new jobs when the store contains a legacy ID resembling a waiting row", async () => {
    const store = createTestStore();
    const greet = vi.fn(async () => ok("hi"));
    const worker = createEngine({ store, workflows: jobWith(greet) });

    await store.save("__awaitly_engine_next__:%ZZ:legacy", left("greet"));
    await worker.enqueue("greet", { id: "new-job" });

    expect(await worker.tick()).toBe(1);
    expect(greet).toHaveBeenCalledOnce();
  });

  it("keeps generated job IDs out of the idempotency namespace", async () => {
    const store = createTestStore();
    const fn = vi.fn(() => "queued");
    const worker = createEngine({ store, workflows: { idem: { deps: {}, fn } } });
    const id = await worker.enqueue("idem");

    const result = await durable.run({}, () => "saved", { store, id: "other", idempotencyKey: id.slice("idem:".length) });
    await worker.tick();

    expect(result).toEqual(ok("saved"));
    expect(fn).toHaveBeenCalledOnce();
  });

  it.each(["a:b%3A/ü", "\uD800"])("takes any text as an id: %j", async (id) => {
    const store = createLockedStore();
    const greet = vi.fn(async () => ok("hi"));
    const worker = createEngine({ store, workflows: jobWith(greet) });
    await store.save(id, left("greet"));
    await worker.enqueue("greet", { id });
    await worker.tick();
    await worker.tick();

    expect(greet).toHaveBeenCalledTimes(2);
    expect(await store.load(id)).toBeNull();
  });

  it("enqueues a job, and reports the error, when only the copy of it cannot be saved", async () => {
    const store = createLockedStore();
    const { save } = store;
    store.save = (id, snapshot) =>
      id.startsWith("__awaitly_engine_next__:") ? refuse() : save(id, snapshot);
    const greet = vi.fn(async () => ok("hi"));
    const onError = vi.fn();
    const worker = createEngine({ store, workflows: jobWith(greet), onError });

    expect(await worker.enqueue("greet", { id: "job" })).toBe("job");
    expect(onError).toHaveBeenCalledWith(new Error("down"));
    expect(await worker.tick()).toBe(1);
    expect(await worker.tick()).toBe(0);
    expect(greet).toHaveBeenCalledOnce();
  });

  it("keeps same-ID jobs in enqueue order when the clock moves backward", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [started, finish] = [gate(), gate()];
    const earlier = vi.fn();
    const later = vi.fn();

    const worker = createEngine({
      store: createTestStore(),
      workflows: {
        running: {
          deps: {},
          async fn() {
            started.open();
            await finish.opened;
          },
        },
        earlier: { deps: {}, fn: earlier },
        later: { deps: {}, fn: later },
      },
    });

    try {
      await worker.enqueue("running", { id: "job" });
      const running = worker.tick();
      await started.opened;

      try {
        await worker.enqueue("earlier", { id: "job" });
        pass(-1000);
        await worker.enqueue("later", { id: "job" });
      } finally {
        finish.open();
        await running;
      }

      expect(await worker.tick()).toBe(1);
      expect(earlier).toHaveBeenCalledOnce();
      expect(later).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs same-ID waiting jobs in enqueue order when their timestamps tie", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [started, finish] = [gate(), gate()];
    const order: Array<string> = [];

    const worker = createEngine({
      store: createTestStore(),
      workflows: {
        first: {
          deps: {},
          async fn() {
            started.open();
            await finish.opened;
          },
        },
        second: { deps: {}, fn: vi.fn() },
        third: { deps: {}, fn: vi.fn() },
      },
      onEvent(event) {
        if (event.type === "workflow_started") {
          order.push(event.workflowName);
        }
      },
    });

    try {
      await worker.enqueue("first", { id: "job" });
      const running = worker.tick();
      await started.opened;

      try {
        await worker.enqueue("second", { id: "job" });
        await worker.enqueue("third", { id: "job" });
      } finally {
        finish.open();
        await running;
      }

      await worker.tick();
      await worker.tick();
      expect(order).toEqual(["first", "second", "third"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs the oldest same-ID waiting job when a tick lists only recent rows", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [started, finish] = [gate(), gate()];
    const oldest = vi.fn();
    const newer = vi.fn();

    const worker = createEngine({
      store: createTestStore(),
      concurrency: 2,
      workflows: {
        first: {
          deps: {},
          async fn() {
            started.open();
            await finish.opened;
          },
        },
        oldest: { deps: {}, fn: oldest },
        newer: { deps: {}, fn: newer },
      },
    });

    try {
      await worker.enqueue("first", { id: "job" });
      const running = worker.tick();
      await started.opened;

      try {
        await worker.enqueue("oldest", { id: "job" });

        for (let index = 0; index < 8; index += 1) {
          pass(1);
          await worker.enqueue("newer", { id: "job" });
        }
      } finally {
        finish.open();
        await running;
      }

      await worker.tick();
      expect(oldest).toHaveBeenCalledOnce();
      expect(newer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs an existing waiting job before a later enqueue with the same ID", async () => {
    const [started, finish] = [gate(), gate()];
    const order: Array<string> = [];

    const worker = createEngine({
      store: createLockedStore(),
      workflows: {
        first: {
          deps: {},
          async fn() {
            started.open();
            await finish.opened;
          },
        },
        second: { deps: {}, fn: vi.fn() },
        third: { deps: {}, fn: vi.fn() },
      },
      onEvent(event) {
        if (event.type === "workflow_started") {
          order.push(event.workflowName);
        }
      },
    });

    await worker.enqueue("first", { id: "job" });
    const running = worker.tick();
    await started.opened;

    try {
      await worker.enqueue("second", { id: "job" });
    } finally {
      finish.open();
      await running;
    }

    await worker.enqueue("third", { id: "job" });
    await worker.tick();
    await worker.tick();

    expect(order).toEqual(["first", "second", "third"]);
  });

  it.each(["waitedIn", "__awaitly_waited_in"])("does not delete another job named by custom metadata %s", async (name) => {
    const store = createTestStore();
    const worker = createEngine({ store, workflows: jobWith(async () => ok("hi")) });
    await worker.enqueue("greet", { id: "other" });
    await worker.enqueue("greet", { id: "job", metadata: { [name]: "other" } });
    await worker.enqueue("greet", { id: "job" });

    expect(await store.load("other")).not.toBeNull();
  });

  it("does not delete another job's waiting row named in enqueue metadata", async () => {
    const store = createTestStore();
    const worker = createEngine({ store, workflows: jobWith(async () => ok("hi")) });
    const waiting = "__awaitly_engine_next__:other:replacement";
    await store.save(waiting, left("greet", "queued"));

    await worker.enqueue("greet", { id: "job", metadata: { __awaitly_waited_in: waiting } });
    await worker.enqueue("greet", { id: "job" });

    expect(await store.load(waiting)).not.toBeNull();
  });

  it("keeps a crashed job when a replacement is enqueued before recovery", async () => {
    const store = createLockedStore();
    const greet = vi.fn(async () => ok("hi"));
    const worker = createEngine({ store, workflows: jobWith(greet) });
    await store.save("job", left("greet"));
    await worker.enqueue("greet", { id: "job", input: "replacement" });

    await worker.tick();
    await worker.tick();

    expect(greet).toHaveBeenCalledTimes(2);
  });

  it("preserves a replacement enqueued while the first enqueue holds the job lease", async () => {
    const store = createLockedStore();
    const saved = gate();
    const resume = gate();
    const { save } = store;
    const greet = vi.fn(async () => ok("hi"));
    const worker = createEngine({ store, workflows: jobWith(greet) });
    store.save = async (id, snapshot) => {
      await save(id, snapshot);

      if (id === "job" && snapshot.metadata?.input === "first") {
        saved.open();
        await resume.opened;
      }
    };

    const first = worker.enqueue("greet", { id: "job", input: "first" });
    await saved.opened;

    try {
      await worker.enqueue("greet", { id: "job", input: "replacement" });
    } finally {
      resume.open();
      await first;
    }

    // The first had its place already, so both run.
    expect(await worker.tick()).toBe(1);
    expect(await worker.tick()).toBe(1);
    expect(greet).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["with leases", createLockedStore],
    ["without leases", createTestStore],
  ])("preserves a replacement enqueued while the previous job is running, on a store %s", async (_name, createStore) => {
    const store = createStore();
    const [started, finish] = [gate(), gate()];

    const greet = vi.fn(async () => {
      started.open();
      await finish.opened;

      return ok("hi");
    });

    // Two steps, so the running job saves a checkpoint after the replacement has come.
    engine = createEngine({ store, workflows: { greet: { deps: { greet }, fn: twoSteps } } });
    await engine.enqueue("greet", { id: "job" });
    const firstTick = engine.tick();
    await started.opened;

    try {
      await engine.enqueue("greet", { id: "job", input: "replacement" });
    } finally {
      finish.open();
      await firstTick;
    }

    expect(await engine.tick()).toBe(1);
    expect(greet).toHaveBeenCalledTimes(4);
    expect(await store.list({ prefix: "__awaitly_engine_next__:" })).toEqual([]);
    expect(await engine.tick()).toBe(0);
  });

  it.each([
    ["with leases", createLockedStore],
    ["without leases", createTestStore],
  ])("runs a waiting job once when its waiting row cannot be deleted at first, on a store %s", async (_name, createStore) => {
    const store = createStore();
    const greet = vi.fn(async () => ok("hi"));
    const events: Array<string> = [];
    engine = createEngine({ store, workflows: jobWith(greet), onEvent: ({ type }) => { events.push(type); } });
    await store.save("__awaitly_engine_next__:job:row", { ...left("greet", "queued"), metadata: { ...left("greet", "queued").metadata, __awaitly_enqueue_id: "next" } });

    const { delete: remove } = store;
    store.delete = async (id) => (id.startsWith("__awaitly_engine_next__:") ? refuse() : remove(id));
    await engine.tick();
    store.delete = remove;
    await engine.tick();

    expect(await engine.tick()).toBe(0);
    expect(events.filter((type) => type === "workflow_completed")).toHaveLength(1);
    expect(greet).toHaveBeenCalledTimes(1);
    expect(await store.load("job")).toBeNull();
    expect(await store.list({ prefix: "__awaitly_engine_next__:" })).toEqual([]);
  });
});

it("keeps a promoted job when its worker stops before marking it running", async () => {
  const store = createLockedStore();
  let interrupt = false;

  store.writeUnderLease = async ({ id, ownerToken }, rowId, snapshot) => {
    if (store.leases.get(id) !== ownerToken) {
      return false;
    }

    if (interrupt && snapshot?.metadata?.engineState === "running") {
      throw new Error("worker stopped before marking the promoted job running");
    }

    await (snapshot ? store.save(rowId, snapshot) : store.delete(rowId));

    return true;
  };

  const promoted = vi.fn(() => "promoted");
  const later = vi.fn(() => "later");

  const options = {
    store,
    workflows: {
      initial: { deps: {}, fn: () => "initial" },
      promoted: { deps: {}, fn: promoted },
      later: { deps: {}, fn: later },
    },
  };

  const worker = createEngine(options);

  await store.save("job", left("initial"));
  await worker.enqueue("promoted", { id: "job" });
  expect(await worker.tick()).toBe(1);

  interrupt = true;
  expect(await worker.tick()).toBe(0);
  expect((await store.load("job"))?.metadata).toMatchObject({ workflowName: "promoted", engineState: "queued" });

  interrupt = false;
  const restarted = createEngine(options);
  await restarted.enqueue("later", { id: "job" });
  await restarted.tick();
  await restarted.tick();

  expect(promoted).toHaveBeenCalledOnce();
  expect(later).toHaveBeenCalledOnce();
});

it("stays stopped when its engine_start handler calls stop", async () => {
  vi.useFakeTimers();

  try {
    const store = createTestStore();
    const list = vi.spyOn(store, "list");

    const worker = createEngine({
      store,
      workflows: {},
      onEvent(event) {
        if (event.type === "engine_start") {
          void worker.stop();
        }
      },
    });

    worker.start(10);
    await vi.advanceTimersByTimeAsync(0);
    list.mockClear();
    await vi.advanceTimersByTimeAsync(20);

    expect(list).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("marks a returned lease error as failed when the job has no lease", async () => {
  const store = createTestStore();
  const id = "job";

  const worker = createEngine({
    store,
    workflows: jobWith(async () => err({ type: "LEASE_EXPIRED", workflowId: id, message: "lease expired" })),
  });

  await worker.enqueue("greet", { id });
  await worker.tick();

  expect(await worker.tick()).toBe(0);
  expect((await store.load(id))?.metadata?.engineState).toBe("failed");
});

it("preserves a legacy checkpoint whose ID resembles a waiting row", async () => {
  const store = createTestStore();
  const id = "__awaitly_engine_next__:invoice:000000000001-01234567-89ab-4def-8123-456789abcdef";

  const checkpoint = {
    ...left("invoice"),
    metadata: { version: 1 },
    steps: { charge: { ok: true as const, value: "receipt" } },
  };

  await store.save(id, checkpoint);
  await createEngine({ store, workflows: {} }).tick();

  expect(await store.load(id)).toEqual(checkpoint);
});
