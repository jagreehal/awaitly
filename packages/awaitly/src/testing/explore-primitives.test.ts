/**
 * awaitly's own stateful parts, checked in every order their calls, answers and
 * resets can come in. Each `shared` call marks a point where something else can go first.
 */

import { expect, it } from "vitest";
import { createCircuitBreaker, createConcurrencyLimiter, createSingleflightGroup, ok } from "../index";
import { throwOutcome } from "../testing-entry";
import { createBackpressureController } from "../streaming/backpressure";
import { exploreWorkflow } from "./explore";

const ignore = () => {};

const answers = () => ({ work: { done: ok(1) } });

it("a concurrency limiter keeps its limit through a reset", async () => {
  const runs = await exploreWorkflow(
    answers,
    async ({ deps, shared }) => {
      const limiter = createConcurrencyLimiter("db", { maxConcurrent: 1 });
      const turn = shared({ async call() {}, async reset() { limiter.reset(); } });
      let running = 0;
      let most = 0;

      const call = async () => {
        await turn.call();

        await limiter
          .execute(async () => {
            running += 1;
            most = Math.max(most, running);
            await deps.work();
            running -= 1;
          })
          .catch(ignore);
      };

      await Promise.all([call(), call(), call(), turn.reset()]);

      return { most, active: limiter.getStats().activeCount };
    },
    { check: ({ result }) => { expect(result).toEqual({ most: 1, active: 0 }); } }
  );

  expect(runs.length).toBeGreaterThan(1);
});

it("a singleflight group shares each request until it is cleared", async () => {
  await exploreWorkflow(
    answers,
    async ({ deps, shared }) => {
      const group = createSingleflightGroup<number, never>();
      const open = [0, 0];
      let cleared = 0;
      let most = 0;

      const turn = shared({
        async call() {},
        async clear() {
          group.clear();
          cleared = 1;
        },
      });

      const call = async () => {
        await turn.call();

        await group.execute("key", async () => {
          const since = cleared;
          open[since] += 1;
          most = Math.max(most, open[since]);
          const answer = await deps.work();
          open[since] -= 1;

          return answer;
        });
      };

      await Promise.all([call(), call(), call(), turn.clear()]);

      return most;
    },
    { check: ({ result }) => { expect(result).toBe(1); } }
  );
});

it("a backpressure controller leaves nobody waiting while it flows", async () => {
  await exploreWorkflow(
    answers,
    async ({ shared }) => {
      const controller = createBackpressureController({ highWaterMark: 1 });
      let waiting = 0;

      const turn = shared({
        async write() { controller.increment(); },
        async wait() {
          waiting += 1;
          void controller.waitForDrain().then(() => { waiting -= 1; });
        },
        async reset() { controller.reset(); },
      });

      await Promise.all([turn.write(), turn.wait(), turn.reset()]);

      return controller.state === "paused" ? 0 : waiting;
    },
    { check: ({ result }) => { expect(result).toBe(0); } }
  );
});

it("a half-open circuit breaker lets through only its test calls", async () => {
  await exploreWorkflow(
    () => ({ work: { done: ok(1), down: throwOutcome(new Error("down")) } }),
    async ({ deps, shared }) => {
      let now = 1;
      let testing = 0;
      let most = 0;

      const breaker = createCircuitBreaker("api", {
        failureThreshold: 1,
        resetTimeout: 10,
        halfOpenMax: 1,
        clock: { now: () => now, sleep: () => Promise.resolve() },
        onStateChange() { testing = 0; },
      });

      const turn = shared({ async call() {}, async wait() { now += 10; } });

      const call = async () => {
        await turn.call();

        await breaker
          .execute(() => {
            testing += breaker.getState() === "HALF_OPEN" ? 1 : 0;
            most = Math.max(most, testing);

            return deps.work();
          })
          .catch(ignore);
      };

      breaker.recordFailure();
      await Promise.all([call(), call(), turn.wait()]);

      return most;
    },
    { check: ({ result }) => { expect(result).toBeLessThanOrEqual(1); } }
  );
});

it("does not read a shared getter until the workflow reads it", async () => {
  await exploreWorkflow(
    answers,
    async ({ shared }) => {
      let reads = 0;

      const state = shared({
        get count() {
          reads += 1;

          return reads;
        },
      });

      return { before: reads, firstRead: state.count };
    },
    { check: ({ result }) => { expect(result).toEqual({ before: 0, firstRead: 1 }); } }
  );
});

it("allows a shared state object to be converted to a string", async () => {
  const format: (value: { count: number }) => string = String;

  await exploreWorkflow(
    answers,
    async ({ shared }) => {
      const state = shared({ count: 1 });

      return format(state);
    },
    { check: ({ result }) => { expect(result).toBe("[object Object]"); } }
  );
});

it("stops a process that was started by one that crashes", async () => {
  const runs = await exploreWorkflow(answers, async ({ deps, crashable, shared }) => {
    const ledger = shared({
      writes: 0,
      async write() {
        this.writes += 1;
      },
    });

    await crashable(() => crashable(async () => {
      await deps.work();
      await ledger.write();
    }));

    return ledger.writes;
  });

  expect(runs.some(({ path }) => path.includes("crash (process 1)"))).toBe(true);
  // A crash after the write has landed does it again.
  const unwritten = runs.filter(({ path }) => !/write → .*crash/.test(path));
  expect(new Set(unwritten.map(({ result }) => result))).toEqual(new Set([1]));
});

it("prevents a crashed process from starting new work in its finally block", async () => {
  const runs = await exploreWorkflow(answers, async ({ deps, crashable, shared }) => {
    const ledger = shared({
      writes: 0,
      async write() {
        this.writes += 1;
      },
    });

    await crashable(async () => {
      try {
        await deps.work();
      } finally {
        await crashable(() => ledger.write()).catch(() => {});
      }
    });

    return ledger.writes;
  });

  // A crash after the write has landed does it again.
  const unwritten = runs.filter(({ path }) => !/write → .*crash/.test(path));
  expect(new Set(unwritten.map(({ result }) => result))).toEqual(new Set([1]));
});
