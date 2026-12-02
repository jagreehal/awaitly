---
"awaitly": minor
"awaitly-analyze": minor
---

`Layer` builds the services your workflows use from plain factories, in explicit groups:

```ts
const app = Layer.empty
  .add({ tracks: createTracks })
  .add({ users: createUsers, billing: createBilling });
const built = await app.build({ db, cache, stripe });
```

Each group sees what `build()` receives plus every earlier group, so the order you write is the order services start. `build()` asks for what no group provides. The compiler reports ordering mistakes at the `.add()` that causes them: a service added after its consumer, a service that needs one from its own group, a repeated name, or a type mismatch.

A factory can return `err(...)` and its error joins the `build()` result. Services register cleanup with `scope.onClose`, and `close()` runs it later groups first and returns a `Result`. A failed startup cleans up what it built. `Layer` is exported from `awaitly` and tree-shakes out of bundles that don't use it.

`awaitly-analyze --services` prints the service graph as Mermaid, with one box per group and `build()` inputs drawn as databases. The new Wiring Dependencies guide covers when to reach for `Layer` and when a plain function is enough.
