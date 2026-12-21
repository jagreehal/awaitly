# awaitly-durable-lambda

## 11.0.0

### Patch Changes

- Updated dependencies [1616131]
  - awaitly@7.9.0

## 10.0.0

### Patch Changes

- 8139f38: `exploreWorkflow` tests two workers and crashes, and several engines can share one store.

  - `shared(store)` makes each call to shared state part of the path, so you see every order two workers can run in. `crashable(fn)` crashes a process wherever it waits and starts it again. Both work with `run()`, `createWorkflow` and `durable.run`.
  - `createEngine` takes a lease on each job, renews it, and picks up jobs from crashed workers. Jobs with the same `id` or `idempotencyKey` run one after another, and one engine reports each end.
  - The Postgres, MongoDB and libSQL stores check the lease in the same operation as each write (`writeUnderLease`). `list({ prefix })` matches the exact prefix.
  - `durable.run` with an `idempotencyKey` resumes after a crash, and two workflows with one key take turns. Parallel steps resume in any order, and each keeps its result when another one fails.
  - A half-open circuit breaker admits `halfOpenMax` calls. `reset()` on a limiter lets waiting calls continue. Limiters and schedules throw a `RangeError` for a setting they cannot follow.
  - `richSerdes` keeps a step's result type, and built-in errors such as `TypeError` keep theirs after a replay.
  - The packages use current versions of `pg`, `mongodb`, `@libsql/client`, `pako` and `@slack/web-api`.

  To upgrade:

  - Stop old workers before you start new ones if you use an `idempotencyKey` or a store `prefix`.
  - Rename workflow ids that start with `idem:` or `__awaitly_`. Awaitly keeps its own rows there.
  - Return JSON values from workflows with an `idempotencyKey`, such as `date.toISOString()` for a date.
  - Run MongoDB as a replica set to check leases in each write. A URL with `replicaSet=` now follows the set to its other servers. Add `directConnection=true` to stay on one.
  - Enqueue jobs again if an earlier version left them as `processing` and you want them to run.

- Updated dependencies [8139f38]
  - awaitly@7.8.0

## 9.0.0

### Patch Changes

- Updated dependencies [53be8ad]
  - awaitly@7.7.0

## 8.0.0

### Patch Changes

- Updated dependencies [157dedb]
  - awaitly@7.6.0

## 7.0.0

### Major Changes

- 3fa7d2e: CommonJS TypeScript projects on `module: node16` can import all awaitly packages. `awaitly-libsql` exports `LibSqlClient`, the type of its `client` option; pass any `@libsql/client` client.

  `awaitly-durable-lambda` supports AWS's durable execution SDK 3 and adds:

  - `failureLog()` logs executions that fail or return `err(...)`.
  - `richSerdes` keeps a step's `Date`, `Map`, `BigInt`, `Buffer` and `Error` values as the types you returned.
  - `traceResults()` adds a returned error's type to its span in AWS's OpenTelemetry trace.

  To upgrade, install `@aws/durable-execution-sdk-js` 3.2 and, for tests, `@aws/durable-execution-sdk-js-testing` 1.4. With OpenTelemetry, install `@aws/durable-execution-sdk-js-otel` 2.1 and replace `new ExecutionOtelPlugin(config)` with `createOtelPluginFactory(config)`.

### Patch Changes

- Updated dependencies [3fa7d2e]
  - awaitly@7.5.2

## 6.0.0

### Patch Changes

- Updated dependencies [e640d21]
  - awaitly@7.5.0

## 5.0.0

### Patch Changes

- Updated dependencies [c41edaa]
  - awaitly@7.4.0

## 4.0.0

### Patch Changes

- Updated dependencies [ed057ea]
  - awaitly@7.3.0

## 3.0.0

### Patch Changes

- Updated dependencies [69d0f90]
- Updated dependencies [41189c0]
  - awaitly@7.2.0

## 2.0.0

### Patch Changes

- Updated dependencies [1d11d81]
  - awaitly@7.1.0

## 1.0.0

### Minor Changes

- 7c58239: Add AWS Lambda durable functions support.

  - `awaitly-durable-lambda`: a drop-in, typed handler facade over `@aws/durable-execution-sdk-js`, with typed `context.invoke` through `durableFunction()`, `validateEvent()` for Standard Schema event validation, `replayDiagnostics()`, and typed test runners in `awaitly-durable-lambda/testing`. It works with AWS's OpenTelemetry plugin and autotel-aws through the native `plugins` option.
  - `eslint-plugin-awaitly`: `durable-no-nondeterminism`, `durable-context-scope`, `durable-callback-timeout`, and `durable-no-step-closure-mutation`, in `recommended` and as the `durable` config.
  - `awaitly-analyze`: diagrams of durable handlers, covering steps, waits, callbacks, invokes, `parallel`, `map`, child contexts, and early returns.
  - `awaitly`: `durable-*` slugs.

### Patch Changes

- Updated dependencies [7c58239]
- Updated dependencies [f68d549]
  - awaitly@7.0.0
