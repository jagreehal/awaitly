import { describe, expect, it, vi } from "vitest";
import { createMemorySnapshotStore, durable } from ".";
import { ok } from "../core";
import type { SnapshotStore } from "../persistence";
import type { WorkflowLock } from "./store";
import { lockedBy, memoryStore } from "./test-helpers";

/** A store that checks the lease as part of each write, as the database stores do. */
function fencedStore(): SnapshotStore & WorkflowLock {
  const leases = new Map<string, string>();
  const store = lockedBy(createMemorySnapshotStore(), leases);

  return {
    ...store,
    async writeUnderLease(lease, id, snapshot) {
      if (leases.get(lease.id) !== lease.ownerToken) {
        return false;
      }

      await (snapshot ? store.save(id, snapshot) : store.delete(id));

      return true;
    },
  };
}

const later = <T>(value: T, ms: number) => new Promise<T>((resolve) => { setTimeout(() => { resolve(value); }, ms); });

const crash = (): string => { throw new Error("crash"); };

describe("a step that is still running when its run ends", () => {
  it.each([
    ["checks leases", undefined, fencedStore],
    ["checks leases, with a key", "key", fencedStore],
    ["has no leases", undefined, memoryStore],
  ])("is not repeated after a failed run, on a store that %s", async (_name, idempotencyKey, create) => {
    const store = create();
    const charge = vi.fn(() => later(ok("charged"), 10));
    let reserve = crash;

    const order = () => durable.run({}, ({ step }) => Promise.all([
      step("charge", charge),
      step("reserve", async () => ok(reserve())),
    ]), { id: "order", store, idempotencyKey });

    expect((await order()).ok).toBe(false);
    await vi.waitFor(async () => { expect(Object.keys((await store.load("order"))?.steps ?? {})).toContain("charge"); });

    reserve = () => "reserved";
    expect(await order()).toEqual(ok(["charged", "reserved"]));
    expect(charge).toHaveBeenCalledOnce();
  });

  it("does not bring back the state of a completed run", async () => {
    const store = memoryStore();
    const slow = later(ok("slow"), 10);
    await durable.run({}, ({ step }) => Promise.race([step("fast", () => ok("fast")), step("slow", () => slow)]), { id: "daily", store });
    await slow;
    await later(undefined, 5);

    expect(await store.load("daily")).toBeNull();
  });

  it("does not leave a save that was on its way when the run completed", async () => {
    const store = memoryStore();
    const { save } = store;

    store.save = async (id, snapshot) => {
      await later(undefined, 5);
      await save(id, snapshot);
    };

    await durable.run({}, ({ step }) => Promise.race([step("one", () => ok(1)), step("two", () => ok(2))]), { id: "daily", store });
    await later(undefined, 20);

    expect(await store.load("daily")).toBeNull();
  });

  it.each([["leases", fencedStore], ["no leases", memoryStore]])("does not bring back what a retry has completed, on a store with %s", async (_name, create) => {
    const store = create();
    const slow = later(ok("first"), 10);
    await durable.run({}, ({ step }) => Promise.all([step("report", () => slow), Promise.reject(new Error("down"))]), { id: "daily", store });
    await durable.run({}, ({ step }) => step("report", () => ok("second")), { id: "daily", store });
    await slow;
    await later(undefined, 5);

    expect(await store.load("daily")).toBeNull();
  });

  it("starts no more steps once the run has failed", async () => {
    const store = memoryStore();
    const slow = later(ok("slow"), 10);
    const charge = vi.fn(() => ok("charged"));

    await durable.run({}, ({ step }) => Promise.all([
      step("slow", () => slow).then(() => step("charge", charge)),
      step("fails", async () => ok(crash())),
    ]), { id: "order", store });

    await slow;
    await later(undefined, 5);

    expect(charge).not.toHaveBeenCalled();
  });

  it("lets a retry wait for what is being saved", async () => {
    const store = fencedStore();
    const { load } = store;

    store.load = async (id) => {
      await later(undefined, 5);

      return load(id);
    };

    const slow = later(ok("slow"), 40);
    const again = vi.fn(() => ok("again"));
    let reserve = crash;

    const order = (operation: () => Promise<ReturnType<typeof ok<string>>> | ReturnType<typeof ok<string>>) => durable.run({}, ({ step }) => Promise.all([
      step("slow", operation),
      step("reserve", async () => ok(reserve())),
    ]), { id: "order", store });

    await order(() => slow);
    await slow;
    await later(undefined, 1);
    reserve = () => "reserved";

    expect(await order(again)).toEqual(ok(["slow", "reserved"]));
    expect(again).not.toHaveBeenCalled();
  });

  it("does not save over a run that has gone on", async () => {
    const store = memoryStore();
    const slow = later(ok("slow"), 10);
    await durable.run({}, ({ step }) => Promise.all([step("slow", () => slow), step("fails", async () => ok(crash()))]), { id: "order", store });
    await durable.run({}, async ({ step }) => {
      await step("slow", () => ok("second"));

      return crash();
    }, { id: "order", store });
    const saved = await store.load("order");
    await slow;
    await later(undefined, 5);

    expect(await store.load("order")).toEqual(saved);
  });
});

it("replays what a step returned, not what the workflow made of it", async () => {
  const store = memoryStore();
  const seen: Array<Array<string>> = [];
  let end = crash;

  const order = () => durable.run({}, async ({ step }) => {
    const cart = await step("cart", () => ok({ items: ["a"] }));
    cart.items.push("gift");
    seen.push([...cart.items]);
    // A step of this run's own, so that it saves what it replayed too.
    await step(`reserve ${seen.length}`, () => ok("reserved"));

    return end();
  }, { id: "order", store, resumeFailedSteps: "all" });

  // Each saves over the last, as the third is the first to replay what another has replayed.
  await store.save("order", { formatVersion: 1, steps: { cart: { ok: true, value: { items: ["a"] } } }, execution: { status: "running", lastUpdated: "" } });
  await order();
  await order();
  end = () => "end";
  await order();

  expect(seen).toEqual([["a", "gift"], ["a", "gift"], ["a", "gift"]]);
});

it("runs a keyed workflow again when the reply to its first save was lost", async () => {
  const store = memoryStore();
  const { save } = store;

  store.save = async (id, snapshot) => {
    await save(id, snapshot);
    store.save = save;
    throw new Error("reset");
  };

  const pay = () => durable.run({}, () => "paid", { id: "order", store, idempotencyKey: "key" });

  expect(await pay()).toMatchObject({ error: { type: "PERSISTENCE_ERROR" } });
  expect(await pay()).toEqual(ok("paid"));
});
