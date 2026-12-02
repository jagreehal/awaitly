import { describe, expect, it } from "vitest";
import { err, ok, run, type AsyncResult } from "../core";
import { Layer, type LayerScope } from ".";

type Db = { query(sql: string): Promise<unknown[]> };
type Stripe = { charge(n: number): Promise<string> };
type Cache = { get(k: string): string | undefined };

const createTracks = ({ db }: { db: Db }) => ({
  save: async (title: string) => { await db.query("insert " + title); return { id: "t1", title }; },
});
type Tracks = ReturnType<typeof createTracks>;

const setup = () => {
  const log: string[] = [];
  const db: Db = { query: async (s) => { log.push(s); return []; } };
  const stripe: Stripe = { charge: async (n) => "tx-" + n };
  const cache = (down = false): Cache => ({ get: (k) => (down && k === "down" ? "1" : undefined) });
  const createUsers = async ({ tracks, cache }: { tracks: Tracks; cache: Cache }, scope: LayerScope):
    AsyncResult<{ favourite(id: string): Promise<{ id: string; title: string }> }, { type: "CACHE_UNAVAILABLE" }> => {
    if (cache.get("down")) return err({ type: "CACHE_UNAVAILABLE" });
    scope.onClose(() => void log.push("users closed"));
    return ok({ favourite: (id: string) => tracks.save("fav-" + id) });
  };
  const createBilling = ({ stripe }: { stripe: Stripe }, scope: LayerScope) => {
    scope.onClose(() => void log.push("billing closed"));
    return { pay: (n: number) => stripe.charge(n) };
  };
  return { log, db, stripe, cache, createUsers, createBilling };
};

describe("Layer (explicit groups)", () => {
  it("builds groups in order and gives back plain services", async () => {
    const { db, stripe, cache, createUsers, createBilling, log } = setup();
    const app = Layer.empty.add({ tracks: createTracks }).add({ users: createUsers, billing: createBilling });
    const r = await app.build({ db, stripe, cache: cache() });
    if (!r.ok) throw new Error("build failed");
    expect(await r.value.users.favourite("u1")).toEqual({ id: "t1", title: "fav-u1" });
    expect(await r.value.billing.pay(5)).toBe("tx-5");
    expect(await r.value.close()).toEqual({ ok: true, value: undefined });
    expect(log.slice(-2)).toEqual(["billing closed", "users closed"]); // reverse of key order within the group
  });

  it("is immutable, and every build() makes fresh services", async () => {
    let made = 0;
    const base = Layer.empty.add({ counter: () => ({ n: ++made }) });
    const extended = base.add({ doubled: ({ counter }: { counter: { n: number } }) => counter.n * 2 });
    const a = await base.build();
    const b = await base.build();
    expect(a.ok && b.ok && a.value.counter !== b.value.counter).toBe(true);
    expect(a.ok && "doubled" in a.value).toBe(false); // adding to base didn't change it
    const c = await extended.build();
    expect(c.ok && c.value.doubled).toBe(6);
  });

  it("builds a group concurrently", async () => {
    let running = 0, peak = 0;
    const slow = async () => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 10)); running--; return {}; };
    expect((await Layer.empty.add({ a: slow, b: slow, c: slow }).build()).ok).toBe(true);
    expect(peak).toBe(3);
  });

  it("lets a failing group finish, then cleans up everything built", async () => {
    const closed: string[] = [];
    const tracked = (name: string, ms = 0) => async (_: unknown, scope: LayerScope) => {
      await new Promise((r) => setTimeout(r, ms));
      scope.onClose(() => void closed.push(name));
      return {};
    };
    const r = await Layer.empty
      .add({ first: tracked("first") })
      .add({ slow: tracked("slow", 10), broken: async () => err({ type: "BROKEN" }) })
      .add({ never: tracked("never") })
      .build();
    expect(r).toEqual({ ok: false, error: { type: "BROKEN" } });
    expect(closed).toEqual(["slow", "first"]);
  });

  it("maps a throwing factory to LAYER_THREW", async () => {
    const r = await Layer.empty.add({ boom: () => { throw new Error("nope"); } }).build();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ type: "LAYER_THREW", service: "boom" });
  });

  describe("cleanup policy", () => {
    it("runs every callback even when some throw, and close() returns a Result", async () => {
      let ran = 0;
      const r = await Layer.empty.add({
        s: (_: unknown, scope: LayerScope) => {
          scope.onClose(() => { ran++; });
          scope.onClose(() => { throw new Error("cleanup failed"); });
          scope.onClose(() => { ran++; });
          return 1;
        },
      }).build();
      if (!r.ok) throw new Error("build failed");
      const closed = await r.value.close();
      expect(ran).toBe(2);
      expect(closed.ok).toBe(false);
      if (!closed.ok) expect(closed.error).toMatchObject({ type: "LAYER_CLEANUP_FAILED", errors: [expect.any(Error)] });
    });

    it("shares one ordered run across concurrent close() calls", async () => {
      const events: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const r = await Layer.empty.add({
        s: (_: unknown, scope: LayerScope) => {
          scope.onClose(() => { events.push("first"); });
          scope.onClose(async () => { await gate; events.push("second"); });
          return 1;
        },
      }).build();
      if (!r.ok) throw new Error("build failed");
      const one = r.value.close();
      const two = r.value.close();
      expect(one).toBe(two);
      release();
      await one;
      expect(events).toEqual(["second", "first"]);
    });

    it("returns the build error with a failed cleanup as its cause", async () => {
      const r = await Layer.empty
        .add({ s: (_: unknown, scope: LayerScope) => { scope.onClose(() => { throw new Error("stuck"); }); return 1; } })
        .add({ broken: async () => err({ type: "BROKEN" }) })
        .build();
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toEqual({ type: "BROKEN" });
        expect(r.cause).toMatchObject({ type: "LAYER_CLEANUP_FAILED", errors: [expect.any(Error)] });
      }
    });
  });

  describe("cases the automatic variant needed fixes for", () => {
    it("a service method reading an earlier service sees it", async () => {
      const r = await Layer.empty
        .add({ provider: () => 42 })
        .add({ consumer: (deps: { provider: number }) => ({ read: () => deps.provider }) })
        .build();
      expect(r.ok && r.value.consumer.read()).toBe(42);
    });

    it("service names that exist on Object.prototype", async () => {
      const r = await Layer.empty
        .add({ toString: () => ({ v: 42 }) })
        .add({ reader: ({ toString }: { toString: { v: number } }) => toString.v })
        .build();
      expect(r.ok && r.value.reader).toBe(42);
    });

    it("does not let factories mutate what later groups see", async () => {
      const r = await Layer.empty.add({ sneaky: (deps: Record<string, unknown>) => { deps.x = 1; return 1; } }).build();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatchObject({ type: "LAYER_THREW", service: "sneaky" });
    });
  });

  it("built services plug straight into run(deps, fn)", async () => {
    const createUsers = ({ db }: { db: Db }) => ({
      getUser: async (id: string): AsyncResult<{ id: string }, { type: "USER_NOT_FOUND" }> => {
        await db.query("select " + id);
        return id === "u1" ? ok({ id }) : err({ type: "USER_NOT_FOUND" });
      },
    });
    const built = await Layer.empty.add({ users: createUsers }).build({ db: setup().db });
    if (!built.ok) throw new Error("build failed");
    const { getUser } = built.value.users;
    expect(await run({ getUser }, async (s) => s.getUser("nope"), { workflowName: "load" }))
      .toEqual({ ok: false, error: { type: "USER_NOT_FOUND" } });
  });
});
