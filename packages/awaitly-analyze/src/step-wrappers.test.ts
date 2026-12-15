import { expect, it } from "vitest";
import { createWorkflow, ok } from "../../awaitly/src/index";
import { analyzeWorkflowSource } from "./static-analyzer";
import { renderMachineJSON } from "./output/machine-json";
import type { MachineJSONState } from "./output/machine-json";

/** The step id of every invoke state in the machine. */
function stepIds(states: Record<string, MachineJSONState>): Array<string> {
  return Object.values(states).flatMap((state) => [
    ...(state.invoke ? [state.meta?.stepId ?? state.id] : []),
    ...stepIds(state.states ?? {}),
  ]);
}

it("models the run-form wrapper when a forEach body calls a step", async () => {
  const source = `
    const workflow = createWorkflow("shipping", {});
    workflow.run(async ({ step }) => step.forEach("ship", [1], {
      run: async () => await step("pack", async () => ok(1))
    }));
  `;

  const [ir] = analyzeWorkflowSource(source);
  const machine = renderMachineJSON(ir);
  const names: Array<string> = [];
  await createWorkflow("shipping", {}).run(async ({ step }) =>
    step.forEach("ship", [1], {
      run: async () => await step("pack", async () => ok(1)),
    }), { onEvent: (event) => {
      if (event.type === "step_success" && event.name !== undefined) {names.push(event.name);}
    } });

  expect(names).toEqual(["pack", "ship"]);
  expect(stepIds(machine.states)).toEqual(expect.arrayContaining(names));
});

it("fails a named parallel operation that rejects with UnexpectedError, as any step does", async () => {
  const failure = new Error("offline");

  const result = await createWorkflow("parallel", {}).run(async ({ step }) =>
    step.all("load", { user: async () => { throw failure; } })
  );

  expect(result).toMatchObject({ ok: false, error: { type: "UnexpectedError", cause: failure } });
});

it("models a parallel operation wrapper around a body containing steps", async () => {
  const source = `
    const workflow = createWorkflow("parallel", {});
    workflow.run(async ({ step }) => step.all("load", {
      user: async () => {
        const value = await step("fetch-user", async () => ok(1));
        return ok(value);
      }
    }));
  `;

  const [ir] = analyzeWorkflowSource(source);
  const names: Array<string> = [];
  await createWorkflow("parallel", {}).run(async ({ step }) =>
    step.all("load", {
      user: async () => {
        const value = await step("fetch-user", async () => ok(1));

        return ok(value);
      },
    }), { onEvent: (event) => {
      if (event.type === "step_success" && event.name !== undefined) {
        names.push(event.name);
      }
    } });

  expect(names).toEqual(["fetch-user", "load.user", "load"]);
  expect(stepIds(renderMachineJSON(ir).states)).toEqual(expect.arrayContaining(["fetch-user", "load.user"]));
});

it("models nested steps in a parallel operation descriptor", async () => {
  const source = `
    const workflow = createWorkflow("parallel", {});
    workflow.run(async ({ step }) => step.all("load", {
      user: {
        errors: ["DOWN"],
        fn: async () => {
          const value = await step("fetch-user", async () => ok(1));
          return ok(value);
        }
      }
    }));
  `;

  const [ir] = analyzeWorkflowSource(source);
  const names: Array<string> = [];
  await createWorkflow("parallel", {}).run(async ({ step }) =>
    step.all("load", {
      user: {
        errors: ["DOWN"],
        fn: async () => {
          const value = await step("fetch-user", async () => ok(1));

          return ok(value);
        },
      },
    }), { onEvent: (event) => {
      if (event.type === "step_success" && event.name !== undefined) {
        names.push(event.name);
      }
    } });

  expect(names).toEqual(["fetch-user", "load.user", "load"]);
  expect(stepIds(renderMachineJSON(ir).states)).toEqual(expect.arrayContaining(["fetch-user", "load.user"]));
});
