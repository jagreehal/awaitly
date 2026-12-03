---
name: awaitly-review
description: "Review a diff or PR for awaitly workflow bugs (double charges, missing compensation, durable resume drift, stuck status, swallowed errors), find code that is an implicit workflow and should use awaitly, and check that a fix removes the failing path. Use for 'review this PR for workflow bugs', 'what can this change break', 'find the implicit workflows in my app', 'check my fix'."
user-invocable: true
---

# Awaitly Review

| Request | Section |
| --- | --- |
| "review this PR / diff / branch" | [Review a change](#review-a-change) |
| "find the implicit workflows", "what should use awaitly" | [Find implicit workflows](#find-implicit-workflows) |
| "check my fix", "does this fix the bug" | [Check a fix](#check-a-fix) |

Rules for every section:

- Finding and reviewing never edit code. Ask before posting PR comments.
- Cite every claim as `path:line`. Keep three kinds of evidence apart in the answer: **read** (you traced it in source), **analyzer** (`awaitly-analyze` or lint said so), **ran** (a test or script you executed). Never report a run that did not happen.
- Lint and `--doctor` already catch the mechanical rules (`awaitly-patterns` skill: bare awaits, try/catch around steps, `Promise.all`, computed step ids, unnamed runs). List their output under its own heading. Your findings are the behaviour bugs those tools cannot see.
- A workflow bug needs a sequence: an earlier step, a failure at a later step, a retry, a resume, a duplicate trigger, or a concurrent run. A wrong value on a fresh, single, successful run is an ordinary bug: report it only if it is severe, and say it is not a workflow bug.

## Review a change

1. **Get the change.** `BASE=$(git merge-base origin/main HEAD)` (or the PR base). Read the diff and the PR description for intent.
2. **Run the tools.** From the repository root:

   ```sh
   npx awaitly-analyze review --base "$BASE" --format json   # structural diff per workflow, removed steps, new findings
   npx eslint <changed files>                                # if eslint-plugin-awaitly is configured
   ```

   Treat the output as leads, not findings. The review already flags renamed step ids, keys and `stepIdPatterns` in `durable.run` workflows, workflows that call a dep the change edited ("Changed deps"), and deps that now throw under `durable.run`. The doctor flags retried timeouts without `signal: true` and retries without `retryIf`. The review also flags a step that is not awaited (`discarded-step`), a catch or `.catch()` that drops a step's error (`swallowed-step-error`), and a `throw` in the workflow callback or an awaited promise handler (`throw-in-workflow`). Start from those, then look for what they cannot see. If the CLI cannot run, build the same list by hand.
3. **List leads.** One per: changed or added step (id, dep, options), changed `retry`/`timeout`/`compensate`/`key`/`stepIdPattern`, a dep whose error union or throw behaviour changed, a new early `return` or branch in a callback, any write to external state (DB status, queue, email, payment) inside or outside a step, a renamed error `type`, a changed boundary `match`, and any change under `durable.run`.
4. **Pick the depth.**
   - *none*: no executable code changed. Say so and stop.
   - *thorough*: the change touches `durable.run`, a store adapter, payments, compensation, retries on writes, queues or webhooks. Do two independent passes over every lead, then merge and re-verify.
   - *single*: everything else. One pass.
5. **Check each lead** against every kind in [references/workflow-bugs.md](references/workflow-bugs.md) that fits, and run the parity checks there. Follow the lead into unchanged code: the bug is often in a caller, a sibling workflow, or a boundary `match` the diff did not touch.
6. **Close the ledger.** Mark each lead *finding*, *question*, *cleared* (with the `path:line` that blocks the sequence), or *not checked* (with why). Re-trace each finding from its cited lines; drop any that fail. Re-read each clear; reopen it if the cited line does not actually block the sequence.
7. **Report** (format below). Only bugs the change introduces, makes reachable, or makes worse. Pre-existing bugs on touched lines go in a short separate list. Do not sweep the repo; offer [Find implicit workflows](#find-implicit-workflows) instead.

### Finding format

```md
### <kind>: <one-line consequence>  (severity: high | medium | low)
Sequence:
1. `src/checkout.ts:42` step 'charge' succeeds (card charged)
2. `src/checkout.ts:47` step 'reserve' returns err OUT_OF_STOCK
3. workflow short-circuits; 'charge' has no `compensate`
Consequence: customer charged, no order, no refund.
Evidence: read | analyzer | ran
Test sketch: override deps so reserve returns err; assert refund was called.
Fix sketch: `step('charge', ..., { compensate: (c) => deps.refund(c.id) })`
```

Severity: **high** loses or duplicates money, data or messages, or leaves state that needs a human to repair. **medium** leaves the user stuck until a retry or a reload, or reports the wrong error. **low** is degraded telemetry, logging or diagrams.

End with the ledger as a compact table (lead, verdict, deciding line) and the lint/analyzer output summary.

## Find implicit workflows

Follow [references/implicit-workflows.md](references/implicit-workflows.md). Output, per candidate ranked by consequence: entry point, the ordered effects with `path:line`, how each failure is handled today, the bug that allows (as a sequence), and an awaitly sketch (`run`/`createWorkflow`/`durable.run`, step ids, `compensate`, `retry`). Render the sketch with `awaitly-analyze <file>` only when you wrote it to a file the user asked for. For a large repo, say which areas you covered and which remain.

## Check a fix

1. Write the failing sequence as a test before trusting the fix: override deps so the step in question returns `err` (or throws, or is called twice), using the patterns in the `awaitly-patterns` skill (Testing section). Assert on the effect (refund called, status reset, charge called once), not only on the Result.
2. Run it against the base (`git stash` or a worktree) to see it fail, then against the fix to see it pass. Report both runs as **ran**.
3. Run `npx awaitly-analyze <file> --format json` before and after, or `generatePaths(ir)` (see `awaitly-analyze` skill), to confirm the bad path is gone and no step was removed by accident.
4. Re-check the fix against the kinds in workflow-bugs.md: fixes often add a retry that is not idempotent, or a compensation that can itself fail.
