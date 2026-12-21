---
name: awaitly-analyze
description: "Static analysis for awaitly workflows - complexity, paths, visualization. Optimized for coding agents."
user-invocable: true
---

# Awaitly Static Analysis (Agent-Optimized)

Use awaitly-analyze to understand workflow structure **without execution**. Entrypoint: `analyze(path)` then `.single()`, `.named(name)`, or `.all()` to get IR; then use render/generate APIs.

---

## Agent Contract (MUST follow)

### Entrypoints
- **MUST** start with `analyze(filePath)` (string path to a .ts file). Returns a selection API; **MUST** call one of `.single()`, `.named('workflowName')`, `.singleOrNull()`, `.firstOrNull()`, or `.all()` to obtain IR (or null).
- **MUST NOT** assume `analyze()` returns IR directly. It returns `AnalyzeResult` with `.single()`, `.named()`, `.all()`, `.singleOrNull()`, `.firstOrNull()`.

### API surface constraint
- **MUST NOT** invent new exports or function names. Use only the APIs listed in this skill or in package types.
- **MUST NOT** assume undocumented options or overloads. For options (e.g. `MermaidOptions`, `PathGeneratorOptions`), consult package types.
- If an API is not listed here, consult `awaitly-analyze` package types or README before using it.

### IR usage
- **MUST** use the IR value (from `.single()` etc.) as the first argument to functions like `renderStaticMermaid(ir)`, `generatePaths(ir)`, `calculateComplexity(ir)`, `validateStrict(ir)`.
- **MUST NOT** pass a file path to render/generate functions; they expect IR.

### Cross-workflow vs IR APIs
- `analyzeWorkflowGraph([...paths])` takes **file paths** (strings), not IR.
- All `renderStatic*`, `generate*`, `calculate*`, `validate*` functions take **IR**, not paths.
- **MUST NOT** pass IR to `analyzeWorkflowGraph`. **MUST NOT** pass file paths to IR functions (e.g. `renderStaticMermaid`, `generatePaths`).

### What gets discovered
- `createWorkflow(...)`, `run(deps, fn)`, `run(fn)`, `runSaga(...)`, and `durable.run(deps, fn, options)` are all discovered, including through an import alias.
- AWS Lambda durable functions: `withDurableExecution(handler)` from `@aws/durable-execution-sdk-js` or `awaitly-durable-lambda` is discovered, including `withDurableExecution(validateEvent(schema, handler))`. `ir.root.source` is `"withDurableExecution"`, and the workflow name is the variable that holds the handler. Calls on the handler's context map to IR: `context.step`/`wait`/`waitForCallback`/`invoke`/`waitForCondition` become step nodes (`callee` is `context.<operation>`), `context.parallel` a parallel node, `context.map` a loop, and `context.runInChildContext` a named sequence. A branch that returns or throws sets `consequentExits`/`alternateExits` on its conditional.
- A workflow value is analyzed whether it is invoked with `.run(...)` or `.runWithState(...)` — both produce the same diagram.
- A step assigned to an earlier variable (`payee = await step(...)`) is a step. With `??=`, `||=` or `&&=` it sits in a conditional, since the right side may not run.
- Saga rollback paths follow control flow. Steps on different branches of an `if` or `switch` never undo each other, a step after a branch that breaks or returns runs only on the other branch, and switch fallthrough carries a case's steps into the next case.
- The deps-first callback receives bound steps first and the workflow context second: `run(deps, async (s) => s.loadBatch())`, or `run(deps, async (s, { step }) => step('loadBatch', ...))` for the classic `step`. Steps are named by their id in both. A step awaited inline as an argument (`s.validateUser(await s.getUser(id))`, `s.getUser((await s.getOrder(id)).userId)`) is detected and ordered before the call that consumes it.
- **Workflow names**: `ir.root.workflowName` for a `run`/`durable.run` call comes from a string-literal `name` option, or its alias `workflowName` (the name its spans carry; `durable.run` reads only `workflowName`), then the enclosing function (`export function runBatch()`, `const settleInvoices = async () =>`), then a string-literal durable `id`, and only falls back to `run@file:line` for a genuinely anonymous call. Generated `*.types.ts` filenames follow that name.

### Strict mode and step IDs
- In strict mode, agents **MUST** ensure every step call uses a **static string literal** as the first argument (ID or name). See awaitly-patterns skill.
- Agents **MUST NOT** emit legacy step forms (e.g. `step(fn, opts)` without id); they produce `stepId: "<missing>"` and strict validation diagnostics.
- Static analysis recognizes `step.workflow`, `step.withFallback`, and `step.withResource` (step ID from first argument). For `step.workflow`, getters that call `childWorkflow.run(...)` are traversed so child workflow refs are detected and emitted as workflow-ref nodes in diagrams.

---

## Do / Don't — Canonical Snippets

### Analyze and get IR (required first step)
```typescript
import { analyze } from 'awaitly-analyze';

// Single workflow in file (throws if not exactly 1)
const ir = analyze('./workflow.ts').single();

// Named workflow (when file has multiple)
const ir = analyze('./file.ts').named('checkoutWorkflow');

// All workflows in file
const workflows = analyze('./file.ts').all();

// Safe: null if none or multiple
const ir = analyze('./file.ts').singleOrNull();
const ir = analyze('./file.ts').firstOrNull();
```

### Diagram from IR (do not pass path)
```typescript
import { renderStaticMermaid, renderEnhancedMermaid } from 'awaitly-analyze';

const diagram = renderStaticMermaid(ir, { direction: 'LR' });
const enhanced = renderEnhancedMermaid(ir, { showDataFlow: true, showErrors: true });
```

### Paths and complexity from IR
```typescript
import { generatePaths, calculateComplexity, assessComplexity, formatComplexitySummary } from 'awaitly-analyze';

const paths = generatePaths(ir);
const metrics = calculateComplexity(ir);
const assessment = assessComplexity(metrics);
console.log(formatComplexitySummary(metrics, assessment));
```

### Selection handling: null check before using IR
```typescript
const ir = analyze('./workflow.ts').singleOrNull();
if (!ir) {
  console.error('No single workflow found');
  process.exit(1);
}
const paths = generatePaths(ir);
```

### Diagnostics first (validate before generating)
Run strict validation before generating diagrams or paths; fail fast if the workflow has step-ID or other strict violations.
```typescript
import { analyze, validateStrict, formatDiagnostics } from 'awaitly-analyze';

const ir = analyze('./workflow.ts').singleOrNull();
if (!ir) throw new Error('No single workflow found');

const strict = validateStrict(ir);
if (!strict.valid) {
  console.error(formatDiagnostics(strict));
  process.exit(1);
}
// Now safe to generatePaths(ir), renderStaticMermaid(ir), etc.
```

---

## Autofix Rules (deterministic)

| See | Do instead |
|-----|------------|
| Passing a file path to `renderStaticMermaid` or `generatePaths` | Get IR first: `const ir = analyze(path).single();` then `renderStaticMermaid(ir)`, `generatePaths(ir)`. |
| Assuming `analyze(path)` returns IR | Call `.single()` or `.named(name)` or `.all()` on the result. |
| Inventing an export (e.g. `renderWorkflow`) | Use only exports listed here or in package types: `renderStaticMermaid`, `renderEnhancedMermaid`, `renderRailwayMermaid`, `renderStaticJSON`, `diffWorkflows`, `renderDiffMarkdown`, `renderDiffJSON`, `renderDiffMermaid`, etc. |
| Passing a file path to `diffWorkflows` | Get IR first: `const before = analyze(path1).single(); const after = analyze(path2).single();` then `diffWorkflows(before, after)`. |
| Passing IR to `renderDiffMarkdown` | Pass a `WorkflowDiff` from `diffWorkflows(before, after)`. |
| Omitting `after` IR from `renderDiffMermaid` | First arg is `after` IR: `renderDiffMermaid(afterIR, diff, options)`. |

---

## Workflow selection (invariants)

- `analyze(filePath)` — path is a string to a .ts file.
- `.single()` — returns IR; throws if not exactly one workflow.
- `.named('name')` — returns IR for that workflow name; throws if not found.
- `.all()` — returns array of IR.
- `.singleOrNull()` / `.firstOrNull()` — returns IR or null; use when you want safe access.

**Prefer `.singleOrNull()` or `.firstOrNull()` in tooling/scripts**; use `.single()` only when you *expect exactly one* workflow and want a hard failure on mismatch.

For options (e.g. TS config, globs), consult package types (`AnalyzeResult`, `analyze`).

---

## Output formats (canonical)

| Need | Use | Notes |
|------|-----|-------|
| Mermaid diagram | `renderStaticMermaid(ir)` or `renderEnhancedMermaid(ir, options)` | First arg is IR. |
| Railway diagram | `renderRailwayMermaid(ir, options?)` | Linear happy path with ok/err branching. First arg is IR. |
| JSON | `renderStaticJSON(ir, { pretty: true })` | For machine consumption. |
| Test matrix (markdown) | `generateTestMatrix(paths)` then `formatTestMatrixMarkdown(matrix)` | Paths from `generatePaths(ir)`. |
| Test matrix (code) | `generateTestMatrix(paths)` then `formatTestMatrixAsCode(matrix, { testRunner, workflowName })` | Generates vitest/jest/mocha test stubs. |
| Path stats | `calculatePathStatistics(paths)` | Paths from `generatePaths(ir)`. |
| Diff (markdown) | `renderDiffMarkdown(diff, options?)` | First arg is `WorkflowDiff`. |
| Diff (JSON) | `renderDiffJSON(diff, { pretty: true })` | First arg is `WorkflowDiff`. |
| Diff (Mermaid) | `renderDiffMermaid(afterIR, diff, options?)` | First arg is `after` IR, second is `WorkflowDiff`. |

For options (direction, showDataFlow, etc.), consult package types (`MermaidOptions`, `EnhancedMermaidOptions`, `JSONRenderOptions`, `RailwayOptions`, `DiffMarkdownOptions`, `DiffMermaidOptions`).

---

## Path generation

- **MUST** call `generatePaths(ir)` with IR (not file path).
- Filter paths with `filterPaths(paths, { mustIncludeStep, noLoops, maxLength })` when needed.
- Use `calculatePathStatistics(paths)` for counts and stats.

---

## Complexity

- `calculateComplexity(ir)` returns metrics (cyclomatic, cognitive, path count, max depth).
- `assessComplexity(metrics)` returns assessment; `formatComplexitySummary(metrics, assessment)` for human-readable output.

---

## Strict mode validation

- `validateStrict(ir, options)` returns a validation result; use `formatDiagnostics(result)` for human-readable output.
- **Invariant:** Strict mode expects step calls to use a **string as the first argument** (ID or name). Legacy `step(fn, opts)` or missing step IDs trigger diagnostics. For full rule list and options, consult package types (`StrictValidationResult`, `StrictRule`).
- `unnamed-trace` (slug `workflow-unnamed-trace`) warns when a workflow's OpenTelemetry span will be a bare `run`: `const checkout = createWorkflow(deps)` or an inline `run()` callback with no `name`. `ir.root.unnamedTrace` holds the call form to name, and the diagnostic's `fix` gives the exact call. Only a literal `telemetry: false` keeps a run quiet: options it can't read count as traced.
- `timeout-without-signal` (slug `step-timeout-signal`) warns when a step retries after a timeout without `signal: true`; `retry-without-predicate` (slug `step-retry-predicate`) warns when a retry has no `retryIf`/`shouldRetry`.
- `ir.root.durable` is `true` for `durable.run` workflows.

---

## Data flow and error flow

- `buildDataFlowGraph(ir)` → graph; `validateDataFlow(graph)` for validation.
- `analyzeErrorFlow(ir)` → error flow; `formatErrorSummary(errorFlow)` for readable output.

For types and options, consult package types (`DataFlowGraph`, `ErrorFlowAnalysis`).

---

## Cross-workflow analysis

- `analyzeWorkflowGraph([path1, path2, ...])` — array of file paths (not IR).
- `renderGraphMermaid(graph)` for diagram.

---

## Railway Diagrams

Generate linear happy-path Mermaid flowcharts with ok/err branching per step.

```typescript
import { renderRailwayMermaid } from 'awaitly-analyze';

const diagram = renderRailwayMermaid(ir);
const lrDiagram = renderRailwayMermaid(ir, { direction: 'LR' });
const detailed = renderRailwayMermaid(ir, {
  stepLabel: 'callee',    // 'callee' | 'stepId' | 'description'
  showRetry: true,
  showTimeout: true,
  showKeys: true,
  includeInferredErrors: true, // default: true — show errors inferred from AsyncResult return types
});

// Hide inferred errors, only show explicitly declared ones
const explicitOnly = renderRailwayMermaid(ir, { includeInferredErrors: false });
```

**First arg is IR** (not file path). Options: `direction` (`'LR'` | `'TD'`), `stepLabel`, `showRetry`, `showTimeout`, `showKeys`, `useNodeIds`, `includeInferredErrors` (default: `true`), `styles`.

---

## Workflow Diff Engine

Compare two workflow IR snapshots to detect step additions, removals, renames, moves, and structural changes.

### Diff from IR (do not pass paths)
```typescript
import { analyze, diffWorkflows, renderDiffMarkdown, renderDiffJSON, renderDiffMermaid } from 'awaitly-analyze';

const before = analyze('./v1.ts').single();
const after = analyze('./v2.ts').single();

const diff = diffWorkflows(before, after);
// diff.summary: { added, removed, renamed, moved, unchanged, structuralChanges, hasRegressions }

const markdown = renderDiffMarkdown(diff);
const json = renderDiffJSON(diff, { pretty: true });
const mermaid = renderDiffMermaid(after, diff, { direction: 'LR' });
```

### Diff options
```typescript
const diff = diffWorkflows(before, after, {
  detectRenames: true,     // default: true — match unmatched steps by callee
  regressionMode: false,   // default: false — when true, removed steps flag hasRegressions
});
```

### Renderer options
```typescript
// Markdown
renderDiffMarkdown(diff, { showUnchanged: true, title: 'My Diff' });

// Mermaid (requires after IR as first arg)
renderDiffMermaid(after, diff, { showRemovedSteps: true, direction: 'TD' });
```

### Agent rules for diff
- **MUST** pass IR to `diffWorkflows(before, after)` — not file paths.
- **MUST** pass `after` IR as first arg to `renderDiffMermaid(after, diff, options)`.
- **MUST NOT** confuse diff renderers with static renderers — `renderDiffMarkdown` takes a `WorkflowDiff`, not IR.

---

## CLI (deterministic)

```bash
# Static analysis (default: prints the diagram and writes <basename>.workflow.md next to the source)
npx awaitly-analyze ./workflow.ts
npx awaitly-analyze ./workflow.ts --no-output-adjacent  # Print only

# Output formats
npx awaitly-analyze ./workflow.ts --format=json
npx awaitly-analyze ./workflow.ts --format=xstate     # XState v6 MachineJSON for machineFromJSON and statechart tools (includes saga compensation states)
npx awaitly-analyze ./workflow.ts --format=xstate --trace=spans.json  # { definition, counts }: run counts per transition from OTLP JSON or Tempo traces
npx awaitly-analyze ./workflow.ts --format=markdown

# Control outputs
npx awaitly-analyze ./workflow.ts --types              # Generate <workflowName>.types.ts (default: off)
npx awaitly-analyze ./workflow.ts --test               # Generate test stubs (default: off)
npx awaitly-analyze ./workflow.ts --test --test-runner=jest  # Test runner: vitest (default), jest, mocha
npx awaitly-analyze ./workflow.ts --errors             # Show error nodes and saga rollback paths (default: on)
npx awaitly-analyze ./workflow.ts --no-errors          # Hide error nodes and saga rollback paths

# Diagram options
npx awaitly-analyze ./workflow.ts --direction LR
npx awaitly-analyze ./workflow.ts --keys
npx awaitly-analyze ./workflow.ts --railway

# Output files
npx awaitly-analyze ./workflow.ts --suffix=diagram  # Adjacent file name: <basename>.diagram.md
npx awaitly-analyze ./workflow.ts --html          # Generate interactive HTML
npx awaitly-analyze ./workflow.ts --write-dsl    # Write .awaitly/dsl/ folder

# Service graph of Layer.empty.add(...) chains
npx awaitly-analyze ./app.ts --services                # Mermaid: one box per .add() group, build() inputs as databases
npx awaitly-analyze ./app.ts --services --format=json  # { services, external }

# Diff: two local files
npx awaitly-analyze --diff v1.ts v2.ts

# Diff: single file vs HEAD
npx awaitly-analyze --diff src/workflow.ts

# Diff: git ref vs local
npx awaitly-analyze --diff main:src/workflow.ts src/workflow.ts

# Diff: GitHub PR (all .ts files)
npx awaitly-analyze --diff gh:#123

# Diff: GitHub PR scoped to one file
npx awaitly-analyze --diff gh:#123 src/wf.ts

# Diff with regression detection (removed steps flagged)
npx awaitly-analyze --diff v1.ts v2.ts --regression

# Diff output formats
npx awaitly-analyze --diff v1.ts v2.ts --format json
npx awaitly-analyze --diff v1.ts v2.ts --format mermaid --direction LR

# Review every workflow a change touched: per-workflow diff, regressions, new findings
# (doctor rules plus discarded-step, swallowed-step-error, throw-in-workflow),
# railway diagrams, merge risk (low | moderate | high). Compares from the merge base.
npx awaitly-analyze review                                   # working tree vs HEAD
npx awaitly-analyze review --base origin/main src/           # branch vs main, scoped to src/
npx awaitly-analyze review --base main --head HEAD --format json --fail-on-regression  # CI gate
# On GitHub: `uses: jagreehal/awaitly@analyze-v0` posts the same report as a sticky PR comment.

# Live inspector: static graph + runtime trace overlay in the browser
npx awaitly-analyze ./workflow.ts --dev            # serves http://localhost:4747
npx awaitly-analyze ./workflow.ts --dev --port=5000
# Stream real runs into it by wiring the workflow with
# onEvent: devEvents("http://localhost:4747") from awaitly-visualizer.
```

Do not invent CLI flags; consult package CLI help or README for supported options.

In `--format=xstate` output, every state matches a runtime event except one marked `meta.implicit`: an `allAsync` or `anyAsync` racer, a race, a loop, or a plain `if` or `switch`. A `step.all` operation or `step.forEach` item that runs steps of its own is a state after them, marked `meta.wrapper`, with the ids it contains in `meta.wraps`.

---

## IR node types (reference)

The analyzer produces a static IR tree. **Common** node types include: `workflow`, `step`, `saga-step`, `sequence`, `parallel`, `race`, `conditional`, `decision`, `switch`, `loop`, `stream`, `workflow-ref`, `unknown` (non-exhaustive; consult package types). An `unknown` node marks an awaited call inside a workflow callback that static analysis cannot model (e.g. a helper function or bare dep call) — it is surfaced in diagrams and via an `UNANALYZED_AWAIT` warning rather than silently dropped; fix by wrapping the async work in `step()`. Explicit `step.if()` decisions always produce a `decision` node, even when their branches contain no steps. A branch that never completes sets `consequentLeaves`/`alternateLeaves` (`"break"` or `"jump"`); a switch case records `fallsThrough` and `exits` (`{ at, afterSwitch }`). Step nodes have a string step ID (or `<missing>` if legacy form). When step options include metadata, step nodes may also have optional fields: `intent`, `domain`, `owner`, `tags`, `stateChanges`, `emits`, `calls`, `errorMeta` (see schema). **MUST NOT** assume presence or shape of a `.type` string at runtime; consult types for the current schema.
