---
"awaitly": minor
"awaitly-analyze": minor
"eslint-plugin-awaitly": minor
---

`awaitly-analyze review` checks what a `durable.run` workflow resumes by. It reports a renamed step id, a changed step `key`, a changed `step.forEach` `stepIdPattern` and a changed `step.allSettled` group key as regressions, since a run in progress matches its checkpoints by them. A rename that keeps an explicit `key` passes.

A new **Changed deps** check lists each workflow that calls a function the change edited in another file. The review follows named, default and namespace imports through same-file bindings, and includes untracked files in a working-tree review. When the function gains a throw that escapes it and the workflow is durable, the review reports a regression: a thrown step re-runs on resume.

Two doctor rules cover retries. `timeout-without-signal` flags a retried step whose timeout has no `signal`, so the timed-out attempt keeps running beside the retry. `retry-without-predicate` flags a retry with no `retryIf` or `shouldRetry`, since the default retries every typed error. Their slugs, `step-timeout-signal` and `step-retry-predicate`, join `awaitly/slugs`.

`awaitly/durable-no-nondeterminism` covers `durable.run` from `awaitly/durable`. It flags time, randomness and generated ids in the run's `id`, in the callback, and in step code that runs again on resume: keys, `step.if`, `step.label`, `step.branch`, `step.race`, `step.forEach`, and `step.all` or `step.map` without a key.

The new `awaitly-review` skill reviews a change for workflow bugs such as repeated charges, missing compensation and resume drift. It also finds code that should be a workflow and checks that a fix removes the failing path.
