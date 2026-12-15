---
"awaitly": minor
"awaitly-analyze": minor
---

Every step a workflow runs reports itself, and awaitly-analyze checks its XState machines against real runs.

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
