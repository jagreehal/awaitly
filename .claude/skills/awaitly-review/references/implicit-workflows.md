# Find implicit workflows

An implicit workflow is a sequence of effects whose failure handling is spread across try/catch blocks, flags and status columns instead of steps. The test: if the third effect fails, does the code know what the first two did and undo or resume them?

## Signals to grep for

- try/catch ladders with manual rollback in the catch (`await refund(...)` inside `catch`).
- A status column or flag set before a sequence of awaits and reset after it (`status: 'processing'` ... `status: 'done'`).
- Hand-rolled retry loops (`for (let attempt...`, `while (retries--)`) and `setTimeout` backoff.
- `Promise.all` over effects where one rejection leaves the others committed.
- Functions returning `{ success: boolean; error?: string }` or `null` for failure.
- Queue consumers, webhook handlers, cron jobs and Lambda handlers doing more than one write.
- Existing awaitly code with effects outside steps, or a long `run` with no `compensate` anywhere.

```sh
git grep -nE "catch \\(|retries|attempt\\+\\+|status: ['\"](pending|processing)|Promise\\.all" -- '*.ts'
```

## For each candidate

1. Trace the entry point to every effect, in order, citing `path:line`.
2. For each effect, write what happens today if a later effect fails, if this one is retried, and if the process dies right after it.
3. Name the worst sequence as a [workflow bug kind](workflow-bugs.md) with a consequence.
4. Sketch the awaitly version: `run` for a single function, `createWorkflow(name, deps)` for DI and testing, `durable.run` when a crash midway must resume. Static step ids, `compensate` on each effect before a fallible step, `retry` only on idempotent steps, `step.forEach` with `stepIdPattern` for per-item work.
5. Skip candidates with one effect and no retry; there is nothing to coordinate. Say so in one line rather than listing them.

Rank by consequence (money, data loss, stuck users first). When the agent can write files and the user wants it kept, record the list in `docs/implicit-workflows.md` and update it on later runs.
