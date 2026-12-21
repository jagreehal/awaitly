---
"awaitly": minor
"awaitly-analyze": minor
"eslint-plugin-awaitly": minor
---

Name a run with `{ name: 'checkout' }`, and its span reads `run checkout`. `run.strict` takes `name` too, `workflowName` works as an alias, and events keep their `workflowName` field.

The analyzer and the `workflow-unnamed-trace` rule read the name as the runtime does: `name ?? workflowName`, inline spreads, `__proto__` setters and falsy literals. They report an unnamed run until you set `telemetry: false`, so you see every bare `run` span before it ships. The rule's new `emptyName` message points at an empty name that hides a named callback.

The analyzer matches `run` by its import, through local barrels (`export { run } from "awaitly"`, `export *`). It reads `obj["key"]` like `obj.key`, follows a callback that takes the whole context (`ctx.step(...)`, `const { step } = ctx`) and step aliases, and names a bracketed dep by its full key (`deps["load-user"]`).
