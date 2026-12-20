import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { createWorkflow, err, ok, run } from "../index";
import type { AsyncResult, RunStep } from "../index";
import { createEngine, createMemorySnapshotStore, durable } from "../durable-bundle-entry";
import type { WorkflowLock } from "../durable-bundle-entry";
import { exploreWorkflow } from "../testing-entry";
import { unused } from "./explore-fixtures";

type Order = AsyncResult<string, { type: "SOLD_OUT" }>;

/** One item left, for sale by two workers. */
const shop = () => ({
  left: 1,
  async read() {
    return this.left;
  },
  async write(left: number) {
    this.left = left;
  },
  async take() {
    this.left -= 1;

    return this.left >= 0;
  },
});

const charges = () => ({ charge: { charged: ok("c1") } });

const chargesPerRun = ({ calls }: { calls: Array<unknown> }) => calls.length;

const timesCharged = (path: string) => path.split("charge charged").length - 1;

const lockedStore = () => {
  const leases = new Map<string, string>();
  let tokens = 0;

  const lock: WorkflowLock = {
    async tryAcquire(id) {
      if (leases.has(id)) {
        return null;
      }

      const ownerToken = String(++tokens);
      leases.set(id, ownerToken);

      return { ownerToken };
    },
    async release(id, ownerToken) {
      if (leases.get(id) === ownerToken) {
        leases.delete(id);
      }
    },
  };

  return { ...createMemorySnapshotStore(), ...lock };
};

describe("exploreWorkflow with shared state", () => {
  it("finds two run() workflows selling the same item", async () => {
    const runs = await exploreWorkflow(charges, async ({ deps, clock, onEvent, shared }) => {
      const stock = shared(shop());

      const sell = () =>
        run(deps, async (steps, { step }): Promise<string> => {
          const left = await step("read", async (): AsyncResult<number, never> => ok(await stock.read()));

          if (left === 0) {
            return "sold out";
          }

          await step("write", async (): AsyncResult<void, never> => ok(await stock.write(left - 1)));

          return steps.charge();
        }, { clock, onEvent });

      return Promise.all([sell(), sell()]);
    });

    expect(new Set(runs.map((r) => chargesPerRun(r)))).toEqual(new Set([1, 2]));
    expect(runs.find((r) => chargesPerRun(r) === 2)?.path).toMatch(/^read \(call 1\) → read( \(call 2\))? → write/);
  });

  it("passes when taking the item is one call", async () => {
    const runs = await exploreWorkflow(
      charges,
      async ({ deps, clock, onEvent, shared }) => {
        const stock = shared(shop());

        const sell = () =>
          run(({ step }) =>
            step("sell", async (): Order => ((await stock.take()) ? deps.charge() : err({ type: "SOLD_OUT" }))), { clock, onEvent });

        return Promise.all([sell(), sell()]);
      },
      { check: (r) => { expect(chargesPerRun(r)).toBe(1); } }
    );

    expect(runs.length).toBeGreaterThan(1);
  });
});

const io = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

/** Like a real client, it changes its state some time after it is called. */
const remote = () => {
  const saved: Array<string> = [];

  return {
    saved,
    async add(item: string) {
      await io();
      const before = [...saved];
      await io();
      saved.splice(0, saved.length, ...before, item);
    },
    async append(item: string) {
      await io();
      saved.push(item);
    },
    async addTwice(item: string) {
      await this.add(item);
      await this.add(item);
    },
  };
};

describe("what shared gives back", () => {
  it("omits a deleted field when spread alongside a read-only method", async () => {
    await exploreWorkflow(charges, async ({ shared }) => {
      const state: Stock = { left: 1, note: "old", read: async () => 1 };
      Object.defineProperty(state, "read", { configurable: false, writable: false });
      const stock = shared(state);

      delete stock.note;
      expect(Object.keys({ ...stock })).toEqual(["left", "read"]);
      expect("note" in stock).toBe(false);
      stock.note = "new";
      expect({ ...stock }).toMatchObject({ left: 1, note: "new" });
    });
  });

  it("works for a frozen object, can be spread, and passes on what is set", async () => {
    await exploreWorkflow(charges, async ({ shared }) => {
      const frozen = shared(Object.freeze({ read: async () => "frozen" }));
      expect(await frozen.read()).toBe("frozen");
      expect(await { ...frozen }.read()).toBe("frozen");

      const state = shop();
      expect(Object.getOwnPropertyDescriptor(shared(state), "take")?.value).not.toBe(state.take);
      Object.defineProperty(shared(state), "left", { value: 7 });
      expect(state.left).toBe(7);
      expect(() => Object.defineProperty(shared(state), "fixed", { value: 1, configurable: false })).toThrow(TypeError);
      expect(state).not.toHaveProperty("fixed");

      const fixed = Object.defineProperty({ left: 2, read: async () => "" }, "read", { value: async () => "read-only", writable: false, configurable: false });
      expect(await shared(fixed).read()).toBe("read-only");
      shared(fixed).left = 1;
      expect(shared(fixed).left).toBe(1);

      const original = shop();
      shared(original).left = 5;
      expect(original.left).toBe(5);
      expect(await shared(original).read()).toBe(5);
    });
  });
});

interface Stock {
  left: number;
  note?: string;
  read: () => Promise<number>;
}

it("calls a shared method with what its caller has in an AsyncLocalStorage", async () => {
  const worker = new AsyncLocalStorage<string>();

  await exploreWorkflow(charges, async ({ shared }) => {
    const state = shared({ name: async () => worker.getStore() });

    return Promise.all(["a", "b"].map((name) => worker.run(name, () => state.name())));
  }, { check: ({ result }) => { expect(result).toEqual(["a", "b"]); } });
});

describe("exploreWorkflow with a process that can crash", () => {
  it("does not run a shared getter after a process crashes", async () => {
    const runs = await exploreWorkflow(charges, async ({ crashable, shared }) => {
      const state = shared({
        reads: 0,
        async wait() {},
        get count() {
          this.reads += 1;

          return this.reads;
        },
      });

      await crashable(async () => {
        try {
          await state.wait();
        } finally {
          void state.count;
        }
      });

      return state.reads;
    });

    expect(runs.find(({ path }) => path.startsWith("crash"))?.result).toBe(1);
  });

  it("guards a getter obtained from a shared property descriptor", async () => {
    const runs = await exploreWorkflow(charges, async ({ crashable, shared }) => {
      let reads = 0;

      const state = shared({
        async wait() {},
        get count() {
          reads += 1;

          return reads;
        },
      });

      const read = Object.getOwnPropertyDescriptor(state, "count")?.get;

      await crashable(async () => {
        try {
          await state.wait();
        } finally {
          read?.call(state);
        }
      });

      return reads;
    });

    expect(runs.find(({ path }) => path.startsWith("crash"))?.result).toBe(1);
  });

  it("ignores what a crashed process sets or deletes", async () => {
    const runs = await exploreWorkflow(charges, async ({ crashable, shared }) => {
      const state: Stock = { left: 1, note: "kept", read: async () => 1 };
      const stock = shared(state);
      let starts = 0;

      await crashable(async () => {
        starts += 1;

        try {
          await stock.read();
        } finally {
          if (starts === 1) {
            stock.left -= 1;
            delete stock.note;
          }
        }
      });

      return { starts, left: state.left, note: state.note };
    });

    const crashed = runs.filter(({ path }) => path.startsWith("crash"));
    expect(crashed.map(({ result }) => result)).toEqual([{ starts: 2, left: 1, note: "kept" }]);
    expect(runs.find(({ path }) => path === "read")?.result).toEqual({ starts: 1, left: 0, note: undefined });
  });

  it("crashes one that only waits for a timer that never fires", async () => {
    const runs = await exploreWorkflow(charges, async ({ clock, crashable }) => {
      let starts = 0;

      return crashable(async () => {
        starts += 1;

        if (starts === 1) {
          await clock.sleep(Infinity);
        }

        return starts;
      });
    });

    expect(runs.map(({ path, result }) => [path, result])).toEqual([["crash", 2]]);
  });

  it("stops listening for a crash once a call is done", async () => {
    const add = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const remove = vi.spyOn(AbortSignal.prototype, "removeEventListener");

    await exploreWorkflow(charges, async ({ crashable, shared }) => {
      const stock = shared(shop());

      return crashable(async () => {
        await stock.read();
        await stock.read();
      });
    });

    const listening = new Set(add.mock.calls.map(([, listener]) => listener));

    for (const [, listener] of remove.mock.calls) {
      listening.delete(listener);
    }

    // What is left are calls that the crash did end.
    expect(listening.size).toBeLessThan(add.mock.calls.length);
    expect(remove).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe("exploreWorkflow with shared methods that do I/O", () => {
  it("finishes one call before anything else happens", async () => {
    const runs = await exploreWorkflow(charges, async ({ deps, clock, onEvent, shared }) => {
      const store = shared(remote());

      const worker = (name: string) =>
        run(deps, async (_steps, { step }) => step("add", async (): AsyncResult<void, never> => ok(await store.add(name))), { clock, onEvent });

      await Promise.all([worker("a"), worker("b")]);

      return store.saved;
    });

    expect(runs.map((r) => new Set(r.result))).toEqual(runs.map(() => new Set(["a", "b"])));
    expect(runs.every((r) => r.result.length === 2)).toBe(true);
    expect(new Set(runs.map((r) => r.result.join(""))).size).toBe(2);
  });

  it("leaves no write behind when the process crashes", async () => {
    await exploreWorkflow(charges, async ({ deps, shared, crashable }) => {
      const store = shared(remote());
      const seen: Array<number> = [];

      // The charge gives the search something else to do, such as crash, during the write.
      await Promise.all([
        deps.charge(),
        crashable(async () => {
          seen.push(store.saved.length);
          await store.append("a");
        }),
      ]);

      // What the second process saw at its start, and one write of its own.
      return { seen: seen.at(-1) ?? 0, saved: store.saved.length };
    }, { check: ({ result }) => { expect(result.saved).toBe(result.seen + 1); } });
  });

  it("lets a method use the value's other methods", async () => {
    const runs = await exploreWorkflow(charges, async ({ shared }) => {
      const store = shared(remote());
      await store.addTwice("a");

      return store.saved.length;
    });

    expect(runs.map((r) => r.result)).toEqual([2]);
  });

  it("lets a method use something else that is shared", async () => {
    const runs = await exploreWorkflow(charges, async ({ shared }) => {
      const log = shared(remote());
      await shared({ save: async () => log.add("a") }).save();

      return log.saved.length;
    });

    expect(runs.map((r) => r.result)).toEqual([1]);
  });

  it("says so when a method waits for a dep or a timer", async () => {
    await expect(exploreWorkflow(charges, ({ deps, shared }) =>
      shared({ charge: async () => deps.charge() }).charge()
    )).rejects.toThrow('a method passed to shared() waits for "charge"');

    await expect(exploreWorkflow(charges, ({ clock, shared }) =>
      shared({ wait: async () => run(({ step }) => step.sleep("wait", "1s"), { clock }) }).wait()
    )).rejects.toThrow("a method passed to shared() waits for a timer");
  });
});

describe("exploreWorkflow with crashes", () => {
  it("starts run() again wherever it crashes", async () => {
    const runs = await exploreWorkflow(
      () => ({ charge: { charged: ok("c1") }, email: { sent: ok("e1") } }),
      ({ deps, clock, onEvent, crashable }) =>
        crashable(() =>
          run(deps, async (steps) => {
            await steps.charge();

            return steps.email();
          }, { clock, onEvent }))
    );

    expect(runs.map((r) => [r.path, r.calls.map((c) => `${c.dep} ${c.outcome}`)])).toEqual([
      ["charge charged → email sent", ["charge charged", "email sent"]],
      [
        "charge charged → crash → charge charged → email sent",
        ["charge charged", "email undefined", "charge charged", "email sent"],
      ],
      ["crash → charge charged → email sent", ["charge undefined", "charge charged", "email sent"]],
    ]);

    expect(runs.every((r) => r.result.ok)).toBe(true);
  });

  it("stops the timers and the writes of what crashed", async () => {
    const runs = await exploreWorkflow(
      () => ({ load: { ok: ok(1), down: err({ type: "DOWN" }) } }),
      async ({ deps, clock, onEvent, shared, crashable }) => {
        const saved: Array<string> = [];
        const log = shared({ async add(line: string) { saved.push(line); } });

        await crashable(async () => {
          try {
            await run(({ step }) => step.retry("load", () => deps.load(), { attempts: 2, delay: 1000 }), { clock, onEvent });
          } finally {
            await log.add("done");
          }
        });

        return saved;
      }
    );

    const crashedWaiting = runs.find((r) => r.path.startsWith("load down → crash → load ok"));

    // Not "done" twice: a crashed process runs no `finally` that others can see.
    expect(crashedWaiting).toMatchObject({ path: "load down → crash → load ok → add", result: ["done"] });
    expect(runs.filter((r) => r.path.endsWith("add → crash"))).toEqual([]);
  });

  it("leaves a crashed process that retries for ever", async () => {
    const runs = await exploreWorkflow(charges, ({ deps, crashable }) =>
      crashable(async () => {
        for (;;) {
          try {
            return await deps.charge();
          } catch {
            // Try again.
          }
        }
      })
    );

    expect(runs.map((r) => r.path)).toEqual(["charge charged", "crash → charge charged"]);
  });

  it("resumes durable.run from what it saved", async () => {
    const runs = await exploreWorkflow(
      () => ({ charge: { charged: ok("c1") }, email: { sent: ok("e1") } }),
      ({ deps, shared, crashable }) => {
        const store = shared(createMemorySnapshotStore());

        return crashable(() =>
          durable.run(deps, async ({ step }) => {
            await step("charge", () => deps.charge());

            return step("email", () => deps.email());
          }, { id: "order-1", store }));
      },
      { check: ({ result }) => { expect(result.ok).toBe(true); } }
    );

    // Saved before the crash: the charge is not made again. Lost in the crash: it is.
    expect(timesCharged(runs.find((r) => r.path.includes('charge charged → save → crash'))?.path ?? "")).toBe(1);
    expect(timesCharged(runs.find((r) => r.path.includes('charge charged → crash'))?.path ?? "")).toBe(2);
  });

  it("crashes after a last write has landed", async () => {
    const runs = await exploreWorkflow(charges, async ({ shared, crashable, clock, onEvent }) => {
      const ledger = shared({ credits: 0, async credit() { this.credits += 1; } });
      await crashable(() => run(({ step }) => step("credit", async () => ok(await ledger.credit())), { clock, onEvent }));

      return ledger.credits;
    });

    expect(runs.map(({ path, result }) => [path, result])).toEqual([["credit", 1], ["credit → crash → credit", 2], ["crash → credit", 1]]);
  });

  it("follows two keyed durable.run workflows on one store", async () => {
    const search = exploreWorkflow(charges, ({ shared }) => {
      const store = shared(createMemorySnapshotStore());
      const pay = (name: string) => durable.run({}, () => name, { id: `order-${name}`, idempotencyKey: `key-${name}`, store });

      return Promise.all([pay("a"), pay("b")]);
    }, { maxRuns: 100 });

    // Their saves have times in them, which differ from run to run.
    await expect(search).rejects.toThrow("more than 100 paths");
  });

  it("finds the double charge of two processes on a store without leases", async () => {
    const runs = await exploreWorkflow(charges, ({ deps, shared }) => {
      const store = createMemorySnapshotStore();

      const worker = () =>
        durable.run(deps, ({ step }) => step("charge", () => deps.charge()), { id: "order", store: shared(store) });

      return Promise.all([worker(), worker()]);
    });

    expect(runs.some(({ calls }) => calls.length === 2)).toBe(true);
  });

  it("works with createWorkflow", async () => {
    const wf = createWorkflow("pay", { charge: (): AsyncResult<string, never> => unused() });

    const runs = await exploreWorkflow(charges, (config) =>
      config.crashable(() => wf.run(({ step, deps }) => step("charge", () => deps.charge()), config))
    );

    expect(runs.map((r) => r.path)).toEqual(["charge charged", "crash → charge charged"]);
  });
});

describe("two engines on one store", () => {
  it("run a job once, whatever the order", async () => {
    const runs = await exploreWorkflow(
      charges,
      async ({ deps, shared }) => {
        const store = lockedStore();
        const workflows = { pay: { deps, fn: ({ step }: { step: RunStep<never> }) => step("charge", () => deps.charge()) } };
        await createEngine({ store, workflows }).enqueue("pay", { id: "order-1" });

        const { list, tryAcquire, release } = store;

        // The calls where the other engine can get in between. Sharing the rest too gives thousands of paths.
        const tick = () => createEngine({ store: { ...store, ...shared({ list, tryAcquire, release }) }, workflows }).tick();

        return Promise.all([tick(), tick()]);
      },
      { check: (r) => { expect(chargesPerRun(r)).toBe(1); } }
    );

    expect(runs.length).toBeGreaterThan(1);
  });
});

it("does not crash a worker waiting outside the explorer while another worker has a pending dep", async () => {
  const runs = await exploreWorkflow(charges, async ({ deps, crashable }) => {
    let starts = 0;
    let finishOutside: (() => void) | undefined;
    const outsideWait = new Promise<void>((resolve) => { finishOutside = resolve; });

    await Promise.all([
      deps.charge().then(() => { finishOutside?.(); }),
      crashable(async () => {
        starts += 1;
        await outsideWait;
      }),
    ]);

    return starts;
  });

  expect(runs.map(({ path, result }) => [path, result])).toEqual([["charge charged", 1]]);
});
