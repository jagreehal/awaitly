---
"awaitly": minor
"awaitly-analyze": minor
---

`exploreWorkflow` in `awaitly/testing` runs your real workflow down every path.

- Name the outcomes each dep can have. You get one run for each order and combination of them, across branches, retries, timeouts, parallel steps and rollbacks. Your `check` runs on each path, and a failure names the path.
- It works with `run()`, `createWorkflow` and `createSagaWorkflow`, and takes no real time.
- `step.sleep`, retry delays and timeouts can be any length, such as `"30d"`. `Duration.infinity` waits until the workflow is aborted.
- A custom `Clock` can pick jittered delays with `pickDelay(range)`. `run()` accepts `clock` in its types.
- In `awaitly-analyze`, `countsFromTraces` counts each run on the branch it took, so you can list the transitions your paths leave out. `meta.implicit` marks every state that emits no runtime event.
