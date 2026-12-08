import { describe, it, expect } from "vitest";
import { Linter } from "eslint";
import plugin from "../src/index.js";

const linter = new Linter({ configType: "flat" });

const config = [
  {
    languageOptions: { parserOptions: { ecmaVersion: 2022, sourceType: "module" } },
    plugins: {
      awaitly: plugin,
    },
    rules: {
      "awaitly/workflow-no-dynamic-import": "error",
    },
  },
];

describe("no-dynamic-import", () => {
  describe("valid cases", () => {
    it("allows static import", () => {
      const code = `import foo from 'foo';`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it("allows static named import", () => {
      const code = `import { bar } from 'bar';`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    // Outside a workflow there is no workflow graph to trace: loading a module late is the module's own business
    it("allows require() outside a workflow", () => {
      const code = `const payeeLogic = () => require('./payee.logic');`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it("allows import() outside a workflow", () => {
      const code = `export async function load() { const m = await import('pkg'); return m; }`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });

    it("allows import() in a deps function used by a workflow", () => {
      const code = `
        const deps = { load: async () => ok(await import('pkg')) };
        const w = createWorkflow('w', deps);
        w.run(async ({ step, deps }) => step('load', () => deps.load()));
      `;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(0);
    });
  });

  describe("dynamic import()", () => {
    it.each([
      ["import { run as execute } from 'awaitly';", "execute", "execute"],
      ["import * as aw from 'awaitly';", "aw", "aw.run"],
    ])("respects shadowing of the imported runner in %s", (declaration, parameter, call) => {
      const code = `${declaration}
        function helper(${parameter}) {
          return ${call}({}, async () => import('pkg'));
        }
      `;
      expect(linter.verify(code, config)).toHaveLength(0);
    });

    it("does not mistake another Awaitly export aliased to run for a workflow runner", () => {
      const code = `
        import { ok as run } from 'awaitly';
        const result = run(async () => import('pkg'));
      `;
      expect(linter.verify(code, config)).toHaveLength(0);
    });

    it.each([
      ["import { run as execute } from 'awaitly';", "execute"],
      ["import * as aw from 'awaitly';", "aw.run"],
    ])("recognizes the run import in %s", (declaration, call) => {
      const code = `${declaration} ${call}({}, async () => import('pkg'));`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].messageId).toBe("dynamicImport");
    });

    it("does not take a parameter named like the awaitly namespace for it", () => {
      const code = `
        import * as aw from 'awaitly';
        function start(aw) { return aw.run({}, async () => import('pkg')); }
      `;
      expect(linter.verify(code, config)).toHaveLength(0);
    });

    it("recognizes an aliased workflow factory import", () => {
      const code = `
        import { createWorkflow as make } from 'awaitly';
        const workflow = make('load', {});
        workflow.run(async () => import('pkg'));
      `;
      expect(linter.verify(code, config)).toHaveLength(1);
    });

    it("does not treat a factory imported from another package as Awaitly", () => {
      const code = `
        import { createWorkflow } from 'another-library';
        const workflow = createWorkflow('load', {});
        workflow.run(async () => import('pkg'));
      `;
      expect(linter.verify(code, config)).toHaveLength(0);
    });

    it("reports dynamic import() when the context is passed whole to a helper", () => {
      const code = `
        import { createSagaWorkflow } from 'awaitly/durable';
        const saga = createSagaWorkflow('load', {});
        saga.run(async (ctx) => { await helper(ctx); return import('pkg'); });
      `;
      expect(linter.verify(code, config)).toHaveLength(1);
    });

    it("reports dynamic import() in a chained workflow run", () => {
      const code = `import * as aw from 'awaitly'; aw.createWorkflow('load', {}).run(async () => import('pkg'));`;
      expect(linter.verify(code, config)).toHaveLength(1);
    });

    it("leaves alone a run() of something that is not a workflow", () => {
      const code = `storage.run(store, async () => import('pkg'));`;
      expect(linter.verify(code, config)).toHaveLength(0);
    });

    it("reports dynamic import() in a workflow callback without parameters", () => {
      const code = `
        import { createWorkflow } from 'awaitly';
        const workflow = createWorkflow('load', {});
        workflow.run(async () => await import('pkg'));
      `;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].messageId).toBe("dynamicImport");
    });

    it("reports dynamic import() when the workflow keeps its context intact", () => {
      const code = `
        import { createWorkflow } from 'awaitly';
        const workflow = createWorkflow('load', {});
        workflow.run(async (ctx) => ctx.step('load', async () => await import('pkg')));
      `;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].messageId).toBe("dynamicImport");
    });

    it("reports dynamic import() when the workflow callback only destructures deps", () => {
      const code = `
        import { createWorkflow } from 'awaitly';
        const workflow = createWorkflow('load', {});
        workflow.run(async ({ deps }) => { const m = await import('pkg'); return m; });
      `;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].messageId).toBe("dynamicImport");
    });

    it("reports dynamic import() in a workflow callback", () => {
      const code = `run(async ({ step }) => { const m = await import('pkg'); return m; });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].ruleId).toBe("awaitly/workflow-no-dynamic-import");
      expect(messages[0].messageId).toBe("dynamicImport");
    });

    it("reports dynamic import() in a step of a workflow", () => {
      const code = `run(async ({ step }) => step('load', async () => ok(await import('pkg'))));`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
    });

    it("reports dynamic import() in a deps-first run()", () => {
      const code = `run({ getUser }, async (s) => { const m = await import('pkg'); return s.getUser(m.id); });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
    });
  });

  describe("require()", () => {
    it("reports require() in a workflow callback", () => {
      const code = `workflow.run(async ({ step, deps }) => { const m = require('pkg'); return m; });`;
      const messages = linter.verify(code, config);
      expect(messages).toHaveLength(1);
      expect(messages[0].ruleId).toBe("awaitly/workflow-no-dynamic-import");
      expect(messages[0].messageId).toBe("require");
    });
  });
});
