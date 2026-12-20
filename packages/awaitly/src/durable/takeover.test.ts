import { afterEach, describe, expect, it, vi } from "vitest";
import { ok } from "../core";
import { gate } from "../engine/test-helpers";
import type { AsyncResult } from "../core";
import { durable, isConcurrentExecution, isIdempotencyConflict, isLeaseExpired } from ".";
import type { SnapshotStore, WorkflowLock } from ".";
import { deps, idemSnapshot, lockedBy, memoryStore } from "./test-helpers";

const leased = (store: SnapshotStore, onAcquire = async () => {}): SnapshotStore & WorkflowLock => ({
  ...store,
  async tryAcquire() {
    await onAcquire();

    return { ownerToken: "token" };
  },
  async release() {},
});

const runWithKey = async (store: SnapshotStore & Partial<WorkflowLock>, id = "job") => {
  let runs = 0;
  const counted = { work: async (): AsyncResult<string, never> => ok(String(++runs)) };
  const result = await durable.run(counted, async ({ step }) => step("work", () => counted.work()), { id, store, idempotencyKey: "key" });

  return { result, runs };
};

const crashed = () => {
  const store = memoryStore();
  store.seed("idem:key", idemSnapshot("running", { workflowId: "job" }));

  return store;
};

/** `lockedBy`, with writes that check the lease. `beforeWrite` runs while one is held up on its way to the store. */
const fencedBy = (store: SnapshotStore, leases: Map<string, string>, beforeWrite: (rowId: string) => void): SnapshotStore & WorkflowLock => ({
  ...lockedBy(store, leases),
  async writeUnderLease(lease, rowId, snapshot) {
    beforeWrite(rowId);

    if (leases.get(lease.id) !== lease.ownerToken) {
      return false;
    }

    await (snapshot ? store.save(rowId, snapshot) : store.delete(rowId));

    return true;
  },
});

describe("a store that finds out it cannot check the lease as it writes", () => {
  it("has its run checked and saved like one without writeUnderLease", async () => {
    const store = memoryStore();

    const standalone: SnapshotStore & WorkflowLock = {
      ...lockedBy(store, new Map()),
      writeUnderLease: async () => undefined,
    };

    const result = await durable.run({}, ({ step }) => step("pay", async () => ok("paid")), {
      id: "job",
      idempotencyKey: "key",
      store: standalone,
    });

    expect(result).toMatchObject({ ok: true, value: "paid" });
    expect(await store.load("idem:key")).not.toBeNull();
    expect(await store.load("job")).toBeNull();
  });
});

describe("a write held up until another worker has the lease", () => {
  it("keeps a finished result when only the workflow lease was taken before final renewal", async () => {
    const store = memoryStore();
    const leases = new Map<string, string>();
    const worker = fencedBy(store, leases, () => {});
    const work = vi.fn(async () => ok("paid"));
    const options = { id: "job", store: worker, idempotencyKey: "key" };

    await durable.run({ work }, async ({ step }) => {
      const paid = await step("pay", work);
      // A worker with another key took over the ID and finished its own run.
      leases.set("job", "replacement");
      await store.delete("job");

      return paid;
    }, options);

    leases.delete("job");
    expect(await durable.run({ work }, ({ step }) => step("pay", work), options)).toEqual(ok("paid"));
    expect(work).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a checkpoint", "job", "job"],
    ["the result", "idem:key", "__awaitly_idem_running__:key"],
  ])("does not land when it is %s", async (_, lateRow, lease) => {
    const store = memoryStore();
    const leases = new Map<string, string>();
    const second = vi.fn(async () => ok("second"));

    const result = await durable.run({ ...deps, second }, async ({ step }) => {
      await step("work", () => deps.work());

      return lateRow === "job" ? step("second", () => second()) : "done";
    }, {
      id: "job",
      store: fencedBy(store, leases, (rowId) => {
        if (rowId === lateRow) {
          leases.set(lease, "another worker");
        }
      }),
      idempotencyKey: "key",
    });

    expect(!result.ok && isLeaseExpired(result.error)).toBe(true);
    expect(second).not.toHaveBeenCalled();
    expect(await store.load(lateRow)).toBeNull();
  });
});

const markedUntil = (endsAt: number) => {
  const store = memoryStore();
  store.seed("__awaitly_idem_running__:key", idemSnapshot("running", { workflowId: "job", endsAt }));

  return store;
};

/** Where and how older versions noted that a key was in use. */
const markedAt = (startedAt: number) => {
  const store = memoryStore();
  const marker = idemSnapshot("running", { workflowId: "job" });
  store.seed("idem:key", { ...marker, execution: { ...marker.execution, lastUpdated: new Date(startedAt).toISOString() } });

  return store;
};

describe("a crash on a store without leases", () => {
  it("blocks a second retry while a legacy failed run is being retried", async () => {
    const store = memoryStore();
    store.seed("idem:key", idemSnapshot("failed", { workflowId: "job" }));

    const retry = await durable.run({}, async () => {
      // A separate store handle represents a worker without the first worker's in-process state.
      return runWithKey({ ...store });
    }, { id: "job", store, idempotencyKey: "key" });

    expect(retry).toMatchObject({
      value: { result: { error: { type: "CONCURRENT_EXECUTION" } }, runs: 0 },
    });
  });

  it("frees the key for the same workflow once the crashed run's time is up", async () => {
    expect((await runWithKey(markedUntil(Date.now() - 1))).result).toEqual(ok("1"));
    expect((await runWithKey(markedUntil(Date.now() + 60_000))).result).toMatchObject({ error: { type: "CONCURRENT_EXECUTION" } });
    expect((await runWithKey(markedUntil(Date.now() - 1), "other")).result).toMatchObject({ error: { type: "CONCURRENT_EXECUTION" } });
  });

  it("frees a key that an older version marked, once that run's time is up", async () => {
    expect((await runWithKey(markedAt(Date.now() - 24 * 60 * 60_000))).result).toEqual(ok("1"));
    expect((await runWithKey(markedAt(Date.now()))).result).toMatchObject({ error: { type: "CONCURRENT_EXECUTION" } });
  });

  it("does not free the key of a run that is alive", async () => {
    const store = memoryStore();

    const left = await durable.run({}, async () => {
      await new Promise((resolve) => { setTimeout(resolve, 200); });

      return Number((await store.load("__awaitly_idem_running__:key"))?.metadata?.endsAt) - Date.now();
    }, { id: "job", store, idempotencyKey: "key", lockTtlMs: 90 });

    expect(left).toMatchObject({ ok: true });
    expect(left.ok && left.value > 0).toBe(true);
    expect((await store.list()).map((row) => row.id)).toEqual(["idem:key"]);
  });
});

describe("a result that JSON cannot hold", () => {
  it.each([
    ["with named properties", Object.assign(["item"], { currency: "GBP" })],
    ["of a subclass", new (class Items extends Array<string> {})("item")],
  ])("rejects an array %s, as that would be lost", async (_kind, value) => {
    const store = memoryStore();

    const result = await durable.run({}, async () => value, { id: "job", store, idempotencyKey: "key" });

    expect(result).toMatchObject({ error: { type: "PERSISTENCE_ERROR", operation: "save" } });
    expect(await store.load("idem:key")).toBeNull();
  });

  it("is an error that says so, and fixing it does not repeat the work", async () => {
    const base = memoryStore();

    const store: SnapshotStore = {
      ...base,
      async save(id, snapshot) {
        JSON.stringify(snapshot);
        await base.save(id, snapshot);
      },
    };

    const work = vi.fn(async () => ok("done"));

    const start = (answer: bigint | string) =>
      durable.run({ work }, async ({ step }) => {
        await step("work", () => work());

        return answer;
      }, { id: "job", store, idempotencyKey: "key" });

    expect(await start(5n)).toMatchObject({ error: { type: "PERSISTENCE_ERROR", operation: "save" } });
    expect(await start("5")).toEqual(ok("5"));
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe("two workflows with the same idempotency key", () => {
  it.each(["different", "identical"] as const)("isolates stores with %s workflow IDs and the same key", async (ids) => {
    const firstStore = memoryStore();
    const secondStore = memoryStore();
    const input = { amount: 100 };

    const start = (store: SnapshotStore, answer: string) =>
      durable.run({}, () => Promise.resolve(answer), {
        id: ids === "identical" ? "job" : answer,
        store,
        idempotencyKey: "shared-key",
        input,
      });

    const results = await Promise.all([start(firstStore, "first"), start(secondStore, "second")]);

    expect(results).toEqual([ok("first"), ok("second")]);
  });

  it("keeps the checkpoint when a migration returns something that is no snapshot", async () => {
    const store = memoryStore();
    const saved = { ...idemSnapshot("running", {}), steps: { work: { ok: true as const, value: "done" } } };
    store.seed("job", saved);

    const result = await durable.run({}, () => "ran", {
      id: "job",
      store,
      idempotencyKey: "key",
      version: 2,
      onVersionMismatch: () => ({ migratedSnapshot: Object.assign(structuredClone(saved), { formatVersion: 99 }) }),
    });

    expect(result).toMatchObject({ ok: false, error: { type: "PERSISTENCE_ERROR", operation: "load" } });
    expect(await store.load("job")).toEqual(saved);
  });

  it("shares a result for inputs with the same fields in a different order", async () => {
    const store = memoryStore();

    const start = (input: { amount: number; currency: string }) =>
      durable.run({}, () => "paid", { id: "payment", store, idempotencyKey: "payment", input });

    expect(await start({ amount: 100, currency: "GBP" })).toEqual(ok("paid"));
    expect(await start({ currency: "GBP", amount: 100 })).toEqual(ok("paid"));
    expect(await start({ currency: "GBP", amount: 200 })).toMatchObject({ ok: false, error: { type: "IDEMPOTENCY_CONFLICT" } });
  });

  it("share a result when only one of them gives an input", async () => {
    const store = memoryStore();
    const work = vi.fn(async (): AsyncResult<string, never> => ok("done"));

    const start = (input?: number) =>
      durable.run({ work }, async ({ step }) => step("work", () => work()), { id: "job", store, idempotencyKey: "key", input });

    // Together, and then from the saved result.
    const results = [...await Promise.all([start(), start(250)]), await start(250)];

    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("rejects different input even when the first run is still in flight in this process", async () => {
    const store = lockedBy(memoryStore(), new Map());

    const start = (id: string, input: number) =>
      durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
        id,
        store,
        input,
        idempotencyKey: "key",
      });

    const [first, second] = await Promise.all([start("a", 100), start("b", 250)]);

    expect(first.ok).toBe(true);
    expect(!second.ok && isIdempotencyConflict(second.error)).toBe(true);
  });

  it("run once when two processes start them together", async () => {
    vi.resetModules();
    const { durable: otherProcess } = await import(".");
    const leases = new Map<string, string>();
    const store = lockedBy(memoryStore(), leases);
    const work = vi.fn(async (): AsyncResult<string, never> => ok("done"));

    const start = ({ run }: Pick<typeof durable, "run">, id: string) =>
      run({ work }, async ({ step }) => step("work", () => work()), { id, store, idempotencyKey: "key" });

    const results = await Promise.all([start(durable, "a"), start(otherProcess, "b")]);

    expect(work).toHaveBeenCalledTimes(1);
    expect(results.filter(({ ok: succeeded }) => succeeded)).toHaveLength(1);
    expect(leases.size).toBe(0);
    expect(await start(otherProcess, "b")).toMatchObject({ ok: true, value: "done" });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("stops a run that loses the lease on its key", async () => {
    const leases = new Map<string, string>();
    const store = lockedBy(memoryStore(), leases);

    const result = await durable.run(deps, async ({ step }) => step("work", async () => {
      leases.set("__awaitly_idem_running__:key", "other");

      return deps.work();
    }), { id: "job", store, idempotencyKey: "key" });

    expect(!result.ok && isLeaseExpired(result.error)).toBe(true);
    expect(await store.load("idem:key")).toBeNull();
    expect([...leases.values()]).toEqual(["other"]);
  });

  it("frees the workflow when asking for the lease on its key fails", async () => {
    const leases = new Map<string, string>();
    const store = lockedBy(memoryStore(), leases);
    const { tryAcquire } = store;

    store.tryAcquire = async (id) => {
      if (id !== "job") {
        throw new Error("down");
      }

      return tryAcquire(id);
    };

    const { runs } = await runWithKey(store);

    expect(runs).toBe(0);
    expect(leases.size).toBe(0);
  });
});

describe("a run that goes on after it loses its lease", () => {
  it("keeps the replacement worker's checkpoint when the result save outlasts renewal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      const base = memoryStore();
      const leases = new Map<string, string>();
      const store = lockedBy(base, leases);
      const replacement = idemSnapshot("running", { worker: "replacement" });

      store.save = async (id, snapshot) => {
        await base.save(id, snapshot);

        if (id === "idem:key") {
          vi.setSystemTime(Date.now() + 60_001);
          leases.set("job", "replacement");
          leases.set("__awaitly_idem_running__:key", "replacement");
          base.seed("job", replacement);
        }
      };

      await runWithKey(store);

      expect(await base.load("job")).toBe(replacement);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves and removes nothing, because the state is another worker's", async () => {
    const store = memoryStore();
    let renewals = 0;

    // The first two renewals come before the work: one before the marker is saved, one after loading. The third is once it is done.
    const renewing: SnapshotStore & WorkflowLock = { ...leased(store), renew: async (id) => id !== "job" || ++renewals < 3 };

    const result = await durable.run(deps, async ({ step }) => step("work", () => deps.work()), {
      id: "job",
      store: renewing,
      idempotencyKey: "key",
      abortOnLeaseLoss: false,
    });

    expect(result).toMatchObject({ ok: true, value: "done" });
    expect((await store.load("job"))?.steps).toHaveProperty("work");
    expect((await store.load("__awaitly_idem_running__:key"))?.execution.status).toBe("running");
  });
});

/** Run past the end of the lease, with `during` happening once it has ended. */
const outlast = async (during: (store: ReturnType<typeof memoryStore>, leases: Map<string, string>) => void) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const store = memoryStore();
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

  const result = await durable.run(deps, async ({ step }) => {
    await step("work", async () => {
      vi.setSystemTime(Date.now() + 60_000);
      during(store, leases);

      return deps.work();
    });

    return step("after", () => deps.work());
  }, { id: "job", store: { ...store, ...lock, load: (id) => store.load(id) }, idempotencyKey: "key" });

  return { result, store, leases };
};

describe("a run whose store cannot record that its key is in use", () => {
  it.each(["with", "without"] as const)("does not start, on a store %s leases", async (leases) => {
    const store = memoryStore();
    const base: SnapshotStore = leases === "with" ? lockedBy(store, new Map<string, string>()) : store;
    const work = vi.fn(() => "done");

    const failing: SnapshotStore = {
      ...base,
      save: async (id, snapshot) => {
        if (id.startsWith("__awaitly_idem_running__:")) {
          throw new Error("down");
        }

        await base.save(id, snapshot);
      },
    };

    const result = await durable.run({}, work, { id: "job", store: failing, idempotencyKey: "key" });
    expect(result).toMatchObject({ ok: false, error: { type: "PERSISTENCE_ERROR", operation: "save" } });
    expect(work).not.toHaveBeenCalled();

    expect(await durable.run({}, work, { id: "job", store: base, idempotencyKey: "key" })).toMatchObject({ ok: true, value: "done" });
  });
});

it("does not save a keyed run's marker again at once when its heartbeat is longer than a timer can wait", async () => {
  const store = memoryStore();
  const save = vi.fn(store.save);

  await durable.run({}, async () => {
    save.mockClear();
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(save).not.toHaveBeenCalled();
  }, { id: "job", idempotencyKey: "key", store: { ...store, save }, heartbeatIntervalMs: 2 ** 31 });
});

describe("a run that outlasts a lease it cannot renew", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("keeps a replacement worker's checkpoint after that worker releases the lease", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = memoryStore();
    const leases = new Map<string, string>();
    const { tryAcquire, release } = lockedBy(store, leases);

    const replacement = {
      ...idemSnapshot("running"),
      steps: { work: { ok: true as const, value: "replacement" } },
    };

    const locked: SnapshotStore & WorkflowLock = { ...store, tryAcquire, release };

    await durable.run(deps, async () => {
      vi.setSystemTime(Date.now() + 60_000);
      // Another worker takes over, checkpoints, then fails and releases.
      leases.set("job", "replacement");
      store.seed("job", replacement);
      await release("job", "replacement");

      return "original";
    }, { id: "job", store: locked });

    expect(await store.load("job")).toBe(replacement);
  });

  it("keeps a replacement worker's checkpoint saved at the same time as the one it started from", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = memoryStore();
    const original = idemSnapshot("running");

    const replacement = {
      ...original,
      steps: { work: { ok: true as const, value: "replacement" } },
      metadata: { ...original.metadata, __awaitly_saved_by: "replacement" },
    };

    const leases = new Map<string, string>();
    const { tryAcquire, release } = lockedBy(store, leases);
    const locked: SnapshotStore & WorkflowLock = { ...store, tryAcquire, release };
    store.seed("job", original);

    await durable.run({}, async () => {
      vi.setSystemTime(Date.now() + 1);
      // The replacement worker's clock is one millisecond behind.
      leases.set("job", "replacement");
      store.seed("job", replacement);
      await locked.release("job", "replacement");

      return "original";
    }, { id: "job", store: locked, lockTtlMs: 1 });

    expect(await store.load("job")).toBe(replacement);
  });

  it.each([
    ["removes its own checkpoint when no other worker took it", false, "job"],
    ["does not save a checkpoint again once another worker has finished", true, undefined],
  ])("%s", async (_name, isFinishedElsewhere, savedId) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = memoryStore();
    const { tryAcquire, release } = lockedBy(store, new Map<string, string>());
    const saves: Array<string> = [];

    const locked: SnapshotStore & WorkflowLock = {
      ...store,
      tryAcquire,
      release,
      save: async (id, snapshot) => {
        saves.push(id);
        await store.save(id, snapshot);
      },
    };

    const result = await durable.run(deps, async ({ step }) => {
      await step("first", () => deps.work());

      await step("second", async () => {
        vi.setSystemTime(Date.now() + 60_000);

        if (isFinishedElsewhere) {
          await store.delete("job");
        }

        saves.length = 0;

        return deps.work();
      });

      return "done";
    }, { id: "job", store: locked });

    expect(result).toMatchObject({ ok: true, value: "done" });
    expect(saves[0]).toBe(savedId);
    expect(await store.load("job")).toBeNull();
  });

  it("changes nothing while another worker is running it", async () => {
    const checkpoint = idemSnapshot("running", { by: "other" });

    const { result, store, leases } = await outlast((shared, held) => {
      held.set("job", "other");
      shared.seed("job", checkpoint);
    });

    expect(result).toMatchObject({ ok: true, value: "done" });
    expect(await store.load("job")).toBe(checkpoint);
    expect(await store.load("idem:key")).toBeNull();
    expect(leases.get("job")).toBe("other");
  });

  it("changes nothing when the lease it takes again runs out during the look at the marker", async () => {
    const checkpoint = idemSnapshot("running", { by: "other" });
    const finished = idemSnapshot("completed", { workflowId: "job", finalResult: { ok: true, value: "replacement" } });

    const { store } = await outlast((shared) => {
      const { load } = shared;

      // What it reads is from before the other worker took over and finished.
      shared.load = async (id) => {
        const seen = await load(id);

        if (id === "idem:key") {
          vi.setSystemTime(Date.now() + 60_000);
          shared.seed("idem:key", finished);
          shared.seed("job", checkpoint);
          shared.load = load;
        }

        return seen;
      };
    });

    expect(await store.load("idem:key")).toBe(finished);
    expect(await store.load("job")).toBe(checkpoint);
  });

  it("leaves the checkpoints alone when saving the result outlasts the lease", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = memoryStore();
    const checkpoint = idemSnapshot("running", { by: "other" });

    const slow: SnapshotStore & WorkflowLock = {
      ...leased(store),
      async save(id, snapshot) {
        await store.save(id, snapshot);

        if (id === "idem:key") {
          vi.setSystemTime(Date.now() + 60_000);
          store.seed("job", checkpoint);
        }
      },
    };

    expect(await runWithKey(slow)).toMatchObject({ result: { ok: true }, runs: 1 });
    expect(await store.load("job")).toBe(checkpoint);
  });

  it("finishes as usual when no other worker took it", async () => {
    const { store, leases } = await outlast(() => {});

    expect(await store.load("job")).toBeNull();
    expect((await store.load("idem:key"))?.execution.status).toBe("completed");
    expect(leases.size).toBe(0);
  });

  it("preserves a result saved by a replacement worker before checkpointing", async () => {
    const finished = idemSnapshot("completed", {
      workflowId: "job",
      finalResult: { ok: true, value: "replacement" },
    });

    const { result, store } = await outlast((shared, held) => {
      shared.seed("idem:key", finished);
      held.delete("job");
    });

    expect(await store.load("idem:key")).toBe(finished);
    expect(result).toMatchObject({ ok: true, value: "replacement" });
    expect(await store.load("job")).toBeNull();
  });
});

describe("a run that crashed after saving its idempotency marker", () => {
  it("runs again once it has the lease", async () => {
    expect(await runWithKey(leased(crashed()))).toMatchObject({ result: { ok: true }, runs: 1 });
  });

  it("is still running for another workflow, and for a store without leases", async () => {
    for (const { result, runs } of [await runWithKey(leased(crashed()), "other"), await runWithKey(crashed())]) {
      expect(runs).toBe(0);
      expect(!result.ok && isConcurrentExecution(result.error)).toBe(true);
    }
  });

  it("gives the earlier run's result when that finishes before the lease is taken", async () => {
    const store = crashed();

    const { result, runs } = await runWithKey(leased(store, async () => {
      store.seed("idem:key", idemSnapshot("completed", { workflowId: "job", finalResult: { ok: true, value: "earlier" } }));
    }));

    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: true, value: "earlier" });
  });

  describe("when another worker finishes the job while this one looks at the marker", () => {
    const finished = idemSnapshot("completed", { workflowId: "job", finalResult: { ok: true, value: "earlier" } });

    it("gives that result once it has the lease", async () => {
      const store = memoryStore();

      expect(await runWithKey(leased(store, async () => { store.seed("idem:key", finished); }))).toMatchObject({ result: { ok: true, value: "earlier" }, runs: 0 });
      expect(await store.load("idem:key")).toBe(finished);
    });

    it("leaves the marker alone when it does not get the lease", async () => {
      const store = memoryStore();

      const { runs } = await runWithKey({
        ...leased(store),
        async tryAcquire() {
          store.seed("idem:key", finished);

          return null;
        },
      });

      expect(runs).toBe(0);
      expect(await store.load("idem:key")).toBe(finished);
    });

    it("does not run it when a lease it cannot renew runs out during the look", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });

      try {
        const store = memoryStore();
        let acquired = false;

        const { result, runs } = await runWithKey({
          ...leased(store, async () => { acquired = true; }),
          async load(id) {
            const marker = await store.load(id);

            if (acquired) {
              store.seed("idem:key", finished);
              vi.setSystemTime(Date.now() + 60_000);
            }

            return id === "idem:key" ? marker : null;
          },
        });

        expect(runs).toBe(0);
        expect(!result.ok && isLeaseExpired(result.error)).toBe(true);
        expect(await store.load("idem:key")).toBe(finished);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps that result when this one's marker is saved late", async () => {
      const store = memoryStore();
      await runWithKey(leased(store));
      expect(await store.load("__awaitly_idem_running__:key")).toBeNull();
      store.seed("__awaitly_idem_running__:key", idemSnapshot("running", { workflowId: "job" }));

      expect(await runWithKey(leased(store))).toMatchObject({ result: { ok: true, value: "1" }, runs: 0 });
      expect(await runWithKey(leased(store), "other")).toMatchObject({ result: { ok: true, value: "1" }, runs: 0 });
    });

    it("keeps that result when this run outlasts a lease it cannot renew", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });

      try {
        const store = memoryStore();

        const result = await durable.run(deps, async () => {
          store.seed("idem:key", finished);
          vi.setSystemTime(Date.now() + 60_000);

          return "late";
        }, { id: "job", store: leased(store), idempotencyKey: "key" });

        expect(result).toMatchObject({ ok: true, value: "earlier" });
        expect(await store.load("idem:key")).toBe(finished);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves the marker alone when it loses the lease during the look", async () => {
      const store = memoryStore();
      let acquired = false;

      const { result, runs } = await runWithKey({
        ...leased(store, async () => { acquired = true; }),
        async load(id) {
          const marker = await store.load(id);

          if (acquired) {
            store.seed("idem:key", finished);
          }

          return marker;
        },
        renew: async () => false,
      });

      expect(runs).toBe(0);
      expect(!result.ok && isLeaseExpired(result.error)).toBe(true);
      expect(await store.load("idem:key")).toBe(finished);
    });
  });

  it("can be tried again when another worker has the lease", async () => {
    const store = crashed();
    const busy: SnapshotStore & WorkflowLock = { ...leased(store), tryAcquire: async () => null };
    const { result } = await runWithKey(busy);
    expect(!result.ok && isConcurrentExecution(result.error)).toBe(true);

    expect(await runWithKey(leased(store))).toMatchObject({ result: { ok: true }, runs: 1 });
  });
});

it("does not clear the checkpoints of a worker that took over while it decided about the version", async () => {
  const store = memoryStore();
  const leases = new Map<string, string>();
  store.seed("job", idemSnapshot("running", { version: 1 }));
  const fresh = idemSnapshot("running", { version: 2 });

  const result = await durable.run({}, () => "done", {
    id: "job",
    version: 2,
    store: lockedBy(store, leases),
    onVersionMismatch() {
      leases.set("job", "replacement");
      store.seed("job", fresh);

      return "clear";
    },
  });

  expect(result).toMatchObject({ error: { type: "LEASE_EXPIRED" } });
  expect(await store.load("job")).toBe(fresh);
});

it("does not start when the load outlasted a lease that cannot be renewed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });

  try {
    const store = memoryStore();
    const { load } = store;

    store.load = (id) => {
      vi.setSystemTime(Date.now() + 60_001);

      return load(id);
    };

    const work = vi.fn(async () => ok("done"));
    const result = await durable.run({ work }, ({ step }) => step("work", work), { id: "job", store: leased(store) });

    expect(result).toMatchObject({ error: { type: "LEASE_EXPIRED" } });
    expect(work).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("does not start work when another worker took over during the checkpoint load", async () => {
  const store = memoryStore();
  const leases = new Map<string, string>();
  const replacement = fencedBy(store, leases, () => {});
  const loading = gate();
  const resume = gate();

  const original = {
    ...fencedBy(store, leases, () => {}),
    async load(id: string) {
      loading.open();
      await resume.opened;

      return store.load(id);
    },
    tryAcquire(id: string) {
      leases.set(id, "original-token");

      return Promise.resolve({ ownerToken: "original-token" });
    },
  };

  const work = vi.fn(async () => ok("done"));

  const entered = vi.fn();

  const run = (worker: SnapshotStore) =>
    durable.run({ work }, ({ step }) => {
      entered();

      return step("work", work);
    }, { id: "job", store: worker, heartbeatIntervalMs: 60_000 });

  const first = run(original);
  await loading.opened;

  try {
    // The first worker missed its heartbeat, so the store lets a second worker take over.
    leases.delete("job");
    expect(await run(replacement)).toEqual(ok("done"));
  } finally {
    resume.open();
    expect(await first).toMatchObject({ error: { type: "LEASE_EXPIRED" } });
  }

  expect(work).toHaveBeenCalledTimes(1);
  expect(entered).toHaveBeenCalledTimes(1);
});
