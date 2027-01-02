---
"awaitly-analyze": minor
---

Charts from `--format=xstate` and `renderMachineJSON` show failures in red and can be published as they are.

- Final states that a failure ends in carry `tags: ["error"]`: `failed`, `compensation_failed`, and the failed or kept branch of a settled parallel.
- `meta.location.filePath` starts at the repository root, such as `src/checkout.ts`. Outside a repository it is the file's name.
