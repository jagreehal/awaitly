---
'awaitly-durable-lambda': major
'awaitly': patch
'awaitly-analyze': patch
'awaitly-durable-cloudflare': patch
'awaitly-libsql': patch
'awaitly-mongo': patch
'awaitly-postgres': patch
'awaitly-visualizer': patch
'eslint-plugin-awaitly': patch
---

CommonJS TypeScript projects on `module: node16` can import all awaitly packages. `awaitly-libsql` exports `LibSqlClient`, the type of its `client` option; pass any `@libsql/client` client.

`awaitly-durable-lambda` supports AWS's durable execution SDK 3 and adds:

- `failureLog()` logs executions that fail or return `err(...)`.
- `richSerdes` keeps a step's `Date`, `Map`, `BigInt`, `Buffer` and `Error` values as the types you returned.
- `traceResults()` adds a returned error's type to its span in AWS's OpenTelemetry trace.

To upgrade, install `@aws/durable-execution-sdk-js` 3.2 and, for tests, `@aws/durable-execution-sdk-js-testing` 1.4. With OpenTelemetry, install `@aws/durable-execution-sdk-js-otel` 2.1 and replace `new ExecutionOtelPlugin(config)` with `createOtelPluginFactory(config)`.
