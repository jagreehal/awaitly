---
"awaitly": minor
"awaitly-postgres": minor
"awaitly-mongo": minor
"awaitly-libsql": minor
"awaitly-durable-lambda": patch
"awaitly-visualizer": patch
---

`exploreWorkflow` tests two workers and crashes, and several engines can share one store.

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
