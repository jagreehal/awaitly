# Workflow bug kinds, parity checks, ledger

Check each lead against every kind that applies. Report a bug once, under the kind that names its cause.

Key awaitly semantics the kinds depend on:

- An `err` from any step short-circuits the run. **Every step after an effect is an exit** for that effect.
- `compensate` runs only for steps that completed before the failure, in reverse order. Effects done outside a step, or in a step without `compensate`, are never undone.
- `step.retry`, the `retry` option, and `step.try({ retry })` re-run the whole thunk.
- Under `durable.run`, a completed step is restored from the store by its key (its id, or `id@iteration` in `step.forEach`). A step that **threw** is re-run on resume; a step that returned **err** stays decided (`resumeFailedSteps`).
- `step.withTimeout` returns `STEP_TIMEOUT` at the deadline. The operation keeps running unless it receives the abort signal (`timeout: { ms, signal: true }`) and honours it.
- `step.all` / `step.map` fail fast; siblings already started keep running. `step.all`/`step.map` only cache with an explicit `key`.

## Kinds

1. **Repeated effect.** A non-idempotent effect (charge, email, insert, publish, external POST) can run twice: wrapped in a retry; inside a step that throws after the effect so a durable resume re-runs it; behind a timeout that does not cancel and is then retried; in a workflow triggered by a webhook or queue with at-least-once delivery and no idempotency key or durable `id` derived from the event. Check `shouldRetry`/`retryIf`: retrying on every error retries declines and validation failures too.
2. **Missing or broken compensation.** An effect before a fallible step has no `compensate`. A compensation reads something other than its step's value (a closure variable that may be unset). A compensation can itself fail and nothing reports it. A new step was inserted between an effect and its compensation's assumptions. An effect moved out of a step (or into a helper called outside `step`) silently lost its rollback. A step that writes and then fails leaves its write, since no compensation is recorded for it. A compensation that restores a whole record read before the step overwrites what other requests changed since. A compensation that deletes the step's record leaves copies and recalculated fields on other records. An irreversible call (email, payout) whose failure is ambiguous, such as a provider timeout after the send, rolls back records the recipient now holds: an outbox row written with the record, sent outside the saga with an idempotency key, closes it.
3. **Durable identity drift.** In `durable.run`, a change renames a step id, changes a `key`, changes `stepIdPattern`, reorders or inserts items so index-based iteration keys shift, or changes a step's output shape. In-flight runs then resume against the new code: a renamed step re-runs (repeated effect), a shifted key restores the wrong item's result, a changed shape hands old data to new code. Also: `Date.now()`, `Math.random()`, `new Date()` or env reads outside a step make a resume take a different branch (lint `durable-no-nondeterminism` covers some). Ask whether in-flight runs exist and how they are drained or versioned.
4. **Decided vs crashed flip.** A dep that used to return `err` now throws (or the reverse), or `step` became `step.try`. On durable resume that turns a decided failure into a retried one (repeated effect) or a transient crash into a permanent failure (stuck run).
5. **Swallowed failure.** A failure becomes `ok`: `.catch(() => default)` or `try/catch` inside a step body or dep; `step.withFallback` that falls back on a non-transient error (validation, decline, auth) and so hides it or performs a second effect; `step.allSettled` whose `errors` are never read; a boundary `{ ok, err }` catch-all that maps every error to the same response. Telemetry also loses it if the typed error has no `cause`.
6. **Error union drift.** A dep gains, loses or renames an error `type`. Check every boundary `match`, every `shouldRetry`, every serializer/HTTP mapping, every persisted or logged `type` string, and client code that switches on it. A catch-all arm absorbing a new variant into the wrong status code is a finding.
7. **Stale read across steps.** A step reads state (stock, balance, status, version), later steps act on it after other awaits, and nothing re-checks: two concurrent runs for the same entity both pass the check. Look for a lock, a conditional write (`WHERE status = ...`, version/etag), or a durable `id` per entity. `step.all` branches writing the same entity belong here.
8. **Stuck external state.** A step writes a status, lock, reservation or flag (`processing`, `locked`, `reserved`), and some later exit leaves it set: an `err` short-circuit at any later step, `STEP_TIMEOUT`, an early `return`, a throw, `IterationLimitError`, lease loss. Each needs a `compensate`, a reset at the boundary, or an expiry. Run exit parity.
9. **Work outliving the run or step.** A promise started and not awaited inside a step body or callback; a timer or subscription started in a step; a timed-out operation without the abort signal; a `step.all` sibling still running after a fast failure; a `step.race` loser that still commits its effect; `step.withResource` replaced by manual acquire/release that a short-circuit skips.
10. **Cache key collision.** A static `key` (or step id used as cache key) inside a manual loop or shared across tenants/users, so a later item gets an earlier item's cached result. A `ttl` long enough to serve stale data. A `key` derived from something that changes between attempts, so the cache never hits and the effect repeats.
11. **Concurrency shape change.** `step.all` ↔ `step.allSettled` ↔ sequential changes when effects happen and which ones get compensated. Sequential → parallel can start an effect that previously never ran because an earlier step would have failed first.
12. **Boundary mismatch.** `workflow.run` result is not handled (floating), or is handled by checking `.ok` and dropping the error, or an `UnexpectedError` arm rethrows without `cause`. Lint covers floating results; you cover what the handler does with each arm.

## Parity checks (find what is missing)

Bugs reviews miss most are lines that are not there.

- **Exit parity.** For each step that has an effect, list every later exit: each later step's err, each `STEP_TIMEOUT`, early returns, throws, lease loss. Mark each as undoing the effect (compensate, reset, idempotent retry) or not.
- **Compensation parity.** Every effectful step before a fallible step has `compensate`, or a written reason it does not need one.
- **Retry parity.** Every retried thunk is idempotent: it passes an idempotency key, uses a conditional write, or is read-only.
- **Sibling parity.** Other workflows or handlers that call the same dep: did the change fix or break only one of them?
- **Arm parity.** Every error `type` the workflow union can produce has a deliberate arm at each boundary.
- **Durable parity.** `git diff` the step ids, keys and `stepIdPattern`s of every `durable.run` workflow. Any change needs an answer for in-flight runs.

## Ledger

Every lead ends as one of:

- **finding**: the sequence reaches the bad state; you can cite each step.
- **question**: depends on something you cannot see (store config, delivery guarantee, whether runs are in flight). Ask it plainly.
- **cleared**: cite the line that blocks the sequence (the `compensate`, the idempotency key, the conditional write).
- **not checked**: say why.

## Verify before reporting

Re-read each cited line. Confirm the short-circuit actually happens there (the step returns a typed err in that path, not a value). Confirm no `compensate`, `finally`-style boundary reset, or conditional write elsewhere blocks it. Confirm the dep really is non-idempotent (read the dep, not its name). Drop anything that fails.
