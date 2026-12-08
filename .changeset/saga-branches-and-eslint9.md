---
"awaitly-analyze": patch
"eslint-plugin-awaitly": minor
"awaitly": patch
---

Saga diagrams follow the workflow's control flow.

- A failed step points to the undos that may have run before it, in the order they run. Steps on two branches of an `if` or two cases of a `switch` never undo each other.
- A step after a branch that breaks, returns or throws runs only on the other branch. Switch fallthrough carries a case's steps into the next case.
- A step assigned to an earlier variable, `payee = await step(...)`, appears with its compensation. With `??=`, `||=` or `&&=` it sits in a conditional.
- Steps under a labelled statement appear in the diagram, and an `if` with steps only in its `else` draws its skip path.

`eslint-plugin-awaitly` installs on ESLint 9, with a peer range of `>=9.0.0`.

New rule `result-no-rethrow`, in `recommended-strict`, flags a failed Result thrown again: `if (!saved.ok) throw saved.cause`. Return the failure, or map it with `err()`. `awaitly` gains the slug.

`step-no-bare-await` and `workflow-no-dynamic-import` report only inside a workflow callback. The plugin finds callbacks through imports: `import { run as execute } from 'awaitly'`, `aw.run`, and `.run` on a workflow from `createWorkflow` or `createSagaWorkflow` all count. `result-no-floating` accepts an awaited step whose value you discard.
