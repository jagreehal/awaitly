import { afterEach, describe, expect, it, vi } from "vitest";
import { createEngine } from ".";
import { err, ok } from "../core";
import type { WorkflowSnapshot } from "../persistence";
import { asRunning, createLockedStore, createTestStore, expiringStore, gate, jobWith, left, pass, testFn, twoSteps } from "./test-helpers";
import type { EngineEvent } from "./types";

let engine: ReturnType<typeof createEngine> | undefined;

afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

describe("a worker that loses its lease", () => {
  describe.each(["load", "save"] as const)("when the store takes longer to %s than the lease lasts", (slow) => {
    const race = async (renews: boolean) => {
      // Each worker has its own copy of the module, as it would in its own process.
      vi.resetModules();
      const { createEngine: createOtherEngine } = await import(".");
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });

      const base = createTestStore();
      const [stuck, unstuck, greeting, finish] = [gate(), gate(), gate(), gate()];
      let greeted = 0;
      let leased = false;

      const store = expiringStore(base, renews);

      const stickOnce = async (method: string) => {
        if (leased && method === slow) {
          leased = false;
          stuck.open();
          await unstuck.opened;
        }
      };

      const slowStore = {
        ...store,
        async load(id: string) {
          await stickOnce("load");

          return base.load(id);
        },
        async save(id: string, snapshot: WorkflowSnapshot) {
          await stickOnce("save");
          await base.save(id, snapshot);
        },
        async tryAcquire(id: string, opts?: { ttlMs?: number }) {
          const lease = await store.tryAcquire(id, opts);
          leased = lease !== null;

          return lease;
        },
      };

      const workflows = (beforeEnd: () => Promise<void>) => ({
        greet: {
          deps: {
            async greet() {
              greeted += 1;
              await beforeEnd();

              return ok("hi");
            },
          },
          fn: testFn,
          durableDefaults: { lockTtlMs: 100 },
        },
      });

      const slowWorker = createEngine({ store: slowStore, workflows: workflows(async () => {}) });

      const fastWorker = createOtherEngine({
        store,
        workflows: workflows(async () => {
          greeting.open();
          await finish.opened;
        }),
      });

      await fastWorker.enqueue("greet", { id: "job" });
      const slowTick = slowWorker.tick();
      await stuck.opened;
      await vi.advanceTimersByTimeAsync(150);
      const fastTick = fastWorker.tick();
      await Promise.race([fastTick, greeting.opened]);

      // The other worker is now in the middle of the job, if it could take it.
      unstuck.open();
      const slowRan = await slowTick;
      finish.open();

      return { greeted, fast: await fastTick, slow: slowRan };
    };

    afterEach(() => { vi.useRealTimers(); });

    it("keeps the lease by renewing it", async () => {
      expect(await race(true)).toEqual({ greeted: 1, fast: 0, slow: 1 });
    });

    it("does not run the job once the lease is lost", async () => {
      // A job marked as running before the lease was lost counts as one the tick ran.
      expect(await race(false)).toEqual({ greeted: 1, fast: 1, slow: slow === "load" ? 0 : 1 });
    });
  });

  describe("when a save lands after the job has ended", () => {
    afterEach(() => { vi.useRealTimers(); });

    it("preserves a new job with the same ID when a stale save lands", async () => {
      const store = createLockedStore();
      const greet = vi.fn(async () => ok("hi"));
      engine = createEngine({ store, workflows: jobWith(greet) });
      await engine.enqueue("greet", { id: "job" });
      const old = await store.load("job");
      await engine.tick();

      await engine.enqueue("greet", { id: "job", input: "replacement" });
      await store.save("job", asRunning(old));
      await engine.tick();

      expect(greet).toHaveBeenCalledTimes(2);
    });

    it("does not run a job again from a waiting row that is saved after it has ended", async () => {
      const store = createLockedStore();
      const greet = vi.fn(async () => ok("hi"));
      engine = createEngine({ store, workflows: jobWith(greet) });
      await engine.enqueue("greet", { id: "job" });
      const queued = await store.load("job");
      await engine.tick();
      await store.save("__awaitly_engine_next__:job:late", { ...left("greet", "queued"), metadata: queued?.metadata });

      expect(await engine.tick()).toBe(0);
      expect(greet).toHaveBeenCalledTimes(1);
      expect(await store.list({ prefix: "__awaitly_engine_next__:" })).toEqual([]);
    });

    it("runs only the last of two jobs enqueued with the same ID before either started", async () => {
      const store = createLockedStore();
      const greet = vi.fn(async () => ok("hi"));
      engine = createEngine({ store, workflows: jobWith(greet) });
      await engine.enqueue("greet", { id: "job", input: "first" });
      await engine.enqueue("greet", { id: "job", input: "last" });
      await engine.tick();
      await engine.tick();

      expect(greet).toHaveBeenCalledTimes(1);
      expect(await store.list({ prefix: "__awaitly_engine_next__:" })).toEqual([]);
    });

    it.each([
      ["completed", async () => ok("hi"), null],
      ["failed", async () => err({ type: "FAIL" as const }), "failed"],
    ])("does not run a %s job again", async (_state, answer, left) => {
      const store = createLockedStore();
      const greet = vi.fn(answer);
      engine = createEngine({ store, workflows: jobWith(greet) });
      await engine.enqueue("greet", { id: "job" });
      const queued = await store.load("job");
      await engine.tick();

      await store.save("job", { ...asRunning(queued), steps: {} });

      expect(await engine.tick()).toBe(0);
      expect(greet).toHaveBeenCalledTimes(1);
      expect((await store.load("job"))?.metadata?.engineState ?? null).toBe(left);
    });

    it("does not rerun a completed job when a delayed promotion restores its queued row", async () => {
      const store = createLockedStore();
      const greet = vi.fn(async () => ok("hi"));
      engine = createEngine({ store, workflows: jobWith(greet) });
      await engine.enqueue("greet", { id: "job" });
      const queued = await store.load("job");
      expect(queued).not.toBeNull();

      if (!queued) {
        throw new Error("Expected a queued job");
      }

      await engine.tick();
      await store.save("job", queued);
      await engine.tick();

      expect(greet).toHaveBeenCalledTimes(1);
    });

    it.each(["save", "delete"] as const)("does not run it again when the worker fails at its last %s", async (method) => {
      const store = createLockedStore();
      const greet = vi.fn(async () => ok("hi"));
      engine = createEngine({ store, workflows: jobWith(greet) });
      await engine.enqueue("greet", { id: "job" });
      const working = { save: store.save, delete: store.delete };

      // The record that the job ended is saved first, and then the job is deleted.
      store[method] = async (id: string, snapshot?: WorkflowSnapshot) => {
        if (method === "delete" || snapshot?.execution.status === "completed") {
          throw new Error("down");
        }

        await working.save(id, snapshot ?? left("greet"));
      };

      await engine.tick();
      const after = await store.load("job");
      Object.assign(store, working);

      // Without the record, the job must still have its checkpoints. With it, a late save can have replaced them.
      await store.save("job", { ...asRunning(after), steps: method === "save" ? (after?.steps ?? {}) : {} });
      await engine.tick();

      expect(greet).toHaveBeenCalledTimes(1);
      expect(await store.load("job")).toBeNull();
    });

    it.each([
      ["completed", async () => ok("hi")],
      ["failed", async () => err({ type: "FAIL" as const })],
    ])("leaves a new job alone when recording that the old one %s outlasts the lease", async (_state, answer) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const base = createTestStore();
      const next = left("greet", "queued");

      const store = {
        ...expiringStore(base, false),
        async save(id: string, snapshot: WorkflowSnapshot) {
          await base.save(id, snapshot);

          if (id.startsWith("__awaitly_engine_ended__:")) {
            pass(60_000);
            await base.save("job", next);
          }
        },
      };

      engine = createEngine({ store, workflows: jobWith(answer) });
      await engine.enqueue("greet", { id: "job" });
      await engine.tick();

      expect(await base.load("job")).toBe(next);
    });

    it("keeps a new job when reading the old completion record outlasts the lease", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const base = createTestStore();
      const store = expiringStore(base, false);
      const greet = vi.fn(async () => ok("hi"));
      const worker = createEngine({ store, workflows: jobWith(greet) });
      const { load } = store;
      await worker.enqueue("greet", { id: "job" });
      const queued = await base.load("job");
      await worker.tick();
      await base.save("job", asRunning(queued));

      store.load = async (id) => {
        const snapshot = await base.load(id);

        if (id.startsWith("__awaitly_")) {
          pass(60_000);
          await worker.enqueue("greet", { id: "job" });
        }

        return snapshot;
      };

      await worker.tick();

      expect(greet).toHaveBeenCalledTimes(1);

      store.load = load;
      pass(60_000);
      await worker.tick();
      await worker.tick();
      expect(greet).toHaveBeenCalledTimes(2);
      expect(await base.load("job")).toBeNull();
    });

    it("leaves a new job alone when finding that the old one failed outlasts the lease", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const base = createTestStore();
      const store = { ...expiringStore(base, false) };
      engine = createEngine({ store, workflows: jobWith(async () => err({ type: "FAIL" as const })) });
      await engine.enqueue("greet", { id: "job" });
      const queued = await base.load("job");
      await engine.tick();
      await base.save("job", asRunning(queued));
      const next = left("greet", "queued");

      store.load = async (id) => {
        const row = await base.load(id);

        if (id.startsWith("__awaitly_")) {
          pass(60_000);
          await base.save("job", next);
        }

        return row;
      };

      await engine.tick();

      expect(await base.load("job")).toBe(next);
    });

    it.each([1, 0])("recovers a new job with the same id enqueued %i ms later", async (elapsed) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const store = createLockedStore();
      const greet = vi.fn(async () => ok("hi"));
      engine = createEngine({ store, workflows: jobWith(greet) });
      await engine.enqueue("greet", { id: "job" });
      await engine.tick();
      pass(elapsed);
      await engine.enqueue("greet", { id: "job" });
      await store.save("job", asRunning(await store.load("job")));
      await engine.tick();

      expect(greet).toHaveBeenCalledTimes(2);
    });

    it("forgets ended jobs after an hour", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const store = createLockedStore();
      engine = createEngine({ store, workflows: jobWith(async () => ok("hi")) });
      await engine.enqueue("greet", { id: "job" });
      await engine.tick();
      pass(59 * 60_000);
      await engine.tick();
      expect(await store.list()).toHaveLength(1);

      pass(2 * 60_000);
      await engine.tick();
      expect(await store.list()).toHaveLength(0);
    });

    it("keeps a fresh completion record when a worker sweeps an older record for the same id", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const store = createLockedStore();
      const workflows = jobWith(async () => ok("hi"));
      engine = createEngine({ store, workflows });
      const sweeper = createEngine({ store, workflows });
      const records = async () => (await store.list({ prefix: "__awaitly_engine_ended__:" })).map(({ id }) => id);
      await engine.enqueue("greet", { id: "job" });
      await engine.tick();
      const [oldRecord] = await records();
      pass(61 * 60_000);

      const listed = gate();
      const resume = gate();
      const { list } = store;
      store.list = async (options) => {
        const entries = await list(options);
        listed.open();
        await resume.opened;

        return entries;
      };

      const sweep = sweeper.tick();
      await listed.opened;
      store.list = list;

      try {
        await engine.enqueue("greet", { id: "job" });
        expect(await engine.tick()).toBe(1);
      } finally {
        resume.open();
        await sweep;
      }

      const kept = await records();
      expect(kept).toHaveLength(1);
      expect(kept).not.toContain(oldRecord);
    });
  });

  describe("when the job outlasts a lease that cannot be renewed", () => {
    afterEach(() => { vi.useRealTimers(); });

    it("does not start a step after the job lease expires between steps", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });

      const base = createTestStore();
      const expiresAt = Date.now() + 100;

      const store = {
        ...expiringStore(base, false),
        async writeUnderLease(_lease: { id: string; ownerToken: string }, id: string, snapshot: WorkflowSnapshot | null) {
          if (Date.now() >= expiresAt) {
            return false;
          }

          await (snapshot ? base.save(id, snapshot) : base.delete(id));

          return true;
        },
      };

      const greet = vi.fn(async () => ok("hi"));

      engine = createEngine({
        store,
        workflows: {
          greet: {
            deps: { greet },
            async fn({ step, deps }) {
              await step("one", () => deps.greet());
              pass(101);
              await step("two", () => deps.greet());
            },
            durableDefaults: { lockTtlMs: 100 },
          },
        },
      });
      await engine.enqueue("greet");
      await engine.tick();

      expect(greet).toHaveBeenCalledTimes(1);
    });

    it("does not start the next step, counting the time taken to claim the job", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const leased = expiringStore(createTestStore(), false);

      const store = {
        ...leased,
        async tryAcquire(id: string, opts?: { ttlMs?: number }) {
          const lease = await leased.tryAcquire(id, opts);
          pass(50);

          return lease;
        },
      };

      const ran: Array<string> = [];

      const deps = {
        async greet(name: string) {
          ran.push(name);
          pass(60);

          return ok(name);
        },
      };

      engine = createEngine({ store, workflows: { greet: { deps, fn: twoSteps, durableDefaults: { lockTtlMs: 100 } } } });
      await engine.enqueue("greet");
      await engine.tick();

      expect(ran).toEqual(["one"]);
    });

    it.each([
      ["its timers fire", async () => { await vi.advanceTimersByTimeAsync(150); }],
      ["it was too busy for its timers to fire", async () => { pass(150); }],
    ])("stops, and leaves the job to the worker that took it: %s", async (_when, outlast) => {
      vi.resetModules();
      const { createEngine: createOtherEngine } = await import(".");
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });

      const store = expiringStore(createTestStore(), false);
      const ran: Array<string> = [];

      const worker = (name: string) => {
        const [started, finish] = [gate(), gate()];

        const workflows = {
          greet: {
            deps: {
              async greet() {
                ran.push(name);
                started.open();
                await finish.opened;

                return ok(name);
              },
            },
            fn: testFn,
            durableDefaults: { lockTtlMs: 100 },
          },
        };

        return { started, finish, workflows };
      };

      const [first, second] = [worker("first"), worker("second")];
      const events: Array<EngineEvent> = [];
      const slow = createEngine({ store, workflows: first.workflows, onEvent: (event) => events.push(event) });
      const other = createOtherEngine({ store, workflows: second.workflows });
      await slow.enqueue("greet", { id: "job", idempotencyKey: "key" });
      const slowTick = slow.tick();
      await first.started.opened;
      await outlast();
      const otherTick = other.tick();
      await second.started.opened;
      first.finish.open();
      await slowTick;

      // The second worker has not finished its step, so a saved one would be the first worker's.
      expect((await store.load("job"))?.steps).toEqual({});
      expect(events.map(({ type }) => type)).not.toContain("workflow_failed");
      expect((await store.load("job"))?.metadata?.engineState).toBe("running");
      expect((await store.load("__awaitly_idem_running__:key"))?.execution.status).toBe("running");

      second.finish.open();
      await otherTick;

      expect(ran).toEqual(["first", "second"]);
      expect((await store.load("idem:key"))?.metadata?.finalResult).toMatchObject({ value: "second" });
      expect(await store.load("job")).toBeNull();
    });
  });
});
