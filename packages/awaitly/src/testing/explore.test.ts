import { describe, expect, it, vi } from "vitest";
import { anyAsync, createWorkflow, err, ok, run } from "../index";
import type { AsyncResult, RunOptions } from "../index";
import { createSagaWorkflow } from "../durable-bundle-entry";
import { exploreWorkflow, throwOutcome } from "../testing-entry";
import type { DepOutcomes } from "../testing-entry";
import { unused, shipOutcomes, turns } from "./explore-fixtures";

interface Hold { id: string }

const bookingDeps = {
  reserve: (): AsyncResult<Hold, { type: "SOLD_OUT" }> => unused(),
  release: (_id: string): AsyncResult<void, { type: "RELEASE_FAILED" }> => unused(),
  charge: (_id: string): AsyncResult<Hold, { type: "DECLINED" }> => unused(),
  refund: (_id: string): AsyncResult<void, { type: "REFUND_FAILED" }> => unused(),
  confirm: (): AsyncResult<string, { type: "CONFIRM_FAILED" }> => unused(),
};

const bookingOutcomes = () => ({
  reserve: { held: ok({ id: "r1" }), soldOut: err({ type: "SOLD_OUT" }) },
  release: { released: ok(undefined) },
  charge: { charged: ok({ id: "c1" }), declined: err({ type: "DECLINED" }) },
  refund: { refunded: ok(undefined) },
  confirm: { confirmed: ok("yes"), failed: err({ type: "CONFIRM_FAILED" }) },
});

const booking = createSagaWorkflow("booking", bookingDeps);

const exploreBooking = (refunds: boolean) =>
  exploreWorkflow(
    bookingOutcomes,
    (config) =>
      booking.run(async ({ step, deps }) => {
        const hold = await step("reserve", () => deps.reserve(), {
          compensate: (h: Hold) => deps.release(h.id),
        });

        await step("charge", () => deps.charge(hold.id), {
          compensate: (c: Hold) => (refunds ? deps.refund(c.id) : undefined),
        });

        return step("confirm", () => deps.confirm());
      }, config),
    {
      check({ calls, result }) {
        const charged = calls.some((c) => c.dep === "charge" && c.outcome === "charged");
        const refunded = calls.some((c) => c.dep === "refund" && c.outcome === "refunded");
        expect(refunded).toBe(charged && !result.ok);
      },
    }
  );

describe("exploreWorkflow", () => {
  it("takes every path through a saga, rollback included", async () => {
    const runs = await exploreBooking(true);

    expect(runs.map((r) => r.path)).toEqual([
      "reserve held → charge charged → confirm confirmed",
      "reserve held → charge charged → confirm failed → refund refunded → release released",
      "reserve held → charge declined → release released",
      "reserve soldOut",
    ]);

    expect(runs.map((r) => r.result.ok)).toEqual([true, false, false, false]);
    expect(runs[0].calls[1]).toEqual({ dep: "charge", args: ["r1"], outcome: "charged" });
  });

  it("fails with the path that broke the check", async () => {
    await expect(exploreBooking(false)).rejects.toThrow(
      /^reserve held → charge charged → confirm failed → release released\n/
    );
  });

  it("takes both branches when a dep's value decides", async () => {
    const wf = createWorkflow("perks", {
      loadUser: (): AsyncResult<{ vip: boolean }, never> => unused(),
      grantPerk: (): AsyncResult<string, never> => unused(),
    });

    const runs = await exploreWorkflow(
      () => ({
        loadUser: { vip: ok({ vip: true }), plain: ok({ vip: false }) },
        grantPerk: { granted: ok("perk") },
      }),
      (config) =>
        wf.run(async ({ step, deps }) => {
          const user = await step("load-user", () => deps.loadUser());

          if (step.if("is-vip", "user is vip", () => user.vip)) {
            await step("grant-perk", () => deps.grantPerk());
          }
        }, config)
    );

    expect(runs.map((r) => r.path)).toEqual(["loadUser vip → grantPerk granted", "loadUser plain"]);
  });

  it("settles parallel calls in every order", async () => {
    const wf = createWorkflow("details", {
      orders: (): AsyncResult<number, { type: "FAILED" }> => unused(),
      prefs: (): AsyncResult<number, never> => unused(),
    });

    const runs = await exploreWorkflow(
      () => ({ orders: { ok: ok(1), failed: err({ type: "FAILED" }) }, prefs: { ok: ok(2) } }),
      (config) =>
        wf.run(({ step, deps }) =>
          step.all("load", { orders: () => deps.orders(), prefs: () => deps.prefs() }), config)
    );

    expect(runs.map((r) => r.path)).toEqual([
      "orders ok → prefs ok",
      "orders failed",
      "prefs ok → orders ok",
      "prefs ok → orders failed",
    ]);

    // The failure left prefs running.
    expect(runs[1].calls).toContainEqual({ dep: "prefs", args: [], outcome: undefined });
  });

  it("lets either racer win", async () => {
    const wf = createWorkflow("race", {
      primary: (): AsyncResult<string, never> => unused(),
      mirror: (): AsyncResult<string, never> => unused(),
    });

    const runs = await exploreWorkflow(
      () => ({ primary: { ok: ok("p") }, mirror: { ok: ok("m") } }),
      (config) =>
        wf.run(({ step, deps }) => step.race("fastest", () => anyAsync([deps.primary(), deps.mirror()])), config)
    );

    expect(runs.map((r) => r.result)).toEqual([ok("p"), ok("m")]);
  });

  it("explores each retry attempt and each loop item", async () => {
    const wf = createWorkflow("ship", {
      ship: (_item: string): AsyncResult<string, { type: "DOWN" }> => unused(),
    });

    const retried = await exploreWorkflow(shipOutcomes, (config) =>
      wf.run(({ step, deps }) => step.retry("ship", () => deps.ship("a"), { attempts: 3, delay: 60_000 }), config)
    );

    expect(retried.map((r) => r.path)).toEqual([
      "ship shipped",
      "ship down → time passes → ship shipped",
      "ship down → time passes → ship down → time passes → ship shipped",
      "ship down → time passes → ship down → time passes → ship down",
    ]);

    const looped = await exploreWorkflow(shipOutcomes, (config) =>
      wf.run(({ step, deps }) => step.forEach("each", ["a", "b"], { run: (item) => deps.ship(item) }), config)
    );

    expect(looped.map((r) => r.path)).toEqual(["ship shipped → ship shipped", "ship shipped → ship down", "ship down"]);
  });

  it("lets a timeout fire before the call answers", async () => {
    const wf = createWorkflow("slow", { load: (): AsyncResult<string, never> => unused() });

    const runs = await exploreWorkflow(() => ({ load: { ok: ok("v") } }), (config) =>
      wf.run(({ step, deps }) => step.withTimeout("load", () => deps.load(), { ms: 60_000 }), config)
    );

    expect(runs.map((r) => [r.path, r.result.ok])).toEqual([["load ok", true], ["time passes", false]]);
  });

  it("lets a timed-out call answer late", async () => {
    const wf = createWorkflow("late", {
      charge: (): AsyncResult<string, never> => unused(),
      notify: (): AsyncResult<string, never> => unused(),
    });

    const runs = await exploreWorkflow(() => ({ charge: { charged: ok("c") }, notify: { sent: ok("n") } }), (config) =>
      wf.run(async ({ step, deps }) => {
        await step.withTimeout("charge", () => deps.charge(), { ms: 1000 }).catch(() => undefined);
        await step("notify", () => deps.notify());
      }, config)
    );

    expect(runs.map((r) => r.path)).toContain("time passes → charge charged → notify sent");
  });

  it("explores a dep that throws", async () => {
    const wf = createWorkflow("throws", { load: (): AsyncResult<string, never> => unused() });

    const runs = await exploreWorkflow(() => ({ load: { ok: ok("v"), crashed: throwOutcome(new Error("boom")) } }), (config) =>
      wf.run(({ step, deps }) => step("load", () => deps.load()), config)
    );

    expect(runs[1]).toMatchObject({ path: "load crashed", result: { ok: false } });
  });

  it("waits for work outside the deps", async () => {
    const runs = await exploreWorkflow(() => ({ load: { ok: ok("v") } }), async ({ deps }) => {
      let polls = 0;
      await vi.waitFor(() => { expect(++polls).toBeGreaterThan(1); });

      return deps.load();
    });

    expect(runs.map((r) => r.path)).toEqual(["load ok"]);
  });

  it("stops when there are too many paths", async () => {
    await expect(
      exploreWorkflow(() => ({ load: { a: ok(1), b: ok(2) } }), ({ deps }) => deps.load(), { maxRuns: 1 })
    ).rejects.toThrow("more than 1 paths");
  });

  it("names the path when the run itself rejects", async () => {
    await expect(
      exploreWorkflow(() => ({ load: { crashed: throwOutcome(new Error("boom")) } }), ({ deps }) => deps.load())
    ).rejects.toThrow("load crashed\nboom");
  });

  it("reports a workflow that changes between runs", async () => {
    let runs = 0;

    await expect(
      exploreWorkflow(
        () => ({ first: { a: ok(1), b: ok(2) }, second: { a: ok(1), b: ok(2) } }),
        ({ deps }) => (runs++ === 0 ? deps.first() : deps.second())
      )
    ).rejects.toThrow("not deterministic");
  });

  it("reports a replay that ends before a choice it has left to take", async () => {
    let runs = 0;

    await expect(
      exploreWorkflow(() => ({ load: { a: ok(1), b: ok(2) } }), async ({ deps }) => {
        if (runs++ === 0) {
          await deps.load();
        }
      })
    ).rejects.toThrow("one run could take [load (call 1) a, load (call 1) b] and the next ended");
  });

  it("gives every path its own name, whatever the outcomes are called", async () => {
    const names = ["a", "b", "a → load b", "(call 1) a", "a, load b", '"a"'];
    const outcomes = () => ({ load: Object.fromEntries(names.map((name) => [name, ok(name)])) });

    const runs = await exploreWorkflow(outcomes, async ({ deps }) => {
      const first = await deps.load();

      return first.value === "a" ? deps.load() : first;
    });

    expect(new Set(runs.map((r) => r.path)).size).toBe(runs.length);
    expect(runs.map((r) => r.path)).toContain("load a → load b");
    expect(runs.map((r) => r.path)).toContain('load "a → load b"');
  });

  it("reports an outcome that moves between deps whose names run together", async () => {
    const original = { "load (call 1) a": { b: ok(1), c: ok(2) } };
    const changed = { load: { "a (call 1) b": ok(3), "a (call 1) c": ok(4) } };
    let runs = 0;

    await expect(
      exploreWorkflow<DepOutcomes, unknown>(() => ({ ...original, ...changed }), ({ deps }) => (runs++ === 0 ? deps["load (call 1) a"]() : deps.load()))
    ).rejects.toThrow("not deterministic");
  });

  it("reports changed outcome names containing the replay display separator", async () => {
    const original = { load: { a: ok(1), "b, load (call 1) c": ok(2) } };
    const changed = { load: { "a, load (call 1) b": ok(3), c: ok(4) } };
    const outcomes = turns<DepOutcomes>(original, original, changed);

    await expect(exploreWorkflow(outcomes, ({ deps }) => deps.load())).rejects.toThrow("not deterministic");
  });

  it("keeps a run that changes a dep's value from affecting the next", async () => {
    const runs = await exploreWorkflow(
      () => ({
        load: { loaded: ok(["item"]) },
        audit: { passed: ok(true), flagged: ok(false) },
        ship: { shipped: ok("s"), failed: err({ type: "DOWN" }) },
      }),
      async ({ deps }) => {
        const loaded = await deps.load();
        const item = loaded.value.pop();
        await deps.audit();

        if (item !== undefined) {
          await deps.ship(item);
        }
      }
    );

    expect(runs.map((r) => r.path)).toEqual([
      "load loaded → audit passed → ship shipped",
      "load loaded → audit passed → ship failed",
      "load loaded → audit flagged → ship shipped",
      "load loaded → audit flagged → ship failed",
    ]);
  });

  it("rejects a dep with no outcomes", async () => {
    await expect(exploreWorkflow(() => ({ load: {} }), ({ deps }) => deps.load())).rejects.toThrow('"load" has no outcomes');
  });

  it.each([
    ["no outcomes", { load: {} }],
    ["no such dep", {}],
  ])("rejects outcomes that later hold %s", async (_, later: DepOutcomes) => {
    const wf = createWorkflow("later", { load: (): AsyncResult<number, never> => unused() });
    let built = 0;
    const outcomes = (): DepOutcomes => (built++ === 0 ? { load: { ok: ok(1) } } : later);

    // Called inside a step, where a thrown error would otherwise become the workflow's own.
    await expect(
      exploreWorkflow(outcomes, (config) => wf.run(({ step, deps }) => step("load", () => deps.load()), {
          deps: {
            async load() {
              await config.deps.load();

              return ok(1);
            },
          },
        }))
    ).rejects.toThrow('"load" has no outcomes');
  });

  it("explores a function that uses run()", async () => {
    interface ShipDeps { ship: (item: string) => AsyncResult<string, { type: "DOWN" }> }

    const sendOrder = (deps: ShipDeps, options: Pick<RunOptions<unknown>, "clock" | "onEvent"> = {}) =>
      run(({ step }) => step.retry("ship", () => deps.ship("a"), { attempts: 2, delay: 60_000 }), options);

    const runs = await exploreWorkflow(shipOutcomes, ({ deps, ...options }) => sendOrder(deps, options));

    expect(runs.map((r) => [r.path, r.result.ok])).toEqual([
      ["ship shipped", true],
      ["ship down → time passes → ship shipped", true],
      ["ship down → time passes → ship down", false],
    ]);

    expect(runs[0].events.map((e) => e.type)).toContain("step_success");
  });

  it("explores run() given its deps", async () => {
    const runs = await exploreWorkflow(shipOutcomes, ({ deps, clock, onEvent }) =>
      run(deps, (_, { step }) => step.retry("ship", () => deps.ship(), { attempts: 2, delay: 60_000 }), { clock, onEvent })
    );

    expect(runs.map((r) => r.path)).toEqual([
      "ship shipped",
      "ship down → time passes → ship shipped",
      "ship down → time passes → ship down",
    ]);
  });

  it("fixes a run's record when the workflow ends", async () => {
    const wf = createWorkflow("leftover", {
      first: (): AsyncResult<number, { type: "FAILED" }> => unused(),
      second: (): AsyncResult<number, never> => unused(),
    });

    const release: Array<() => void> = [];
    const gate = new Promise<void>((resolve) => { release.push(resolve); });
    const late = vi.fn<() => void>();
    const checked: Array<{ calls: number; events: number }> = [];

    const [explored] = await exploreWorkflow(
      () => ({ first: { failed: err({ type: "FAILED" }) }, second: { ok: ok(2) } }),
      (config) =>
        wf.run(
          ({ step, deps }) =>
            step.all("both", {
              first: () => deps.first(),
              second: async () => {
                await gate;
                late();

                return deps.second();
              },
            }),
          config
        ),
      { check: ({ calls, events }) => { checked.push({ calls: calls.length, events: events.length }); } }
    );

    release.pop()?.();
    await vi.waitFor(() => { expect(late).toHaveBeenCalled(); });

    expect(explored.calls).toEqual([{ dep: "first", args: [], outcome: "failed" }]);
    expect(checked).toEqual([{ calls: explored.calls.length, events: explored.events.length }]);
  });
});
