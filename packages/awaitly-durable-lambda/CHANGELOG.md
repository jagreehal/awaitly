# awaitly-durable-lambda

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
