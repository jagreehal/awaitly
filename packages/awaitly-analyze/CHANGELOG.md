# awaitly-analyze

## 0.43.0

### Minor Changes

- 1616131: Name a run with `{ name: 'checkout' }`, and its span reads `run checkout`. `run.strict` takes `name` too, `workflowName` works as an alias, and events keep their `workflowName` field.

  The analyzer and the `workflow-unnamed-trace` rule read the name as the runtime does: `name ?? workflowName`, inline spreads, `__proto__` setters and falsy literals. They report an unnamed run until you set `telemetry: false`, so you see every bare `run` span before it ships. The rule's new `emptyName` message points at an empty name that hides a named callback.

  The analyzer matches `run` by its import, through local barrels (`export { run } from "awaitly"`, `export *`). It reads `obj["key"]` like `obj.key`, follows a callback that takes the whole context (`ctx.step(...)`, `const { step } = ctx`) and step aliases, and names a bracketed dep by its full key (`deps["load-user"]`).

### Patch Changes

- Updated dependencies [1616131]
  - awaitly@7.9.0
  - awaitly-visualizer@46.0.0

## 0.42.1

### Patch Changes

- Updated dependencies [8139f38]
  - awaitly@7.8.0
  - awaitly-visualizer@45.0.0

## 0.42.0

### Minor Changes

- 53be8ad: `exploreWorkflow` in `awaitly/testing` runs your real workflow down every path.

  - Name the outcomes each dep can have. You get one run for each order and combination of them, across branches, retries, timeouts, parallel steps and rollbacks. Your `check` runs on each path, and a failure names the path.
  - It works with `run()`, `createWorkflow` and `createSagaWorkflow`, and takes no real time.
  - `step.sleep`, retry delays and timeouts can be any length, such as `"30d"`. `Duration.infinity` waits until the workflow is aborted.
  - A custom `Clock` can pick jittered delays with `pickDelay(range)`. `run()` accepts `clock` in its types.
  - In `awaitly-analyze`, `countsFromTraces` counts each run on the branch it took, so you can list the transitions your paths leave out. `meta.implicit` marks every state that emits no runtime event.

### Patch Changes

- Updated dependencies [53be8ad]
  - awaitly@7.7.0
  - awaitly-visualizer@44.0.0

## 0.41.0

### Minor Changes

- 157dedb: Every step a workflow runs reports itself, and awaitly-analyze checks its XState machines against real runs.

  awaitly:

  - Each `step.all` operation runs as the step `name.key`, with its own events and span. An operation that throws fails the run with `UnexpectedError`, as a throwing `step()` does.
  - Each `step.forEach` `run` item runs as a step under the loop id. The body's Result unwraps, so `run: (item) => deps.ship(item)` collects the values and an `err` fails the loop at that item.
  - Saga compensations emit `step_compensate` with the step they undo and the outcome.

  awaitly-analyze:

  - Diagrams and machines use the step ids the runtime reports.
  - A `step.all` operation or `step.forEach` item that runs steps of its own appears as a step after them, marked `meta.wrapper` with its contents in `meta.wraps`.
  - `meta.implicit` marks an `allAsync` or `anyAsync` racer.
  - `step.branch` arms that call steps draw those steps.
  - `traceFromEvents` reads `step_compensate` events into `compensations`.
  - A conformance suite runs fixture workflows, revives each machine with XState v6 and replays every run through it.

### Patch Changes

- Updated dependencies [157dedb]
  - awaitly@7.6.0
  - awaitly-visualizer@43.0.0

## 0.40.1

### Patch Changes

- 3fa7d2e: CommonJS TypeScript projects on `module: node16` can import all awaitly packages. `awaitly-libsql` exports `LibSqlClient`, the type of its `client` option; pass any `@libsql/client` client.

  `awaitly-durable-lambda` supports AWS's durable execution SDK 3 and adds:

  - `failureLog()` logs executions that fail or return `err(...)`.
  - `richSerdes` keeps a step's `Date`, `Map`, `BigInt`, `Buffer` and `Error` values as the types you returned.
  - `traceResults()` adds a returned error's type to its span in AWS's OpenTelemetry trace.

  To upgrade, install `@aws/durable-execution-sdk-js` 3.2 and, for tests, `@aws/durable-execution-sdk-js-testing` 1.4. With OpenTelemetry, install `@aws/durable-execution-sdk-js-otel` 2.1 and replace `new ExecutionOtelPlugin(config)` with `createOtelPluginFactory(config)`.

- Updated dependencies [3fa7d2e]
  - awaitly@7.5.2
  - awaitly-visualizer@42.0.1

## 0.40.0

### Minor Changes

- 050dcaa: Saga diagrams name each undo for the step it undoes, then the function it calls: `undo savePayee: removed`. Undos that share a helper such as `removed(Model, id)` read apart. The saga page gains a section on designing steps you can undo, from cleaning up a failed write to sending irreversible calls through an outbox.

## 0.39.2

### Patch Changes

- f9265a6: `npx awaitly-analyze` and the `node_modules/.bin/awaitly-analyze` link start the CLI. The CLI resolves the link to its own file before it decides to run.

## 0.39.1

### Patch Changes

- f8267f6: Saga diagrams follow the workflow's control flow.

  - A failed step points to the undos that may have run before it, in the order they run. Steps on two branches of an `if` or two cases of a `switch` never undo each other.
  - A step after a branch that breaks, returns or throws runs only on the other branch. Switch fallthrough carries a case's steps into the next case.
  - A step assigned to an earlier variable, `payee = await step(...)`, appears with its compensation. With `??=`, `||=` or `&&=` it sits in a conditional.
  - Steps under a labelled statement appear in the diagram, and an `if` with steps only in its `else` draws its skip path.

  `eslint-plugin-awaitly` installs on ESLint 9, with a peer range of `>=9.0.0`.

  New rule `result-no-rethrow`, in `recommended-strict`, flags a failed Result thrown again: `if (!saved.ok) throw saved.cause`. Return the failure, or map it with `err()`. `awaitly` gains the slug.

  `step-no-bare-await` and `workflow-no-dynamic-import` report only inside a workflow callback. The plugin finds callbacks through imports: `import { run as execute } from 'awaitly'`, `aw.run`, and `.run` on a workflow from `createWorkflow` or `createSagaWorkflow` all count. `result-no-floating` accepts an awaited step whose value you discard.

- Updated dependencies [f8267f6]
  - awaitly@7.5.1

## 0.39.0

### Minor Changes

- 7f8b78c: `awaitly-analyze review` reports three findings for step errors that never reach the workflow result:

  - `discarded-step`: a step promise that nothing awaits, called on its own or stored and left unused.
  - `swallowed-step-error`: a `catch` or `.catch()` around a step with a path that neither rethrows nor runs a recovery step, or a `finally` that returns over the step's error.
  - `throw-in-workflow`: a `throw` in the workflow callback, a step's thunk or an awaited promise handler, which reaches the caller as `UnexpectedError`. A throw inside `step.try` stays out.

  The review compares from the merge base of `--base` and `--head`, and the JSON report gains `changed`. The analyzer takes a `fileName` option and parses JSX for `.tsx` names.

  The GitHub Action stays quiet on pull requests that change no workflow: no comment, one line in the job summary, and it deletes its earlier comment. `comment-on` sets the lowest risk that gets a comment, and `fail-on` (`never`, `moderate` or `high`) sets the gate.

## 0.38.0

### Minor Changes

- e640d21: `Layer` builds the services your workflows use from plain factories, in explicit groups:

  ```ts
  const app = Layer.empty
    .add({ tracks: createTracks })
    .add({ users: createUsers, billing: createBilling });
  const built = await app.build({ db, cache, stripe });
  ```

  Each group sees what `build()` receives plus every earlier group, so the order you write is the order services start. `build()` asks for what no group provides. The compiler reports ordering mistakes at the `.add()` that causes them: a service added after its consumer, a service that needs one from its own group, a repeated name, or a type mismatch.

  A factory can return `err(...)` and its error joins the `build()` result. Services register cleanup with `scope.onClose`, and `close()` runs it later groups first and returns a `Result`. A failed startup cleans up what it built. `Layer` is exported from `awaitly` and tree-shakes out of bundles that don't use it.

  `awaitly-analyze --services` prints the service graph as Mermaid, with one box per group and `build()` inputs drawn as databases. The new Wiring Dependencies guide covers when to reach for `Layer` and when a plain function is enough.

### Patch Changes

- Updated dependencies [e640d21]
  - awaitly@7.5.0
  - awaitly-visualizer@42.0.0

## 0.37.0

### Minor Changes

- c41edaa: `awaitly-analyze review` checks what a `durable.run` workflow resumes by. It reports a renamed step id, a changed step `key`, a changed `step.forEach` `stepIdPattern` and a changed `step.allSettled` group key as regressions, since a run in progress matches its checkpoints by them. A rename that keeps an explicit `key` passes.

  A new **Changed deps** check lists each workflow that calls a function the change edited in another file. The review follows named, default and namespace imports through same-file bindings, and includes untracked files in a working-tree review. When the function gains a throw that escapes it and the workflow is durable, the review reports a regression: a thrown step re-runs on resume.

  Two doctor rules cover retries. `timeout-without-signal` flags a retried step whose timeout has no `signal`, so the timed-out attempt keeps running beside the retry. `retry-without-predicate` flags a retry with no `retryIf` or `shouldRetry`, since the default retries every typed error. Their slugs, `step-timeout-signal` and `step-retry-predicate`, join `awaitly/slugs`.

  `awaitly/durable-no-nondeterminism` covers `durable.run` from `awaitly/durable`. It flags time, randomness and generated ids in the run's `id`, in the callback, and in step code that runs again on resume: keys, `step.if`, `step.label`, `step.branch`, `step.race`, `step.forEach`, and `step.all` or `step.map` without a key.

  The new `awaitly-review` skill reviews a change for workflow bugs such as repeated charges, missing compensation and resume drift. It also finds code that should be a workflow and checks that a fix removes the failing path.

### Patch Changes

- Updated dependencies [c41edaa]
  - awaitly@7.4.0
  - awaitly-visualizer@41.0.0

## 0.36.0

### Minor Changes

- ed057ea: `step.allSettled(name, { key: () => op() })` runs every operation in parallel and collects every failure. You get `{ values, errors }`, with `errors` typed as the union the operations return, and those errors stay out of the run's error union. Each operation runs as step `name.key` with its own events, span, cache entry and checkpoint.

  `awaitly-analyze` draws each operation under its id, labels kept errors in Mermaid and railway diagrams, and carries the XState machine past the join.

  `match` names an arm the Result cannot produce: `match: this Result has no "GONE" error. Remove the "GONE" arm.`

  `partition` merges Results with different error types into one union.

  `awaitly/step-no-try-catch-wrap` covers bound steps in `run(deps, fn)`, such as `s.getUser(id)` and `{ getUser }`. The concurrency rules cover every `run(deps, fn)` callback, and `no-floating-result` and `require-step-id` cover `step.allSettled`.

### Patch Changes

- Updated dependencies [ed057ea]
  - awaitly@7.3.0
  - awaitly-visualizer@40.0.0

## 0.35.0

### Minor Changes

- 69d0f90: `awaitly-analyze --doctor` flags runs whose OpenTelemetry span will be a bare `run`, such as `const checkout = createWorkflow(deps)` or an inline `run()` callback, and gives you the exact call to name them. The new `workflow-unnamed-trace` slug links to the rule. The analyzer names a run after its `workflowName` option, so diagram trace counts match your spans.

  Step spans keep `code.function.name` for named helpers that call a step after an `await`, and for functions that `process.nextTick` or `Array.map` call.

  Bundlers now drop the slug table when you only import `ok` and `err`, which halves the minified size of `awaitly/result` for that import.

### Patch Changes

- Updated dependencies [69d0f90]
- Updated dependencies [41189c0]
  - awaitly@7.2.0
  - awaitly-visualizer@39.0.0

## 0.34.1

### Patch Changes

- Updated dependencies [f645097]
  - awaitly@7.1.1

## 0.34.0

### Minor Changes

- 1d11d81: OpenTelemetry metrics, span events and call sites, plus production run counts on the analyzer diagram.

  awaitly:

  - Run spans take their name from `workflowName`, the `createWorkflow` name, or a named callback. An inline arrow traces as `run`, and awaitly warns once while an SDK is recording.
  - Run and step spans carry `code.file.path`, `code.line.number`, `code.column.number` and `code.function.name` for the line that started them.
  - With a `MeterProvider` registered, awaitly records `awaitly.workflow.duration` and `awaitly.step.duration` histograms and an `awaitly.step.retries` counter.
  - Retries, timeouts, cache hits, skipped steps and decisions appear as span events.
  - `attributes` on `run()`, `createWorkflow()` and `workflow.run()` applies to every span in the run, nested runs included. `annotateSpan()` sets attributes on the current span.
  - Typed errors record an `exception` event with `exception.type` only.
  - `createWebhookHandler()` and `createEventHandler()` continue the caller's trace from `traceparent`.
  - `spanTree()` and `formatSpanTree()` in `awaitly/testing` give you span trees for inline snapshots.

  awaitly-analyze:

  - `--trace` reads OTLP JSON and Tempo traces. With `--format=xstate` it outputs `{ definition, counts }` for autovisualizer, counting each step outcome, decision branch and compensation.
  - New exports: `tracesFromSpans` and `countsFromTraces`.

- a03c4f7: Diagrams and XState output show saga rollback.

  - Mermaid draws each `compensate` callback as an undo edge, in LIFO order, with the `SagaCompensationError` path. The CLI picks Mermaid for compensated sagas, and `--no-errors` hides the rollback.
  - `--format=xstate` gives each compensation its own state. A failing step, child workflow or saga step enters the compensations recorded on the path that ran. A failed compensation lets the older ones run and ends on `compensation_failed`, matching the runtime.
  - Loops and parallel blocks roll back through an `<id>_undo` state: send `undo:<compensation>` for each completed iteration or parallel step, then `done`. `allSettled` holds rollback until every branch settles.

### Patch Changes

- Updated dependencies [1d11d81]
  - awaitly@7.1.0
  - awaitly-visualizer@38.0.0

## 0.33.0

### Minor Changes

- 7c58239: Add AWS Lambda durable functions support.

  - `awaitly-durable-lambda`: a drop-in, typed handler facade over `@aws/durable-execution-sdk-js`, with typed `context.invoke` through `durableFunction()`, `validateEvent()` for Standard Schema event validation, `replayDiagnostics()`, and typed test runners in `awaitly-durable-lambda/testing`. It works with AWS's OpenTelemetry plugin and autotel-aws through the native `plugins` option.
  - `eslint-plugin-awaitly`: `durable-no-nondeterminism`, `durable-context-scope`, `durable-callback-timeout`, and `durable-no-step-closure-mutation`, in `recommended` and as the `durable` config.
  - `awaitly-analyze`: diagrams of durable handlers, covering steps, waits, callbacks, invokes, `parallel`, `map`, child contexts, and early returns.
  - `awaitly`: `durable-*` slugs.

- f68d549: Tagged errors, and XState MachineJSON output from the analyzer.

  **awaitly:** `err()`, the error mappers (`from`, `fromPromise`, `tryAsync`, `tryAsyncRetry`, `tryAsyncBoundary`, `fromNullable`, `mapError`, `mapTry`, `mapErrorTry`, `bimap`), `step.try`, `step.fromResult`, `step.fromNullable`, `onTimeout` and `catchUnexpected` take tagged errors: a `{ type }` object or a `TaggedError`. Workflow `errors: ["X"]` declarations add `{ type: "X" }` to the error union.

  ```ts
  // before
  return err("NOT_FOUND");
  step.try("parse", parse, { error: "PARSE_FAILED" });
  catchUnexpected: () => "UNEXPECTED";

  // after
  return err({ type: "NOT_FOUND" });
  step.try("parse", parse, { error: { type: "PARSE_FAILED" } });
  catchUnexpected: () => ({ type: "UNEXPECTED" });
  ```

  Compare errors with `error.type === "NOT_FOUND"`. `match` arms keep their keys.

  **awaitly-visualizer:** `KrokiError`, `ExportUrlError`, `DiscordError`, `WebhookError`, `SlackError`, `NotifyError`, `FlushError` and `StringifyError` use `{ type }` objects, and renderers label errors by their `type`.

  **awaitly-analyze:** `renderMachineJSON(ir)` and `awaitly-analyze --format=xstate` emit XState v6 MachineJSON. Steps invoke their deps, parallel branches run as regions, decisions and races become events, loops iterate until `done`, and errors lead to a `failed` state that lists their tags.

### Patch Changes

- Updated dependencies [7c58239]
- Updated dependencies [f68d549]
  - awaitly@7.0.0
  - awaitly-visualizer@37.0.0

## 0.32.1

### Patch Changes

- 360e7b4: Support TypeScript 7 projects. The analyzer now uses the compiler bundled with ts-morph, so deps-first error inference reads step errors from type information.

## 0.32.0

### Minor Changes

- 9a12606: Add `awaitly-analyze review` and a GitHub Action (`uses: jagreehal/awaitly@analyze-v0`). The review covers every workflow a change touched: a structural diff, removed steps and blocks, new doctor findings, error type changes and a railway diagram of the new version. It posts one sticky PR comment with a merge-risk verdict and writes the same report to the job summary. Run it locally with `awaitly-analyze review --base origin/main`.

### Patch Changes

- 75a1c49: `awaitly-analyze` reads a dependency's errors from its call signature with the TypeScript checker, so deps-first `run(deps, fn)` steps pick up errors from `typeof fn` references, imported error classes, named unions and every overload. The text parser covers projects without a checker.

  `workflow-callback-shape` supports deps-first `run(deps, (s, context?) => ...)` and checks only `run` calls. Related rules read step aliases from the deps-first context parameter and match quoted property names.

## 0.31.2

### Patch Changes

- Updated dependencies [9bc63bf]
  - awaitly@6.2.0
  - awaitly-visualizer@36.0.0

## 0.31.1

### Patch Changes

- f1dd5c7: Detect steps awaited inline as call arguments. `s.validateUser(await s.getUser('1'))` produces both `getUser` and `validateUser` nodes in evaluation order, each with its error edges.

## 0.31.0

### Minor Changes

- 9764683: Bound `s.getUser()` steps inherit the dep's Result error union, so diagrams draw `-->|err|` branches without an explicit `errors` option. The CLI writes `<basename>.workflow.md` next to the source by default (`--no-output-adjacent` to print only) and `--types` is opt-in. `--trace` keeps each `step.forEach` iteration as its own node, so `cache-hit`, `success`, and `aborted` iterations colour separately.

## 0.30.2

### Patch Changes

- 8f6e419: `step.retry` and `step.withTimeout` accept `errors: [...]`, so a tag raised by a custom `onTimeout` handler or an attempt can be declared on the call itself.

  Static analysis reads a `step.forEach` `run` body that is `step.retry` or `step.withTimeout` as that helper, keeping its retry or timeout policy on the loop body and inferring its errors from the dep signature. Mermaid labels a `step.forEach` with its loop id, `stepIdPattern`, and `max` bound, draws the `IterationLimitError` exit for a bounded loop, includes backoff on retry nodes, and emits only the style classes a diagram uses.

- Updated dependencies [8f6e419]
  - awaitly@6.1.0
  - awaitly-visualizer@35.0.0

## 0.30.1

### Patch Changes

- Updated dependencies [3d332a8]
- Updated dependencies [7e8fdfd]
- Updated dependencies [7e8fdfd]
  - awaitly@6.0.0
  - awaitly-visualizer@34.0.0

## 0.30.0

### Minor Changes

- 94bef4c: Per-iteration checkpoints for `step.forEach`, crash retry on resume, and static analysis of `durable.run`.

  ## awaitly

  **`step.forEach` iterations each get their own checkpoint.** A step written inside a
  forEach callback now keys by its iteration, so a resume skips the items that already
  completed and re-runs only the rest. `stepIdPattern` names the iteration for both the
  diagram and the checkpoint, nested loops concatenate, and the scope is held per run so
  concurrent runs stay independent. The same scoping applies to `step.try`,
  `step.fromResult`, `step.withFallback`, and `step.withResource`; the `step.item` form
  passes its inner handler the persisted workflow step, so completed items are durable
  straight away.

  **`resumeFailedSteps` decides what a resume restores.** A step that failed by _throwing_
  recorded a crash — the worker died, the socket dropped — while a step that failed with a
  typed `err` reached a decision. The new default, `'crashed'`, retries thrown failures and
  keeps typed errors decided; `'all'` restores every failed step, as before.

  **`step.retry` and `step.withTimeout` are durable under `durable.run`.** They now
  checkpoint by id (and by forEach iteration) whenever steps are being persisted, so a
  retried step is skipped on resume, while keeping their uncached behaviour against a plain
  cache. A restored crash also keeps its cause, so a resumed failure still names what went
  wrong.

  **`durable.run` accepts the stores shipped for it.** The new `DurableStore` type, exported
  from `awaitly/durable`, is the contract the awaitly-mongo, awaitly-postgres, and
  awaitly-libsql adapters implement, so `durable.run(deps, fn, { store: mongo(url) })`
  typechecks directly.

  Breaking: the `resumeFailedSteps` and `step.retry` defaults change what an existing
  workflow does on resume, and forEach checkpoints written by an earlier version re-run once.

  ## awaitly-analyze

  **`durable.run()` is discovered**, including through an alias, and diagrams like `run()`.
  **`runWithState` diagrams like `run`.** **Steps in the deps-first form are named by their
  id** for both callback shapes — bound steps (`run(deps, async (s) => s.loadBatch())`) and
  the workflow form (`run(deps, async ({ step, deps }) => step("loadBatch", ...))`).

  **Workflows get a readable name**, taken from the enclosing function, then a string-literal
  durable `id`, and only then `run@file:line`. **The generated types file agrees with the
  diagram**: its error union is built from declared errors, per-step `errors: [...]`, and the
  dependency Result error types, with unions split and literals normalized.

  Note: generated `*.types.ts` filenames follow the workflow name, so a committed one may be
  written under a new name.

### Patch Changes

- Updated dependencies [94bef4c]
  - awaitly@5.0.0
  - awaitly-visualizer@33.0.0

## 0.29.3

### Patch Changes

- Updated dependencies [7d25be3]
  - awaitly@4.5.1

## 0.29.2

### Patch Changes

- Updated dependencies [de708b1]
  - awaitly@4.5.0
  - awaitly-visualizer@32.0.0

## 0.29.1

### Patch Changes

- 2655501: Stop widening error literals, type-check timeout errors, drop the cause parameter from `Result`, match mixed error unions, lint deps bypasses, and fail empty diagrams.

  ## `awaitly`

  **`err()` was destroying discriminants.** Its error type parameter was not `const`, so an error object inferred as its widened shape:

  ```ts
  err({ type: "NOT_FOUND", id }); // was: Err<{ type: string; id: string }>
  ```

  Any dependency without an explicit return annotation therefore produced `result.error.type: string` — no narrowing, no exhaustive `switch` — and `as const` was the only way to get the literal back. The `err()` docblock already documented the literal behaviour, so the docs described something that did not happen. `err()` now takes a `const` type parameter.

  The same `as const` tax applied to every other error-producing helper. `from`, `fromPromise`, `tryAsync`, `fromNullable`, `mapError`, `mapTry`, `mapErrorTry`, and `tryAsyncRetry` now take `const` error parameters, so error mappers keep their literals without a caller-written assertion:

  ```ts
  tryAsync(
    () => charge(amount),
    (cause) => ({ type: "CHARGE_FAILED", cause })
  );
  // error type is { readonly type: 'CHARGE_FAILED'; readonly cause: unknown }
  ```

  `step.try`, `step.fromResult`, `step.fromNullable`, `catchUnexpected`, and `errors: [...]` already had `const` parameters and are unchanged.

  **Breaking:** inferred error literals now carry `readonly` modifiers, so an inferred error object holding an array is a readonly tuple and will not assign to a mutable `string[]`. Annotating the function's return type — the documented pattern — makes the error contextual and avoids this. The `Mutable<E>` unwrapper that would strip the modifiers was deliberately not applied: it flattens `Error` and `TaggedError` instances into structural objects, a worse and far more common regression.

  **Hover noise:** `run()` and `createWorkflow()` declared `NoInfer<E>` in their _return_ types. Return positions are not inference sites, so this was display-only, and it rendered as `Result<User, UnexpectedError | NoInfer<UserNotFound>, unknown>`. The wrapper is gone from those return types; the `NoInfer` guards on `onError`, `onEvent`, and `step` — which do pin `E` against an annotated callback parameter — are unchanged.

  Docstrings and documentation that taught the now-unnecessary `as const` have been updated, including a troubleshooting section and a `step()` aside that asserted the opposite of current behaviour.

  **Follow-up:** `const` alone does not produce literal inference through a _callback's return position_, and the behaviour differs by compiler — TypeScript 6.x infers the literal from `const E` while 5.9 widens to `string`. Object literals were fine either way; bare strings were not, so `tryAsync(fn, () => 'FETCH_ERROR')` still widened on the compiler this package actually depends on. The error parameters of `from`, `fromPromise`, `tryAsync`, `fromNullable`, `mapError`, `mapTry`, `mapErrorTry`, `tryAsyncRetry` and `tryAsyncBoundary` are now `const E extends ErrorValue`, where the new exported `ErrorValue` is `unknown` written out as a union of its constituents — it accepts exactly what `unknown` accepts, and the spelling is what restores literal inference.

  **`step.withTimeout` now type-checks its timeout error.** `TimeoutOptions.error` was `unknown` and `TimeoutBehavior`'s function form returned `unknown`, so a custom timeout error never reached the result union — the documented example produced a workflow whose error type did not mention the timeout at all. Both are now generic over the timeout error, and `step.withTimeout` constrains it to the workflow's error union the same way `step.try` does:

  ```ts
  const workflow = createWorkflow({ apiCall }, { errors: ["API_TIMEOUT"] });
  await workflow.run(async ({ step, deps }) =>
    step.withTimeout("apiCall", () => deps.apiCall(), {
      ms: 5000,
      onTimeout: () => "API_TIMEOUT", // in the union; an undeclared tag is now a compile error
    })
  );
  ```

  **Breaking:** a custom timeout error whose tag is not in the workflow's error union no longer compiles. Declare it with `errors: [...]`. The `'error'`/`'option'`/`'disconnect'` behaviours are unchanged.

  **`Result` and `AsyncResult` now take two type parameters, not three.** The third was the cause type, and it was the reason every hover ended in a stray `, unknown` — TypeScript never elides a trailing type argument, even when it equals the default, so `Result<User, UserNotFound>` printed as `Result<User, UserNotFound, unknown>` no matter how it was written:

  ```ts
  // before
  Result<User, UnexpectedError | NoInfer<UserNotFound>, unknown>;
  // after
  Result<User, UnexpectedError | UserNotFound>;
  ```

  `Err<E, C = unknown>` keeps its cause parameter, so `err(error, { cause })` still infers the cause type and `ExtractCause`/`CauseOf` still read it off an `Err`. What changes is that a value widened to a `Result` no longer carries the type — and since annotating a function's return type is exactly such a widening, this was already the case for essentially all real code: `AsyncResult<User, 'NOT_FOUND'>` had a cause of `unknown` before this change too. The `cause` value is untouched at runtime.

  **Breaking:** `Result<T, E, C>` and `AsyncResult<T, E, C>` no longer accept a third argument — drop it. The `err` handlers of `match`, `tapError`, `mapError` and `unwrapOrElse` receive `cause: unknown` rather than a typed cause; narrow it at the point of use, or read it off the `Err` before widening.

  **`matchError` now handles unions that mix string tags and `TaggedError` classes.** awaitly supports both error shapes, so this union is a natural thing to write:

  ```ts
  const getUser = async (
    id: string
  ): AsyncResult<User, "NOT_FOUND" | ValidationError> => {
    /* … */
  };
  ```

  Nothing could match it exhaustively. `matchError` was constrained to `E extends string`, `TaggedError.match` takes only tagged classes, and the `Match` pipeline is keyed on `_tag` objects — so a mixed union fell between all three and left `instanceof` chains as the only option. A `switch` could not close the gap either: `case ValidationError:` compares the error against the _constructor_, which never matches an instance.

  Handlers are now keyed by tag, where a bare string is its own tag and anything else is keyed by its `type` (falling back to the deprecated `_tag`). The matched member arrives narrowed, so a class's props are reachable without an `instanceof` check:

  ```ts
  const message = matchError(result.error, {
    NOT_FOUND: () => "User not found",
    FETCH_ERROR: () => "Fetch error",
    ValidationError: (e) => `Bad input: ${e.userId}`, // e is ValidationError
    UnexpectedError: (e) => `Unexpected: ${e.message}`,
  });
  ```

  Exhaustiveness is still enforced — a missing handler is a compile error, and a misspelled tag reports `Did you mean to write 'ValidationError'?`.

  This is additive. `MatchErrorHandlers<E, R>` keeps adding the `UnexpectedError` key, so string-only unions type exactly as before, and an unmatched tag at runtime now throws a named error instead of `undefined is not a function`.

  ## `eslint-plugin-awaitly`

  New lint rule: `awaitly/step-no-deps-bypass`.

  A workflow can register dependencies and then call the module-level functions anyway:

  ```ts
  const wf = createWorkflow("checkout", { validateCart, chargeCard });

  wf.run(async ({ step }) => {
    // registered as a dep, called directly — deps is now just a name registry
    const cart = await step("validateCart", () => validateCart(input));
  });
  ```

  This compiles, runs, and passes its tests. What it silently loses is injection: `wf.run(fn, { deps: mockDeps })` has no effect on that step, so the test double never runs and the DI story is only true on paper. Nothing in the type system catches it, because the deps object is still well-typed and still drives the inferred error union.

  The rule reports a bare call to any registered dep name inside a workflow callback and points at `deps.<name>(...)`. It covers `createWorkflow`, `createSagaWorkflow`, and the deps-first `run(deps, fn)` form, where the bound steps parameter (`s.fn(...)`) counts as correct. Dep names shadowed by a callback parameter are left alone, and a deps object assembled with a spread is skipped, since its keys cannot be enumerated statically.

  Enabled in both `recommended` and `recommended-strict`. The slug `step-no-deps-bypass` joins the shared spine in `awaitly/slugs`.

  ## `awaitly-analyze`

  Fix two defects that let `--assert-diagrammable` pass on a workflow the analyzer could not read.

  **The named-run overload was invisible.** `run` is overloaded: the callback comes first in `run(fn)`, but second in `run('run-id', fn)`. Invocation discovery took `args[0]` unconditionally, so the named form handed the analyzer a string literal instead of the callback. The workflow was still discovered and its dependencies resolved, so the output looked plausible while every step was missing:

  ```ts
  // Diagrammed correctly
  wf.run(async ({ step, deps }) => {
    await step("validateCart", () => deps.validateCart(cart));
  });

  // Reported six dependencies and zero steps
  wf.run("checkout", async ({ step, deps }) => {
    await step("validateCart", () => deps.validateCart(cart));
  });
  ```

  The callback is now selected by shape: an inline function wins, otherwise the first non-string argument, which keeps `run(handler)` and `run('run-id', handler)` working where the callback is passed by identifier.

  **An empty diagram scored 100/100.** `computeDiagrammability` returned `score: 100, deterministic: true` whenever a workflow produced no flow nodes. Combined with the above, `--assert-diagrammable` exited 0 on every named-run workflow, and `--doctor` reported "fully diagrammable" about a diagram with nothing in it. A workflow that resolves to no nodes now reports a new `empty-diagram` issue with `deterministic: false` and `score: 0`, so the CI gate fails and says why.

- Updated dependencies [2655501]
  - awaitly@4.4.0
  - awaitly-visualizer@31.0.0

## 0.29.0

### Minor Changes

- 8295850: A DX pass over retry ergonomics, saga rollbacks, Standard Schema typing, and static-analysis output.

  ## `awaitly`

  ### Standard Schema without a peer dependency

  `StandardSchemaV1` is now copied into the package instead of imported from `@standard-schema/spec`. The optional peer resolved for nobody, so `pnpm add awaitly` could fail typechecking with `Cannot find module '@standard-schema/spec'` unless the consumer had `skipLibCheck` on. Structural compatibility with the real package is still asserted in `standard-schema.test-d.ts`.

  ### Retry options speak the same language everywhere

  `retry()` policies and per-step `retry` options now accept the same aliases:

  | Policy (`retry()`) | Step (`step(..., { retry })`) |
  | ------------------ | ----------------------------- |
  | `delay`            | `initialDelay`                |
  | `retryIf`          | `shouldRetry`                 |

  `retryIf` / `shouldRetry` also receive the 1-indexed attempt number. Invalid `attempts` or delay values now throw at configuration time instead of failing silently.

  ### Saga compensations can return Results

  `compensate` may return a `Result`. An `err` counts as a failed rollback and lands in `SAGA_COMPENSATION_ERROR`, exactly like a throw — so `compensate: (p) => deps.refund(p.id)` works with no wrapper. Void returns are unchanged.

  ## `awaitly-analyze`

  ### Portable generated types

  `--types` now emits portable return and input types (no `[object Object]`, no checker-internal names) and unwraps `Promise<T>` to `T` in generated output. Anonymous `run()` calls get compilable `.types.ts` files, and workflow names are sanitized into valid type/file identifiers.

  ### Saga compensation in Mermaid

  `showSagaCompensations: true` renders saga error entry points, LIFO compensation order, and rollback failure paths. Five new analyzer-showcase fixtures cover run-level policies, step metadata, cancelled runs, resumed runs, and saga rollback.

### Patch Changes

- Updated dependencies [8295850]
  - awaitly@4.3.0
  - awaitly-visualizer@30.0.0

## 0.28.2

### Patch Changes

- Updated dependencies [a2c8cf1]
  - awaitly@4.2.0
  - awaitly-visualizer@29.0.0

## 0.28.1

### Patch Changes

- Updated dependencies [35721d1]
  - awaitly@4.1.0
  - awaitly-visualizer@28.0.0

## 0.28.0

### Minor Changes

- da2f3e3: A DX pass over imports, error unions, and static analysis. The theme: a user reaching for `as const`, a cast, or a restated error list is a library problem, so each of those is removed rather than documented.

  ## Four entry points instead of thirteen

  | Entry             | Carries                                                                               |
  | ----------------- | ------------------------------------------------------------------------------------- |
  | `awaitly`         | Results, `run`, `createWorkflow`, steps, resources, batching, policies                |
  | `awaitly/result`  | Result-only size guarantee                                                            |
  | `awaitly/durable` | durable execution, persistence, sagas, human-in-the-loop, streaming, webhooks, engine |
  | `awaitly/testing` | harness code, kept out of production bundles                                          |

  Nine subpaths are removed. Every export they carried is still published — `run`/`workflow`/`reliability` → `awaitly`, and `persistence`/`saga`/`hitl`/`streaming`/`webhook`/`engine` → `awaitly/durable`. `awaitly` still re-exports nothing from `awaitly/durable`, so CommonJS and non-tree-shaking consumers don't pull the production graph in through the front door.

  ## No more `as const` on declared errors

  ```diff
  - createWorkflow("checkout", deps, { errors: ["NOT_FOUND"] as const })
  + createWorkflow("checkout", deps, { errors: ["NOT_FOUND"] })
  ```

  The option's type parameter is now a `const` type parameter — the same modifier `Deps` already used — so the literals survive without help.

  ## `any` / `anyAsync` require a non-empty array

  The parameter is a non-empty tuple, so an empty array is a compile error and `EmptyInputError` is gone from both return types. Deleting an error case beats declaring one: there is one fewer failure mode to handle, and the mistake is caught before it ships. The runtime guard remains for JavaScript callers.

  Code passing a `Result[]` typed as a plain array rather than a literal or tuple needs a non-empty tuple type or a length check, since TypeScript cannot tell whether such an array has elements.

  ## A rejected promise is unexpected, not a declared error

  A rejection is a thrown exception, and `catchUnexpected` / `UnexpectedError` already exist for those. `allAsync` and `anyAsync` were catching rejections and reporting `PromiseRejectedError`, which put a failure nobody modelled into every caller's union — and because a step's errors must belong to the workflow's declared union, the documented race did not type-check without a cast:

  ```diff
  - const fastest = await step.race("cacheRace", () =>
  -   anyAsync([deps.cacheA(), deps.cacheB()]) as AsyncResult<string, "MISS">
  - );
  + const fastest = await step.race("cacheRace", () => anyAsync([deps.cacheA(), deps.cacheB()]));
  ```

  `anyAsync` also stops letting a rejection hide a real error. It races, so a thrown racer simply loses and the others still compete. But when every racer failed it reported whichever settled _first_, so a thrown racer could mask another racer's modelled error depending on timing. A modelled failure now always wins, and the exception propagates only when every racer threw.

  `allSettledAsync` is unchanged and still reports `PromiseRejectedError` per item — telling you every outcome is what it is for. The type, constant, and guard stay exported.

  Code matching on `PROMISE_REJECTED` from `allAsync` or `anyAsync` needs a `try`/`catch`, or to handle `UnexpectedError` inside a workflow.

  ## Resume safety: `onBeforeStep` and step-order drift

  Bound step keys are position-derived (`getUser`, `getUser#2`, …), so inserting or reordering a dep call shifted every later suffix — a resumed run could read a _different_ step's checkpoint under the same key and continue with the wrong value. Avoiding that relied on remembering to bump `version`.

  Snapshots now record the executed step order, and a mismatched resume fails with `WorkflowShapeDriftError` instead of replaying. The new `onBeforeStep(stepKey, workflowId, context, info)` fires before each step, including one about to be served from cache or a snapshot and before that value is read — the only point where a stale checkpoint can still be rejected, since `onAfterStep` never fires for a replayed step.

  ## Branch ids are derived, so two lint rules are gone

  The analyzer derives a stable id from a branch's own expression (`user.isPremium` → `user-is-premium`), so raw `if` / `for...of` stay diagrammable. That was the entire reason `workflow-prefer-step-if` and `workflow-prefer-step-foreach` existed; both are removed, along with their entries in `recommended` and `strict`. Configs that set either rule explicitly must drop the entry, since ESLint errors on unknown rule names.

  Derivation is deliberately conservative: every operator encodes to a distinct word, and an expression it cannot encode losslessly (calls, arithmetic) yields no id and the node stays unlabelled. These ids identify branches in diagrams and graph validation, so being injective matters more than covering every expression.

  ## `step.race` is diagrammed as it is actually called

  The analyzer only matched `step.race([...])` and `step.race({...})` — shapes the runtime never accepted and that `require-step-id` rejects, since it wants a string first argument. The real signature is `step.race(name, operation)`, a scope wrapper whose racers come from what the callback runs. Given that, the analyzer produced a race node with **zero children**, so every real race rendered as an empty fork-and-join. Both dead branches are removed.

  Two gaps kept the documented pattern from rendering even once the signature was recognised:

  - `anyAsync([a(), b()])` produced no children when its racers were invoked directly, missing the implicit-step fallback `allAsync` already had.
  - A cast hid the expression under it, and `() => anyAsync([...]) as AsyncResult<T, E>` was the usual way to absorb the extra error types. Parentheses, `as`, and `!` are now unwrapped wherever a callback is analyzed, so this applies to every construct rather than just races.

  A race scope now carries its `name`, and wrapping `anyAsync` reports one race instead of nesting a race inside a race.

  ## A child workflow passed as a dep is shown as a workflow reference

  Passing a child workflow as a dep — `enrichUser: (id) => childWorkflow.run(fn)` — is how the child's errors join the parent's union, so it is the composition worth reaching for. But the reference sits in the deps object rather than the callback, and only the callback was scanned for `<x>.run(...)`, so calling that dep drew a plain step.

  Dependencies now carry `workflowRef`, and a step calling one renders as a reference and counts toward `workflowRefCount`. Detection runs before policy unwrapping, so `retry(() => child.run(fn))` is still recognised; only a plain `<identifier>.run` / `.runWithState` is matched.

  Relatedly, `step.workflow` cannot widen a parent's error union — `E` is fixed before the callback is typed and TypeScript cannot infer it back out of a callback body — so its JSDoc claim that the child's errors flow in was false. It now documents what it does and points at the dep pattern.

  ## Inferred and declared step errors read alike

  A step's errors are inferred from its dep's return type when `errors` is not passed, but they arrived as TypeScript writes them — `"NOT_FOUND"`, quotes included — while a declared `errors: ["NOT_FOUND"]` arrived bare. The same step rendered differently depending on whether the author restated something the types already knew. Inferred names are now unquoted. Errors containing a delimiter are still not split: a dep failing with `"A|B"` stays one error.

  This is what makes the redundant per-step `errors` option safe to drop from examples; it remains supported as an assertion.

### Patch Changes

- Updated dependencies [75a016e]
- Updated dependencies [da2f3e3]
  - awaitly@4.0.0
  - awaitly-visualizer@27.0.0

## 0.27.1

### Patch Changes

- Updated dependencies [327f227]
  - awaitly@3.0.0
  - awaitly-visualizer@26.0.0

## 0.27.0

### Minor Changes

- e13d94e: The canonical core: 36 entry points become 4, one way to write everything.

  **Breaking — entry points.** The exports map is now exactly:

  | Entry              | Contents                                                                                                                                                                                                                                                                        |
  | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `awaitly`          | The front door: Result primitives, `run()` + step engine, per-dep policies, `TaggedError`, pre-built errors, pattern matching (`Match`, `matchValue`), durations, circuit breaker, rate limiting, cache, singleflight, declarative conditionals (`when`/`unless`), slug runtime |
  | `awaitly/result`   | The size guarantee: Result primitives only — the whole entry minifies under ~10KB with zero bundler trust required                                                                                                                                                              |
  | `awaitly/workflow` | The production tier: `createWorkflow`, durable execution, persistence, human-in-the-loop, sagas, streaming, webhooks, engine, resources, batching                                                                                                                               |
  | `awaitly/testing`  | Test utilities                                                                                                                                                                                                                                                                  |

  Migration map for removed sub-paths: `result`/`run`/`core`/`errors`/`tagged-error`/`match`/`duration`/`circuit-breaker`/`ratelimit`/`cache`/`singleflight`/`policies`/`conditional`/`slugs` → `awaitly`; `durable`/`persistence`/`engine`/`hitl`/`saga`/`streaming`/`webhook`/`resource`/`batch` → `awaitly/workflow`. Resume-state versioning/migration helpers (`createVersionedState`, `createKeyRenameMigration`, `composeMigrations`, etc.) are exported from `awaitly/workflow`. Deleted without absorption: `flow`, `functional` (pipe/compose), `bind-deps`, `resolver`, `diagnostics`, `reliability` (umbrella), `otel`/`fetch`/`adapters` (future ecosystem packages), and the Schedule combinators from `awaitly/retry` (name clashes with Result combinators; per-dep policies cover retry/timeout).

  **Breaking — the `Awaitly` namespace object is removed**, along with root re-exports of `pipe`/`flow`/`compose`. One way to write it: named imports. The namespace was also the single biggest tree-shaking defeat — a runtime object holding every export materializes the whole module graph in every consumer bundle.

  **Bundle size — the claim is now enforced, not incidental.** dist ships unminified ESM (pre-minifying stripped `@__PURE__` annotations and rewrote patterns into unshakeable forms — that single setting cost every bundler consumer ~27KB on minimal imports). With the namespace gone, error classes PURE-annotated, and `run.strict` assembled without top-level mutation: `import { ok, err, isOk, isErr } from 'awaitly'` tree-shakes to ~4.6KB minified; the same from `awaitly/result` is ~3.3KB; `run` + policies is ~32KB. CI enforces all of these budgets.

  **One error model, one `match`.** The discriminant is `type` everywhere: string errors are unit variants matching themselves, tagged objects match on `type`, and `TaggedError` instances now expose `type` as the canonical discriminant (`_tag` remains as a deprecated alias through the migration window). `match(result, { ok, USER_NOT_FOUND, TimeoutError, UnexpectedError })` is exhaustive over the inferred union and dispatches across all shapes; the two-arm `{ ok, err }` form remains as the catch-all.

  **Per-dependency policies: `retry`, `timeout`, `fallback`.**

  - Policies are value-level function wrappers declared in the deps object — call sites stay pristine: `charge: retry(timeout(charge, 5000), { attempts: 3 })`.
  - Exact error-union math: `retry` preserves the union (the last failure propagates), `timeout` adds `TimeoutError`, `fallback` consumes the base union leaving only the handler's errors.
  - Plain (non-Result) functions are valid inputs: values normalize to `ok()`, throws keep throwing and surface as `UnexpectedError` at the run/workflow layer.
  - Wrappers preserve the base function's name, so workflow events and diagrams keep showing the dep name.
  - Exported from `awaitly`: `retry`, `timeout`, `fallback`, plus `RetryPolicyOptions`, `PolicyFn`, `PolicyDelay` types.

  **awaitly-analyze** — policy-aware static analysis, plus the diagrammability gate and runtime trace overlay:

  - Policy chains are read structurally from the deps literal: the analyzer unwraps to the base function for type extraction (error inference no longer depends on resolving wrapper generics), records the chain on `DependencyInfo.policies` (innermost first), and applies the same error-union math — diagrams can state "this edge retries 3× with a 5s timeout" as fact.
  - Diagrammability verdict with an `--assert-diagrammable` CI gate, and a runtime trace overlay that draws the executed path over the static skeleton.

  **eslint-plugin-awaitly** — always-on rules steering raw control flow (`if`/`throw`/`try`) toward the first-class constructs (`match`, tagged errors, `when`/`unless`).

- 0f9e169: Per-dependency policies: `retry`, `timeout`, `fallback`.

  **awaitly**

  - Policies are value-level function wrappers declared in the deps object — call sites stay pristine: `charge: retry(timeout(charge, 5000), { attempts: 3 })`.
  - Exact error-union math: `retry` preserves the union (the last failure propagates), `timeout` adds `TimeoutError`, `fallback` consumes the base union leaving only the handler's errors.
  - Plain (non-Result) functions are valid inputs: values normalize to `ok()`, throws keep throwing and surface as `UnexpectedError` at the run/workflow layer.
  - Wrappers preserve the base function's name, so workflow events and diagrams keep showing the dep name.
  - Exported from `awaitly` and `awaitly/run`: `retry`, `timeout`, `fallback`, plus `RetryPolicyOptions`, `PolicyFn`, `PolicyDelay` types.

  **awaitly-analyze**

  - Policy chains are read structurally from the deps literal: the analyzer unwraps to the base function for type extraction (error inference no longer depends on resolving wrapper generics), records the chain on `DependencyInfo.policies` (innermost first), and applies the same error-union math — diagrams can state "this edge retries 3× with a 5s timeout" as fact.

- df3c0a2: The graph contract and the live inspector: the static diagram, the runtime, and the visualizer now share one identity, and you can watch real runs paint the graph.

  **awaitly — core decision events.** `step.if` / `step.label` emit a `decision` event (`decisionId`, `label`, `branch`, `value`) through the standard `onEvent` stream — no `trackIf` instrumentation needed to see which branch fired. `step.branch` owns arm execution, so it emits a _scoped_ decision (`phase: "start"` before the arm, `phase: "end"` with duration after, emitted even when the arm throws) — visualizers nest the arm's steps inside the taken branch.

  **awaitly — strict graph validation (`graph` option).** Pass a declared workflow graph — the `WorkflowDiagramDSL` from awaitly-analyze or a plain list of ids — to `run()` or `createWorkflow` (creation-time, overridable per run). Any runtime step or decision id not in the graph fails the workflow immediately, so the diagram is guaranteed to match what actually runs. Ids with `{placeholder}` segments (e.g. `item-{i}`) match any value in that slot. Enforced across the full helper surface, including the independently-implemented `step.try`, `step.fromResult`, `step.withFallback`, and `step.withResource`.

  **One identity contract.** DSL state ids are the semantic ids authored in the code — `step()`'s literal first argument and `step.if()`'s decision id — so analyzer output works directly as the `graph` option and matches runtime event `name`s. Literal cache keys are carried on the new `WorkflowDiagramState.key`; snapshot-driven highlighting matches `currentStepId === (state.key ?? state.id)`. All state ids are collision-safe (`#2` suffixing, `start`/`end` reserved).

  **awaitly-analyze — no silent drops.** An awaited call static analysis can't model now surfaces as a real `unknown` node in the IR plus an `UNANALYZED_AWAIT` warning, instead of vanishing from the diagram. Explicit `step.if` decisions always produce a decision node, even with step-free branches.

  **awaitly-analyze — trace layer.** `traceFromEvents` captures decisions (branch taken) and retry counts; `renderStaticMermaidWithTrace` overlays evaluated decision diamonds alongside step statuses — whole shape visible, executed path painted.

  **awaitly-analyze — `--dev`, the live inspector.** `awaitly-analyze ./workflow.ts --dev` starts a zero-dependency dev server (SSE, no WebSocket setup): it analyzes and watches the file, serves the full static graph, and accepts runtime event streams at `POST /events`. Each run appears in a run bar with its trace overlaid — executed steps colored by status, decisions highlighted, untouched nodes greyed.

  **awaitly-visualizer — `devEvents`.** Wire `onEvent: devEvents("http://localhost:4747")` and every run streams itself into the inspector. Batched per microtask, fire-and-forget, and crash-proof: fetch failures and serialization failures (cyclic context, BigInt) are swallowed — the inspector is a dev convenience, never a dependency. The runtime IR builder also consumes core decision events directly: `step.branch` arms nest inside the taken branch, `step.if` renders as a decision marker with the untaken branch visible.

### Patch Changes

- Updated dependencies [e13d94e]
- Updated dependencies [0f9e169]
- Updated dependencies [df3c0a2]
  - awaitly@2.0.0
  - awaitly-visualizer@25.0.0

## 0.26.0

### Minor Changes

- 6789deb: Deps-first `run(deps, fn)` with auto-bound steps and automatic error inference.

  **awaitly**

  - New `run(deps, fn)` form: pass your functions as the first argument and compose through the bound steps object — `run({ getOrder, getUser }, async (s) => s.getOrder(id))`. No type parameters, no string step IDs, no thunks; the result's error union is inferred from the deps object.
  - Plain (non-Result) functions are valid deps: values pass through, throws become `UnexpectedError`, enabling incremental adoption from plain async/await.
  - `createWorkflow` parity: workflow callbacks receive the same bound steps object as `steps` — `workflow(async ({ steps }) => steps.getUser(id))` — routed through the cached step so caching and resume apply.
  - Loop safety: repeat invocations of the same dep auto-suffix the step key (`getUser`, `getUser#2`, ...). Previously a workflow loop calling the same dep twice silently returned the first cached result.
  - `ErrorOf`/`ErrorsOf` now correctly yield `never` (instead of `unknown`) for plain non-Result functions.
  - New exports: `BoundSteps` (awaitly, awaitly/run) and `WorkflowSteps` (awaitly/workflow).

  **awaitly-analyze**

  - Detects the deps-first forms as steps with the dep key as step ID: `s.getOrder(id)`, destructured `({ getOrder }) => getOrder(id)`, renamed bindings, workflow `({ steps })`, and nested `({ steps: { getUser } })`. The deps object passed to `run(deps, fn)` is captured for dependency and error-type resolution, so deps-first workflows visualize with full fidelity.
  - Internals: step-method detection is now a dispatch table, and the static analyzer is decomposed into concern modules (discovery, bindings, step-options, deps-types). No behavior change.

### Patch Changes

- Updated dependencies [6789deb]
  - awaitly@1.35.0
  - awaitly-visualizer@24.0.0

## 0.25.1

### Patch Changes

- Updated dependencies [0b6f723]
  - awaitly-visualizer@23.0.1

## 0.24.1

### Patch Changes

- Updated dependencies [7b87901]
  - awaitly@1.33.2

## 0.24.0

### Minor Changes

- c35805a: **Tooling alignment with the AI-DX slug spine.** Lint, analyzer, and visualizer now share the canonical slug namespace from `awaitly/slugs`, so a runtime error code, an ESLint rule name, and an analyzer diagnostic code are the same identifier — one token, every surface.

  ### `eslint-plugin-awaitly` (major)

  **Breaking — all rules renamed to canonical slugs:**

  | Old name                          | New name                              |
  | --------------------------------- | ------------------------------------- |
  | `awaitly/no-immediate-execution`  | `awaitly/step-no-immediate-execution` |
  | `awaitly/require-step-id`         | `awaitly/step-require-id`             |
  | `awaitly/require-thunk-for-key`   | `awaitly/step-require-thunk-for-key`  |
  | `awaitly/stable-cache-keys`       | `awaitly/step-stable-cache-keys`      |
  | `awaitly/no-floating-workflow`    | `awaitly/workflow-no-floating`        |
  | `awaitly/no-floating-result`      | `awaitly/result-no-floating`          |
  | `awaitly/require-result-handling` | `awaitly/result-require-handling`     |
  | `awaitly/no-options-on-executor`  | `awaitly/workflow-options-position`   |
  | `awaitly/no-double-wrap-result`   | `awaitly/result-no-double-wrap`       |
  | `awaitly/no-dynamic-import`       | `awaitly/workflow-no-dynamic-import`  |

  No legacy aliases. Update your `eslint.config.js` rule names.

  **Added:** 10 new rules covering gaps the patterns guide previously asserted only in prose.

  - `step-no-bare-await` — disallows bare `await deps.fn()` inside workflow callbacks
  - `step-no-try-catch-wrap` — disallows wrapping `step()` in `try/catch`; use `step.try()`
  - `workflow-callback-shape` — requires `({ step })` (or superset) on workflow callbacks
  - `workflow-no-callable-form` — disallows `workflow(callback)`; use `workflow.run(...)`
  - `concurrency-no-promise-all` — replace `Promise.all` with `step.all` / `step.map`
  - `concurrency-no-promise-race` — replace `Promise.race` with `step.race`
  - `concurrency-no-promise-allsettled` — replace `Promise.allSettled` with `step.map`
  - `result-no-manual-propagation` — disallows `return ok()/err()` inside workflow callbacks (scope-guarded; deps functions and step thunks are unaffected)
  - `result-no-direct-ok-err` — disallows `ok()`/`err()` calls inside workflow callbacks (same scope guard)
  - `error-check-unexpected-first` — heuristic warn for `if (result.error._tag === ...)` without an `isUnexpectedError` guard. **Deliberately not in `recommended` or `recommended-strict`** — opt-in only.

  **Added:** `recommended-strict` config — same rules as `recommended` but with `result-require-handling` upgraded from `warn` to `error` for CI gating.

  ### `awaitly-analyze` (minor)

  **Added:** `--doctor` CLI flag emits slug-keyed strict-mode diagnostics with `code`, `hint`, and `docsUrl` fields. `--format=json` produces structured output for CI/tooling integration.

  ```bash
  awaitly-analyze ./src/workflows/checkout.ts --doctor --format=json
  ```

  **Added:** `STRICT_RULE_TO_SLUG` exported from `awaitly-analyze` — maps internal strict-rule names to canonical awaitly slugs. Used by cross-surface parity tests to prevent drift.

  **Internal:** `StrictDiagnostic` shape gains `code: AwaitlySlug`, `hint: string`, `docsUrl: string` fields imported from `awaitly/slugs`.

  ### `awaitly-visualizer` (patch)

  `step_error` and `workflow_error` events preserve the new `code`, `hint`, and `docsUrl` fields on the error payload. No public API change — the visualizer just passes through the awaitly error shape it receives. Renderers and downstream tooling now have access to the canonical slug for filtering, deep-linking, and analytics.

### Patch Changes

- Updated dependencies [c35805a]
  - awaitly-visualizer@22.0.1
  - awaitly@1.33.1

## 0.23.4

### Patch Changes

- Updated dependencies [f4945cc]
  - awaitly@1.33.0
  - awaitly-visualizer@22.0.0

## 0.23.3

### Patch Changes

- 8fbe845: Added error utlity functions
- Updated dependencies [8fbe845]
  - awaitly@1.32.2

## 0.23.2

### Patch Changes

- 8b2d264: Improve CLI defaults by auto-selecting the most useful diagram type when no explicit format is provided.

  Add workflow-aware auto-detection between railway and mermaid output, expose the new diagram inference helper, and add a `--watch` mode for live re-analysis during editing.

## 0.23.1

### Patch Changes

- 68822e0: Improve durable workflow idempotency and concurrent execution handling.

  - Add in-process idempotency deduplication so concurrent runs with the same idempotency key share a single execution instead of racing.
  - Persist idempotency run markers/results to strengthen cross-process safety and reuse completed results by key.
  - Extend durable concurrency errors with a `reason` field (`in-process` or `cross-process`) for clearer diagnostics.

- Updated dependencies [68822e0]
  - awaitly@1.32.1

## 0.23.0

### Minor Changes

- f48a8e9: ### awaitly

  **UnexpectedError class migration** — Replace `UNEXPECTED_ERROR` string constant and plain object with an `UnexpectedError` TaggedError class. `isUnexpectedError()` now returns a proper type guard (`e is UnexpectedError`), `matchError` uses class-based keys, and `defaultCatchUnexpected` returns `new UnexpectedError({ cause })`. All error unions, resolvers, sagas, webhooks, and workflow types updated accordingly.

  **Workflow engine** — Add `createEngine()` (`awaitly/engine`) for durable workflow orchestration with configurable concurrency, polling, cron-style scheduling, and lifecycle events.

  **Input validation** — Add `validateInput()` using the Standard Schema spec (`@standard-schema/spec` optional peer dep) for schema validation with Zod, Valibot, or ArkType. Includes `InputValidationError` type and `isInputValidationError` guard.

  **Test runner** — Add `testWorkflow()` (`awaitly/testing`) for running real workflows with structured per-step result tracking and event capture without mocking.

  **Durable improvements** — Add `LeaseExpiredError`, `IdempotencyConflictError` error types with type guards, and `WorkflowLock.renew()` for lease extension.

  ### awaitly-analyze

  **Workflow diff engine** — Add `diffWorkflows()` for comparing two workflow IR snapshots with rename and move detection. Includes three renderers (markdown, JSON, Mermaid) and CLI support via `--diff` with local files, git refs (`main:src/wf.ts`), single-file HEAD comparison, and GitHub PR auto-discovery (`gh:#123`).

  **Railway diagrams** — Add railway-style Mermaid flowchart generation showing linear happy path with ok/err branching per step.

  ### awaitly-libsql / awaitly-mongo / awaitly-postgres

  Add `renew()` method to lock implementations for lease extension, supporting the new `WorkflowLock.renew()` interface.

### Patch Changes

- Updated dependencies [f48a8e9]
  - awaitly@1.32.0
  - awaitly-visualizer@21.0.0

## 0.22.1

### Patch Changes

- 5c871f5: Add optional step metadata to StepOptions for static analysis and observability.

  - **awaitly**: StepOptions now supports optional fields — Architecture & intent (`intent`, `domain`, `owner`, `tags`), Effects & dependencies (`stateChanges`, `emits`, `calls`), and Error classification (`errorMeta`). Metadata flows into step events, diagnostics, and OpenTelemetry spans.
  - **awaitly-analyze**: Static workflow IR and schema include step metadata; analyzer extracts these fields when present for diagrams and tooling.
  - **awaitly-visualizer**: IR builder and renderers consume and display step metadata from the analyzer output.
  - **awaitly-docs**: Document StepOptions metadata in foundations/step.mdx, reference/api.md, and guides/static-analysis.mdx; add AI SDK + awaitly workflows guide.

- Updated dependencies [5c871f5]
  - awaitly-visualizer@20.0.1
  - awaitly@1.31.1

## 0.22.0

### Minor Changes

- 52cae14: - **awaitly**: Add result retry support: `tryAsyncRetry` and `RetryConfig` for retrying async operations with configurable backoff without the full workflow engine. New result entrypoint tests and docs import path coverage.
  - **awaitly-analyze**: Static analyzer and showcase fixture updates.
  - **awaitly-docs**: Docs and API reference updates for result types and comparison.

### Patch Changes

- Updated dependencies [52cae14]
  - awaitly@1.31.0
  - awaitly-visualizer@20.0.0

## 0.21.0

### Minor Changes

- ed7d7ef: Minor updates across awaitly packages: core library, analyzers, visualizer, database adapters (postgres, libsql, mongo), ESLint plugin, and docs.

### Patch Changes

- Updated dependencies [ed7d7ef]
  - awaitly-visualizer@19.0.0
  - awaitly@1.30.0

## 0.20.0

### Minor Changes

- 102e866: - **awaitly-analyze**: Fix Mermaid diagram labels: normalize literal `\n` in `escapeLabel` so saga steps (e.g. "Notify (try)") and step annotations render on one line instead of showing backslash-n. Update tests to expect current dep-step label output (no "(dep: ...)" in diagram labels).

### Patch Changes

- Updated dependencies [102e866]
  - awaitly-visualizer@18.1.0

## 0.19.0

### Minor Changes

- e08ccd0: - **awaitly**: `step.workflow()`, `step.withFallback()`, and `step.withResource()` run through the cached step wrapper (events, cache, onAfterStep). `Workflow.run` / `runWithState` support optional `ExtraE` generic for error-union inference.
  - **awaitly-analyze**: Parser and DSL/Mermaid output support `step.workflow`, `step.withFallback`, and `step.withResource`. Child workflow refs invoked via `step.workflow("id", () => childWorkflow.run(...))` are detected and emitted as workflow-ref nodes; step.workflow steps get a "(Workflow)" label suffix.
  - **eslint-plugin-awaitly**: `require-step-id`, `no-immediate-execution`, `require-thunk-for-key`, `stable-cache-keys`, and `no-floating-result` now apply to `step.workflow`, `step.withFallback`, and `step.withResource`.
  - **docs**: Foundations (step.mdx) and ESLint plugin guide updated for the new step helpers; .claude skills (awaitly-patterns, awaitly-analyze) updated with Step Helpers table and analyzer notes.

### Patch Changes

- Updated dependencies [e08ccd0]
  - awaitly@1.29.0
  - awaitly-visualizer@18.0.0

## 0.18.0

### Minor Changes

- 333bd8b: **Static analysis: type extraction, test harness, data flow**

  - **Type extraction**: Result-like type extraction with `TypeInfo` (display, canonical, kind, confidence, source). Extracts `AsyncResult<T, E, C>`, `Result<T, E>`, `Promise<Result<T, E>>`; confidence levels `exact` / `inferred` / `fallback`. Step nodes include `outputTypeInfo`, `errorTypeInfo`, `causeTypeInfo`; dependency signatures include typed params and result-like return types.
  - **Test harness**: `normalizeAnalysisOutput()`, `loadFixture()`, support for generating and comparing expected outputs; ID, path, timestamp, and TypeScript version normalization for deterministic tests.
  - **Data flow**: Typed data flow propagation (`writeType`, `readTypes` on nodes), `TypeMismatch` detection, `keyTypes` map for data keys.
  - **Tests**: All tests updated to use `workflow.run()` API.

## 0.18.0

### Minor Changes

- **Type Extraction**: Added comprehensive type extraction for Result-like types

  - New `TypeInfo` interface with `display`, `canonical`, `kind`, `confidence`, `source` fields
  - Extracts `AsyncResult<T, E, C>`, `Result<T, E>`, and `Promise<Result<T, E>>` generics
  - Confidence levels: `exact` (explicit annotations), `inferred` (usage patterns), `fallback` (unavailable)
  - Step nodes include `outputTypeInfo`, `errorTypeInfo`, `causeTypeInfo`
  - Dependency signatures include typed params and resultLike return types

- **Test Harness**: Added deterministic testing utilities

  - `normalizeAnalysisOutput()` for stable test outputs across machines/CI
  - `loadFixture()` for loading workflow fixtures
  - Support for generating and comparing expected outputs
  - ID, path, timestamp, and TypeScript version normalization

- **Data Flow Enhancements**: Added typed data flow propagation

  - `writeType` and `readTypes` on data flow nodes
  - `TypeMismatch` detection between producer and consumer types
  - `keyTypes` map tracking type of each data key

- **Updated Tests**: All tests use new `workflow.run()` API (required migration from legacy `workflow(async ...)` form)

## 0.17.0

### Minor Changes

- 7a97004: Refactor workflow API: spec-driven `workflow.run` with call-time dependency injection

  - **awaitly**: Replaces `createWorkflow(name, deps, opts)` with a spec-driven API using `Step<F>()` tokens and call-time dependency injection. Adds `workflow.run()` and related types; introduces serialize-resume-state and store-contract for durable execution.
  - **awaitly-analyze**: Static analyzer and fixtures updated for the new workflow API and step signatures.
  - **awaitly-visualizer**: Decision tracker, devtools, event capture, and examples updated for the new workflow shape.
  - **awaitly-postgres**, **awaitly-mongo**, **awaitly-libsql**: Persistence adapters updated for new workflow types and run API.
  - **awaitly-docs**: Documentation and guides updated across foundations, comparison, guides, and reference to describe the new workflow API and migration.

### Patch Changes

- Updated dependencies [7a97004]
  - awaitly-visualizer@17.0.0
  - awaitly@1.28.0

## 0.16.0

### Minor Changes

- 2fae4a4: - Add render-md-mermaid GitHub workflow and tests
  - Add payment flow diagram fixture and tests
  - Update docs, DSL, HTML, and Mermaid output; static analyzer and types

### Patch Changes

- Updated dependencies [2fae4a4]
  - awaitly-visualizer@16.0.0
  - awaitly@1.27.0

## 0.15.0

### Minor Changes

- fe5dddf: - **awaitly**: Improved fetch helpers with typed errors (FetchNetworkError, FetchHttpError, FetchParseError, FetchDecodeError, FetchAbortError, FetchTimeoutError), options for timeout, custom error body/error mapping, retry, and for `fetchJson` optional decode and strict Content-Type; added `fetchResponse` export.
  - **eslint-plugin-awaitly**: New rule `no-dynamic-import` to disallow dynamic import() and require(); rule and test updates for no-immediate-execution, require-result-handling, require-thunk-for-key, and stable-cache-keys.
  - **awaitly-analyze**: Updates to ts-morph loader.
  - **awaitly-docs**: Extending Awaitly guide updated to reflect fetch helper patterns.

### Patch Changes

- Updated dependencies [fe5dddf]
  - awaitly@1.26.0
  - awaitly-visualizer@15.0.0

## 0.14.1

### Patch Changes

- Updated dependencies [5eec7cc]
  - awaitly@1.25.0
  - awaitly-visualizer@14.0.0

## 0.14.0

### Minor Changes

- c3a9f08: - **Docs (awaitly vs Effect)**: Rewrote intro and Quick Comparison for accuracy and tone. Narrowed overlap claim; added scope-of-comparison note; softened bundle and learning-curve wording; corrected error-typing (Effect generally inferred); clarified DI (explicit parameter vs Layers/Context); qualified circuit breaker/saga/durable/HITL as "not shipped as a core feature"; refined observability and resource rows; added per-run dependency injection note; reframed "What awaitly provides" as first-class modules; removed em dashes; aligned durable/HITL/circuit breaker prose.
  - **Docs (Effect-style Layers in awaitly)**: Added workflow-factory pattern, lifecycle note, and "Day-to-day JavaScript ergonomics"; tightened intro and Aside; standardized "construct and execute" and terminology; added mental-model closing line.

### Patch Changes

- Updated dependencies [c3a9f08]
  - awaitly-visualizer@13.0.0
  - awaitly@1.24.0

## 0.13.0

### Minor Changes

- 98f110a: ### Effect-style step helpers

  - **step.run(id, result | getter, options?)** — Unwrap AsyncResult with step tracking. In createWorkflow, use a getter when using a key so cache hits don't run the operation.
  - **step.andThen(id, value, fn, options?)** — Chain from a success value into another AsyncResult-returning operation.
  - **step.match(id, result, { ok, err }, options?)** — Pattern match on Result with step tracking; now runs through the step engine (emits step_start/step_success, respects options).
  - **step.all(id, shape, options?)** — Alias for step.parallel; named parallel results. In createWorkflow, only caches when an explicit `key` is provided (no cache by step id when key omitted).
  - **step.map(id, items, mapper, options?)** — Parallel over array with step tracking. In createWorkflow, only caches when an explicit `key` is provided (no cache by step id when key omitted).

  All of these run through the full step engine (events, retry, timeout; in createWorkflow: cache and onAfterStep when key is used). API is aligned with Effect as close as possible while using async/await instead of generators.

  ### createWorkflow cache and lifecycle

  - **run, andThen, match, all, map** now route through the cached step wrapper so keyed calls use the workflow cache and onAfterStep (previously they bypassed the cache).
  - **step.run** accepts either a promise or a getter `() => AsyncResult`; use a getter when caching so the operation runs only on cache miss.
  - **step.all** and **step.map** only use the cache when you pass `{ key: '...' }`; omitted key means no cache (matches core run() semantics).

  ### eslint-plugin-awaitly

  - **require-step-id:** Enforces string literal first argument for step.run, step.andThen, step.match, step.all, step.map.
  - **no-floating-result:** Flags discarded results from step.run, step.andThen, step.match, step.all, step.map.
  - **no-immediate-execution:** step.run(id, promise) reported; autofix wraps in getter. Id-first step helpers (e.g. step.retry('id', fn)) now use second argument as executor for checking.
  - **require-thunk-for-key:** step.run with key requires getter (second argument) so cache hits don't run the operation.
  - README and rule docs updated to list the new helpers.

  ### Docs and skills

  - **Docs site:** Foundations (step.mdx) Effect-style ergonomics section; guides (caching, migration); comparison (awaitly-vs-effect) expanded with side-by-side Effect-style helpers; patterns (parallel-operations); reference (quick-reference); control-flow.
  - **Comparison:** "As close as we can get while still using async/await and not generators" messaging.
  - **.claude/skills/awaitly-patterns:** Step helpers table and concurrency section updated; Effect-style paragraph and caching semantics; options table; disallowed entry for step.run with key without getter.

### Patch Changes

- Updated dependencies [98f110a]
  - awaitly@1.23.0
  - awaitly-visualizer@12.0.0

## 0.12.2

### Patch Changes

- Updated dependencies [84bfb7a]
  - awaitly@1.22.0
  - awaitly-visualizer@11.0.0

## 0.12.1

### Patch Changes

- Updated dependencies [f68ccdb]
  - awaitly@1.21.0
  - awaitly-visualizer@10.0.0

## 0.12.0

### Minor Changes

- dceec3d: - **awaitly**: Add workflow hook primitive. Suspend a workflow until your app receives an HTTP callback, then resume with the callback payload using `injectHook()`. New exports: `pendingHook`, `createHook`, `injectHook`, `isPendingHook`, `hasPendingHook`, `getPendingHooks`, and the `PendingHook` type. Server-agnostic: you own the callback URL and call `injectHook(state, { hookId, value })` when the request arrives.
  - **awaitly-analyze**: Static analyzer and test updates.

### Patch Changes

- Updated dependencies [dceec3d]
  - awaitly@1.20.0
  - awaitly-visualizer@9.0.0

## 0.11.0

### Minor Changes

- 69c2fa8: - **awaitly-analyze**: Static analyzer enhancements (path generation, complexity metrics, Mermaid output), kitchen-sink fixtures, and fixture tsconfig for type-checking test sources.
  - **awaitly-docs**: Astro and content config updates for docs site.

## 0.10.1

### Patch Changes

- 226b841: Publish awaitly-analyze as a public package (remove private flag).

## 0.10.0

### Minor Changes

- 34022b8: - **Workflow naming:** `createWorkflow` now takes a required workflow name as the first argument (e.g. `createWorkflow('checkout', deps, options)`). The name is used in visualization, static analysis, and error messages.
  - **Docs:** Updated error-handling, ESLint plugin, functional utilities, visualization, parallel operations, and quick reference to use the new signature and to document event capture and library workflow options.
  - **awaitly-visualizer:** Added `event-capture` test suite and kitchen-sink workflow for event-to-IR and visualization pipelines.

### Patch Changes

- Updated dependencies [34022b8]
  - awaitly-visualizer@8.0.0
  - awaitly@1.19.0

## 0.9.0

### Minor Changes

- 6119f95: Saga step names: require a string name as the first argument to `saga.step()` and `saga.tryStep()` for observability and compensation tracking. Runtime validation rejects empty or non-string names with clear errors. ESLint rule `require-step-id` and static analyzer updated to enforce and analyze step names.

## 0.8.0

### Minor Changes

- afc8f6c: Documentation updates, static analyzer improvements, visualizer and ESLint plugin updates, and dependency bumps across packages.

## 0.7.0

### Minor Changes

- d4cd1ac: Add example-nextjs verification playground: Next.js App Router app that proves the framework-integration docs using awaitly workflows, Drizzle (libsql/SQLite), and TanStack Query. Includes Server Action signup, API route signup, and Get user (React Query + ResultError) with typed error handling. README updated with setup, run, and layout.

## 0.6.0

### Minor Changes

- 1830163: **Step IDs for workflows and steps**

  - **awaitly**: Workflow execution and snapshots now use explicit step IDs. Steps and helpers (`step()`, `step.sleep()`, `step.retry()`, `step.withTimeout()`, `step.try()`, `step.fromResult()`) accept an optional string literal as the first argument for durable execution, resumption, and observability.
  - **eslint-plugin-awaitly**: New rule `require-step-id` enforces that all step calls use a string literal step ID as the first argument.
  - **awaitly-analyze**: Static workflow IR and analyzer updated to support step IDs.
  - **awaitly-visualizer**: IR builder updated for step ID support.
  - **awaitly-postgres**, **awaitly-mongo**, **awaitly-libsql**: README and docs updated for step IDs.
  - **awaitly-docs**: Documentation updated across foundations, guides, and reference for step IDs and the new ESLint rule.

## 0.5.0

### Minor Changes

- f5957ad: Persistence DX: improved snapshot store APIs, Postgres/Mongo/LibSQL adapter consistency, and updated persistence docs and API reference.

## 0.4.0

### Minor Changes

- 6da0d57: - **awaitly-docs**: Restructure docs from `concepts/` to `foundations/` (step, workflows, tagged-errors, results). Content and link updates across getting-started, guides, comparison, and reference. Move `functional-utilities` to guides.
  - **awaitly-analyze**: CLI updates, README updates, and new CLI tests.

## 0.3.0

### Minor Changes

- dcef438: - **awaitly-analyze**: Static analyzer updates (schema, CLI/scripts, JSDoc fixtures, types). Improves workflow analysis and output structure.
  - **awaitly-docs**: New "Documenting workflows" guide, static analysis docs updates, API reference updates, and typedoc-based API generation.

## 0.2.0

### Minor Changes

- 9faf6ac: - **awaitly-analyze**: Switch to ts-morph-based static analysis; add CLI, complexity metrics, composition resolver, path generator, and JSON/Mermaid/test-matrix output. Remove tree-sitter and browser/playground code.
  - **awaitly-docs**: Update static analysis guide and API reference for ts-morph analyzer; remove playground page and related assets.
