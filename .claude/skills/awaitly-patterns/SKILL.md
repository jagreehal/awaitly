---
name: awaitly-patterns
description: "Core patterns for awaitly: typed async workflows with automatic error inference. Use when writing workflows, migrating from try/catch, or debugging Result types."
user-invocable: true
---

# Awaitly Core Patterns

**This document defines the supported patterns for using awaitly. Avoid inventing alternatives.** awaitly stays in `async/await` — no generators, no method chains, no DSL.

Workflows are sequential unless explicitly composed using step concurrency helpers (`step.all`, `step.map`, `step.allSettled`, `step.race`). `allAsync()` is the underlying Result combinator and should typically be executed inside a step.

**Execution is only via `workflow.run()`.** There is no callable form (`workflow(fn)` or `workflow(args, fn)`). Use closures for workflow input (e.g. `userId` in scope).

**Callback shape:** Workflow callbacks receive a single destructured object:
- `run()` (from `awaitly`): `async ({ step }) => { ... }` — deps via closures.
- `createWorkflow('name', deps)` → **execute with** `workflow.run(fn)`: `async ({ step, deps }) => { ... }`. Optional `ctx` when `createContext` is set: `async ({ step, deps, ctx }) => { ... }`.

**Call form (mechanical):**
- **Anonymous run:** `await workflow.run(async ({ step, deps }) => { ... })`
- **With per-run config (deps override, onEvent, etc.):** `await workflow.run(async ({ step, deps }) => { ... }, { deps: overrideDeps, onEvent })`
- **Named run (for logging/tracing/resume):** `await workflow.run('my-run', async ({ step, deps }) => { ... })`
- **Named run with config:** `await workflow.run('my-run', async ({ step, deps }) => { ... }, { deps: mockDeps })`
- **Persistence (resume state):** `await workflow.runWithState(fn)` or `workflow.runWithState(fn, config)` returns `{ result, resumeState }` for persisting partial state.

---

## Agent Contract (MUST follow)

Use this as a checklist when generating or editing awaitly code. Satisfy every item; no interpretation.

### Execution
- **MUST** execute workflows via `workflow.run(...)` or `workflow.runWithState(...)`.
- **MUST NOT** use callable form: `workflow(fn)` or `workflow(args, fn)`.

### Async discipline
- **MUST** wrap all async work in `step()` or a step helper.
- **MUST NOT** use bare `await deps.fn()` inside workflow callbacks. Replace with `await step('id', () => deps.fn())`.
- **MUST NOT** wrap `step()` calls or bound steps (`s.getUser(id)`) in `try/catch`: the catch swallows the failure and the run returns `ok`. Use `step.try()` for throw-to-typed conversion.
- To keep every failure instead of stopping at the first, **MUST** use `step.allSettled('checks', { name: () => checkName(n), age: () => checkAge(a) })`, which resolves to `{ values, errors }`. Pass operations that must succeed to the `run` deps and keep the checks out of them. A check that throws still ends the run. To end the run on one kept error, pass it to a dep that returns it: `await s.failOnOutage(errors.find((e) => e.type === 'FRAUD_UNAVAILABLE'))`, where `failOnOutage = async (o: Outage | undefined): AsyncResult<void, Outage> => o ? err(o) : ok(undefined)`.

### Step identity
- The first argument to every step **MUST** be a **static string literal** (e.g. `step('getUser', ...)`).
- **MUST NOT** use a computed, concatenated, templated, or variable-derived value (e.g. `` step(`user-${i}`, ...) `` or `const id = 'getUser'; step(id, ...)`). Use a literal ID + optional `{ key }` for per-item identity.

### Error handling at boundaries
- **MUST** use `match(result, { ok, ...arms, UnexpectedError })` at the boundary. One key per tagged error: a plain `{ type }` object or `TaggedError` is keyed by its `type`. Arms are exhaustive; `{ ok, err }` is the two-arm catch-all.
- **MUST NOT** hand-normalise: `switch (true) { case result.error instanceof X: }`. That is `match` without the exhaustiveness check (lint: `awaitly/error-prefer-match`).
- **MUST** access the original thrown value via `e.cause` inside the `UnexpectedError` arm.

### Concurrency inside workflows
- **MUST NOT** use `Promise.all`, `Promise.race`, or `Promise.allSettled` inside workflows. Replace with `step.all`, `step.map`, `step.allSettled`, or `step.race` (consult types).

### Telemetry
- awaitly opens OpenTelemetry spans for every `run`, `step`, retry attempt, and `step.all`/`step.allSettled`/`step.race` scope. Register a provider at startup and the spans appear.
- **MUST NOT** wrap the workflow callback or a step function in `trace()` (autotel), `startActiveSpan()`, or any other span helper. awaitly already opened that span, so a wrapper reports the same call twice.
- **MUST** put your own spans inside the step body when you want detail below the step.
- **MUST** name every run: `createWorkflow('checkout', deps)`, `run(fn, { workflowName: 'checkout' })`, `run(deps, fn, { workflowName: 'checkout' })`, or a named function. An inline arrow traces as plain `run`, and so does `const checkout = createWorkflow(deps)`: the runtime never sees the variable name. `awaitly-analyze --doctor` and the lint rule `awaitly/workflow-unnamed-trace` (ESLint or oxlint) flag these runs.
- Call steps from a named helper to get `code.function.name` on the step span. Await the helper (`async (s) => { await loadProfile(s); }`) so the name survives an `await` inside it.
- Put request-scoped ids on every span in a run with `{ attributes: { 'tenant.id': id } }`. Use `annotateSpan({...})` for the current step only.
- **MUST NOT** put payloads, emails or card numbers in attributes. Spans leave your process.
- Pass a caught `Error` as `cause` in a typed error (`err({ type: 'SEND_FAILED', cause })`). The span's `exception` event then carries its message and stack. A typed error with no `cause`, TaggedError included, records ERROR status and `error.type` only: its message and fields stay out, and it adds no `exception` event.
- awaitly leaves a successful span's status UNSET. Set OK on spans you open yourself, if you want it.
- Assert on spans in tests with `formatSpanTree(exporter.getFinishedSpans())` from `awaitly/testing`.
- Turn spans off with `{ telemetry: false }` on one run, `setTelemetryEnabled(false)` for the process, or `AWAITLY_TELEMETRY=0` in the environment.

### Workflow callback invariants
Inside a workflow callback:
- **MUST** return raw values (not `Result`).
- **MUST NOT** call `ok()` or `err()` directly.
- **MUST NOT** manually propagate `Result` objects (e.g. `return userResult`).
- **MUST NOT** call `return step(...)` directly from inside conditionals without awaiting it.
- `step()` always returns the unwrapped Ok value.
- On Err, the callback is exited automatically; do not return the Err.

### Callback shape by entry point
Three entry points, three shapes. Picking the wrong one gives you an undefined
`step` or a dep you never wired up.

| Call | Callback receives | Step call looks like |
|---|---|---|
| `run(cb)` | `{ step }` | `step('getUser', () => getUser(id))` |
| `run(deps, cb)` | the deps, bound as steps | `s.getUser(id)` |
| `createWorkflow(name, deps).run(cb)` | `{ step, deps }` | `step('getUser', () => deps.getUser(id))` |
| `durable.run(deps, cb, opts)` | `{ step, deps }` | `step('getUser', () => deps.getUser(id))` |

- **MUST NOT** destructure `{ step }` from `run(deps, cb)`. That callback
  receives bound steps, so `step` is `undefined`.
- A bound step is still a step: `await s.getUser(id)` emits `step_success` and
  is cached and retried like `step('getUser', ...)`.
- **MUST NOT** assume `run(deps, cb)` and `durable.run(deps, cb, opts)` share a
  callback shape. They do not.

### Durability rules
Under `durable.run`, a step is restored on resume only when it has a cache key.

- `step('id', fn)` and `step.retry('id', fn, opts)` key by their id by default.
  Renaming a step id redeploys it as a new step: a run in progress re-runs it on
  resume. Changing a `key` or `stepIdPattern` does the same. `awaitly-analyze review`
  reports each as a regression.
- **MUST** derive the `durable.run` `id` from the input (`checkout-${order.id}`).
  A random or time-based id starts a new run on every call
  (lint: `awaitly/durable-no-nondeterminism`, which also covers the callback).
- **MUST** give a retried step `retryIf` naming the errors worth retrying. The
  default retries every typed error, declines included (doctor: `retry-without-predicate`).
- **MUST** set `timeout: { ms, signal: true }` on a retried step with a timeout and
  pass the signal to the operation, or the timed-out attempt keeps running while
  the retry repeats it (doctor: `timeout-without-signal`).
- A step inside `step.forEach` is checkpointed per iteration. The identity
  comes from `stepIdPattern` when you give one, and from the iteration index
  otherwise. Supply the pattern so the runtime key matches the id the analyzer
  draws, which keeps a trace readable against the diagram.
- **MUST** pass `maxIterations` to `step.forEach` when the diagram has to be
  deterministic. `awaitly-analyze --assert-diagrammable` fails without it.
- A collection longer than `maxIterations` raises `IterationLimitError`. Pass
  `onMaxIterations: 'stop'` when a bounded prefix is what you want, and catch it
  with `isIterationLimitError` at the boundary.
- **MUST** declare `errors: []` on a step that cannot fail, or the same CI gate
  reports it as undeclared. `step.retry` and `step.withTimeout` infer errors
  from the operation; **MUST NOT** add `errors` on them when the dep already
  returns a typed Result.
- A step that fails by *throwing* is retried on resume. A step that returns a
  typed `err` stays decided. Change with `resumeFailedSteps`.

### API surface constraint
- **MUST NOT** invent new step helpers.
- **MUST NOT** assume undocumented overloads.
- **MUST NOT** assume `step()` is globally available outside workflow callbacks.
- If a helper is not listed here, consult package types before using it.

---

## Rules

### R1: step() requires an explicit string ID and a thunk

`step()` **requires a string ID as the first argument and a thunk as the second** in both `run()` and `createWorkflow()` workflows:

**Signature:** `step('id', () => fn(args), opts?)`

```typescript
// canonical form — operation starts when step runs
await step('getUser', () => deps.getUser(id));

// run(): deps via closures
await step('getUser', () => getUser(id));
```

The thunk form is required so that retries, caching, conditional execution, and resume can re-evaluate or skip the operation. Passing an already-started promise/Result defeats those mechanisms.

**The thunk is non-negotiable when:**

- Retries (`step.retry`, `step.try` with `retry`) — needs to re-execute.
- Caching with keys — checks cache before executing.
- Expensive operations — defer until needed.

**Step APIs:** Every step type takes a string as the first argument (ID or name). There is no `name` in options—the first argument is the step name/id. Use optional `key` in options for per-iteration identity (e.g. in loops). See the **Step Helpers** table below and package types for full signatures.

**Label vs instance:** The first argument is the step **label** (category, e.g. `'fetchUser'`). The optional `key` is the **instance** identity (which iteration or entity). In loops, use one literal ID + key: `step('fetchUser', () => fetchUser(id), { key: \`user:${id}\` })`. Rules of thumb for key: stable (same input → same key); scoped to the step (e.g. `fetchUser:${id}`, `user:${id}`); keep short for logs/snapshots.

**Step ID naming cheatsheet:**

| Pattern | Step ID | Notes |
|---------|---------|-------|
| Fetch a resource | `'getUser'`, `'fetchOrder'` | Verb + noun, camelCase |
| Create/write | `'createOrder'`, `'sendEmail'` | Action verb + noun |
| Validation | `'validateInput'`, `'checkInventory'` | Verb + what's checked |
| Parallel group | `'fetchAll'`, `'validateOrder'` | Describes the group |
| Retry target | `'chargeCard'` | Same name as the dep being retried |
| Sleep/delay | `'rateLimitDelay'`, `'cooldown'` | Describes the wait reason |
| In a loop | `'processItem'` + `{ key: \`item:${id}\` }` | Literal ID + dynamic key |

### R2: On Err, step() short-circuits the workflow

When a step resolves to `Err`, `step()` short-circuits the workflow and `workflow.run()` resolves to that `Err`. **Inside workflows, `step()` returns the unwrapped Ok value; on Err the workflow callback is not continued.** Do not return Result objects from the callback—return raw values.

**MUST NOT** call deps directly and then manually branch on `.ok`—it bypasses step tracking and breaks retries/caching. **MUST** use `step()` (or a step helper) for any async dep call. `step.fromResult(id, fn, opts)` is the right helper when you need to remap a typed Result error.

```typescript
// step handles early exit automatically
const user = await step('getUser', () => deps.getUser(id));
const order = await step('createOrder', () => deps.createOrder(user));
```

```typescript
// MUST NOT - calling dep directly and branching bypasses step tracking
const userResult = await deps.getUser(id);  // not through step
if (!userResult.ok) return userResult;
const order = await step('createOrder', () => deps.createOrder(userResult.value));
// Replace with: const user = await step('getUser', () => deps.getUser(id)); then use user.
```

### R3: Map the result at the boundary with `match`

Errors you construct (`err()`, mappers, `step.try`, `catchUnexpected`) are tagged objects: plain objects (`{ type: 'NOT_FOUND', id }`) or `TaggedError` classes; uncaught exceptions become an `UnexpectedError` instance. (Bare string errors were removed in this major.) A `Result` typed elsewhere can still carry untagged errors, e.g. `unknown` from `tryAsync` without a mapper. `match` keys every one of them the same way, so a mixed union needs no normalisation:

```typescript
import { match, type Result, type UnexpectedError } from 'awaitly';

// A mixed union, as run()/createWorkflow infer it from the deps:
declare const result: Result<
  Order,
  { type: 'ORDER_FAILED' } | { type: 'NOT_FOUND'; id: string } | { type: 'STEP_TIMEOUT' } | UnexpectedError
>;

return match(result, {
  ok: (order) => ({ status: 200, body: order }),
  NOT_FOUND: (e) => ({ status: 404, body: { id: e.id } }),
  ORDER_FAILED: () => ({ status: 400 }),
  STEP_TIMEOUT: () => ({ status: 504 }),
  UnexpectedError: (e) => {
    console.error('Bug:', e.cause); // the original thrown value
    return { status: 500 };
  },
});
```

Each object or class is keyed by its `type`. TypeScript enforces the arms from the inferred union: add a failing step and this `match` stops compiling until the boundary handles it.

```typescript
// MUST NOT - switch (true) fan-out is match without the exhaustiveness check
switch (true) {
  case result.error instanceof ValidationError: return { status: 422 };
}
```

A plain `switch (result.error.type)` is fine for a quick fan-out; `if (isUnexpectedError(result.error))` is fine for a one-off guard. `match` is the same thing with the arms checked.

### R4: `UnexpectedError` is a TaggedError class in the error union

`run()` and `createWorkflow` always include `UnexpectedError` in the error union. It's a `TaggedError` class (with `type: "UnexpectedError"`) representing any thrown exception escaping a dep. The original thrown value is in `result.error.cause`.

Give it an arm in `match` (R3). When you only have the error value, `matchError` / `matchErrorPartial` take the same arms:

```typescript
import { matchError } from 'awaitly';

matchError(result.error, {
  NOT_FOUND: (e) => ({ status: 404 }),
  ORDER_FAILED: (e) => ({ status: 400 }),
  UnexpectedError: (e) => {
    console.error('Bug:', e.cause);
    return { status: 500 };
  },
});
```

Handlers are keyed by **tag**: a plain `{ type }` object or a `TaggedError` class is keyed by its `type`. A union may mix the two — `AsyncResult<Order, { type: 'NOT_FOUND' } | ValidationError>` matches with `NOT_FOUND` and `ValidationError` keys, and the matched member arrives narrowed, so a class's props are reachable without a guard. **MUST NOT** use a `switch` for class errors: `case ValidationError:` compares an instance to the constructor and never matches.

### R5: All async work inside workflows must go through step()

**MUST** use `step()` or a step helper for every async operation. **MUST NOT** use bare `await` on async deps inside workflow callbacks. Replace with `await step('id', () => deps.fn())`.

```typescript
const user = await step('getUser', () => deps.getUser(id));
const data = await step.try('fetch', () => deps.fetchExternal(url), { error: { type: 'FETCH_ERROR' } });
```

```typescript
// MUST NOT - bare await bypasses error handling and tracking
const user = await deps.getUser(id);
const response = await deps.fetchExternal(url);
// Replace with: await step('getUser', () => deps.getUser(id)); await step('fetch', () => deps.fetchExternal(url));
```

### R6: Don't wrap step() in try/catch

Errors from `step()` propagate automatically to the workflow result. Wrapping steps in `try/catch` breaks that guarantee. If you need to convert thrown errors to typed errors, use `step.try()`—not try/catch.

```typescript
// Errors propagate to workflow result
const result = await workflow.run(async ({ step, deps }) => {
  const payment = await step('makePayment', () => deps.makePayment());
  return payment;
});

// Handle errors at the boundary
await match(result, {
  ok: () => undefined,
  PAYMENT_FAILED: (e) => handleFailedPayment(e),
  UnexpectedError: (e) => console.error('Bug:', e.cause),
});
```

```typescript
// MUST NOT - try/catch defeats typed error propagation
try {
  const result = await step('makePayment', () => deps.makePayment());
} catch (error) {
  await step('handleFailed', () => deps.handleFailed(error));
}
// Replace with: step.try() for throw-to-typed conversion, or handle errors at boundary only.
```

If you need per-item error handling in a loop, use `step.forEach()` with error collection.

---

## MUST NOT + Replacement (Agent Rules)

### Execution
| MUST NOT | Replacement |
|----------|-------------|
| `workflow(fn)` or `workflow(args, fn)` (callable) | `workflow.run(async ({ step, deps }) => { ... })`. Use closures for input. |
| Pass options as first arg to `.run()` | Pass per-run options as the **second** argument: `workflow.run(fn, { deps, onEvent })`. |

### Inside Workflows
| MUST NOT | Replacement |
|----------|-------------|
| `step(...)` without string ID as first argument | `step('id', fn, opts)` or `step('id', result, opts)`. First argument MUST be a literal string. |
| Template literal as step ID (e.g. `` step(`step-${i}`, ...) ``) | Literal ID + `key`: `step('fetchUser', () => fetchUser(i), { key: \`user:${i}\` })`. |
| `step(promise)` when using retries/caching | Thunk form: `step('id', () => deps.fn(args))`. |
| Bare `await deps.fn()` (or any async without step) | `await step('id', () => deps.fn())`. |
| Manual `if (!result.ok)` after calling deps directly | Call through step; step() short-circuits on Err. |
| `Promise.all`, `Promise.race`, or `Promise.allSettled` inside workflows | `step.all`, `step.map`, `step.allSettled`, or `step.race`. See Concurrency section. |
| `throw` in deps | Return `err()` instead, or wrap with `step.try(id, fn, { error: { type: 'TYPED_ERROR' } })`. |
| `try/catch` around step() | Remove try/catch; errors propagate to workflow result. Use `step.try()` only for converting throws to typed errors. |

Synchronous computation and pure logic are allowed inside workflows. Only async operations require `step()`.

---

## Autofix Rules (deterministic rewrites)

When you see these patterns, apply the rewrite:

| See | Rewrite to |
|-----|------------|
| `workflow(async ...)` or `workflow(args, async ...)` | `workflow.run(async ...)`. Use closures for args. |
| `Promise.all([...])` inside a workflow callback | `step.all('name', { a: () => opA(), b: () => opB() })` or array form `step.all('name', () => allAsync([...]))`. |
| `try { await step(...) } catch (e) { ... }` | Remove try/catch; handle errors at boundary. If converting throws: `step.try('id', fn, { error: { type: 'ERR' } })`. |
| `const x = await deps.fn()` (no step) | `const x = await step('id', () => deps.fn())`. |
| Options object as first argument to `workflow.run(...)` | Move options to second argument: `workflow.run(fn, options)`. |
| `return result` from a boundary handler (e.g. HTTP) | **MUST NOT** let Result objects escape. Convert to HTTP/status mapping with `match(result, { ok, ...arms, UnexpectedError })` (see boundary handling canonical). |

---

## Choosing Your Pattern

**Canonical signatures:**
- `run(callback, options?)` — `import { run } from 'awaitly'` (standalone, no workflow object). Also supports the deps-first form `run(deps, callback)` with automatic error inference.
- `createWorkflow('name', deps, options?)` returns a workflow object; **execute only via** `workflow.run(fn)`, `workflow.run(fn, config)`, `workflow.run(name, fn)`, or `workflow.run(name, fn, config)` — `import { createWorkflow } from 'awaitly'`.

| Aspect | `run()` | `createWorkflow('name', deps)` |
|--------|---------|-------------------------------|
| Import | `awaitly` | `awaitly` |
| Execute | `run(fn)` or `run(fn, options)` | `workflow.run(fn)` or `workflow.run(fn, config)` or `workflow.run(name, fn)` or `workflow.run(name, fn, config)` — **no callable** |
| Step syntax | `step('id', () => deps.fn(args))` (explicit) | `step('id', () => deps.fn(args))` (explicit) |
| Deps | Closures | Injected at creation; override per run with `workflow.run(fn, { deps: partialOverride })` |
| Error types | **Recommended:** `run<T, ErrorOf<typeof dep>>(fn)` (single dep), `run<T, Errors<[typeof d1, typeof d2]>>(fn)` (tuple deps), or `run<T, ErrorsOf<typeof deps>>(fn)` (deps object). Or manual `E`; or `catchUnexpected` for custom unexpected. `UnexpectedError` always included. | Auto-inferred from deps (includes `UnexpectedError`) |
| Features | Basic step execution | Retries, timeout, state persistence, caching |
| Bundle | Smaller | Larger |
| Best for | Single-use, wrapping throwing APIs | Shared deps, DI, testing (deps override), typed errors (best DX) |

### Use `run()` when:
- Single-use workflow (not reused across files)
- Dependencies available via closures
- Wrapping throwing APIs with `step.try()`
- Minimal bundle size matters

### Use `createWorkflow('name', deps)` when:
- Shared deps across multiple workflows
- Need dependency injection for testing
- Deps already return `AsyncResult`
- Need retries, timeout, or state persistence

### Use `durable.run(deps, fn, { id, store })` when:
- Work must survive a crash and resume where it stopped
- A batch fans out and you cannot afford to repeat completed items
- Several workers compete for the same job and need a lease

```typescript
import { durable } from 'awaitly/durable';
import { mongo } from 'awaitly-mongo';

const store = mongo({ url: process.env.MONGODB_URI!, lock: {} });

const result = await durable.run(deps, async ({ step, deps: d }) => {
  const batch = await step('loadBatch', () => d.loadBatch(id));
  // A batch longer than maxIterations raises IterationLimitError instead of
  // submitting a prefix and reporting success.
  await step.forEach('submitPayments', batch.payments, {
    stepIdPattern: 'submit-{i}',
    maxIterations: 500,
    run: async (payment) =>
      step.retry('submitPayment', () => d.submitPayment(payment), {
        attempts: 3,
        backoff: 'exponential',
        retryIf: (e) => e.type === 'GATEWAY_TIMEOUT',
      }),
  });
  return step('complete', () => d.complete(batch.id), { errors: [] });
}, { id: `batch-${id}`, store, lockTtlMs: 60_000 });
```

Persist entity status for what other systems query. Leave step-level progress
on the execution rather than adding `*-ING` statuses to the entity.

### Use `Layer.empty.add({...}).build(infra)` when:
- Building the deps themselves at startup can fail with a typed error
- Services hold resources that need ordered cleanup (`scope.onClose`, then `built.value.close()`)
- You want the service graph: `awaitly-analyze file.ts --services`

A plain `makeDeps()` function is fine otherwise. Factories are plain `(deps, scope) => service`; each `.add()` group sees `build()` deps plus earlier groups only. Built services go into `run()` / `createWorkflow()` as ordinary deps.

**Deps and throwing:** Prefer deps that return Results and never throw. If you can't control a dep (e.g. third-party), wrap it with `step.try()` or convert at the boundary.

---

## Do / Don't — Canonical Snippets (copy these)

Agents: use these as the single canonical style for each entrypoint.

### run() canonical
```typescript
import { run, type ErrorOf } from 'awaitly';

type RunErrors = ErrorOf<typeof fetchUser>;
const result = await run<Value, RunErrors>(async ({ step }) => {
  const user = await step('fetchUser', () => fetchUser(id));
  return user;
});
```

### createWorkflow() canonical (execute only via .run())
```typescript
import { createWorkflow } from 'awaitly';

const workflow = createWorkflow('myWorkflow', deps);
const result = await workflow.run(async ({ step, deps }) => {
  const user = await step('getUser', () => deps.getUser(id));
  return user;
});
```

### Boundary handling canonical
```typescript
import { match, type Result, type UnexpectedError } from 'awaitly';

declare const result: Result<
  Order,
  { type: 'ORDER_FAILED' } | { type: 'NOT_FOUND'; id: string } | { type: 'STEP_TIMEOUT' } | UnexpectedError
>;

return match(result, {
  ok: (value) => ({ status: 200, body: value }),
  NOT_FOUND: () => ({ status: 404 }),
  ORDER_FAILED: () => ({ status: 400 }),
  STEP_TIMEOUT: () => ({ status: 504 }),
  UnexpectedError: (e) => {
    console.error('Bug:', e.cause);
    return { status: 500 };
  },
});
```

---

## Migration: 3 Steps

### Step 1: Change functions to return Result

```typescript
// BEFORE
async function getUser(id: string): Promise<User | null> {
  const user = await db.find(id);
  if (!user) throw new Error('Not found');
  return user;
}

// AFTER
import { ok, err, type AsyncResult } from 'awaitly';

async function getUser(id: string): AsyncResult<User, { type: 'NOT_FOUND' }> {
  const user = await db.find(id);
  return user ? ok(user) : err({ type: 'NOT_FOUND' });
}
```

### Step 2a: Use `run()` for simple cases

For single-use workflows where deps are available via closures.

**Recommended pattern for `run()`:** Derive the error type with `ErrorOf<typeof dep>` (single dep), `Errors<[...]>` (tuple deps), or `ErrorsOf<typeof deps>` (deps object), and pass it as the second type parameter to `run<T, RunErrors>()`. This gives typed `result.error` (your errors plus `UnexpectedError`) without manual unions.

**Zero-annotation alternative — `run(deps, fn)`:** pass deps as the first argument and skip the type parameters. The error union is inferred *and* rendered as its concrete literal union on hover — e.g. `{ type: 'NOT_FOUND' } | { type: 'FETCH_ERROR' } | UnexpectedError`, not an opaque `ErrorsOf<{…}>` alias:

```typescript
import { run, ok, type AsyncResult } from 'awaitly';

const fetchUser = (id: string): AsyncResult<User, { type: 'NOT_FOUND' }> =>
  Promise.resolve(ok({ id, name: 'Alice' }));
const fetchPosts = (userId: string): AsyncResult<Post[], { type: 'FETCH_ERROR' }> =>
  Promise.resolve(ok([]));

const result = await run({ fetchUser, fetchPosts }, async (s) => {
  const user = await s.fetchUser('1');
  return { user, posts: await s.fetchPosts(user.id) };
}, { workflowName: 'loadUserPosts' });
// hover result.error → { type: 'NOT_FOUND' } | { type: 'FETCH_ERROR' } | UnexpectedError
```

```typescript
import { run, ok, type AsyncResult, type ErrorOf } from 'awaitly';

type User = { id: string; name: string };

const fetchUser = async (): AsyncResult<User, { type: 'NOT_FOUND' }> =>
  ok({ id: '1', name: 'Alice' });

type RunErrors = ErrorOf<typeof fetchUser>;

const result = await run<User, RunErrors>(async ({ step }) => {
  const user = await step('fetchUser', () => fetchUser());
  return user;
});
// result.error is: { type: 'NOT_FOUND' } | UnexpectedError
```

**Multiple deps:** Use `Errors<[typeof dep1, typeof dep2, ...]>` for tuple-style deps, or `ErrorsOf<typeof deps>` when deps are already in an object:

```typescript
import { run, type ErrorOf, type Errors, type ErrorsOf } from 'awaitly';

// Single dep: ErrorOf<typeof fn>
type RunErrors = ErrorOf<typeof getUser>;
const result = await run<Order, RunErrors>(async ({ step }) => {
  const user = await step('getUser', () => getUser(userId));
  return user;
});
// result.error is: { type: 'NOT_FOUND' } | UnexpectedError

// Multiple deps: Errors<[...]> (union of all dep errors)
type AllErrors = Errors<[typeof getUser, typeof createOrder]>;
const result2 = await run<Order, AllErrors>(async ({ step }) => {
  const user = await step('getUser', () => getUser(userId));
  const order = await step('createOrder', () => createOrder(user));
  return order;
});
// result2.error is: { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | UnexpectedError

// Object deps: ErrorsOf<typeof deps> (union of all dep errors in an object)
const deps = { getUser, createOrder };
type ObjectErrors = ErrorsOf<typeof deps>;
const result3 = await run<Order, ObjectErrors>(async ({ step }) => {
  const user = await step('getUser', () => deps.getUser(userId));
  const order = await step('createOrder', () => deps.createOrder(user));
  return order;
});
// result3.error is: { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | UnexpectedError
```

**With explicit E** (manual type params):
```typescript
const result = await run<Order, { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' }>(
  async ({ step }) => {
    const user = await step('getUser', () => getUser(userId));
    const order = await step('createOrder', () => createOrder(user));
    return order;
  }
);
// result.error is: { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | UnexpectedError
```

**With `catchUnexpected`** (custom unexpected type — replaces `UnexpectedError` with your type):
```typescript
type MyErrors = { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | { type: 'UNEXPECTED' };

const result = await run<Order, MyErrors>(
  async ({ step }) => {
    const user = await step('getUser', () => getUser(userId));
    const order = await step('createOrder', () => createOrder(user));
    return order;
  },
  { catchUnexpected: () => ({ type: 'UNEXPECTED' }) }
);
// result.error is: { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | { type: 'UNEXPECTED' } (custom unexpected)
```

**Without type params** (error is `UnexpectedError` only):
```typescript
const result = await run(async ({ step }) => {
  const user = await step('getUser', () => getUser(userId));
  return user;
});
// result.error is: UnexpectedError (step error types not preserved at compile time)
```

### Step 2b: Use `createWorkflow('name', deps)` for DI cases

For shared deps, testing, or advanced features (retries, timeout):

```typescript
import { createWorkflow } from 'awaitly';

const deps = { getUser, createOrder, sendEmail };
const processOrder = createWorkflow('processOrder', deps);
// TypeScript infers all error types from deps
```

### Step 3: Execute with workflow.run() and use step() inside (createWorkflow only)

```typescript
const result = await processOrder.run(async ({ step, deps }) => {
  const user = await step('getUser', () => deps.getUser(userId));
  const order = await step('createOrder', () => deps.createOrder(user));
  await step('sendEmail', () => deps.sendEmail(user.email, order));
  return order;
});
```

---

## Step Helpers

**Invariant:** Every step helper takes a **string as the first argument** (ID or name). There is no `name` in options. Use optional `key` in options for per-iteration identity (e.g. in loops). **For full signatures and any helpers not listed here, consult package types.**

**The canonical six** — these cover ~90% of usage:

| Need | Use (first arg = string ID) | Example |
|------|------------------------------|---------|
| Result-returning fn | `step(id, fn, opts?)` | `step('getUser', () => deps.getUser(id))` |
| Throwing fn → typed error | `step.try(id, fn, opts)` | `step.try('parse', () => JSON.parse(s), { error: { type: 'PARSE_ERROR' } })` — also accepts `retry`, `timeout`, `compensate` |
| Parallel (named results) | `step.all(name, shape, opts?)` | `step.all('fetchAll', { user: () => deps.getUser(id), posts: () => deps.getPosts(id) })` |
| Parallel over array | `step.map(id, items, mapper, opts?)` | `step.map('fetchUsers', ids, (id) => deps.getUser(id))` |
| First-to-succeed | `step.race(name, callback)` | `step.race('fastest', () => anyAsync([primary(), fallback()]))` |
| Sleep/delay, any length | `step.sleep(id, duration, opts?)` | `step.sleep('rate-limit', '1s')` |

**Specialized** — when you need them:

| Need | Use | Example |
|------|-----|---------|
| Keep every failure | `step.allSettled(name, shape, opts?)` | `step.allSettled('checks', { name: () => checkName(n), age: () => checkAge(a) })` → `{ values, errors }` |
| Result error remapping | `step.fromResult(id, fn, opts)` | `step.fromResult('callApi', () => callApi(), { onError: (e) => ... })` |
| Null/undefined → typed error | `step.fromNullable(id, fn, onNull)` | `step.fromNullable('lookup', () => map.get(id), () => ({ type: 'NOT_FOUND' }))` |
| Retries (as primary verb) | `step.retry(id, fn, opts)` | `step.retry('fetch', () => deps.fn(), { attempts: 3 })` |
| Timeout (as primary verb) | `step.withTimeout(id, fn, opts)` | `step.withTimeout('slowOp', () => deps.fn(), { ms: 5000 })` |
| Fallback on primary error | `step.withFallback(id, primaryGetter, opts?)` | `step.withFallback('getUser', () => deps.getUser(id), { fallback: () => deps.getUserFromCache(id) })` |
| Resource (acquire/use/release) | `step.withResource(id, { acquire, use, release }, opts?)` | `step.withResource('useDb', { acquire: () => connect(), use: (db) => query(db), release: (db) => db.close() })` |
| Child workflow as step | `step.workflow(id, getter, opts?)` | `step.workflow('child', () => childWorkflow.run(async ({ step }) => { ... }))` |
| Saga compensation | `step(id, fn, { compensate })` | `step('reserve', () => deps.reserve(items), { compensate: (r) => deps.release(r.id) })` |

All step helpers run through the full step engine: they emit step events, support retry/timeout options where relevant, and in `createWorkflow` use the cache and `onAfterStep` when you pass a `key`. For `step.all` and `step.map`, caching applies only when you pass an explicit `key`; without a key they do not cache by step id (matches core `run()` semantics).

Each `step.all` operation runs as the step `name.key`, with its own events and span. An operation that throws fails the run with `UnexpectedError`, as a throwing `step()` does. Saga compensations emit `step_compensate` events with the step they undo and whether they succeeded.

**`step.try` is the swiss-army edge wrapper.** It accepts `{ error | onError, retry?, timeout?, compensate?, key?, ttl? }` so you can wrap a throwing op with retry, timeout, error mapping, and rollback in one call.

**`step.try()` handles both sync and async**: It catches exceptions from sync code (like `JSON.parse`) and rejections from async code (like `fetch`).

**`step.try()` has the same control-flow as `step()`**: It returns the unwrapped value on success, or exits the workflow with the provided typed error on throw/rejection. Do not check `.ok` on its return value.

**Timeout returns `STEP_TIMEOUT`**: When `step.withTimeout()` times out, it returns `{ type: 'STEP_TIMEOUT', timeoutMs, stepName }` directly (not wrapped in `UnexpectedError`). Handle it at the boundary like other typed errors (a `STEP_TIMEOUT` arm in `match`; see R3).

---

## Loops with step.forEach()

Prefer `step.forEach()` when you want static analyzability and predictable per-item step IDs. For analyzability use an index-based `stepIdPattern` (e.g. `'item-{i}'`); use `{ key }` inside the loop only when you need cache identity tied to the input.

### Agent rule: iterations are keyed for you

- A step inside the `run` (or `item`) callback is keyed by its iteration — `processItem@item-0`, `processItem@item-1`. **MUST NOT** add a hand-written `{ key }` just to keep iterations apart; `stepIdPattern` already does it, and it keeps the diagram and the cache key in agreement.
- Nested loops concatenate their iteration names, and the scope is per run, so concurrent runs never share keys.
- Under `durable.run`, this means a resume skips items that already completed. Same for `step.try`, `step.fromResult`, `step.withFallback`, `step.withResource`, `step.retry`, and `step.withTimeout` inside the loop.

### Agent rule: double-step is intentional

- **`step.forEach(..., { stepIdPattern, run })`** provides per-item **structural** step IDs for static analysis (e.g. `item-0`, `item-1`).
- The **inner** `step('processItem', () => deps.processItem(item))` or `step.retry('processItem', …)` inside `run` is **required**: it provides retries, caching, timeout, and typed error propagation for the actual operation.
- A `run` body that is `step.retry(...)` or `step.withTimeout(...)` counts as that inner step: the diagram keeps its retry or timeout policy, and its errors come from the dep signature.
- **MUST NOT** remove the inner `step(...)` thinking it is redundant. Both layers are intentional: forEach for structure, inner step for the engine.
- Each `run` item also runs as a step under the loop id, reported after the steps inside it. A Result the body returns is unwrapped: `run: (item) => deps.ship(item)` collects the values, and an `err` fails the loop at that item.

### Basic Usage

```typescript
// Process items with automatic indexing
await step.forEach('process-items', items, {
  stepIdPattern: 'item-{i}',
  run: async (item) => {
    const processed = await step('processItem', () => deps.processItem(item));
    return processed;
  }
});
```

### With Collected Results

```typescript
// Collect all results
const results = await step.forEach('fetch-users', userIds, {
  stepIdPattern: 'user-{i}',
  collect: 'array',  // or 'last' for only final result
  run: async (userId) => {
    return await step('getUser', () => deps.getUser(userId));
  }
});
```

### Why Not Manual Loops?

```typescript
// step.forEach() is statically analyzable
await step.forEach('process', items, {
  stepIdPattern: 'process-{i}',
  run: (item) => step('processItem', () => process(item))
});
```

```typescript
// Prefer step.forEach for analyzability; dynamic keys in manual loops reduce static analysis
for (const item of items) {
  await step('process', () => process(item), { key: `process-${item.id}` });
}
```

Manual `for` loops with dynamic keys like `${item.id}`:
- Cannot be enumerated by static analysis
- Reduce path generation accuracy
- Make test matrix generation incomplete

---

## Concurrency (Agent Rules)

**Preferred order (use first that fits):**

1. **`step.all(name, { key: () => op(), ... })`** — object form, named keys.
2. **`step.map(id, items, mapper)`** — parallel over array.
3. **`step.allSettled(name, { key: () => op(), ... })`** — run every operation and keep every failure.
4. **`step.all(name, () => allAsync([...]))`** — array form when you need a tuple of heterogeneous results.
5. **`allAsync([...])`** — ONLY inside a step callback.

**MUST NOT** use `Promise.all`, `Promise.race`, or `Promise.allSettled` inside workflows. Replace with `step.all`, `step.map`, `step.allSettled`, or `step.race`.

**Object form** (named keys):

```typescript
const { user, posts } = await step.all('fetchAll', {
  user: () => deps.getUser(id),
  posts: () => deps.getPosts(id),
});
```

**Array form** (wraps allAsync):

```typescript
import { allAsync } from 'awaitly';

const [user1, user2] = await step.all('Fetch users', () =>
  allAsync([deps.getUser('1'), deps.getUser('2')])
);
```

**Map over array** (parallel, step-tracked):

```typescript
const users = await step.map('fetchUsers', userIds, (id) => deps.getUser(id));
```

**Keep every failure** (each operation is a step named `checks.name`, `checks.age`):

```typescript
const { values, errors } = await step.allSettled('checks', {
  name: () => deps.checkName(input.name),
  age: () => deps.checkAge(input.age),
});
return { allowed: errors.length === 0, blockers: errors.map((e) => e.type) };
```

`errors` is in declaration order, typed as the union the operations can return. `values` is keyed and partial. A check called through `createWorkflow` deps is in the deps, so its error is also in the workflow union and needs an arm. In a raw loop, pass `{ key: 'group:' + id }` as the third argument.

`step.all` and `step.map` only use the workflow cache when you pass an explicit `key`; without a key they do not cache by step id.
`step.allSettled` caches and checkpoints each operation under its step id, like `step()`.

---

## Common Patterns

These utilities work on Result values **outside workflows** (at boundaries, in deps, in tests).

### Default values

```typescript
import { unwrapOr, unwrapOrElse } from 'awaitly';

// Static default
const name = unwrapOr(result, 'Anonymous');

// Computed default (only called on Err)
const user = unwrapOrElse(result, () => createGuestUser());
```

### Transform values

```typescript
import { map, mapError } from 'awaitly';

// Transform Ok value
const upperName = map(result, user => user.name.toUpperCase());

// Transform Err value
const httpError = mapError(result, e => ({ code: 404, message: e }));
```

### Chain operations

```typescript
import { andThen } from 'awaitly';

// Chain Result-returning functions (flatMap)
const orderResult = andThen(userResult, user => createOrder(user));
```

### Fallback on error

```typescript
import { orElse } from 'awaitly';

// Try alternative on Err
const result = orElse(primaryResult, () => fallbackResult);
```

### Convert nullable to Result

```typescript
import { fromNullable } from 'awaitly';

// null/undefined → Err, value → Ok
const result = fromNullable(maybeUser, () => ({ type: 'NOT_FOUND' }));
```

### Wrap throwing code (outside workflows)

```typescript
import { from, fromPromise } from 'awaitly';

// Sync throwing code → Result
const parsed = from(() => JSON.parse(data), () => ({ type: 'PARSE_ERROR' }));

// Async throwing code → AsyncResult
const response = await fromPromise(fetch(url), () => ({ type: 'FETCH_ERROR' }));

// With error context from the cause
const detailed = from(
  () => JSON.parse(data),
  (cause) => ({ type: 'PARSE_ERROR', message: String(cause) })
);
```

### Type guards

```typescript
import { isOk, isErr } from 'awaitly';

if (isOk(result)) {
  console.log(result.value);  // TypeScript knows it's Ok
}

if (isErr(result)) {
  console.log(result.error);  // TypeScript knows it's Err
}
```

### Side effects without changing Result

```typescript
import { tap, tapError } from 'awaitly';

// Log success without changing result
const logged = tap(result, user => console.log('Got user:', user.id));

// Log error without changing result
const loggedErr = tapError(result, e => console.error('Failed:', e));
```

### Overriding workflow deps

```typescript
import { withDeps } from 'awaitly';

// Derive a workflow with some deps replaced (e.g. mocks in tests)
const testWorkflow = withDeps(processOrder, { sendEmail: mockSendEmail });
const result = await testWorkflow.run(async ({ step, deps }) => {
  // deps.sendEmail is the mock; other deps are creation-time
});
```

---

## Error Types

| Need | Use |
|------|-----|
| Simple states | Object: `{ type: 'NOT_FOUND' }` |
| Error with context | Object: `{ type: 'NOT_FOUND', userId: string }` |
| Needs stack / cause / `instanceof` | `TaggedError` class |

All three match on one key in `match()`: each is keyed by its `type`.

Start with plain `{ type }` objects. Add payload fields or move to `TaggedError` when you need more. (Bare string errors were removed in this major; `err()` only accepts `{ type: string }` values.)

---

## Complete Template

### Simple: run() with closures

**Recommended:** Use `ErrorOf<typeof dep>` (single dep), `Errors<[typeof d1, typeof d2, ...]>` (tuple deps), or `ErrorsOf<typeof deps>` (deps object) to derive the error type and pass it to `run<T, RunErrors>()`. `UnexpectedError` is always included automatically.

```typescript
import { run, ok, err, isUnexpectedError, type AsyncResult, type ErrorsOf } from 'awaitly';

// deps return Results, never throw
async function getUser(id: string): AsyncResult<User, { type: 'NOT_FOUND' }> {
  const user = await db.find(id);
  return user ? ok(user) : err({ type: 'NOT_FOUND' });
}

async function createOrder(user: User): AsyncResult<Order, { type: 'ORDER_FAILED' }> {
  // ...
}

// Recommended: derive errors from deps
const deps = { getUser, createOrder };
type RunErrors = ErrorsOf<typeof deps>;

// Execute workflow with typed errors
export async function handleRequest(userId: string) {
  const result = await run<Order, RunErrors>(
    async ({ step }) => {
      const user = await step('getUser', () => getUser(userId));
      const order = await step('createOrder', () => createOrder(user));
      return order;
    }
  );
  // result.error is: { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | UnexpectedError

  if (result.ok) {
    return { status: 200, body: result.value };
  }

  if (isUnexpectedError(result.error)) {
    console.error('Bug:', result.error.cause);
    return { status: 500 };
  }

  switch (result.error.type) {
    case 'NOT_FOUND': return { status: 404 };
    case 'ORDER_FAILED': return { status: 400 };
  }
}
```

**With `catchUnexpected`** (custom unexpected type):
```typescript
type MyErrors = { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | { type: 'UNEXPECTED' };

const result = await run<Order, MyErrors>(
  async ({ step }) => {
    const user = await step('getUser', () => getUser(userId));
    const order = await step('createOrder', () => createOrder(user));
    return order;
  },
  { catchUnexpected: () => ({ type: 'UNEXPECTED' }) }
);
// result.error is: { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | { type: 'UNEXPECTED' } (custom unexpected)
```

**Without type params** (only `UnexpectedError` in the type):
```typescript
import { isUnexpectedError } from 'awaitly';

const result = await run(async ({ step }) => {
  const user = await step('getUser', () => getUser(userId));
  return user;
});

if (!result.ok) {
  // result.error is UnexpectedError
  if (isUnexpectedError(result.error)) {
    console.error('Failed:', result.error.cause);
  }
}
```

### Full: createWorkflow('name', deps) with DI — execute only via .run()

```typescript
import { ok, err, isUnexpectedError, type AsyncResult } from 'awaitly';
import { createWorkflow } from 'awaitly';

// 1. deps return Results, never throw (see "Deps and throwing" above)
const deps = {
  getUser: async (id: string): AsyncResult<User, { type: 'NOT_FOUND' }> => {
    const user = await db.find(id);
    return user ? ok(user) : err({ type: 'NOT_FOUND' });
  },
  createOrder: async (user: User): AsyncResult<Order, { type: 'ORDER_FAILED' }> => {
    // ...
  },
};

// 2. Create workflow (no callable; execute via .run() or .runWithState())
const processOrder = createWorkflow('processOrder', deps);

// 3. Execute with workflow.run() — no branching, no try/catch
export async function handleRequest(userId: string) {
  const result = await processOrder.run(async ({ step, deps }) => {
    const user = await step('getUser', () => deps.getUser(userId));
    const order = await step('createOrder', () => deps.createOrder(user));
    return order;
  });

  // 4. Handle at boundary — check UnexpectedError first
  if (result.ok) {
    return { status: 200, body: result.value };
  }

  if (isUnexpectedError(result.error)) {
    console.error('Bug:', result.error.cause);
    return { status: 500 };
  }

  // Every error in this workflow's union is tagged, so switch on `type` (or use `match`, R3).
  switch (result.error.type) {
    case 'NOT_FOUND': return { status: 404 };
    case 'ORDER_FAILED': return { status: 400 };
    case 'STEP_TIMEOUT': return { status: 504 };
  }
}
```

---

## Testing

Use type-safe assertions from `awaitly/testing`. **Execute workflows only with `workflow.run()`** (no callable form).

**Note**: Test helpers like `unwrapOk` throw on failure. This is acceptable in tests. Workflow rules (no throws, use `err()`) apply to workflow and dep code, not test code.

### Result assertions

```typescript
import { unwrapOk, unwrapErr } from 'awaitly/testing';

// unwrapOk returns the value directly, throws if Err
const user = unwrapOk(await deps.fetchUser('123'));
expect(user.name).toBe('Alice');

// unwrapErr returns the error, throws if Ok
const error = unwrapErr(await deps.fetchUser('unknown'));
expect(error).toEqual({ type: 'NOT_FOUND' });
```

### Testing workflows (always use workflow.run())

Test workflows by creating the workflow with deps and calling **`workflow.run(async ({ step, deps }) => { ... })`**:

```typescript
import { createWorkflow } from 'awaitly';
import { ok, err } from 'awaitly';
import { unwrapOk, unwrapErr } from 'awaitly/testing';

it('completes order flow', async () => {
  const deps = {
    getUser: async (id: string): AsyncResult<User, { type: 'NOT_FOUND' }> =>
      id === '1' ? ok({ id, name: 'Alice' }) : err({ type: 'NOT_FOUND' }),
    createOrder: async (user: User): AsyncResult<Order, { type: 'ORDER_FAILED' }> =>
      ok({ orderId: '123' }),
  };

  const workflow = createWorkflow('orderFlow', deps);

  const result = await workflow.run(async ({ step, deps }) => {
    const user = await step('getUser', () => deps.getUser('1'));
    return await step('createOrder', () => deps.createOrder(user));
  });

  expect(unwrapOk(result).orderId).toBe('123');
});

it('returns NOT_FOUND for unknown user', async () => {
  const deps = {
    getUser: async (id: string): AsyncResult<User, { type: 'NOT_FOUND' }> => err({ type: 'NOT_FOUND' }),
    createOrder: async (user: User): AsyncResult<Order, { type: 'ORDER_FAILED' }> => ok({ orderId: '123' }),
  };

  const workflow = createWorkflow('orderFlow', deps);

  const result = await workflow.run(async ({ step, deps }) => {
    const user = await step('getUser', () => deps.getUser('unknown'));
    return await step('createOrder', () => deps.createOrder(user));
  });

  expect(unwrapErr(result)).toEqual({ type: 'NOT_FOUND' });
});
```

### Overriding deps at run time (testing)

**`workflow.run(fn, { deps })`** overrides creation-time deps for that run only. Partial overrides merge with creation-time deps. Use this to inject mocks in tests without creating a new workflow.

```typescript
it('run(fn, { deps }) overrides creation-time deps for that run only', async () => {
  const getPosts = createWorkflow('getPosts', { fetchUser, fetchPosts });

  // First run: uses creation-time deps
  const result1 = await getPosts.run(async ({ step, deps }) => {
    const user = await step('fetchUser', () => deps.fetchUser('1'));
    return user.name;
  });
  expect(unwrapOk(result1)).toBe('Alice');

  // Second run: override fetchUser with a mock for this run only
  const mockFetchUser = vi.fn(async (id: string) =>
    ok({ id, name: 'Mock User', email: 'mock@test.com' })
  );
  const result2 = await getPosts.run(
    async ({ step, deps }) => {
      const user = await step('fetchUser', () => deps.fetchUser('1'));
      return user.name;
    },
    { deps: { fetchUser: mockFetchUser } }
  );
  expect(unwrapOk(result2)).toBe('Mock User');
  expect(mockFetchUser).toHaveBeenCalledWith('1');

  // Third run: no override, still uses original deps
  const result3 = await getPosts.run(async ({ step, deps }) => {
    const user = await step('fetchUser', () => deps.fetchUser('1'));
    return user.name;
  });
  expect(unwrapOk(result3)).toBe('Alice');
});

it('partial deps override merges with creation-time deps', async () => {
  const getPosts = createWorkflow('getPosts', { fetchUser, fetchPosts });
  const mockFetchUser = vi.fn(async (id: string) =>
    ok({ id, name: 'Overridden', email: 'o@test.com' })
  );

  // Override only fetchUser; fetchPosts stays from creation-time
  const result = await getPosts.run(
    async ({ step, deps }) => {
      const user = await step('fetchUser', () => deps.fetchUser('1'));
      const posts = await step('fetchPosts', () => deps.fetchPosts(user.id));
      return { userName: user.name, postsCount: posts.length };
    },
    { deps: { fetchUser: mockFetchUser } }
  );
  expect(unwrapOk(result).userName).toBe('Overridden');
  expect(unwrapOk(result).postsCount).toBe(1); // fetchPosts still original
});
```

### Testing retries

```typescript
it('retries on failure', async () => {
  let attempts = 0;

  const deps = {
    fetchData: async (): AsyncResult<{ data: string }, { type: 'NETWORK_ERROR' }> => {
      attempts++;
      if (attempts < 3) return err({ type: 'NETWORK_ERROR' });
      return ok({ data: 'success' });
    },
  };

  const workflow = createWorkflow('retryTest', deps);

  const result = await workflow.run(async ({ step, deps }) => {
    return await step.retry('fetchData', () => deps.fetchData(), { attempts: 3 });
  });

  expect(unwrapOk(result).data).toBe('success');
  expect(attempts).toBe(3);
});
```

### Named runs in tests

Use **`workflow.run('test-run', fn)`** or **`workflow.run('test-run', fn, config)`** when you need a stable run id for events or assertions:

```typescript
it('run(name, fn) uses name as workflowId in events', async () => {
  const events = [];
  const workflow = createWorkflow('myWorkflow', { fetchUser }, {
    onEvent: (e) => events.push(e),
  });

  await workflow.run('custom-run-id', async ({ step, deps }) => {
    return await step('getUser', () => deps.fetchUser('1'));
  });

  expect(events[0].workflowId).toBe('custom-run-id');
});
```

---

## Documentation and static analysis

### Documentation options

- **Workflows:** Set `description` and `markdown` in `createWorkflow` (deps or second-argument options) for doc generation and static analysis. Not available on `run()` / `runSaga()` (no options object).
- **Steps:** Set `description` and `markdown` in step options, e.g. `step('id', fn, { key, description, markdown })`, `step.sleep(id, duration, { description, markdown })`. Saga callbacks expose the same `step` (with optional `{ compensate }`). Optional metadata for observability and static analysis: `intent`, `domain`, `owner`, `tags`, `stateChanges`, `emits`, `calls`, `errorMeta` (see API reference).

### Static analysis output

`awaitly-analyze` can output JSON via `renderStaticJSON(ir)`. The shape includes:

- `root.workflowName`, `root.description`, `root.markdown`
- `root.children` (steps and control nodes; steps have `stepId`, `name`, `key`, `description`, `markdown`; when step options include metadata, also `intent`, `domain`, `owner`, `tags`, `stateChanges`, `emits`, `calls`, `errorMeta`)
- `root.dependencies` (each: `name`, `typeSignature?` when type checker available, `errorTypes`)

Full structure is documented in awaitly-analyze README (“JSON output shape”) and in `packages/awaitly-analyze/schema/static-workflow-ir.schema.json`.

### Options quick reference

| Context | Option keys (use when generating/editing workflow code) |
|---------|--------------------------------------------------------|
| Creation-time (createWorkflow / createSagaWorkflow) | `description`, `markdown`, `strict`, `catchUnexpected`, `onEvent`, `createContext`, `cache`, `resumeState`, `signal`, `streamStore`, `graph` (declared workflow graph — a `WorkflowDiagramDSL` from awaitly-analyze or a plain list of ids; any runtime step/decision id not in the graph fails the workflow immediately, guaranteeing the diagram matches reality; ids with `{placeholder}` segments like `item-{i}` match any value in that slot) |
| Per-run (second argument to `workflow.run(fn, config)` or `workflow.run(name, fn, config)`) | `deps` (partial override; merges with creation-time deps), `onEvent`, `resumeState`, `cache`, `signal`, `createContext`, `onError`, `onBeforeStart`, `onAfterStep`, `shouldRun`, `streamStore`, `graph` (overrides creation-time declared graph) — use for testing (deps override) or per-run hooks. |
| Step (step, step.try, step.all, step.map, step.race, step.sleep, step.retry, step.withTimeout, step.fromResult, step.fromNullable, step.withFallback, step.withResource, step.workflow) | **Every step type**: first arg is string (ID or name, required). No `name` in options. `step(id, fn, opts)`, `step.try(id, fn, { error \| onError, retry?, timeout?, compensate?, key?, ttl? })`, `step.all(name, shape, opts?)`, `step.map(id, items, mapper, opts?)`, `step.race(name, callback)`, `step.sleep(id, duration, opts?)`, `step.retry(id, fn, opts)`, `step.withTimeout(id, fn, opts)`, `step.fromResult(id, fn, opts)`, `step.fromNullable(id, fn, onNull)`, `step.withFallback(id, primaryGetter, opts?)`, `step.withResource(id, { acquire, use, release }, opts?)`, `step.workflow(id, getter, opts?)`. Options (where applicable): `key`, `description`, `markdown`, `ttl`, `retry`, `timeout`, `signal`, `compensate`, and optional metadata `intent`, `domain`, `owner`, `tags`, `stateChanges`, `emits`, `calls`, `errorMeta`. For createWorkflow cache: `step(id, () => dep(), { key })` for lazy cache checks; `step.all`/`step.map` only cache when `key` is provided. |
| Saga callback | `({ step, deps }) => …` — `step(id, fn, { compensate })` mirrors workflow `step`. Use `step.try(id, fn, { error \| onError, compensate? })` for throwing ops. Run via `saga.run(fn)`. |

---

## Imports

Use the task-shaped entry point for the capability being implemented. All imports are **named imports** — there is no `Awaitly` namespace object:

```typescript
// Core front door — Result primitives, TaggedError, matching, and durations
import {
  ok, err,                           // constructors
  type AsyncResult, type Result,     // types
  type ErrorOf, type Errors, type ErrorsOf, // type helpers
  match, matchError,                 // boundary mapping
  UnexpectedError, isUnexpectedError, // error handling
  unwrapOr, unwrapOrElse,           // defaults
  map, mapError,                     // transform
  andThen, orElse,                   // chain
  fromNullable, from, fromPromise,   // wrap
  isOk, isErr,                       // guards
  tap, tapError,                     // side effects
  allAsync,                          // parallel
} from 'awaitly';

// Lightweight step composition and dependency protection
import { run } from 'awaitly';
import { retry, timeout, createCircuitBreaker } from 'awaitly';

// Workflow composition
import { createWorkflow } from 'awaitly';

// Independent production capabilities
import { durable } from 'awaitly/durable';
import { type SnapshotStore, type DurableStore, serializeResumeState } from 'awaitly/durable';
import { createSagaWorkflow } from 'awaitly/durable';
import { createApprovalStep } from 'awaitly/durable';
import { createMemoryStreamStore } from 'awaitly/durable';
import { createWebhookHandler } from 'awaitly/durable';
import { createEngine } from 'awaitly/durable';

// Testing
import { unwrapOk, unwrapErr } from 'awaitly/testing';
```

**Tree-shaking:** For minimal bundle size, use the `awaitly/result` entry point:

```typescript
// Result types only (minimal bundle)
import { ok, err, type AsyncResult } from 'awaitly/result';
```

---

## Workflow Engine

`createEngine()` provides a polling background engine for durable workflow orchestration.

```typescript
import { createEngine } from 'awaitly/durable';

const engine = createEngine({
  store,
  workflows: {
    checkout: { deps, fn: async ({ step, deps }) => { /* ... */ } },
  },
  concurrency: 5,
  onEvent: (e) => console.log(e.type),
});

// Enqueue a workflow run
await engine.enqueue('checkout', { id: 'order-123', input: { orderId: '123' } });

// Schedule recurring runs
const scheduleId = engine.schedule('checkout', { intervalMs: 86_400_000 });

// Start polling loop
await engine.start();

// Graceful shutdown
await engine.stop();
```

**Several engines:** give them one store with leases, such as `postgres({ url, lock: {} })`. One engine runs each job and renews its lease, and another picks the job up after a crash. Without leases, run one engine. Jobs with the same `idempotencyKey` run one at a time and share the first result.

**Ids:** `enqueue` and `durable.run` refuse ids that start with `idem:` or `__awaitly_`. Skip rows with those ids when you read `durable.listPending(store)`.

**Import:** `'awaitly/durable'` — exports `createEngine`, `Engine`, `EngineOptions`, `EngineEvent`, `EnqueueOptions`, `ScheduleOptions`, `WorkflowRegistration`.

---

## Input Validation (Standard Schema)

Validate workflow input against any Standard Schema-compatible schema (Zod, Valibot, ArkType).

```typescript
import { validateInput, isInputValidationError } from 'awaitly';
import { z } from 'zod';

const schema = z.object({ orderId: z.string(), amount: z.number().positive() });

const result = await validateInput(schema, rawInput);
if (!result.ok) {
  // result.error is InputValidationError { type: "INPUT_VALIDATION_ERROR", issues, message }
  console.error(result.error.issues);
}
```

**Import:** `'awaitly'` — exports `validateInput`, `isInputValidationError`, type `InputValidationError`.

Optional peer dep: `@standard-schema/spec`.

---

## Test Runner

Run real workflows with real deps, capturing per-step results and events. Complements `createWorkflowHarness` (mocking) — no mocks needed.

```typescript
import { testWorkflow } from 'awaitly/testing';

const result = await testWorkflow(
  { getUser, getPosts },
  async ({ step, deps: { getUser, getPosts } }) => {
    const user = await step('user', () => getUser('1'));
    const posts = await step('posts', () => getPosts(user.id));
    return { user, posts };
  }
);

expect(result.result.ok).toBe(true);
expect(result.steps['user'].result.ok).toBe(true);
expect(result.stepOrder).toEqual(['user', 'posts']);
console.log(`Took ${result.durationMs}ms`);
```

**Import:** `'awaitly/testing'` — exports `testWorkflow`, `TestWorkflowResult`, `TestWorkflowOptions`, `TestStepResult`.

### Every path (model-based testing)

Use `exploreWorkflow` for workflows that charge, reserve or roll back. It runs the real workflow once for every order and combination of the dep outcomes you name, and checks each run.

```typescript
import { createSagaWorkflow } from 'awaitly/durable';
import { exploreWorkflow } from 'awaitly/testing';
import { ok, err } from 'awaitly';

const checkout = createSagaWorkflow('checkout', { reserve, release, charge, refund, ship });

const runs = await exploreWorkflow(
  () => ({
    reserve: { held: ok({ id: 'r1' }), soldOut: err({ type: 'SOLD_OUT' }) },
    release: { released: ok(undefined) },
    charge: { charged: ok({ id: 'c1' }), declined: err({ type: 'DECLINED' }) },
    refund: { refunded: ok(undefined) },
    ship: { shipped: ok(undefined), failed: err({ type: 'SHIP_FAILED' }) },
  }),
  (config) =>
    checkout.run(async ({ step, deps }) => {
      const hold = await step('reserve', () => deps.reserve(), {
        compensate: (h) => deps.release(h.id),
      });
      await step('charge', () => deps.charge(hold.id), {
        compensate: (c) => deps.refund(c.id),
      });
      await step('ship', () => deps.ship());
    }, config),
  {
    // Runs after every path.
    check({ calls, result }) {
      const charged = calls.some((c) => c.dep === 'charge' && c.outcome === 'charged');
      const refunded = calls.some((c) => c.dep === 'refund' && c.outcome === 'refunded');
      expect(refunded).toBe(charged && !result.ok);
    },
  }
);

expect(runs.map((r) => r.path)).toEqual([
  'reserve held → charge charged → ship shipped',
  'reserve held → charge charged → ship failed → refund refunded → release released',
  'reserve held → charge declined → release released',
  'reserve soldOut',
]);
```

- Pass the whole `config` (`deps`, `clock`, `onEvent`) to `run`. Retry delays and timeouts then become steps in the path and take no real time.
- Plain `run()` works too: `({ deps, clock, onEvent }) => checkout(deps, { clock, onEvent })`, where `checkout` passes the options to `run(fn, options)`.
- Declare **every** dep: one left out runs for real.
- Build values inside the `outcomes` function and inputs inside `run`, so no run sees what another changed.
- Give a dep several `ok` outcomes when its value picks a branch. Explore once per input when the input picks it.
- Write `check` from the requirements, such as "a customer with no order is never charged".
- Two workers: wrap the state they share, `const store = shared(createStore())`, and return `Promise.all([worker(), worker()])`. Every order of their calls to it is a path. Its methods must be async. For two processes with `durable.run`, give each worker its own `shared(store)` around one store.
- Crashes: `({ deps, clock, crashable }) => crashable(() => run(deps, fn, { clock }))` crashes once wherever it waits for a dep, the clock or a `shared` call (not other I/O), then starts again. Create what outlives the process outside `crashable` and wrap it in `shared`.
- Keep inputs small. More than `maxRuns` (1000) paths throws.

---

## Durable Error Types

### LeaseExpiredError

Returned when a workflow's lock lease expires mid-execution.

```typescript
import { isLeaseExpired } from 'awaitly/durable';

if (isLeaseExpired(error)) {
  console.warn(`Lease lost for workflow ${error.workflowId}`);
}
```

### IdempotencyConflictError

Returned when an idempotency key is reused with different input.

```typescript
import { isIdempotencyConflict } from 'awaitly/durable';

if (isIdempotencyConflict(error)) {
  console.warn(`Duplicate key ${error.idempotencyKey} for ${error.workflowId}`);
}
```

### Resuming failed steps

`resumeFailedSteps` decides which failed steps a resume restores from the snapshot:

- `'crashed'` (default) — a step that failed by **throwing** is retried (the worker died, the socket dropped); a step that failed with a typed `err` reached a decision and stays decided.
- `'all'` — restore every failed step, crashes included.

```typescript
const result = await durable.run(deps, fn, {
  id: 'my-workflow',
  store,
  resumeFailedSteps: 'crashed',
});
```

### Store types

`durable.run`'s `store` option takes `DurableStore`, the contract the shipped adapters implement (`save` also accepts a `ResumeState`, `load` may return one). Pass `postgres()`, `mongo()`, or `libsql()` directly — no cast. Implement `SnapshotStore` for a custom store.

Each adapter creates its schema on first use, safely across concurrent workers. Two operational options:

```typescript
// Report background errors on idle connections in a pool the store owns.
postgres({ url, onPoolError: (error) => logger.warn({ error }) });

// Several processes can share one local file; the store waits for SQLite's writer lock.
libsql('file:./workflow.db');
```

A pool or client you supply keeps its own error handling, lifecycle, and busy policy.

### WorkflowLock.renew()

Optional lease renewal. When a store implements `renew`, `durable.run` starts a heartbeat that extends the lease during execution. Failure aborts the workflow.

```typescript
// Store implementations (libsql, mongo, postgres) now support renew()
const result = await durable.run(deps, fn, {
  id: 'my-workflow',
  store,
  lockTtlMs: 30_000,
  heartbeatIntervalMs: 10_000,
});
```

## AWS Lambda durable functions

`awaitly-durable-lambda` is a drop-in for `@aws/durable-execution-sdk-js`: same `withDurableExecution`, same `context.*` signatures. Write native durable handlers; awaitly adds types.

- **MUST** keep native signatures: `withDurableExecution(async (event: Event, context) => { ... })`, `context.step(name, fn)`.
- **MUST** return `err(...)` from a step for an expected failure. Lambda checkpoints it and does not retry it. Throw for faults that Lambda should retry.
- **MUST** handle a failed step Result with an early return: `if (!result.ok) return result;`. The handler's result type then unions every failure.
- **MUST** compute time, random values, and IDs inside `context.step(...)`. Lambda replays the handler body after every wait, callback, and retry.
- **MUST NOT** call durable operations inside a step function, or use a parent context inside `runInChildContext`, `map`, or `parallel` callbacks.
- Keep step Results JSON-safe: Lambda stores them as JSON, so a `Date` returns as a string. To keep `Date`, `Map`, `BigInt`, `Buffer` or `Error` values, pass `{ serdes: richSerdes }` to that step. Set it per operation, since `context.configureSerdes` also changes `context.invoke` payloads.
- Log failures with `withDurableExecution(handler, { plugins: [failureLog()] })`. It writes `ERROR` for a failed execution and `WARN` for a returned `err(...)`, and explains replay violations, so leave out `replayDiagnostics()`.
- Trace with `plugins: [traceResults(createOtelPluginFactory(config))]` from `@aws/durable-execution-sdk-js-otel` 2.1. A step that returns `err(...)` gets `awaitly.outcome: "error"` and `error.type` on its span.
- Validate events with `withDurableExecution(validateEvent(schema, handler))`; invalid input returns `err({ type: "INVALID_EVENT", issues })`.
- Type invokes with `durableFunction<typeof handler>(qualifiedArn)` and `context.invoke(name, target, input)`.
- Test with `awaitly-durable-lambda/testing`: `new LocalDurableTestRunner({ handlerFunction })` infers payload and result types.
- Lint with `eslint-plugin-awaitly` (`configs.durable` or `recommended`).

## Cloudflare Workflows

`awaitly-durable-cloudflare` types Cloudflare Workflows. Cloudflare stores the checkpoints and runs sleeps, events and retries.

- **MUST** build the class with `defineWorkflow({ params, run })` and export it under the wrangler `class_name`. Inside `run`, `step.do` accepts callbacks that return awaitly Results.
- **MUST** return `err(...)` from `step.do` for an expected failure. Cloudflare checkpoints it and does not retry it. Throw for faults the step's `retries` config should retry.
- **MUST** handle a failed step Result with an early return: `if (!result.ok) return result;`. The workflow's result type then unions every failure.
- **MUST** compute time, random values, and IDs inside `step.do(...)`. Cloudflare runs `run` again from the top after every sleep, event, and retry.
- Wait with `step.sleep`, `step.sleepUntil`, and `step.waitForEvent`. The instance hibernates until Cloudflare wakes it.
- Type the binding with `typedWorkflow<typeof MyWorkflow>(env.BINDING)`: `create` checks params and `status().output` carries the Result union.
- With `params`, an invalid payload completes the instance with `err({ type: "INVALID_PARAMS", issues })` before any step runs.
- Keep an `Err`'s `cause` an `Error` or plain data. `status().output` arrives as JSON, so an `Error` cause reads back as `{}`.

