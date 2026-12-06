# awaitly-durable-cloudflare

## 0.1.0

### Minor Changes

- cca4fc6: New package `awaitly-durable-cloudflare` for typed Cloudflare Workflows.

  - `defineWorkflow({ params, run })` builds a Workflow class. `step.do` accepts callbacks that return awaitly Results and keeps the native retry-config types.
  - `params` takes any Standard Schema library. An invalid payload completes the instance with `err({ type: 'INVALID_PARAMS', issues })`.
  - `typedWorkflow<typeof MyWorkflow>(env.BINDING)` checks `create` params and types `instance.status().output` with the workflow's Result union.
  - Under Node, workflow classes construct and run directly in unit tests.
