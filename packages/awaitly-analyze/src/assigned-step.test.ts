/**
 * A step whose value is assigned to a variable declared earlier, `payee = await step(...)`, is a step like any
 * other: it is in the graph, and so is its compensation.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { analyzeWorkflowSource, resetIdCounter } from "./static-analyzer";
import { renderStaticMermaid } from "./output/mermaid";

const source = `
  import { createSagaWorkflow } from 'awaitly/durable';

  const saga = createSagaWorkflow('splitPayee', { findPayee, savePayee, saveContract });

  export const run = () => saga.run(async ({ step, deps }) => {
    let payee = await step('findPayee', () => deps.findPayee());
    if (!payee) {
      payee = await step('savePayee', () => deps.savePayee(), { compensate: (made) => remove(made) });
    }
    await step('saveContract', () => deps.saveContract(payee));
    return payee;
  });
`;

describe("a step assigned to an existing variable", () => {
  beforeEach(() => resetIdCounter());

  it("is in the diagram, with its compensation", () => {
    const [workflow] = analyzeWorkflowSource(source);
    const diagram = renderStaticMermaid(workflow);

    expect(diagram).toContain('"savePayee (compensable)"');
  });

  it("is in the diagram when assigned with ??=", () => {
    const [workflow] = analyzeWorkflowSource(source.replace("if (!payee) {\n      payee = await", "{\n      payee ??= await"));

    expect(renderStaticMermaid(workflow)).toContain('"savePayee (compensable)"');
  });
});

/**
 * Only the steps that ran are undone. Of two branches of an if, one ran: a failure after it undoes that branch's
 * steps, never the other's.
 */
describe("compensations on exclusive branches", () => {
  beforeEach(() => resetIdCounter());

  const branched = `
    import { createSagaWorkflow } from 'awaitly/durable';

    const saga = createSagaWorkflow('splitPayee', { savePayee, saveUser, createUser, saveContract });

    export const run = (user) => saga.run(async ({ step, deps }) => {
      const payee = await step('savePayee', () => deps.savePayee(), { compensate: (made) => removePayee(made) });
      if (user) {
        await step('addPayeeToUser', () => deps.saveUser(user), { compensate: () => restoreUser(user) });
      } else {
        await step('createUser', () => deps.createUser(payee), { compensate: (made) => removeUser(made) });
      }
      await step('saveContract', () => deps.saveContract(payee), { compensate: (made) => removeContract(made) });
      return step('savePayeeAgain', () => deps.savePayee(payee));
    });
  `;

  /** The mermaid id of the node with this label. */
  const idOf = (diagram: string, label: string) => {
    const match = diagram.match(new RegExp(`^\\s*(\\w+)\\["${label.replace(/[()]/g, "\\$&")}"\\]`, "m"));
    if (!match) throw new Error(`no node labelled ${label}`);
    return match[1];
  };
  const edges = (diagram: string) => diagram.split("\n").map((line) => line.trim()).filter((line) => line.includes("-.->"));

  it("does not undo an exiting conditional branch for a later step in the case", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('branchBreak', { create, save, finish });
      export const run = (kind, skip) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create':
            if (skip) {
              await step('create', () => deps.create(), { compensate: (made) => remove(made) });
              break;
            }
            await step('save', () => deps.save(), { compensate: () => restore() });
            break;
        }
        await step('finish', () => deps.finish());
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).not.toContain(`${idOf(diagram, "save (compensable)")} -.->|error · rollback| ${idOf(diagram, "undo create: remove")}`);
    expect(edges(diagram)).not.toContain(`${idOf(diagram, "undo save: restore")} -.->|then| ${idOf(diagram, "undo create: remove")}`);
  });

  it("keeps switch branches connected when optional exit metadata is absent", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('legacySwitch', { create, save, finish });
      export const run = (kind) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create': await step('create', () => deps.create()); break;
          default: await step('save', () => deps.save()); break;
        }
        await step('finish', () => deps.finish());
      });
    `);
    // Switch graphs produced before exit metadata was added remain valid public IR.
    workflow.root = JSON.parse(JSON.stringify(workflow.root, (key, value) => key === "exits" ? undefined : value));
    const diagram = renderStaticMermaid(workflow);
    expect(diagram).toContain(`${idOf(diagram, "create")} --> ${idOf(diagram, "finish")}`);
    expect(diagram).toContain(`${idOf(diagram, "save")} --> ${idOf(diagram, "finish")}`);
  });

  it.each([
    "do { return; } while (false);",
    "try { break; } catch (error) {}",
  ])("does not fall through an unconditional exit: %s", (exit) => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('unconditionalExit', { create, save });
      export const run = (kind) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create':
            await step('create', () => deps.create(), { compensate: (made) => remove(made) });
            ${exit}
          case 'save': await step('save', () => deps.save()); break;
        }
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).not.toContain(`${idOf(diagram, "save")} -.->|error · rollback| ${idOf(diagram, "undo create: remove")}`);
  });

  it("can roll back a case prefix when a conditional break skips its remaining steps", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('breakWithinCase', { create, save, finish });
      export const run = (kind, skip) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create':
            await step('create', () => deps.create(), { compensate: (made) => remove(made) });
            if (skip) break;
            await step('save', () => deps.save(), { compensate: () => restore() });
            break;
        }
        await step('finish', () => deps.finish());
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).toContain(`${idOf(diagram, "finish")} -.->|error · rollback| ${idOf(diagram, "undo create: remove")}`);
  });

  it("can roll back the first case when a conditional break skips the next", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('maybeBreak', { create, save, finish });
      export const run = (kind, skip) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create':
            await step('create', () => deps.create(), { compensate: (made) => remove(made) });
            if (skip) break;
          case 'save': await step('save', () => deps.save(), { compensate: () => restore() }); break;
        }
        await step('finish', () => deps.finish());
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).toContain(`${idOf(diagram, "finish")} -.->|error · rollback| ${idOf(diagram, "undo create: remove")}`);
  });

  const fallthroughFrom = (caseBody: string) => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('caseExit', { create, save });
      export const run = (kind, other) => saga.run(async ({ step, deps }) => {
        outer: switch (kind) {
          case 'create':
            await step('create', () => deps.create(), { compensate: (made) => remove(made) });
            ${caseBody}
          case 'save': await step('save', () => deps.save()); break;
        }
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    return edges(diagram).includes(`${idOf(diagram, "save")} -.->|error · rollback| ${idOf(diagram, "undo create: remove")}`);
  };

  const sagaDiagram = (body: string) => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('paths', { create, save, finish });
      export const run = (kind, a, b) => saga.run(async ({ step, deps }) => {
        ${body}
      });
    `);
    return renderStaticMermaid(workflow);
  };
  const rollsBack = (diagram: string, from: string, undo: string) =>
    edges(diagram).includes(`${idOf(diagram, from)} -.->|error · rollback| ${idOf(diagram, undo)}`);

  it("keeps the steps of an else-if chain of breaking branches apart from what follows", () => {
    const diagram = sagaDiagram(`
      switch (kind) {
        case 'x':
          if (a) { await step('create', () => deps.create(), { compensate: (made) => remove(made) }); break; }
          else if (b) { await step('save', () => deps.save(), { compensate: () => restore() }); break; }
          await step('finish', () => deps.finish());
          break;
      }
    `);
    expect(rollsBack(diagram, "finish", "undo create: remove")).toBe(false);
    expect(rollsBack(diagram, "finish", "undo save: restore")).toBe(false);
  });

  it("does not carry a breaking branch's step into the case it would otherwise fall into", () => {
    const diagram = sagaDiagram(`
      switch (kind) {
        case 'x':
          if (a) { await step('create', () => deps.create(), { compensate: (made) => remove(made) }); break; }
        case 'y':
          await step('save', () => deps.save());
          break;
      }
    `);
    expect(rollsBack(diagram, "save", "undo create: remove")).toBe(false);
  });

  it("does not undo a step of a branch that returned for a failure after the if", () => {
    const diagram = sagaDiagram(`
      if (a) { await step('create', () => deps.create(), { compensate: (made) => remove(made) }); return; }
      await step('save', () => deps.save());
    `);
    expect(rollsBack(diagram, "save", "undo create: remove")).toBe(false);
    expect(edges(diagram)).toContain(`${idOf(diagram, "save")} -.->|error| saga_original_failure`);
  });

  it("still undoes the step of a breaking branch for a failure after the switch", () => {
    const diagram = sagaDiagram(`
      switch (kind) {
        case 'x':
          if (a) { await step('create', () => deps.create(), { compensate: (made) => remove(made) }); break; }
          await step('save', () => deps.save());
          break;
      }
      await step('finish', () => deps.finish());
    `);
    expect(rollsBack(diagram, "finish", "undo create: remove")).toBe(true);
    expect(rollsBack(diagram, "save", "undo create: remove")).toBe(false);
  });

  it("draws the skip path of an if whose only steps are in its else", () => {
    const diagram = sagaDiagram(`
      if (a) { log(); } else { await step('create', () => deps.create()); }
      await step('finish', () => deps.finish());
    `);
    const decision = diagram.match(/^\s*(decision_\d+)\{/m)![1];
    expect(diagram).toContain(`${decision} --> ${idOf(diagram, "finish")}`);
  });

  it("renders a switch from a graph recorded before case exits", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('legacy', { create, save, finish });
      export const run = (kind) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create': await step('create', () => deps.create(), { compensate: (made) => remove(made) }); break;
          default: await step('save', () => deps.save()); break;
        }
        await step('finish', () => deps.finish());
      });
    `);
    const strip = (node: unknown): unknown =>
      Array.isArray(node) ? node.map(strip)
        : node && typeof node === "object" ? Object.fromEntries(Object.entries(node).filter(([key]) => key !== "exits").map(([key, value]) => [key, strip(value)]))
        : node;
    const legacy = strip(workflow) as typeof workflow;
    expect(renderStaticMermaid(legacy)).toBe(renderStaticMermaid(workflow));
  });

  it("does not fall through when a labelled break leaves the switch", () => {
    expect(fallthroughFrom("{ break outer; }")).toBe(false);
  });

  it("falls through when the break only leaves a switch nested in the case", () => {
    expect(fallthroughFrom("switch (other) { case 1: break; default: break; }")).toBe(true);
  });

  it("does not fall through when every case of a nested switch returns", () => {
    expect(fallthroughFrom("switch (other) { case 1: return; default: throw new Error(); }")).toBe(false);
  });

  it("falls through when the break only leaves a loop in the case", () => {
    expect(fallthroughFrom("for (const item of other) { break; }")).toBe(true);
  });

  it("does not fall through when a try-finally preserves a break", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('finallyBreak', { create, save });
      export const run = (kind) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create':
            await step('create', () => deps.create(), { compensate: (made) => remove(made) });
            try { break; } finally { log(); }
          case 'save': await step('save', () => deps.save()); break;
        }
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).not.toContain(`${idOf(diagram, "save")} -.->|error · rollback| ${idOf(diagram, "undo create: remove")}`);
  });

  it("does not fall through when both arms of an if break", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('conditionalBreak', { create, save });
      export const run = (kind, flag) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create':
            await step('create', () => deps.create(), { compensate: (made) => remove(made) });
            if (flag) break; else break;
          case 'save': await step('save', () => deps.save()); break;
        }
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).not.toContain(`${idOf(diagram, "save")} -.->|error · rollback| ${idOf(diagram, "undo create: remove")}`);
  });

  it("stops fallthrough at a case containing only break", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('breakFallthrough', { create, save, finish });
      export const run = (kind) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create': await step('create', () => deps.create());
          case 'skip': break;
          case 'save': await step('save', () => deps.save()); break;
        }
        await step('finish', () => deps.finish());
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    const create = idOf(diagram, "create");
    const save = idOf(diagram, "save");
    const finish = idOf(diagram, "finish");
    expect(diagram).not.toContain(`${create} -->|falls through| ${save}`);
    expect(diagram).toContain(`${create} --> ${finish}`);
  });

  it("rolls back the preceding case when a switch falls through", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('fallthrough', { create, save });
      export const run = (kind) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'create': await step('create', () => deps.create(), { compensate: (made) => remove(made) });
          case 'save': await step('save', () => deps.save()); break;
        }
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).toContain(`${idOf(diagram, "save")} -.->|error · rollback| ${idOf(diagram, "undo create: remove")}`);
  });

  it("renders sequential switches with conditional breaks quickly", () => {
    const switches = Array.from({ length: 10 }, (_, at) => `
      switch (kinds[${at}]) {
        case 'a':
          if (flags[${at}]) { await step('a${at}', () => deps.save(), { compensate: () => undoA${at}() }); break; }
          await step('b${at}', () => deps.save(), { compensate: () => undoB${at}() });
          break;
        case 'c':
          await step('c${at}', () => deps.save(), { compensate: () => undoC${at}() });
          if (flags[${at}]) break;
        default:
          await step('d${at}', () => deps.save());
      }`).join("\n");
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('switches', { save });
      export const run = (kinds, flags) => saga.run(async ({ step, deps }) => {
        ${switches}
        await step('last', () => deps.save());
      });
    `);
    const started = performance.now();
    renderStaticMermaid(workflow);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("renders many optional compensated branches after an if/else quickly", () => {
    const optional = Array.from({ length: 24 }, (_, at) =>
      `if (flags[${at}]) await step('opt${at}', () => deps.save(), { compensate: () => undo${at}() });`).join("\n");
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('wide', { save });
      export const run = (flags) => saga.run(async ({ step, deps }) => {
        if (flags.a) { await step('a', () => deps.save(), { compensate: () => undoA() }); }
        else { await step('b', () => deps.save(), { compensate: () => undoB() }); }
        ${optional}
        await step('last', () => deps.save());
      });
    `);
    const started = performance.now();
    renderStaticMermaid(workflow);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("allows no rollback when a switch case immediately breaks", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('emptyCase', { create, save });
      export const run = (kind) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'skip': break;
          default: await step('create', () => deps.create(), { compensate: (made) => remove(made) }); break;
        }
        await step('save', () => deps.save());
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).toContain(`${idOf(diagram, "save")} -.->|error| saga_original_failure`);
  });

  it("allows no rollback when a switch case has no compensable steps", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('switchOptional', { read, create, save });
      export const run = (kind) => saga.run(async ({ step, deps }) => {
        switch (kind) {
          case 'skip': await step('read', () => deps.read()); break;
          default: await step('create', () => deps.create(), { compensate: (made) => remove(made) }); break;
        }
        await step('save', () => deps.save());
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).toContain(`${idOf(diagram, "save")} -.->|error| saga_original_failure`);
  });

  it.each(["??=", "||=", "&&="])("allows no rollback when %s skips its step", (operator) => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('assignmentOptional', { create, save });
      export const run = (existing) => saga.run(async ({ step, deps }) => {
        let value = existing;
        value ${operator} await step('create', () => deps.create(), { compensate: (made) => remove(made) });
        await step('save', () => deps.save(value));
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    expect(edges(diagram)).toContain(`${idOf(diagram, "save")} -.->|error| saga_original_failure`);
  });

  it("can roll back the mandatory step directly when a later optional step was skipped", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('optionalAfterMandatory', { savePayee, saveUser, saveContract });
      export const run = (user) => saga.run(async ({ step, deps }) => {
        await step('savePayee', () => deps.savePayee(), { compensate: (made) => removePayee(made) });
        if (user) {
          await step('saveUser', () => deps.saveUser(user), { compensate: () => restoreUser(user) });
        }
        await step('saveContract', () => deps.saveContract());
      });
    `);
    const diagram = renderStaticMermaid(workflow);
    const saveContract = idOf(diagram, "saveContract");
    const undoPayee = idOf(diagram, "undo savePayee: removePayee");

    expect(edges(diagram)).toContain(`${saveContract} -.->|error · rollback| ${undoPayee}`);
  });

  it("a failure on one branch does not undo the other branch's step", () => {
    const [workflow] = analyzeWorkflowSource(branched);
    const diagram = renderStaticMermaid(workflow);
    const createUser = idOf(diagram, "createUser (compensable)");
    const undoAddPayee = idOf(diagram, "undo addPayeeToUser: restoreUser");
    const undoPayee = idOf(diagram, "undo savePayee: removePayee");

    expect(edges(diagram)).not.toContain(`${createUser} -.->|error · rollback| ${undoAddPayee}`);
    expect(edges(diagram)).toContain(`${createUser} -.->|error · rollback| ${undoPayee}`);
  });

  it("the undo of one branch does not chain into the undo of the other", () => {
    const [workflow] = analyzeWorkflowSource(branched);
    const diagram = renderStaticMermaid(workflow);
    const undoCreateUser = idOf(diagram, "undo createUser: removeUser");
    const undoAddPayee = idOf(diagram, "undo addPayeeToUser: restoreUser");
    const undoContract = idOf(diagram, "undo saveContract: removeContract");
    const undoPayee = idOf(diagram, "undo savePayee: removePayee");

    expect(edges(diagram)).not.toContain(`${undoCreateUser} -.->|then| ${undoAddPayee}`);
    // A failure after both branches undoes whichever ran: either may follow the contract's undo
    expect(edges(diagram)).toEqual(expect.arrayContaining([
      `${undoContract} -.->|then| ${undoCreateUser}`,
      `${undoContract} -.->|then| ${undoAddPayee}`,
      `${undoCreateUser} -.->|then| ${undoPayee}`,
      `${undoAddPayee} -.->|then| ${undoPayee}`,
    ]));
  });

  it("a failure after an if with no else may have nothing to undo", () => {
    const optional = `
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('optional', { savePayee, saveContract });
      export const run = (isNew) => saga.run(async ({ step, deps }) => {
        if (isNew) {
          await step('savePayee', () => deps.savePayee(), { compensate: (made) => removePayee(made) });
        }
        await step('saveContract', () => deps.saveContract());
      });
    `;
    const [workflow] = analyzeWorkflowSource(optional);
    const diagram = renderStaticMermaid(workflow);
    const saveContract = idOf(diagram, "saveContract");
    const undoPayee = idOf(diagram, "undo savePayee: removePayee");

    expect(edges(diagram)).toEqual(expect.arrayContaining([
      `${saveContract} -.->|error · rollback| ${undoPayee}`,
      `${saveContract} -.->|error| saga_original_failure`,
    ]));
  });

  it("a failure after an if and its else, both with undos, always has one to run", () => {
    const both = `
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('both', { saveUser, createUser, saveContract });
      export const run = (user) => saga.run(async ({ step, deps }) => {
        if (user) {
          await step('addPayeeToUser', () => deps.saveUser(user), { compensate: () => restoreUser(user) });
        } else {
          await step('createUser', () => deps.createUser(), { compensate: (made) => removeUser(made) });
        }
        await step('saveContract', () => deps.saveContract());
      });
    `;
    const [workflow] = analyzeWorkflowSource(both);
    const diagram = renderStaticMermaid(workflow);
    const saveContract = idOf(diagram, "saveContract");

    expect(edges(diagram)).not.toContain(`${saveContract} -.->|error| saga_original_failure`);
  });
});

/** An undo is named for the step it undoes, then the function it calls: undos that share a helper, `removed(Model, id)`, are told apart. */
describe("undo labels", () => {
  beforeEach(() => resetIdCounter());

  it("names each undo for its step, and the function it calls", () => {
    const [workflow] = analyzeWorkflowSource(`
      import { createSagaWorkflow } from 'awaitly/durable';
      const saga = createSagaWorkflow('shared', { savePayee, saveContract });
      export const run = () => saga.run(async ({ step, deps }) => {
        const payee = await step('savePayee', () => deps.savePayee(), { compensate: (made) => removed(Payee, made._id) });
        await step('saveContract', () => deps.saveContract(payee), { compensate: (made) => removed(Contract, made._id) });
      });
    `);
    const diagram = renderStaticMermaid(workflow);

    expect(diagram).toContain('["undo savePayee: removed"]');
    expect(diagram).toContain('["undo saveContract: removed"]');
  });
});
