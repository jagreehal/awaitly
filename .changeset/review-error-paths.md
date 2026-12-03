---
"awaitly-analyze": minor
---

`awaitly-analyze review` reports three findings for step errors that never reach the workflow result:

- `discarded-step`: a step promise that nothing awaits, called on its own or stored and left unused.
- `swallowed-step-error`: a `catch` or `.catch()` around a step with a path that neither rethrows nor runs a recovery step, or a `finally` that returns over the step's error.
- `throw-in-workflow`: a `throw` in the workflow callback, a step's thunk or an awaited promise handler, which reaches the caller as `UnexpectedError`. A throw inside `step.try` stays out.

The review compares from the merge base of `--base` and `--head`, and the JSON report gains `changed`. The analyzer takes a `fileName` option and parses JSX for `.tsx` names.

The GitHub Action stays quiet on pull requests that change no workflow: no comment, one line in the job summary, and it deletes its earlier comment. `comment-on` sets the lowest risk that gets a comment, and `fail-on` (`never`, `moderate` or `high`) sets the gate.
