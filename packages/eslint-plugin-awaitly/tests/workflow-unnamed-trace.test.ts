import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import plugin from '../src/index.js';

const linter = new Linter({ configType: 'flat' });

const config = [
  {
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
    },
    plugins: { awaitly: plugin },
    rules: { 'awaitly/workflow-unnamed-trace': 'error' as const },
  },
];

const lint = (code: string, imports = "import { run, createWorkflow } from 'awaitly';") =>
  linter.verify(`${imports}\n${code}`, config).map((m) => m.messageId ?? m.message);

describe('workflow-unnamed-trace', () => {
  it.each([
    ['a name held in a shadowed undefined', 'function f(undefined) { run({ a }, async (s) => s.a(), { name: undefined }); }'],
    ['named inside an inline spread', "run(async () => 1, { ...{ name: 'load' } })"],
    ['a null run telemetry, which falls back to the workflow', 'const w = createWorkflow({ a }, { telemetry: false }); w.run(async ({ steps }) => steps.a(), { telemetry: null })'],
    ['run, which reads an inherited telemetry', 'const w = createWorkflow({ a }); w.run(async ({ steps }) => steps.a(), { __proto__: { telemetry: false } })'],
    ['a name a prototype supplies', "run(async () => 1, { __proto__: { name: 'load' } })"],
    ['a name a prototype variable may supply', "run(async () => 1, { __proto__: proto })"],
    ['named by option', "run({ a }, async (s) => s.a(), { name: 'load' })"],
    ['named by the workflowName alias', "run({ a }, async (s) => s.a(), { workflowName: 'load' })"],
    ['named by a template literal', 'run({ a }, async (s) => s.a(), { name: `load` })'],
    ['a null name falls back to the alias', "run({ a }, async (s) => s.a(), { name: null, workflowName: 'load' })"],
    ['named by option, callback only', "run(async ({ step }) => step('a', a), { workflowName: 'load' })"],
    ['name held in a variable', 'run({ a }, async (s) => s.a(), { workflowName })'],
    ['named function', 'run({ a }, async function load(s) { return s.a(); })'],
    ['function reference', 'run({ a }, load)'],
    ['options it cannot read', 'run({ a }, async (s) => s.a(), options)'],
    ['options with a spread', 'run({ a }, async (s) => s.a(), { ...options })'],
    ['tracing off through a const', 'const telemetry = false; run(async () => 1, { telemetry })'],
    ['options given a name later', "const options = {}; options.workflowName = 'load'; run({ a }, async (s) => s.a(), options)"],
    ['workflow tracing off through a const', 'const telemetry = false; createWorkflow({ a }, { telemetry }).run(async ({ steps }) => steps.a())'],
    ['tracing off', 'run({ a }, async (s) => s.a(), { telemetry: false })'],
    ['options in a const with a name', "const o = { workflowName: 'load' }; run({ a }, async (s) => s.a(), o)"],
    ['a spread then a name', "run({ a }, async (s) => s.a(), { ...options, workflowName: 'load' })"],
    ['named workflow', "createWorkflow('load', { a }).run(async ({ steps }) => steps.a())"],
    ['workflow name in a const', "const NAME = 'load'; createWorkflow(NAME, { a }).run(async ({ steps }) => steps.a())"],
    ['workflow run by a named function', 'createWorkflow({ a }).run(async function load({ steps }) { return steps.a(); })'],
    ['workflow run by reference', 'const w = createWorkflow({ a }); w.run(load)'],
    ['workflow with tracing off', 'const w = createWorkflow({ a }, { telemetry: false }); w.run(async ({ steps }) => steps.a())'],
    ['workflow run with tracing off', 'const w = createWorkflow({ a }); w.run(async ({ steps }) => steps.a(), { telemetry: false })'],
    ['workflow this file never runs', 'export const w = createWorkflow({ a })'],
    ['a parameter shadowing the import', 'function f(run) { run({ a }, async (s) => s.a()); }'],
    ['a local shadowing the import', 'function f() { const createWorkflow = make(); createWorkflow({ a }).run(async () => 1); }'],
    ['a run method on something else', 'db.run(async () => 1); client.run({ a }, async () => 1)'],
    ['an ambient const name, which the host supplies', 'declare const traceName: string; run(async () => 1, { name: traceName })'],
  ])('allows %s', (_label, code) => {
    expect(lint(code)).toEqual([]);
  });

  it.each([
    ['deps-first arrow', 'run({ a }, async (s) => s.a())', 'unnamedRun'],
    ['deps in a variable', 'run(deps, async (s) => s.a())', 'unnamedRun'],
    ['callback-only arrow', "run(async ({ step }) => step('a', a))", 'unnamedRun'],
    ['type parameters', "run<T, E>(async ({ step }) => step('a', a))", 'unnamedRun'],
    ['anonymous function', 'run({ a }, async function (s) { return s.a(); })', 'unnamedRun'],
    ['options without a name', 'run({ a }, async (s) => s.a(), { onEvent })', 'unnamedRun'],
    ['empty name', "run({ a }, async (s) => s.a(), { workflowName: '' })", 'emptyName'],
    ['empty name option', "run({ a }, async (s) => s.a(), { name: '' })", 'emptyName'],
    ['unknown telemetry still traces: tracing that may be off', 'run({ a }, async (s) => s.a(), { telemetry: isEnabled() })', 'unnamedRun'],
    ['unknown telemetry still traces: options turned off later', 'const options = {}; options.telemetry = false; const w = createWorkflow({ a }, options); w.run(async ({ steps }) => steps.a())', 'unnamedWorkflow'],
    ['unknown telemetry still traces: workflow run with options it cannot read', 'const w = createWorkflow({ a }); w.run(async ({ steps }) => steps.a(), options)', 'unnamedWorkflow'],
    ['unknown telemetry still traces: workflow with options it cannot read', 'const w = createWorkflow({ a }, options); w.run(async ({ steps }) => steps.a())', 'unnamedWorkflow'],
    ['an empty alias after array and literal spreads', "run(async () => 1, { ...[], ...'ab', workflowName: '' })", 'emptyName'],
    ['runWithState, whose config copy drops an inherited telemetry', 'const w = createWorkflow({ a }); w.runWithState(async ({ steps }) => steps.a(), { __proto__: { telemetry: false } })', 'unnamedWorkflow'],
    ['a primitive prototype, which is ignored', 'run(async () => 1, { __proto__: undefined })', 'unnamedRun'],
    ['run.strict with an empty name', "run.strict(async () => 1, { name: '', catchUnexpected })", 'emptyName'],
    ['a null telemetry, which falls back to the global setting', "run(async function load() { return 1; }, { name: '', telemetry: null })", 'emptyName'],
    ['a -0 name', "run(async function load() { return 1; }, { name: -0 })", 'emptyName'],
    ['a NaN name', "run(async function load() { return 1; }, { name: NaN })", 'emptyName'],
    ['a void name', 'run(async () => 1, { name: void 0 })', 'unnamedRun'],
    ['an empty name under a template-literal key', 'run(async () => 1, { [`name`]: "" })', 'emptyName'],
    ['an empty alias beside numeric keys', "run(async () => 1, { [1]: 'x', 0x2: 'y', workflowName: '' })", 'emptyName'],
    ['a __proto__ method, which sets no prototype', 'run(async () => 1, { __proto__() {} })', 'unnamedRun'],
    ['an own undefined name that hides an inherited one', "run(async () => 1, { __proto__: { name: 'load' }, name: undefined })", 'unnamedRun'],
    ['a prototype inside a spread, which copies own keys only', "run(async () => 1, { ...{ __proto__: { name: 'load' } } })", 'unnamedRun'],
    ['an empty alias after an inline spread', "run(async () => 1, { ...{ onEvent }, workflowName: '', telemetry: true })", 'emptyName'],
    ['a nested spread that clears the name', "run(async () => 1, { name: 'outer', ...{ ...{ name: undefined } } })", 'unnamedRun'],
    ['a false name in JavaScript', 'run(async () => 1, { workflowName: false })', 'emptyName'],
    ['a zero name over a named callback', 'run(async function load() { return 1; }, { name: 0 })', 'emptyName'],
    ['empty template literal over a named callback', 'run({ a }, async function load(s) { return s.a(); }, { name: ``, workflowName: "x" })', 'emptyName'],
    ['empty name over a callback passed by reference', "run({ a }, checkout, { name: '' })", 'emptyName'],
    ['empty name over a callback-only run by reference', "run(checkout, { name: '' })", 'emptyName'],
    ['empty name over a named callback', "run({ a }, async function load(s) { return s.a(); }, { name: '' })", 'emptyName'],
    ['an empty name through a const alias', "const empty = ''; const name = empty; run(async function checkout() { return 1; }, { name })", 'emptyName'],
    ['empty name over a named callback-only run', "run(async function load({ step }) { return step('a', a); }, { workflowName: '' })", 'emptyName'],
    ['wrapped callback', 'run({ a }, (async (s) => s.a()) as Callback)', 'unnamedRun'],
    ['tracing on through a const', 'const telemetry = true; run({ a }, async (s) => s.a(), { telemetry })', 'unnamedRun'],
    ['an empty name in a const', "const workflowName = ''; run({ a }, async (s) => s.a(), { workflowName })", 'emptyName'],
    ['undefined name', 'run({ a }, async (s) => s.a(), { workflowName: undefined })', 'unnamedRun'],
    ['deps-first workflow', 'const w = createWorkflow({ a }); w.run(async ({ steps }) => steps.a())', 'unnamedWorkflow'],
    ['deps in a const', 'const deps = { a }; const w = createWorkflow(deps); w.run(async ({ steps }) => steps.a())', 'unnamedWorkflow'],
    ['deps as const', 'const deps = { a } as const; createWorkflow(deps).run(async ({ steps }) => steps.a())', 'unnamedWorkflow'],
    ['run id, which names no span', "const w = createWorkflow({ a }); w.run('id-1', async ({ steps }) => steps.a())", 'unnamedWorkflow'],
    ['runWithState', 'const w = createWorkflow({ a }); w.runWithState(async ({ steps }) => steps.a())', 'unnamedWorkflow'],
    ['telemetry back on for one run', 'const w = createWorkflow({ a }, { telemetry: false }); w.run(async ({ steps }) => steps.a(), { telemetry: true })', 'unnamedWorkflow'],
    ['two runs, reported once', 'const w = createWorkflow({ a }); w.run(async ({ steps }) => steps.a()); w.run(async ({ steps }) => steps.a())', 'unnamedWorkflow'],
  ])('flags %s', (_label, code, messageId) => {
    expect(lint(code)).toEqual([messageId]);
  });

  it('follows an import alias and ignores run from elsewhere', () => {
    expect(lint('go({ a }, async (s) => s.a())', "import { run as go } from 'awaitly';")).toEqual(['unnamedRun']);
    expect(lint('run({ a }, async (s) => s.a())', "import { run } from 'other';")).toEqual([]);
    expect(lint('awaitly.run({ a }, async (s) => s.a())', "import * as awaitly from 'awaitly';")).toEqual(['unnamedRun']);
    expect(lint('awaitly.run.strict(async () => 1, { catchUnexpected })', "import * as awaitly from 'awaitly';")).toEqual(['unnamedRun']);
    expect(lint('awaitly["run"].strict(async () => 1, { catchUnexpected })', "import * as awaitly from 'awaitly';")).toEqual(['unnamedRun']);
    expect(lint('awaitly["run"](async () => 1)', "import * as awaitly from 'awaitly';")).toEqual(['unnamedRun']);
    expect(lint('awaitly[`run`](async () => 1)', "import * as awaitly from 'awaitly';")).toEqual(['unnamedRun']);
    expect(lint('awaitly.run[`strict`](async () => 1, { catchUnexpected })', "import * as awaitly from 'awaitly';")).toEqual(['unnamedRun']);
    expect(lint('run.strict(async () => 1, { catchUnexpected })', "import { run } from 'other';")).toEqual([]);
  });

  it('sees a call above a hoisted import', () => {
    expect(lint("import { run } from 'awaitly';", 'run({ a }, async (s) => s.a());')).toEqual(['unnamedRun']);
  });
});
