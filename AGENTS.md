## Linting (auto-anti-slop)

When you finish a turn, a hook lints the files you changed with Oxlint and sends back any
errors. Fix the code; don't disable the rule or add an `oxlint-disable` comment unless the
user agrees, and then give the reason after ` -- `. `npx oxlint --fix <file>` applies
autofixes. Each rule is explained, with a fix, in `node_modules/auto-anti-slop/docs/rules/`.
`oxlint-suppressions.json`, if present, records existing findings: never run
`oxlint --suppress-all` to hide new ones.

Fix structural errors (import cycles, exposed fields, long or complex code) from
first principles; don't move code around to silence them. Cycles: which module belongs at
which layer? Exposed fields: what do callers do with them, and what is the
narrowest interface that serves that? Fix related errors together, not one at a time.
