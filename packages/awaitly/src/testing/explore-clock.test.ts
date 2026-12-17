import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkflow, err, ok, run } from "../index";
import { retryAsync } from "../core";
import type { AsyncResult, Clock, DelayRange } from "../index";
import { systemClock } from "../clock";
import { exploreWorkflow } from "../testing-entry";
import { unused, shipOutcomes, loads, turns } from "./explore-fixtures";

/** A retried call inside a timeout of `ms`. */
const racing = (retry: { delay: number; jitter?: boolean }, ms: number) => {
  const wf = createWorkflow("racing", { load: (): AsyncResult<string, { type: "DOWN" }> => unused() });

  return exploreWorkflow(() => ({ load: { ok: ok("v"), down: err({ type: "DOWN" }) } }), (config) =>
    wf.run(
      ({ step, deps }) =>
        step.withTimeout("load", () => retryAsync(() => deps.load(), { attempts: 2, backoff: "fixed", clock: config.clock, ...retry }), { ms }),
      config
    )
  );
};

const audits = () => ({ load: { down: err({ type: "DOWN" }) }, audit: { audited: ok("a") } });

const pair = (clock: Clock) => [10, 10].map((ms) => clock.sleep(ms));

/** A jittered retry racing two deadlines, in a workflow that returns the delay. */
const exploreDeadlines = (maxRuns?: number) =>
  exploreWorkflow(() => ({}), async ({ clock }) => {
    const order: Array<number> = [];
    const deadlines = [110, 115].map((ms) => clock.sleep(ms).then(() => order.push(ms)));
    await retryAsync(() => Promise.resolve(err({ type: "DOWN" })), { attempts: 2, delay: 100, clock, onRetry: (_error, _attempt, delay) => { order.push(delay); } });
    await Promise.all(deadlines);

    return order;
  }, { maxRuns });

async function speed<T>(load: () => Promise<T>, { now }: Pick<Clock, "now">) {
  const start = now();
  await load();

  return now() - start >= 50 ? "slow" : "fast";
}

const flaky = () => ({ load: { ok: ok(1), down: err({ type: "DOWN" as const }) } });

const flakyThenAudit = () => ({ load: { down: err({ type: "DOWN" as const }), ok: ok(1) }, audit: { done: ok(1) } });

describe("exploreWorkflow timing", () => {
  describe("when a retry races a deadline", () => {
    const eitherFirst = [
      "load ok",
      "load down → time passes (110 ms)",
      "load down → time passes (RETRY) → load ok",
      "load down → time passes (RETRY) → load down",
      "load down → time passes (RETRY) → time passes",
      "time passes",
    ];

    it.each([0, 0.5, 0.999])("finds the same paths whatever the jitter (%s)", async (random) => {
      vi.spyOn(Math, "random").mockReturnValue(random);
      const runs = await racing({ delay: 100 }, 110).finally(() => { vi.restoreAllMocks(); });

      expect(runs.map((r) => r.path)).toEqual(eitherFirst.map((p) => p.replace("RETRY", "100–124 ms")));
    });

    it("lets a slow call push an exact delay past the deadline", async () => {
      const runs = await racing({ delay: 100, jitter: false }, 110);

      expect(runs.map((r) => r.path)).toEqual(eitherFirst.map((p) => p.replace("RETRY", "100 ms")));
    });

    it("leaves out an order no timing allows", async () => {
      const runs = await racing({ delay: 200 }, 110);

      expect(runs.map((r) => r.path)).toEqual(["load ok", "load down → time passes", "time passes"]);
    });
  });

  it("reports a replay in which another timer fires", async () => {
    let runs = 0;

    await expect(
      exploreWorkflow(shipOutcomes, ({ deps, clock }) =>
        run(async ({ step }) => {
          if (runs++ > 1) {
            await step.withTimeout("extra", () => Promise.resolve(ok(1)), { ms: 5 });
          }

          return step.retry("ship", () => deps.ship(), { attempts: 2, delay: 10, jitter: false });
        }, { clock })
      )
    ).rejects.toThrow("could take [time passes (timer 1)] and the next could take [time passes (timer 2)]");
  });

  it("reports a retry delay that fits the path", async () => {
    const delays: Array<number> = [];
    const wf = createWorkflow("racing", { load: (): AsyncResult<string, { type: "DOWN" }> => unused() });

    const runs = await exploreWorkflow(() => ({ load: { down: err({ type: "DOWN" }) } }), (config) => {
      delays.length = 0;

      return wf.run(async ({ step, deps }) => {
        const retried = step.retry("load", () => deps.load(), {
          attempts: 2,
          delay: 100,
          onRetry: (_error, _attempt, delay) => { delays.push(delay); },
        });

        await step.withTimeout("deadline", async () => ok(await retried), { ms: 110 });
      }, config);
    }, { check: ({ events }) => { expect(events.flatMap((ev) => (ev.type === "step_retry" ? [ev.delayMs] : []))).toEqual(delays); } });

    const reported = runs.map((r) => [r.path, r.events.flatMap((ev) => (ev.type === "step_retry" ? [ev.delayMs] : []))]);

    expect(reported).toEqual([
      ["load down → time passes (110 ms)", [111]],
      ["load down → time passes (100–124 ms) → load down", [100]],
      ["load down → time passes (100–124 ms) → time passes", [100]],
      ["time passes", []],
    ]);
  });

  it("lets an older timer win a tie", async () => {
    const wf = createWorkflow("tied", { poll: (): AsyncResult<string, { type: "DOWN" }> => Promise.resolve(err({ type: "DOWN" })) });

    const runs = await exploreWorkflow(() => ({}), (config) =>
      wf.run(async ({ step, deps }) => {
        const deadline = step.sleep("deadline", "110ms").then(() => "deadline");
        const retried = step.retry("retry", () => deps.poll(), { attempts: 2, delay: 88.5 }).catch(() => "retry");

        return Promise.race([deadline, retried]);
      }, config)
    );

    // The jitter picks 88 to 110 ms, and at 110 both are due.
    expect(runs.map((r) => r.result)).toEqual([ok("deadline"), ok("retry")]);
  });

  describe("when two timers are due at the same time", () => {
    it("finishes what the first leads to before the second", async () => {
      const runs = await exploreWorkflow(loads, async ({ deps, clock }) => {
        const [first, second] = pair(clock);

        return Promise.race([first.then(() => deps.load()).then(() => "load"), second.then(() => "deadline")]);
      });

      expect(runs.map((r) => [r.path, r.result])).toEqual([
        ["time passes → load ok", "load"],
        ["time passes → time passes", "deadline"],
      ]);
    });

    it("lets the first one's own work win", async () => {
      const runs = await exploreWorkflow(() => ({}), async ({ clock }) => {
        const [first, second] = pair(clock);

        return Promise.race([first.then(() => {}).then(() => "work"), second.then(() => "deadline")]);
      });

      expect(runs.map((r) => r.result)).toEqual(["work"]);
    });

    it("keeps a dep called earlier out from between them", async () => {
      const runs = await exploreWorkflow(loads, async ({ deps, clock }) => {
        const order: Array<string> = [];
        const note = (name: string) => () => { order.push(name); };
        const [first, second] = pair(clock);
        await Promise.all([first.then(note("a")), deps.load().then(note("load")), second.then(note("b"))]);

        return order.join(" ");
      });

      expect(runs.map((r) => r.result)).toEqual(["load a b", "a b load"]);
    });
  });

  it("lets a jittered timer tie with the two exact ones around it", async () => {
    const orders: Array<string> = [];

    await exploreWorkflow(() => ({}), async ({ clock }) => {
      const order: Array<string> = [];
      const wait = async (name: string, range: DelayRange) => { await clock.sleep(range.min, undefined, range).then(() => order.push(name)); };

      await Promise.all([wait("a", { min: 24, max: 24 }), wait("b", { min: 24, max: 29 }), wait("c", { min: 24, max: 24 })]);

      return order.join("");
    }, { check: ({ result }) => { orders.push(result); } });

    expect(orders).toEqual(["abc", "acb"]);
  });

  describe("when the workflow acts on the retry delay", () => {
    const wf = createWorkflow("audited", {
      load: (): AsyncResult<string, { type: "DOWN" }> => unused(),
      audit: (): AsyncResult<string, never> => unused(),
    });

    it("takes the branch for a short and a long delay", async () => {
      const runs = await exploreWorkflow(audits, (config) =>
        wf.run(async ({ step, deps }) => {
          let waited = 0;

          await step.retry("load", () => (waited > 110 ? deps.audit() : deps.load()), {
            attempts: 2,
            delay: 100,
            onRetry: (_error, _attempt, delay) => { waited = delay; },
          });
        }, config)
      );

      expect(runs.map((r) => r.path)).toEqual([
        "load down → retry delay 100 ms → time passes → load down",
        "load down → retry delay 124 ms → time passes → audit audited",
      ]);
    });

    it("gives each result only the delay changes its own path", async () => {
      const seen: Array<number> = [];

      const runs = await exploreWorkflow(audits, async (config) => {
        let waited = 0;

        await wf.run(({ step, deps }) =>
          step.retry("load", () => deps.load(), { attempts: 2, delay: 100, onRetry: (_error, _attempt, delay) => { waited = delay; } }), config);

        return waited;
      }, { check: ({ result }) => { seen.push(result); } });

      expect(runs.map((r) => r.result)).toEqual([100, 124]);
      expect(seen).toEqual([100, 124]);
    });

    it("keeps an order that needs a delay in between", async () => {
      const runs = await exploreWorkflow(() => ({ audit: { audited: ok("a") } }), async ({ deps, clock }) => {
        const order: Array<string> = [];
        const note = (name: string) => () => { order.push(name); };
        let waited = 0;

        await Promise.all([
          ...[110, 115].map((ms) => clock.sleep(ms).then(note(String(ms)))),
          retryAsync(() => Promise.resolve(err({ type: "DOWN" })), {
            attempts: 2, delay: 100, clock, onRetry: (_error, _attempt, delay) => { waited = delay; },
          }).then(note("retry")),
        ]);

        if (waited > 112) {
          await deps.audit();
          order.push("audit");
        }

        return order.join(" ");
      });

      expect(new Set(runs.map((r) => r.result))).toEqual(new Set([
        "retry 110 115", "110 retry 115", "110 retry 115 audit", "110 115 retry audit",
      ]));
    });

    it("sees a step that only the events show", async () => {
      const runs = await exploreWorkflow(audits, (config) =>
        wf.run(async ({ step, deps }) => {
          let waited = 0;
          await step.retry("load", () => deps.load(), { attempts: 2, delay: 100, onRetry: (_error, _attempt, delay) => { waited = delay; } }).catch(() => undefined);

          return step(waited > 110 ? "late-audit" : "early-audit", () => ok("done"));
        }, config)
      );

      const audited = runs.flatMap((r) => r.events.flatMap((ev) => (ev.type === "step_start" && ev.name !== "load" ? [ev.name] : [])));
      expect(audited).toEqual(["early-audit", "late-audit"]);
    });

    it.each([
      ["symbol", Symbol("status"), Symbol("status")],
      ["object", new Proxy({}, {}), new Proxy({}, {})],
    ])("sees a result that is another %s which looks the same", async (_what, early, late) => {
      const checked: Array<symbol | object> = [];

      await exploreWorkflow(audits, async (config) => {
        let status: symbol | object = early;
        await wf.run(({ step, deps }) => step.retry("load", () => deps.load(), {
          attempts: 2, delay: 100, onRetry: (_error, _attempt, delay) => { status = delay > 110 ? late : early; },
        }), config);

        return status;
      }, { check: ({ result }) => { checked.push(result); } });

      expect(checked).toHaveLength(2);
      expect(checked[0]).toBe(early);
      expect(checked[1]).toBe(late);
    });

    it.each([2, 3, 4])("does not take a pool of %i that takes turns for something the delay changed", async (size) => {
      const next = turns(...Array.from({ length: size }, (_, id) => ({ id })));

      const runs = await exploreWorkflow(audits, async (config) => {
        await wf.run(({ step, deps }) => step.retry("load", () => deps.load(), { attempts: 2, delay: 100 }), config);

        return next();
      });

      expect(runs.map((r) => r.path)).toEqual(["load down → time passes → load down"]);
    });

    it.each(["ts", "delayMs", "durationMs", "stack"])("sees a step value that only differs in its %s", async (name) => {
      const runs = await exploreWorkflow(audits, (config) =>
        wf.run(async ({ step, deps }) => {
          let waited = 0;
          await step.retry("load", () => deps.load(), { attempts: 2, delay: 100, onRetry: (_error, _attempt, delay) => { waited = delay; } }).catch(() => undefined);
          await step("report", () => ok({ [name]: waited > 110 ? "late" : "early" }), { key: "report" });
        }, config)
      );

      const reported = runs.flatMap((r) => r.events.flatMap((ev) => (ev.type === "step_complete" && ev.stepKey === "report" ? [ev.result] : [])));
      expect(reported).toEqual([ok({ [name]: "early" }), ok({ [name]: "late" })]);
    });

    it("sees a difference beside a value that is new every run", async () => {
      let id = 0;

      const runs = await exploreWorkflow(audits, async (config) => {
        let speed = "fast";
        await wf.run(({ step, deps }) => step.retry("load", () => deps.load(), {
          attempts: 2, delay: 100, onRetry: (_error, _attempt, delay) => { speed = delay > 110 ? "slow" : "fast"; },
        }), config);

        return { id: id++, speed };
      });

      expect(runs.map((r) => r.result.speed)).toEqual(["fast", "slow"]);
    });

    it("does not take how long a step took for something the workflow did", async () => {
      let time = 0;
      let tick = 1;
      const now = vi.spyOn(performance, "now").mockImplementation(() => (time += tick));

      const runs = await exploreWorkflow(audits, async (config) => {
        tick = 1;

        return wf.run(({ step, deps }) => step.retry("load", () => deps.load(), {
          attempts: 2, delay: 100, onRetry: (_error, _attempt, delay) => { tick = delay > 110 ? 2 : 1; },
        }), config);
      });

      now.mockRestore();
      expect(runs.map((r) => r.path)).toEqual(["load down → time passes → load down"]);
    });

    it("counts only the paths it returns towards maxRuns", async () => {
      const { length } = await exploreDeadlines();

      await expect(exploreDeadlines(length)).resolves.toHaveLength(length);
      await expect(exploreDeadlines(length - 1)).rejects.toThrow(`more than ${length - 1} paths`);
    });

    it("checks each returned run once", async () => {
      const checked: Array<string> = [];

      const runs = await exploreWorkflow(() => ({ load: { ok: ok("v"), down: err({ type: "DOWN" }) }, audit: { audited: ok("a") } }), (config) =>
        wf.run(async ({ step, deps }) => {
          let waited = 0;
          await step.retry("load", () => deps.load(), { attempts: 2, delay: 100, onRetry: (_error, _attempt, delay) => { waited = delay; } });

          if (waited > 110) {
            await step("audit", () => deps.audit());
          }
        }, config), { check: ({ path }) => { checked.push(path); } });

      expect(checked).toEqual(runs.map((r) => r.path));
      expect(checked.filter((path) => path === "load ok")).toHaveLength(1);
    });
  });

  describe("when the workflow reads the clock", () => {
    it("tries a quick and a slow call", async () => {
      const runs = await exploreWorkflow(loads, ({ deps, clock }) => speed(deps.load, clock));

      expect(runs.map((r) => [r.path, r.result])).toEqual([
        ["load ok → clock at 0 ms", "fast"],
        ["load ok → clock at any later time", "slow"],
      ]);
    });

    it.each([[40, ["fast", "fast", "late"]], [80, ["fast", "slow", "late"]]])("reads no time a %s ms deadline rules out", async (ms, expected) => {
      const runs = await exploreWorkflow(loads, ({ deps, clock }) =>
        Promise.race([speed(deps.load, clock), clock.sleep(ms).then(() => "late")])
      );

      expect(runs.map((r) => r.result)).toEqual(expected);
    });

    it("finds no path in a read after the run ended", async () => {
      const release: Array<() => void> = [];
      const late = vi.fn<(time: number) => void>();

      const runs = await exploreWorkflow(loads, async ({ deps, clock }) => {
        await deps.load();
        void new Promise<void>((resolve) => { release.push(resolve); }).then(() => { late(clock.now()); });
      }, {
        async check() {
          release.pop()?.();
          await vi.waitFor(() => { expect(late).toHaveBeenCalled(); });
        },
      });

      expect(runs.map((r) => r.path)).toEqual(["load ok"]);
    });
  });

  describe("with waits of about a millisecond", () => {

    it.each([true, false])("does not wait for a retry that rounds to 0 ms (onRetry: %s)", async (reads) => {
      const wf = createWorkflow("rounded", {
        load: (): AsyncResult<number, { type: "DOWN" }> => unused(),
        audit: (): AsyncResult<number, never> => unused(),
      });

      const runs = await exploreWorkflow(flakyThenAudit, (config) =>
        wf.run(async ({ step, deps }) => {
          const onRetry = reads ? { onRetry: () => undefined } : {};

          await Promise.all([
            step.retry("load", () => deps.load(), { attempts: 2, delay: 0.9, ...onRetry }),
            step("audit", () => deps.audit()),
          ]);
        }, config)
      );

      const paths = runs.map((r) => r.path);

      expect(paths).toContain("load down → retry delay 0 ms → load ok → audit done");
      expect(paths).toContain("load down → retry delay 1 ms → time passes → load ok → audit done");
      expect(paths.filter((path) => /delay 0 ms.*time passes/.test(path))).toEqual([]);
      expect(paths.filter((path) => path.includes("delay 1 ms") && !path.includes("time passes"))).toEqual([]);
    });

    it.each([
      [1, 0.5],
      [2.9, 2],
    ])("fires waits of %s and %s ms in the order they started, as real timers do", async (first, second) => {
      const fired = await exploreWorkflow(loads, async ({ clock }) => {
        const order: Array<number> = [];
        await Promise.all([first, second].map((ms) => clock.sleep(ms).then(() => order.push(ms))));

        return order;
      });

      expect(fired.map((r) => r.result)).toEqual([[first, second]]);
    });
  });

  it("matches the system clock when a delay exceeds the limit of one timer", async () => {
    const month = 30 * 24 * 60 * 60 * 1000;

    const runs = await exploreWorkflow(() => ({}), ({ clock }) =>
      Promise.race([
        clock.sleep(month).then(() => "month"),
        clock.sleep(10).then(() => "short"),
      ])
    );

    expect(runs.map(({ result }) => result)).toEqual(["short"]);
  });

  it.each([1, 2 ** 31 - 1, 2 ** 31, Infinity, Number.NaN])("gives a wait of %s ms the same race as the system clock", async (wait) => {
    const race = async (clock: Clock) => {
      const over = new AbortController();

      const winner = await Promise.race([
        clock.sleep(wait, over.signal).then(() => "this wait"),
        clock.sleep(50, over.signal).then(() => "50 ms"),
      ]);

      over.abort();

      return winner;
    };

    const runs = await exploreWorkflow(loads, ({ clock }) => race(clock));

    expect(runs.map((r) => r.result)).toEqual([await race(systemClock)]);
  });

  it("ends a retry that waits for ever at its deadline", async () => {
    const wf = createWorkflow("endless", { load: (): AsyncResult<number, { type: "DOWN" }> => unused() });

    const runs = await exploreWorkflow(flaky, (config) =>
      wf.run(
        ({ step, deps }) =>
          step.withTimeout("load", () => retryAsync(() => deps.load(), { attempts: 2, delay: Infinity, maxDelay: Infinity, clock: config.clock }), { ms: 50 }),
        config
      )
    );

    expect(runs.map((r) => r.path)).toEqual(["load ok", "load down → time passes", "time passes"]);
  });

  describe("under fake timers", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.resetModules();
    });

    const EVERY = ["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "Date", "performance"] as const;

    it.each([
      ["only setImmediate", ["setImmediate"] as const],
      ["every timer", EVERY],
    ])("finishes with %s replaced", async (_what, toFake) => {
      vi.useFakeTimers({ toFake: [...toFake] });

      const wf = createWorkflow("faked", { load: (): AsyncResult<number, { type: "DOWN" }> => unused() });

      const runs = await exploreWorkflow(flaky, (config) =>
        wf.run(({ step, deps }) => step.retry("load", () => deps.load(), { attempts: 2, delay: 100 }), config));

      expect(runs.map((r) => r.path)).toEqual(["load ok", "load down → time passes → load ok", "load down → time passes → load down"]);
    });

    it("finishes when it is imported after they are", async () => {
      vi.resetModules();
      vi.useFakeTimers({ toFake: [...EVERY] });
      const fresh = await import("./explore");

      await expect(fresh.exploreWorkflow(loads, ({ deps }) => deps.load())).resolves.toHaveLength(1);
    });
  });
});
