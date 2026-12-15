/**
 * Every step a workflow runs reports itself: step.all operations, step.forEach
 * run bodies and saga compensations each emit their own events, so a trace
 * shows the whole path the run took.
 */
import { describe, expect, it } from "vitest";
import { createWorkflow, err, ok } from './index';
import type { AsyncResult, WorkflowEvent } from './index';

type Event = WorkflowEvent<unknown, unknown>;

const record = () => {
  const events: Array<Event> = [];

  return { events, onEvent: (e: Event) => events.push(e) };
};

const stepEvents = (events: Array<Event>) =>
  events.flatMap((e) =>
    e.type === "step_success" || e.type === "step_error"
      ? [`${e.type === "step_success" ? "ok" : "err"} ${e.name}${e.stepKey !== undefined && e.stepKey !== e.name ? ` (${e.stepKey})` : ""}`]
      : []
  );

const fails = async (): AsyncResult<string, { type: "DOWN" }> => err({ type: "DOWN" });
const works = async (value: string): AsyncResult<string, { type: "DOWN" }> => ok(value);

describe("step.all operations", () => {
  it("run as steps named after the group and key", async () => {
    const { events, onEvent } = record();
    const wf = createWorkflow("all", { works });

    const result = await wf.run(
      async ({ step, deps }) =>
        step.all("load", { a: () => deps.works("a"), b: () => deps.works("b") }),
      { onEvent }
    );

    expect(result).toMatchObject({ ok: true, value: { a: "a", b: "b" } });
    expect(stepEvents(events)).toEqual(["ok load.a", "ok load.b", "ok load"]);
  });

  it("fail the run with UnexpectedError when an operation throws, as any step does", async () => {
    const { events, onEvent } = record();
    const wf = createWorkflow("all", { works });

    const result = await wf.run(
      async ({ step }) => step.all("load", { a: () => Promise.reject(new Error("boom")) }),
      { onEvent }
    );

    expect(result).toMatchObject({ ok: false, error: { type: "UnexpectedError" } });
    expect(stepEvents(events)).toEqual(["err load.a"]);
  });

  it("report the failing operation and fail the group with its error", async () => {
    const { events, onEvent } = record();
    const errors: Array<unknown> = [];
    const wf = createWorkflow("all", { works, fails }, { onError: (e) => errors.push(e) });

    const result = await wf.run(
      async ({ step, deps }) => step.all("load", { a: () => deps.works("a"), b: () => deps.fails() }),
      { onEvent }
    );

    expect(result).toMatchObject({ ok: false, error: { type: "DOWN" } });
    expect(stepEvents(events)).toContain("err load.b");
    expect(errors).toEqual([{ type: "DOWN" }]);
  });
});

describe("step.forEach run bodies", () => {
  it("preserves plain objects that have an ok property", async () => {
    const wf = createWorkflow("loop", {});
    const value = { ok: true, id: "shipment-1" };

    const result = await wf.run(async ({ step }) =>
      step.forEach("ship", [value], { run: (item) => item })
    );

    expect(result).toEqual(ok([value]));
  });

  it("run each item as a step under the loop id and unwrap the Result", async () => {
    const { events, onEvent } = record();
    const wf = createWorkflow("loop", { works });

    const result = await wf.run(
      async ({ step, deps }) => step.forEach("ship", ["x", "y"], { run: (item) => deps.works(item) }),
      { onEvent }
    );

    expect(result).toMatchObject({ ok: true, value: ["x", "y"] });
    expect(stepEvents(events)).toEqual(["ok ship (ship@0)", "ok ship (ship@1)"]);
  });

  it("fail the loop when an item returns an err", async () => {
    const { events, onEvent } = record();
    const wf = createWorkflow("loop", { works, fails });
    let after = false;

    const result = await wf.run(
      async ({ step, deps }) => {
        await step.forEach("ship", ["x", "y"], { run: (item) => (item === "y" ? deps.fails() : deps.works(item)) });
        after = true;
      },
      { onEvent }
    );

    expect(result).toMatchObject({ ok: false, error: { type: "DOWN" } });
    expect(after).toBe(false);
    expect(stepEvents(events)).toEqual(["ok ship (ship@0)", "err ship (ship@1)"]);
  });

  it("keep plain values from bodies that call steps themselves", async () => {
    const wf = createWorkflow("loop", { works });

    const result = await wf.run(async ({ step, deps }) =>
      step.forEach("ship", ["x"], { run: async (item) => (await step("pack", () => deps.works(item))).toUpperCase() })
    );

    expect(result).toMatchObject({ ok: true, value: ["X"] });
  });
});

describe("saga compensations", () => {
  it("report each one, newest first, with its outcome", async () => {
    const { events, onEvent } = record();
    const wf = createWorkflow("saga", { works, fails });
    await wf.run(
      async ({ step, deps }) => {
        await step("reserve", () => deps.works("r"), { compensate: () => undefined });
        await step("charge", () => deps.works("c"), { compensate: () => err({ type: "REFUND_FAILED" }) });
        await step("confirm", () => deps.fails());
      },
      { onEvent }
    );
    expect(events.flatMap((e) => (e.type === "step_compensate" ? [[e.name, e.ok]] : []))).toEqual([
      ["charge", false],
      ["reserve", true],
    ]);
  });
});
