import { describe, expect, it } from "vitest";
import { analyzeWorkflowSource } from "../static-analyzer";
import { countsFromTraces } from "./autovisualizer";
import { renderMachineJSON } from "./machine-json";
import type { WorkflowTrace } from "../trace";

describe("countsFromTraces", () => {
  it("counts a rollback that follows a failed one on its after-failure copy", () => {
    const [saga] = analyzeWorkflowSource(`
      import { ok } from "awaitly";
      import { createSagaWorkflow } from "awaitly/durable";
      const reserve = async () => ok(1), release = async () => ok(1), charge = async () => ok(1), refund = async () => ok(1), confirm = async () => ok(1);
      const wf = createSagaWorkflow("saga", { reserve, release, charge, refund, confirm });
      export const go = () => wf.run(async ({ step, deps }) => {
        await step("reserve", () => deps.reserve(), { compensate: () => deps.release() });
        await step("charge", () => deps.charge(), { compensate: () => deps.refund() });
        await step("confirm", () => deps.confirm());
      });
    `);

    const { counts } = countsFromTraces(renderMachineJSON(saga), [
      { steps: [], compensations: [{ stepId: "charge", status: "error" }, { stepId: "reserve", status: "success" }] },
    ]);

    expect(counts.refund).toEqual({ "xstate.done.actor": 0, "xstate.error.actor": 1 });
    expect(counts.release).toEqual({ "xstate.done.actor": 0, "xstate.error.actor": 0 });
    expect(counts.release_after_failure).toEqual({ "xstate.done.actor": 1, "xstate.error.actor": 0 });
  });

  it("finds the after-failure copy when a step already has its id", () => {
    const [saga] = analyzeWorkflowSource(`
      import { ok } from "awaitly";
      import { createSagaWorkflow } from "awaitly/durable";
      const reserve = async () => ok(1), release = async () => ok(1), charge = async () => ok(1), refund = async () => ok(1);
      const wf = createSagaWorkflow("saga", { reserve, release, charge, refund });
      export const go = () => wf.run(async ({ step, deps }) => {
        await step("release_after_failure", () => deps.reserve());
        await step("reserve", () => deps.reserve(), { compensate: () => deps.release() });
        await step("charge", () => deps.charge(), { compensate: () => deps.refund() });
        await step("confirm", () => deps.charge());
      });
    `);

    const { counts, unmatched } = countsFromTraces(renderMachineJSON(saga), [
      { steps: [], compensations: [{ stepId: "charge", status: "error" }, { stepId: "reserve", status: "success" }] },
    ]);

    expect(unmatched).toEqual([]);
    expect(counts.release_after_failure_2).toEqual({ "xstate.done.actor": 1, "xstate.error.actor": 0 });
  });

  it("gives no count to a state no runtime event reports", () => {
    const [loop] = analyzeWorkflowSource(`
      import { createWorkflow, ok } from "awaitly";
      const ship = async (id: string) => ok(id);
      const wf = createWorkflow("loop", { ship });
      export const go = (ids: string[], fast: boolean) => wf.run(async ({ step, deps }) => {
        await step.forEach("each", ids, { run: (id) => deps.ship(id) });
        if (fast) await step("last", () => deps.ship("z"));
      });
    `);

    const { counts } = countsFromTraces(renderMachineJSON(loop), []);

    expect(new Set(Object.keys(counts))).toEqual(new Set(["each", "last"]));
  });

  describe("when each branch has its own copy", () => {
    const [saga] = analyzeWorkflowSource(`
      import { ok } from "awaitly";
      import { createSagaWorkflow } from "awaitly/durable";
      const reserve = async () => ok(1), release = async () => ok(1), charge = async () => ok(1), refund = async () => ok(1);
      const wf = createSagaWorkflow("saga", { reserve, release, charge, refund });
      export const go = (vip: boolean) => wf.run(async ({ step, deps }) => {
        if (step.if("is-vip", "vip", () => vip)) {
          await step("reserve", () => deps.reserve(), { compensate: () => deps.release() });
        } else {
          await step("reserve", () => deps.reserve(), { compensate: () => deps.release() });
        }
        await step("charge", () => deps.charge(), { compensate: () => deps.refund() });
        await step("confirm", () => deps.charge());
      });
    `);

    const steps: WorkflowTrace["steps"] = [
      { stepId: "reserve", status: "success" },
      { stepId: "charge", status: "success" },
    ];

    const compensations: WorkflowTrace["compensations"] = [
      { stepId: "charge", status: "error" },
      { stepId: "reserve", status: "success" },
    ];

    const machine = renderMachineJSON(saga);

    it("follows a rollback the workflow's own code caused between steps", () => {
      const { counts, unmatched } = countsFromTraces(machine, [
        { steps, compensations, decisions: [{ decisionId: "is-vip", branch: "else" }] },
      ]);

      expect(unmatched).toEqual([]);
      expect(counts.release_2_after_failure).toEqual({ "xstate.done.actor": 1, "xstate.error.actor": 0 });
      expect(counts.release_after_failure).toEqual({ "xstate.done.actor": 0, "xstate.error.actor": 0 });
    });

    it("reports a copy the trace cannot tell apart instead of guessing", () => {
      const { counts, unmatched } = countsFromTraces(machine, [{ steps, compensations }]);

      expect(unmatched).toEqual(["reserve", "charge", "compensate charge", "compensate reserve"]);
      expect(Object.values(counts).flatMap((c) => Object.values(c)).every((n) => n === 0)).toBe(true);
    });
  });

  it("does not take a run through a step.all that never ran", () => {
    const [saga] = analyzeWorkflowSource(`
      import { ok } from "awaitly";
      import { createSagaWorkflow } from "awaitly/durable";
      const reserve = async () => ok(1), release = async () => ok(1), load = async () => ok(1);
      const wf = createSagaWorkflow("saga", { reserve, release, load });
      export const go = (cached: boolean) => wf.run(async ({ step, deps }) => {
        if (cached) {
          await step.all("details", { a: () => deps.load(), b: () => deps.load() });
        } else {
          for (const _ of [1, 2]) {
            await step("reserve", () => deps.reserve(), { compensate: () => deps.release() });
          }
        }
        await step("confirm", () => deps.load());
      });
    `);

    const { counts, unmatched } = countsFromTraces(renderMachineJSON(saga), [{ steps: [{ stepId: "confirm", status: "success" }] }]);

    expect(unmatched).toEqual([]);
    expect(counts.confirm).toEqual({ "xstate.done.actor": 0, "xstate.error.actor": 0 });
    expect(counts.confirm_2).toEqual({ "xstate.done.actor": 1, "xstate.error.actor": 0 });
  });
});
