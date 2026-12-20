import { expectError, expectType } from "tsd";
import { createWorkflow, err, ok, run } from "../index";
import type { AsyncResult } from "../index";
import { exploreWorkflow } from "../testing-entry";

declare const deps: {
  charge: (id: string) => AsyncResult<{ id: string }, { type: "DECLINED" }>;
};

const wf = createWorkflow("checkout", deps);

const runs = await exploreWorkflow(
  () => ({ charge: { charged: ok({ id: "c1" }), declined: err({ type: "DECLINED" }) } }),
  (config) => wf.run(({ step, deps: d }) => step("charge", () => d.charge("a")), config)
);

// Calls know their dep and its outcome names; results keep the workflow's type.
for (const { calls, result } of runs) {
  for (const call of calls) {
    expectType<"charged" | "declined" | undefined>(call.outcome);
  }

  if (result.ok) {
    expectType<{ id: string }>(result.value);
  }
}


// An outcome the dep cannot have is a type error where the deps are used.
expectError(
  exploreWorkflow(() => ({ charge: { declined: err({ type: "DECLINE" }) } }), (config) =>
    wf.run(() => Promise.resolve(1), config)
  )
);

// run() takes the explored clock and events written inline, with deps or without.
const shipped = () => ({ ship: { shipped: ok("s") } });

void exploreWorkflow(shipped, ({ deps, clock, onEvent }) => run(deps, (steps) => steps.ship(), { clock, onEvent }));

void exploreWorkflow(shipped, ({ deps, clock, onEvent }) => run(({ step }) => step("ship", () => deps.ship()), { clock, onEvent }));

void exploreWorkflow(shipped, ({ deps, clock }) => run(deps, (steps) => steps.ship(), { clock, catchUnexpected: () => ({ type: "UNEXPECTED" }) }));

// shared() and crashable() keep the types they are given.
void exploreWorkflow(shipped, async ({ deps, clock, shared, crashable }) => {
  const stock = shared({ left: 1, take: (n: number) => Promise.resolve(n > 0) });
  expectType<Promise<boolean>>(stock.take(1));
  expectType<"s">((await crashable(() => run(deps, (steps) => steps.ship(), { clock }))).ok ? "s" : "s");
});

// A method that answers at once cannot wait its turn.
expectError(exploreWorkflow(shipped, ({ shared }) => Promise.resolve(shared({ left: () => 1 }))));
