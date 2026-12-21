/**
 * Tests for strict mode diagnostics
 */
import { describe, it, expect, beforeEach } from "vitest";
import { analyzeWorkflowSource, resetIdCounter } from "../../static-analyzer";
import {
  validateStrict,
  formatDiagnostics,
  getSummary,
} from "../../strict-diagnostics";

/** A workflow's graph without ids and positions, which differ between equivalent spellings. */
function retryGraph(call: string): string {
  const results = analyzeWorkflowSource(`
    import { createWorkflow } from "awaitly";
    declare const load: () => Promise<number>;
    declare const vip: boolean;
    export const w = createWorkflow("w", { load });
    await w.run(async ({ step, deps }) => {
      await step.branch("route", {
        conditionLabel: "vip",
        condition: () => vip,        then: () => ${call}("load", () => deps["load"](), { attempts: 2 }),
        else: () => step("skip", () => deps.load()),
      });
      await step.forEach("each", [1, 2], { run: () => ${call}("item", () => deps.load(), { attempts: 2 }) });
    });
  `);

  return JSON.stringify(results[0]?.root.children).replaceAll(/"(id|location|depLocation)":(\{[^}]*\}|"[^"]*"),?/g, "");
}

describe("Strict Mode Diagnostics", () => {
  beforeEach(() => {
    resetIdCounter();
  });

  describe("validateStrict", () => {
    it("passes for fully compliant workflow", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step('getUser', () => deps.getUser('1'), {
              errors: ['NOT_FOUND'],
            });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      expect(validation.valid).toBe(true);
      expect(validation.errors).toHaveLength(0);
    });

    it("warns on legacy step signature", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step(() => deps.getUser('1'), { name: 'getUser' });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      const legacyWarning = validation.diagnostics.find(
        (d) => d.rule === "missing-step-id"
      );
      expect(legacyWarning).toBeDefined();
      expect(legacyWarning?.severity).toBe("warning");
    });

    it("warns on missing errors declaration", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step('getUser', () => deps.getUser('1'));
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      const missingErrorsWarning = validation.diagnostics.find(
        (d) => d.rule === "missing-errors"
      );
      expect(missingErrorsWarning).toBeDefined();
      expect(missingErrorsWarning?.fix).toContain("errors:");
    });

    it("does not warn when errors are explicitly empty", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step('getUser', () => deps.getUser('1'), { errors: [] });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      const missingErrorsWarning = validation.diagnostics.find(
        (d) => d.rule === "missing-errors"
      );
      expect(missingErrorsWarning).toBeUndefined();
    });

    it("can treat warnings as errors", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step('getUser', () => deps.getUser('1'));
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0], { warningsAsErrors: true });

      expect(validation.valid).toBe(false);
      expect(validation.errors.length).toBeGreaterThan(0);
    });

    it("can disable specific checks", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step(() => deps.getUser('1'));
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0], {
        requireStepId: false,
        requireErrors: false,
      });

      expect(validation.diagnostics).toHaveLength(0);
    });
  });

  describe("formatDiagnostics", () => {
    it("formats passing result", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step('getUser', () => deps.getUser('1'), { errors: [] });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);
      const formatted = formatDiagnostics(validation);

      expect(formatted).toContain("✓");
      expect(formatted).toContain("passes");
    });

    it("formats failing result with fix suggestions", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step(() => deps.getUser('1'));
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);
      const formatted = formatDiagnostics(validation);

      expect(formatted).toContain("Fix:");
    });
  });

  describe("getSummary", () => {
    it("returns concise summary", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { getUser: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step('getUser', () => deps.getUser('1'), { errors: [] });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);
      const summary = getSummary(validation);

      expect(summary).toContain("✓");
      expect(summary.toLowerCase()).toContain("passed");
    });
  });

  describe("parallel-missing-errors", () => {
    it("warns on parallel branches without errors in shorthand form", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { fetchUser: async () => ok({}), fetchPosts: async () => ok([]) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            const { user, posts } = await step.parallel("Fetch user and posts", {
              user: () => deps.fetchUser("1"),
              posts: () => deps.fetchPosts("1"),
            });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      const parallelWarnings = validation.diagnostics.filter(
        (d) => d.rule === "parallel-missing-errors"
      );
      expect(parallelWarnings.length).toBeGreaterThan(0);
      expect(parallelWarnings[0].fix).toContain("{ fn:");
    });

    it("passes for parallel branches with canonical { fn, errors } form", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { fetchUser: async () => ok({}), fetchPosts: async () => ok([]) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            const { user, posts } = await step.parallel("Fetch user and posts", {
              user: { fn: () => deps.fetchUser("1"), errors: ['NOT_FOUND'] },
              posts: { fn: () => deps.fetchPosts("1"), errors: ['FETCH_ERROR'] },
            });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      const parallelWarnings = validation.diagnostics.filter(
        (d) => d.rule === "parallel-missing-errors"
      );
      expect(parallelWarnings).toHaveLength(0);
    });
  });

  describe("loop-missing-collect", () => {
    it("warns on step.forEach with out but no collect option", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { processItem: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step.forEach('process', items, {
              errors: ['PROCESS_ERROR'],
              out: 'results',
              run: (item) => deps.processItem(item),
            });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      const loopWarning = validation.diagnostics.find(
        (d) => d.rule === "loop-missing-collect"
      );
      expect(loopWarning).toBeDefined();
      expect(loopWarning?.fix).toContain("collect:");
    });

    it("passes for step.forEach with out and collect option", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { processItem: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step.forEach('process', items, {
              errors: ['PROCESS_ERROR'],
              out: 'results',
              collect: 'array',
              run: (item) => deps.processItem(item),
            });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      const loopWarning = validation.diagnostics.find(
        (d) => d.rule === "loop-missing-collect"
      );
      expect(loopWarning).toBeUndefined();
    });

    it("passes for step.forEach without out option", () => {
      const source = `
        import { createWorkflow, ok } from "awaitly";
        const workflow = createWorkflow("workflow", { processItem: async () => ok({}) });
        export async function run() {
          return await workflow.run(async ({ step, deps }) => {
            await step.forEach('process', items, {
              errors: ['PROCESS_ERROR'],
              run: (item) => deps.processItem(item),
            });
          });
        }
      `;

      const results = analyzeWorkflowSource(source);
      const validation = validateStrict(results[0]);

      const loopWarning = validation.diagnostics.find(
        (d) => d.rule === "loop-missing-collect"
      );
      expect(loopWarning).toBeUndefined();
    });
  });

  describe("unnamed-trace", () => {
    const unnamedTrace = (source: string) =>
      analyzeWorkflowSource(source).map(
        (ir) => validateStrict(ir).diagnostics.find((d) => d.rule === "unnamed-trace")?.fix,
      );
    const load = `import { createWorkflow, run, ok } from "awaitly";
      const load = async () => ok("user");`;

    it("suggests naming a deps-first createWorkflow after its variable", () => {
      expect(unnamedTrace(`${load}
        const checkout = createWorkflow({ load });
        await checkout.run(async ({ step, deps }) => step("load", () => deps.load()));
      `)).toEqual(["Name it where it is created: createWorkflow('checkout', deps)"]);
    });

    it("suggests a workflowName for an inline run, from the function around it", () => {
      expect(unnamedTrace(`${load}
        export async function checkout() {
          return run({ load }, async (s) => s.load());
        }
      `)).toEqual([
        "Pass the name: run(deps, fn, { name: 'checkout' }), or pass a named function",
      ]);
    });

    it("stays quiet for runs the runtime can name", () => {
      expect(unnamedTrace(`${load}
        const named = createWorkflow("named", { load });
        await named.run(async ({ step, deps }) => step("load", () => deps.load()));
        export async function a() { return run({ load }, async (s) => s.load(), { workflowName: "a" }); }
        export async function b() { return run({ load }, async function checkout(s) { return s.load(); }); }
        export async function c(options: { workflowName: string }) { return run({ load }, async (s) => s.load(), options); }
      `)).toEqual([undefined, undefined, undefined, undefined]);
    });

    it("stays quiet when a deps-first workflow's run callback has its own name", () => {
      expect(unnamedTrace(`${load}
        const checkout = createWorkflow({ load });
        await checkout.run(async function custom({ step, deps }) { return step("load", () => deps.load()); });
      `)).toEqual([undefined]);
    });

    it("suggests the run(fn) overload for a run without deps", () => {
      expect(unnamedTrace(`${load}
        export async function checkout() {
          return run(async () => load());
        }
      `)).toEqual(["Pass the name: run(fn, { name: 'checkout' }), or pass a named function"]);
    });

    it("warns on an empty workflowName, which traces as a bare run", () => {
      expect(unnamedTrace(`${load}
        export async function checkout() {
          return run({ load }, async function named(s) { return s.load(); }, { workflowName: "" });
        }
      `)).toEqual([
        "Use one non-empty name: { name: 'checkout' } with no empty workflowName, or remove both and pass a named function",
      ]);
      expect(unnamedTrace(`${load}
        export async function checkout() {
          return run({ load }, async function named(s) { return s.load(); }, { name: "" });
        }
      `)).toEqual([
        "Use one non-empty name: { name: 'checkout' } with no empty workflowName, or remove both and pass a named function",
      ]);
    });

    it("reads workflowName as the runtime does", () => {
      const nameOf = (options: string) =>
        analyzeWorkflowSource(`${load}
          declare const rest: { workflowName?: string };
          declare const proto: object;
          export async function handle() {
            return run({ load }, async (s) => s.load(), ${options});
          }
        `)[0].root.workflowName;
      expect(nameOf(`{ workflowName: " checkout " }`)).toBe(" checkout ");
      expect(nameOf("{ workflowName: `checkout` }")).toBe("checkout");
      expect(nameOf(`{ ...rest, name: "checkout" }`)).toBe("checkout");
      // A spread can carry `name`, which wins over the alias, whatever its type says.
      expect(nameOf(`{ ...rest, workflowName: "checkout" }`)).toBe("handle");
      // An inline object copies only what it lists.
      expect(nameOf(`{ ...{ telemetry: true }, workflowName: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ ...{ name: "inner" }, workflowName: "checkout" }`)).toBe("inner");
      expect(nameOf(`{ name: "outer", ...{ name: undefined }, workflowName: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ ...undefined, name: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ [1]: "x", [2n]: "y", 0x3: "z", workflowName: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ n\\u0061me: "checkout" }`)).toBe("checkout");
      // A bigint key still being typed is unknown, not a crash.
      expect(nameOf(`{ [0x_n]: "x", workflowName: "checkout" }`)).toBe("handle");
      expect(nameOf(`{ name: "outer", ...{ ...{ name: undefined } }, workflowName: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ ...{ ...{ name: "deep" } }, workflowName: "checkout" }`)).toBe("deep");
      expect(nameOf(`{ ...{ ...rest }, workflowName: "checkout" }`)).toBe("handle");
      // Arrays and primitives copy only index keys, never a name.
      expect(nameOf(`{ ...[], ...[1], ..."ab", ...null, workflowName: "checkout" }`)).toBe("checkout");
      // A prototype can supply `name`; a spread copies own keys only.
      expect(nameOf(`{ __proto__: { name: "inherited" }, workflowName: "checkout" }`)).toBe("inherited");
      expect(nameOf(`{ __proto__: { telemetry: true }, workflowName: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ __proto__: proto, workflowName: "checkout" }`)).toBe("handle");
      expect(nameOf(`{ __proto__: undefined, workflowName: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ __proto__: "x", workflowName: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ __proto__: { name: "inherited" }, name: undefined, workflowName: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ ...{ __proto__: { name: "inherited" } }, workflowName: "checkout" }`)).toBe("checkout");
      // A later spread may override it, so the analyzer can't claim the literal.
      expect(nameOf(`{ workflowName: "checkout", ...rest }`)).toBe("handle");
      expect(nameOf(`{ ["workflowName"]: "checkout" }`)).toBe("checkout");
      // An unresolved computed key may be workflowName.
      expect(nameOf(`{ workflowName: "checkout", [String(1)]: "x" }`)).toBe("handle");
      // `name` is the option; `workflowName` its alias. Runtime: name ?? workflowName.
      expect(nameOf(`{ name: "checkout" }`)).toBe("checkout");
      expect(nameOf(`{ name: "checkout", workflowName: "legacy" }`)).toBe("checkout");
      expect(nameOf(`{ name: undefined, workflowName: "legacy" }`)).toBe("legacy");
      expect(nameOf(`{ name: null, workflowName: "legacy" }`)).toBe("legacy");
      expect(nameOf(`{ name: void 0, workflowName: "legacy" }`)).toBe("legacy");
    });

    it("warns on a false or 0 name, which overrides the callback's name", () => {
      for (const value of ["false", "0", "0n", "0x0n", "-0", "+0", "NaN"]) {
        expect(unnamedTrace(`${load}
          export async function checkout() {
            return run({ load }, async function named(s) { return s.load(); }, { name: ${value} });
          }
        `)).toEqual([
          "Use one non-empty name: { name: 'checkout' } with no empty workflowName, or remove both and pass a named function",
        ]);
      }
    });

    it("reads a shadowed undefined as unknown, since it can hold a name", () => {
      const [ir] = analyzeWorkflowSource(`${load}
        export async function handle(undefined: string) {
          return run({ load }, async (s) => s.load(), { name: undefined, workflowName: "legacy" });
        }
      `);

      expect(ir.root.workflowName).toBe("handle");
    });

    it("stays quiet for computed keys the runtime may name it by", () => {
      expect(unnamedTrace(`${load}
        declare const key: string;
        export async function a() { return run({ load }, async (s) => s.load(), { ["workflowName"]: "a" }); }
        export async function b() { return run({ load }, async (s) => s.load(), { [key]: "b" }); }
      `)).toEqual([undefined, undefined]);
    });

    it("names a three-argument run by its workflowName when the handler's type is unknown", () => {
      const [ir] = analyzeWorkflowSource(`${load}
        declare const handler: any;
        export async function handle() {
          return run({ load }, handler, { workflowName: "checkout" });
        }
      `);
      expect(ir.root.workflowName).toBe("checkout");
      expect(ir.root.dependencies.map((d) => d.name)).toEqual(["load"]);
    });

    it("reads through redundant parentheses", () => {
      expect(unnamedTrace(`${load}
        export async function checkout() { return run({ load }, (async (s) => s.load())); }
      `)).toEqual([
        "Pass the name: run(deps, fn, { name: 'checkout' }), or pass a named function",
      ]);
      const [ir] = analyzeWorkflowSource(`${load}
        export async function handle() { return run({ load }, async (s) => s.load(), ({ workflowName: "checkout" })); }
      `);
      expect(ir.root.workflowName).toBe("checkout");
    });

    it("reads through as const and satisfies", () => {
      const nameOf = (options: string) =>
        analyzeWorkflowSource(`${load}
          export async function handle() { return run({ load }, async (s) => s.load(), ${options}); }
        `)[0].root.workflowName;
      expect(nameOf(`{ workflowName: "checkout" } as const`)).toBe("checkout");
      expect(nameOf(`{ workflowName: "checkout" } satisfies { workflowName: string }`)).toBe("checkout");
    });

    it("reads a const name, shorthand or not, and keeps an ambient one unknown", () => {
      const nameOf = (decl: string, options: string) =>
        analyzeWorkflowSource(`${load}
          ${decl}
          export async function handle() { return run({ load }, async (s) => s.load(), ${options}); }
        `)[0].root.workflowName;

      expect(nameOf('const name = "checkout";', "{ name }")).toBe("checkout");
      expect(nameOf('const label = "checkout" as const;', "{ name: label }")).toBe("checkout");
      expect(nameOf("let name = 'checkout';", "{ name }")).not.toBe("checkout");
      expect(nameOf("declare const name: string;", "{ name }")).not.toBe("checkout");
      expect(unnamedTrace(`${load}
        const name = "";
        export async function load2() { return run({ load }, async function checkout(s) { return s.load(); }, { name }); }
      `)).toHaveLength(1);
    });

    it("warns when workflowName or the options are explicitly undefined", () => {
      expect(unnamedTrace(`${load}
        export async function a() { return run(async () => load(), undefined); }
        export async function b() { return run(async () => load(), { workflowName: undefined }); }
      `)).toEqual([
        "Pass the name: run(fn, { name: 'a' }), or pass a named function",
        "Pass the name: run(fn, { name: 'b' }), or pass a named function",
      ]);
    });

    it("stays quiet when telemetry is off, since no run span is emitted", () => {
      expect(unnamedTrace(`${load}
        export async function a() { return run({ load }, async (s) => s.load(), { telemetry: false }); }
        const b = createWorkflow({ load }, { telemetry: false });
        await b.run(async ({ step, deps }) => step("load", () => deps.load()));
        export async function c() { return run({ load }, async (s) => s.load(), { telemetry: true }); }
      `)).toEqual([
        undefined,
        undefined,
        "Pass the name: run(deps, fn, { name: 'c' }), or pass a named function",
      ]);
    });

    it("reads runWithState's config as own keys only, since it copies the config", () => {
      const fix = "Name it where it is created: createWorkflow('checkout', deps)";

      expect(unnamedTrace(`${load}
        const checkout = createWorkflow({ load });
        await checkout.runWithState(async ({ step, deps }) => step("load", () => deps.load()), { __proto__: { telemetry: false } });
      `)).toEqual([fix]);
      expect(unnamedTrace(`${load}
        const checkout = createWorkflow({ load });
        await checkout.run(async ({ step, deps }) => step("load", () => deps.load()), { __proto__: { telemetry: false } });
      `)).toEqual([undefined]);
    });

    it("reads bracket access like dot access", () => {
      const results = analyzeWorkflowSource(`
        import * as aw from "awaitly";
        declare const load: () => Promise<number>;
        export const viaBracket = aw["createWorkflow"]("viaBracket", { load });
        export async function go() {
          await viaBracket["runWithState"](async ({ step, deps }) => {
            await step["retry"]("load", () => deps.load(), { attempts: 2 });
          });
        }
        export async function strictRun() {
          return aw["run"].strict(async () => load(), { catchUnexpected: () => "UNEXPECTED" as const });
        }
        export async function plainRun() {
          return aw["run"](async ({ step }) => step("load", () => load()), { name: "plain" });
        }
      `, undefined, { assumeImported: false });

      expect(new Set(results.map((r) => r.root.workflowName))).toEqual(new Set(["plain", "strictRun", "viaBracket"]));
      const steps = JSON.stringify(results.find((r) => r.root.workflowName === "viaBracket")?.root.children);
      expect(steps).toContain('"load"');
      expect(steps).toContain("retry");
    });

    it("reads a bracket runWithState's config as own keys only", () => {
      expect(unnamedTrace(`${load}
        const checkout = createWorkflow({ load });
        await checkout["runWithState"](async ({ step, deps }) => step("load", () => deps.load()), { __proto__: { telemetry: false } });
      `)).toEqual(["Name it where it is created: createWorkflow('checkout', deps)"]);
    });

    it("draws step['retry'] in branches and loops like step.retry", () => {
      expect(retryGraph('step["retry"]')).toBe(retryGraph("step.retry"));
      expect(retryGraph("step.retry")).toContain('"load"');
    });

    it("reports a workflow whose non-inline options may leave telemetry on", () => {
      expect(unnamedTrace(`${load}
        declare const options: { telemetry: boolean };
        const w = createWorkflow({ load }, options);
        await w["run"](async ({ step, deps }) => step("load", () => deps.load()));
      `)).toEqual(["Name it where it is created: createWorkflow('w', deps)"]);
    });

    it("unwraps .dep and .arm through parentheses and aliases", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const vip: boolean;
        export const w = createWorkflow("w", { load });
        await w.run(async ({ step, deps }) => {
          const helper = step;
          const wrapped = (step as typeof step);
          await step("get", (step).dep("users", () => deps.load()));
          await step.retry("again", wrapped.dep("fetchUser", () => deps.load()), { attempts: 2 });
          await step.branch("route", {
            conditionLabel: "vip",
            condition: () => vip,
            then: helper.arm(() => deps.load()),
            else: () => step("skip", () => deps.load()),
          });
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"depSource":"users"');
      expect(graph).toContain('"depSource":"fetchUser"');
      expect(graph).not.toContain("helper.arm");
    });

    it("unwraps ctx.step.arm when the callback takes the whole context", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const vip: boolean;
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          await ctx.step.branch("route", {
            conditionLabel: "vip",
            condition: () => vip,
            then: ctx.step.arm(() => ctx.deps.load()),
            else: ctx.step["arm"](() => ctx.deps.load()),
          });
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"type":"decision"');
      expect(graph).not.toContain(".arm");
    });

    it("reads ctx['step'] and ctx.step.dep when the callback takes the whole context", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          await ctx["step"].retry("load", ctx.step.dep("loader", () => ctx.deps.load()), { attempts: 2 });
        });
      `);

      expect(JSON.stringify(results[0]?.root.children)).toContain('"depSource":"loader"');
    });

    it("keeps ctx.step(...) step ids and .dep wrappers", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const vip: boolean;
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          const helper = ctx.step;
          await ctx.step("get", ctx.step.dep("user", () => ctx.deps.load()));
          await ctx.step("aliased", helper.dep("users", () => ctx.deps.load()));
          await ctx.step("bound", ctx.step.bind(null, "inner", () => ctx.deps.load()));
          await ctx.step.branch("route", {
            conditionLabel: "vip",
            condition: () => vip,
            then: () => ctx.step("charge", () => ctx.deps.load()),
            else: () => ctx.step("skip", () => ctx.deps.load()),
          });
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"depSource":"user"');
      expect(graph).toContain('"depSource":"users"');
      expect(graph).toContain('"stepId":"charge"');
      expect(graph).toContain('"callee":"ctx.step.bind"');
    });

    it("reads .dep through a context alias and skips a nested ctx parameter", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const service: { step: (id: string, fn: () => unknown) => Promise<unknown> };
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          const alias = ctx;
          await ctx.step("load", alias.step.dep("users", () => ctx.deps.load()));
          await ((ctx) => ctx.step("local", () => load()))(service);
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"depSource":"users"');
      expect(graph).not.toContain('"stepId":"local"');
    });

    it("draws steps through a context alias and a quoted destructured key", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          const alias = ctx;
          const { "step": helper } = ctx;
          await alias.step("load", () => ctx.deps.load());
          await alias.step.retry("again", () => ctx.deps.load(), { attempts: 2 });
          await ctx.step("quoted", helper.dep("users", () => ctx.deps.load()));
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"stepId":"load"');
      expect(graph).toContain('"stepId":"again"');
      expect(graph).toContain('"depSource":"users"');
    });

    it("keeps step ids of an aliased ctx.step inside branch arms", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const vip: boolean;
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          const helper = ctx.step;
          await ctx.step.branch("route", {
            conditionLabel: "vip",
            condition: () => vip,
            then: () => helper("charge", () => ctx.deps.load()),
            else: () => helper("skip", () => ctx.deps.load()),
          });
        });
      `);

      expect(JSON.stringify(results[0]?.root.children)).toContain('"stepId":"charge"');
    });

    it("keeps aliased helpers in forEach and .dep from an outer step binding", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { load });
        await w.run(async ({ step, deps }) => {
          const helper = step;
          const outer = step;
          await step.forEach("each", [1, 2], { run: () => helper.retry("load", () => deps.load(), { attempts: 2 }) });
          await step.forEach("items", [1, 2], {
            item: step.item((item, i, step) => {
              step("save", outer.dep("users", () => deps.load()));
            }),
          });
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"stepId":"load"');
      expect(graph).toContain('"depSource":"users"');
    });

    it("keeps a forEach operation whose argument calls a step, and skips shadowed bound steps", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const combine: (x: unknown) => Promise<number>;
        declare const other: { load: () => Promise<number> };
        export const w = createWorkflow("w", { load });
        await w.run(async ({ step, deps, steps }) => {
          const helper = step;
          await step.forEach("each", [1, 2], { run: () => combine(helper("child", () => deps.load())) });
          {
            const steps = other;
            await steps["load"]();
          }
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"callee":"combine"');
      expect(graph).not.toContain('"stepId":"load"');
    });

    it("reads .dep through const { step } = ctx", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          const { step } = ctx;
          await ctx.step.retry("load", step.dep("users", () => ctx.deps.load()), { attempts: 2 });
        });
      `);

      expect(JSON.stringify(results[0]?.root.children)).toContain('"depSource":"users"');
    });

    it("unwraps alias.step.arm when alias is the workflow context", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const vip: boolean;
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          const alias = ctx;
          await ctx.step.branch("route", {
            conditionLabel: "vip",
            condition: () => vip,
            then: alias.step.arm(() => ctx.deps.load()),
            else: () => ctx.step("skip", () => ctx.deps.load()),
          });
        });
      `);

      expect(JSON.stringify(results[0]?.root.children)).not.toContain("alias.step.arm");
    });

    it("doesn't label a branch from step.if on a local that shadows ctx", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const service: { step: { if: (id: string, label: string, cond: boolean) => boolean } };
        declare const vip: boolean;
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          const ctx2 = ctx;
          {
            const ctx = service;
            if (ctx.step.if("fakeDecision", "vip", vip)) {
              await ctx2.step("charge", () => ctx2.deps.load());
            }
          }
        });
      `);

      expect(JSON.stringify(results[0]?.root.children)).not.toContain('"type":"decision"');
    });

    it("doesn't draw ctx.step calls on a local that shadows ctx", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const service: { step: ((id: string, fn: () => unknown) => Promise<unknown>) & { retry: Function } };
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          await ctx.step("real", () => ctx.deps.load());
          {
            const ctx = service;
            await ctx.step("fake", () => load());
            await ctx.step.retry("fakeRetry", () => load(), { attempts: 1 });
          }
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"stepId":"real"');
      expect(graph).not.toContain('"stepId":"fake"');
      expect(graph).not.toContain('"stepId":"fakeRetry"');
    });

    it("doesn't unwrap .dep through a let alias or .arm on a shadowing ctx", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const vip: boolean;
        declare const service: { step: { branch: Function; arm: (fn: () => unknown) => () => unknown } };
        export const w = createWorkflow("w", { load });
        await w.run(async (ctx) => {
          let helper = ctx.step;
          await ctx.step("viaLet", helper.dep("letDep", () => ctx.deps.load()));
          {
            const ctx = service;
            await ctx.step.branch("route", {
              conditionLabel: "vip",
              condition: () => vip,
              then: ctx.step.arm(() => load()),
              else: () => undefined,
            });
          }
        });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).not.toContain('"depSource":"letDep"');
      expect(graph).toContain("ctx.step.arm");
    });

    it("ignores a parameter named like the awaitly namespace", () => {
      const results = analyzeWorkflowSource(`
        import * as aw from "awaitly";
        export function make(aw: { createWorkflow: (name: string, deps: object) => unknown }) {
          return aw["createWorkflow"]("other", {});
        }
      `, undefined, { assumeImported: false });

      expect(results).toEqual([]);
    });

    it("unwraps .arm only on the step binding", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const vip: boolean;
        declare const service: { arm: (fn: () => unknown) => () => unknown };
        export const w = createWorkflow("w", { load });
        await w.run(async ({ step, deps }) => {
          await step.branch("route", {
            conditionLabel: "vip",
            condition: () => vip,
            then: service["arm"](() => deps.load()),
            else: () => step("skip", () => deps.load()),
          });
        });
      `);

      expect(JSON.stringify(results[0]?.root.children)).toContain("service.arm");
    });

    it("attaches no unrelated method callback to a workflow", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { load });
        export function wire(service: { subscribe: (cb: (c: any) => unknown) => void }) {
          service["subscribe"](async ({ step, deps: { load } }) => step("sub", () => load()));
        }
      `);

      expect(JSON.stringify(results[0]?.root.children)).not.toContain('"sub"');
    });

    it("unwraps .dep through an alias of the step binding", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { load });
        await w.run(async ({ step, deps }) => {
          const helper = step;
          await step.retry("get", helper.dep("users", () => deps.load()), { attempts: 2 });
        });
      `);

      expect(JSON.stringify(results[0]?.root.children)).toContain('"depSource":"users"');
    });

    it("unwraps .dep only on the step binding", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        declare const service: { dep: (name: string, region: string) => Promise<number> };
        export const w = createWorkflow("w", { load });
        await w.run(async ({ step }) => { await step("get", () => service["dep"]("customer", "eu")); });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).not.toContain('"depSource":"customer"');
      expect(graph).toContain('"callee":"service.dep"');
    });

    it("names an implicit step by its whole bracket key", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow, allAsync } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { "billing.load": load });
        await w.run(async ({ deps }) => { await allAsync([deps["billing.load"]()]); });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"name":"billing.load"');
      expect(graph).toContain('"depSource":"billing.load"');
    });

    it("keeps a punctuated dep key whole", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const loadUser: () => Promise<number>;
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { "load-user": loadUser, load });
        await w.run(async ({ step, deps }) => { await step("get", () => deps["load-user"]()); });
      `);

      const graph = JSON.stringify(results[0]?.root.children);

      expect(graph).toContain('"depSource":"load-user"');
      expect(graph).toContain(String.raw`"callee":"deps[\"load-user\"]"`);
      expect(() => analyzeWorkflowSource(String.raw`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { a: load });
        await w.run(async ({ step, deps }) => { await step("get", () => deps["\x61"].call(null)); });
      `)).not.toThrow();
      expect(() => analyzeWorkflowSource(String.raw`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { a: load });
        await w.run(async ({ step, deps }) => { await step.retry("get", () => deps["\x61"], { attempts: 2 }); });
      `)).not.toThrow();
      expect(() => analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { "load\tuser": load });
        await w.run(async ({ step, deps }) => { await step.retry("get", deps["load\tuser"], { attempts: 2 }); });
      `)).not.toThrow();
    });

    it("adds no step for an inherited name read through brackets", () => {
      const results = analyzeWorkflowSource(`
        import { createWorkflow } from "awaitly";
        declare const load: () => Promise<number>;
        export const w = createWorkflow("w", { load });
        await w.run(async ({ step }) => { step["toString"](); await step("load", () => load()); });
      `);

      expect(JSON.stringify(results[0]?.root.children)).not.toContain("[object");    });

    it("reads run['strict'] like run.strict", () => {
      expect(unnamedTrace(`${load}
        export async function checkout() {
          return run["strict"](async () => load(), { catchUnexpected: () => "UNEXPECTED" as const });
        }
      `)).toEqual([
        "Add the name beside catchUnexpected: run.strict(fn, { name: 'checkout', catchUnexpected }), or pass a named function",
      ]);
    });

    it("keeps a run imported through a local barrel it can't read", () => {
      const results = analyzeWorkflowSource(`
        import { run } from "./lib";
        declare const load: () => Promise<number>;
        await run(async ({ step }) => step("load", () => load()));
      `);

      expect(results).toHaveLength(1);
    });

    it("skips another package's run beside an awaitly namespace", () => {
      const results = analyzeWorkflowSource(`
        import * as aw from "awaitly";
        import { run } from "other";
        export const a = run.strict(async () => 1, {});
        export const b = run(async () => 1);
        export const c = aw.run(async () => 1);
      `, undefined, { assumeImported: false });

      expect(results).toHaveLength(1);
    });

    it("reads .strict only on awaitly's run", () => {
      const results = analyzeWorkflowSource(`
        declare const load: () => Promise<number>;
        export const w = createWorkflow.strict({ load });
      `, undefined, { assumeImported: true });

      expect(results).toEqual([]);
    });

    it("skips another module's run.strict even when imports are assumed", () => {
      expect(analyzeWorkflowSource(`
        import { run } from "other";
        export const a = run.strict(async () => 1, {});
      `)).toEqual([]);
    });

    it("skips run.strict on a method parameter named run", () => {
      const results = analyzeWorkflowSource(`
        import { run } from "awaitly";
        export class Runner {
          go(run: { strict: (fn: () => Promise<number>, o: object) => Promise<number> }) {
            return run.strict(async () => 1, {});
          }
        }
      `);

      expect(results).toEqual([]);
    });

    it("checks a shadowed run alias against its own binding", () => {
      const results = analyzeWorkflowSource(`
        import { run as execute } from "awaitly";
        export function handle(execute: { strict: (fn: () => Promise<number>, o: object) => Promise<number> }) {
          return execute.strict(async () => 1, {});
        }
      `);

      expect(results).toEqual([]);
    });

    it("reads a parenthesized runWithState's config as own keys only", () => {
      expect(unnamedTrace(`${load}
        const checkout = createWorkflow({ load });
        await (checkout.runWithState)(async ({ step, deps }) => step("load", () => deps.load()), { __proto__: { telemetry: false } });
      `)).toEqual(["Name it where it is created: createWorkflow('checkout', deps)"]);
    });

    it("checks run.strict like run(fn, options)", () => {
      expect(unnamedTrace(`${load}
        export async function checkout() {
          return run.strict(async () => load(), { catchUnexpected: () => "UNEXPECTED" as const });
        }
        export async function named() {
          return run.strict(async () => load(), { name: "strict", catchUnexpected: () => "UNEXPECTED" as const });
        }
      `)).toEqual([
        "Add the name beside catchUnexpected: run.strict(fn, { name: 'checkout', catchUnexpected }), or pass a named function",
        undefined,
      ]);
    });

    it("reports when telemetry is unknown, since it may still trace", () => {
      expect(unnamedTrace(`${load}
        declare const enabled: boolean;
        export async function a() { return run({ load }, async (s) => s.load(), { name: "", telemetry: enabled }); }
        const b = createWorkflow({ load }, { telemetry: enabled });
        await b.run(async ({ step, deps }) => step("load", () => deps.load()));
      `)).toEqual([
        "Use one non-empty name: { name: 'a' } with no empty workflowName, or remove both and pass a named function",
        "Name it where it is created: createWorkflow('b', deps)",
      ]);
    });

    it("falls back to the workflow's telemetry when the run's is null", () => {
      expect(unnamedTrace(`${load}
        const checkout = createWorkflow({ load }, { telemetry: false });
        await checkout.run(async ({ step, deps }) => step("load", () => deps.load()), { __proto__: { telemetry: null } });
        await checkout.run(async ({ step, deps }) => step("load", () => deps.load()), { telemetry: null });
      `)).toEqual([undefined]);
    });

    it("lets a run's own telemetry override the workflow's, as the runtime does", () => {
      expect(unnamedTrace(`${load}
        const on = createWorkflow({ load }, { telemetry: false });
        await on.run(async ({ step, deps }) => step("load", () => deps.load()), { telemetry: true });
        const off = createWorkflow({ load }, { telemetry: true });
        await off.run(async ({ step, deps }) => step("load", () => deps.load()), { telemetry: false });
      `)).toEqual(["Name it where it is created: createWorkflow('on', deps)", undefined]);
    });

    it("reads a workflow's telemetry through as const", () => {
      expect(unnamedTrace(`${load}
        const off = createWorkflow({ load }, { telemetry: false } as const);
        await off.run(async ({ step, deps }) => step("load", () => deps.load()));
      `)).toEqual([undefined]);
    });

    it("suggests a valid string literal for any name", () => {
      const [fix] = unnamedTrace(`${load}
        class Store {
          async "customer's checkout"() { return run(async () => load()); }
        }
      `);
      expect(fix).toContain("name: 'customer\\'s checkout'");
    });

    it("escapes line breaks, backslashes and double quotes in the suggested name", () => {
      const [fix] = unnamedTrace(`${load}
        class Store {
          async "a\\nb \\\\ \\"q\\""() { return run(async () => load()); }
        }
      `);
      const literal = /name: ('.*?[^\\]') \}/.exec(fix ?? "")?.[1];
      expect(literal).toBe("'a\\nb \\\\ \"q\"'");
      // It parses back to the method's name.
      expect(new Function(`return ${literal}`)()).toBe('a\nb \\ "q"');
    });

    it("reads the overload from an asserted handler's type", () => {
      const [ir] = analyzeWorkflowSource(`${load}
        type Handler = (s: { load: typeof load }) => Promise<unknown>;
        declare const handler: any;
        export async function handle() { return run({ load }, handler as Handler); }
      `);
      expect(ir.root.dependencies.map((d) => d.name)).toEqual(["load"]);
    });

    it("names a run with a handler passed by identifier by its workflowName", () => {
      const [ir] = analyzeWorkflowSource(`${load}
        const handler = async (s: { load: typeof load }) => s.load();
        export async function handle() {
          return run({ load }, handler, { workflowName: "checkout" });
        }
      `);
      expect(ir.root.workflowName).toBe("checkout");
      expect(ir.root.unnamedTrace).toBeUndefined();
    });

    it("names a run by its workflowName, the name its traces carry", () => {
      const [ir] = analyzeWorkflowSource(`${load}
        export async function handle() {
          return run({ load }, async (s) => s.load(), { workflowName: "checkout" });
        }
      `);
      expect(ir.root.workflowName).toBe("checkout");
    });
  });

  describe("retry rules", () => {
    const rules = (options: string, helper = "step") =>
      validateStrict(
        analyzeWorkflowSource(`
          import { createWorkflow, ok } from "awaitly";
          const workflow = createWorkflow("checkout", { charge: async () => ok({ id: "c" }) });
          await workflow.run(async ({ step, deps }) => {
            await ${helper}('charge', () => deps.charge(), { errors: ['DECLINED'], ${options} });
          });
        `)[0],
      ).diagnostics.map((d) => d.rule).filter((r) => r === "timeout-without-signal" || r === "retry-without-predicate");

    it("flags a retried timeout without signal, and a retry without retryIf", () => {
      expect(rules("timeout: { ms: 3000 }, retry: { attempts: 2 }")).toEqual([
        "timeout-without-signal",
        "retry-without-predicate",
      ]);
    });

    it("accepts signal: true or false, and retryIf or shouldRetry", () => {
      expect(rules("timeout: { ms: 3000, signal: true }, retry: { attempts: 2, retryIf: (e) => e.type === 'TIMEOUT' }")).toEqual([]);
      expect(rules("timeout: { ms: 3000, signal: false }, retry: { attempts: 2, shouldRetry: () => true }")).toEqual([]);
    });

    it.each(["retryIf", "shouldRetry"])("accepts a %s method as the retry predicate", (predicate) => {
      expect(rules(`retry: { attempts: 2, ${predicate}() { return false; } }`)).toEqual([]);
    });

    it("stays quiet without a retry, or with a single attempt", () => {
      expect(rules("timeout: { ms: 3000 }")).toEqual([]);
      expect(rules("timeout: { ms: 3000 }, retry: { attempts: 1 }")).toEqual([]);
    });
  });

  describe("durable flag", () => {
    it("marks durable.run workflows and only those", () => {
      const irs = analyzeWorkflowSource(`
        import { run, ok } from "awaitly";
        import { durable } from "awaitly/durable";
        const load = async () => ok(1);
        export const a = () => durable.run({ load }, async ({ step, deps }) => { await step('load', () => deps.load()); }, { id: 'a', store, workflowName: 'a' });
        export const b = () => run({ load }, async (s) => s.load(), { workflowName: 'b' });
      `);
      expect(irs.map((ir) => [ir.root.workflowName, ir.root.durable ?? false])).toEqual([["a", true], ["b", false]]);
    });
  });
});
