# awaitly-durable-cloudflare

## 4.0.0

### Patch Changes

- Updated dependencies [1616131]
  - awaitly@7.9.0

## 3.0.0

### Patch Changes

- Updated dependencies [8139f38]
  - awaitly@7.8.0

## 2.0.0

### Patch Changes

- Updated dependencies [53be8ad]
  - awaitly@7.7.0

## 1.0.0

### Patch Changes

- Updated dependencies [157dedb]
  - awaitly@7.6.0

## 0.1.1

### Patch Changes

- 3fa7d2e: CommonJS TypeScript projects on `module: node16` can import all awaitly packages. `awaitly-libsql` exports `LibSqlClient`, the type of its `client` option; pass any `@libsql/client` client.

  `awaitly-durable-lambda` supports AWS's durable execution SDK 3 and adds:

  - `failureLog()` logs executions that fail or return `err(...)`.
  - `richSerdes` keeps a step's `Date`, `Map`, `BigInt`, `Buffer` and `Error` values as the types you returned.
  - `traceResults()` adds a returned error's type to its span in AWS's OpenTelemetry trace.

  To upgrade, install `@aws/durable-execution-sdk-js` 3.2 and, for tests, `@aws/durable-execution-sdk-js-testing` 1.4. With OpenTelemetry, install `@aws/durable-execution-sdk-js-otel` 2.1 and replace `new ExecutionOtelPlugin(config)` with `createOtelPluginFactory(config)`.

- Updated dependencies [3fa7d2e]
  - awaitly@7.5.2

## 0.1.0

### Minor Changes

- cca4fc6: New package `awaitly-durable-cloudflare` for typed Cloudflare Workflows.

  - `defineWorkflow({ params, run })` builds a Workflow class. `step.do` accepts callbacks that return awaitly Results and keeps the native retry-config types.
  - `params` takes any Standard Schema library. An invalid payload completes the instance with `err({ type: 'INVALID_PARAMS', issues })`.
  - `typedWorkflow<typeof MyWorkflow>(env.BINDING)` checks `create` params and types `instance.status().output` with the workflow's Result union.
  - Under Node, workflow classes construct and run directly in unit tests.
