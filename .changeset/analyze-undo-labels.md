---
"awaitly-analyze": minor
"awaitly-docs": patch
---

Saga diagrams name each undo for the step it undoes, then the function it calls: `undo savePayee: removed`. Undos that share a helper such as `removed(Model, id)` read apart. The saga page gains a section on designing steps you can undo, from cleaning up a failed write to sending irreversible calls through an outbox.
