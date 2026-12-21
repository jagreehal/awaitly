# eslint-plugin-awaitly

ESLint rules for [awaitly](https://github.com/jagreehal/awaitly) workflow patterns. Catch common mistakes automatically.

## Installation

```bash
npm install eslint-plugin-awaitly --save-dev
```

## Usage (ESLint v9 Flat Config)

```js
// eslint.config.js
import awaitly from 'eslint-plugin-awaitly';

export default [
  ...awaitly.configs.recommended,
  // your other configs
];
```

### Strict Preset (recommended for AI-first workflows)

```js
// eslint.config.js
import awaitly from 'eslint-plugin-awaitly';

export default [
  ...awaitly.configs['recommended-strict'],
];
```

`recommended-strict` is the same rule set as `recommended`, with every rule an error, plus `awaitly/error-require-discriminant` and `awaitly/result-no-rethrow`.

The plugin supports ESLint 9 and 10.

### oxlint

oxlint loads the plugin through `jsPlugins`. List the rules you want:

```ts
// oxlint.config.ts
import { defineConfig } from 'oxlint';

export default defineConfig({
  jsPlugins: ['eslint-plugin-awaitly'],
  rules: {
    'awaitly/workflow-unnamed-trace': 'error',
    'awaitly/step-require-id': 'error',
  },
});
```

## Rules

### `awaitly/workflow-unnamed-trace` (warn)

Requires a name on every `run()` and `createWorkflow()` imported from `awaitly`, so its OpenTelemetry span is `run loadUser`. The rule works in CI, where no tracer is recording.

```typescript
// BAD - traces as a bare 'run'
run({ getUser }, async (s) => s.getUser(id));
createWorkflow({ getUser }).run(async ({ steps }) => steps.getUser(id));

// GOOD
run({ getUser }, async (s) => s.getUser(id), { name: 'loadUser' });
run({ getUser }, async function loadUser(s) { return s.getUser(id); });
createWorkflow('loadUser', { getUser });
```

The rule checks a workflow when the same file creates and runs it. It reports every run that can trace, so only a literal `telemetry: false` keeps it quiet: options it can't read count as traced.

### `awaitly/step-require-id` (error)

Requires a string literal as the first argument to `step()`. Use `step('id', fn, options?)` or `step('id', result, options?)`.

```typescript
// BAD - missing step ID
step(() => fetchUser('1'));
step(fetchUser('1'), { key: 'user:1' });

// GOOD - string ID as first argument
step('fetchUser', () => fetchUser('1'));
step('fetchUser', () => deps.fetchUser('1'), { key: 'user:1' });
```

**Note**: All step types take a string as the first argument (ID or name): `step.retry(id, operation, options)`, `step.withTimeout(id, operation, options)`, `step.try(id, operation, opts)`, `step.sleep(id, duration, opts?)`, `step.fromResult(id, operation, opts)`, `step.parallel(name, operations | callback)`, `step.race(name, callback)`, `step.allSettled(name, callback)`, `step.run(id, result | getter, options?)`, `step.andThen(id, value, fn, options?)`, `step.match(id, result, handlers, options?)`, `step.all(name, shape, options?)`, `step.map(id, items, mapper, options?)`, `step.withFallback(id, primaryGetter, opts?)`, `step.withResource(id, { acquire, use, release }, opts?)`, `step.workflow(id, getter, opts?)`.

### `awaitly/step-no-immediate-execution` (error)

Prevents `step('id', fn())` patterns where the function executes immediately instead of being wrapped in a thunk. The executor is the second argument (after the ID).

```typescript
// BAD - executes immediately, defeats caching/retries
step('fetchUser', fetchUser('1'));
step('fetchUser', deps.fetchUser('1'), { key: 'user:1' });

// GOOD - thunk lets step control execution
step('fetchUser', () => fetchUser('1'));
step('fetchUser', () => deps.fetchUser('1'), { key: 'user:1' });
```

**Autofix**: Wraps the executor in an arrow function (and inserts a suggested ID if missing).

### `awaitly/step-require-thunk-for-key` (error)

When using `step()` with a `key` option, the executor (second argument, after the ID) must be a thunk. Without a thunk, the function executes immediately *before* the cache can be checked.

**Important clarification**: The cache IS populated and `step_complete` events ARE emitted with the direct pattern. However, the operation runs regardless of cache state, defeating the purpose of caching.

```typescript
// BAD - fetchUser() runs immediately, even if cache has value
step('fetchUser', fetchUser('1'), { key: 'user:1' });

// GOOD - fetchUser() only runs on cache miss
step('fetchUser', () => fetchUser('1'), { key: 'user:1' });
```

**Autofix**: Wraps the executor in an arrow function (and inserts a suggested ID if missing).

### `awaitly/step-stable-cache-keys` (error)

Prevents non-deterministic values like `Date.now()`, `Math.random()`, or `uuid()` in cache keys.

```typescript
// BAD - new key every time, cache never hits
step('fetch', () => fetch(id), { key: `user:${Date.now()}` });
step('fetch', () => fetch(id), { key: `user:${Math.random()}` });

// GOOD - stable key enables caching
step('fetch', () => fetch(id), { key: `user:${userId}` });
```

### `awaitly/step-no-deps-bypass` (error)

Catches a workflow that registers a dependency and then calls the module-level function instead of the injected one. The code compiles and the tests pass, while `deps` is reduced to a name registry and nothing can substitute the implementation.

```typescript
const wf = createWorkflow('checkout', { validateCart, chargeCard });

// BAD - registers validateCart, then calls the module-level function directly.
// Passing { deps: mockDeps } to .run() has no effect on this step.
wf.run(async ({ step }) => {
  const cart = await step('validateCart', () => validateCart(input));
});

// GOOD - the injected implementation is the one that runs
wf.run(async ({ step, deps }) => {
  const cart = await step('validateCart', () => deps.validateCart(input));
});
```

Applies to `createWorkflow`, `createSagaWorkflow`, and the deps-first `run(deps, fn)` form, where the bound steps parameter (`s.validateCart(...)`) counts as correct usage. A dep name shadowed by a callback parameter is left alone, and a deps object built with a spread is skipped because its keys cannot be enumerated statically.

### `awaitly/error-prefer-match` (warn; error in strict)

Flags hand-normalising `result.error` before a `switch`, and `switch (true)` fan-outs over it. Both reimplement what `match` does, minus the exhaustiveness check.

```typescript
// BAD - normalise strings vs { type } by hand, then switch
const code = typeof result.error === 'string' ? result.error : result.error.type;
switch (code) {
  case 'NOT_FOUND': return 404;
}

// BAD - switch (true) over instanceof / typeof checks
switch (true) {
  case typeof result.error === 'string': return 400;
  case result.error instanceof ValidationError: return 422;
}

// GOOD - one key per error: plain { type } objects and TaggedError
// classes match on `type`; arms are exhaustive
return match(result, {
  ok: (v) => 200,
  NOT_FOUND: () => 404,
  ValidationError: (e) => 422,
  UnexpectedError: () => 500,
});
```

A plain `switch (result.error)` on an all-string union is left alone.

### `awaitly/workflow-options-position` (error)

Prevents passing workflow options in the wrong argument position. Use `workflow.run(fn, config)` or `workflow.run(name, fn, config)`, where the callback comes before config.

```typescript
// BAD - options as first argument to .run() (wrong order; first arg must be callback)
await workflow.run({ cache: new Map() }, async ({ step }) => { ... });

// BAD - legacy callable form; options are ignored
await workflow({ cache: new Map() }, async ({ step }) => { ... });

// BAD - named run with options before callback (wrong order)
await workflow.run('my-run', { onEvent: handler }, async ({ step }) => { ... });

// GOOD - per-run options as second argument
await workflow.run(async ({ step, deps }) => { ... }, { deps: mockDeps, onEvent });

// GOOD - named run: callback second, config third
await workflow.run('my-run', async ({ step }) => { ... }, { onEvent: handler });
```

Detected option keys: `cache`, `deps`, `onEvent`, `resumeState`, `snapshot`, `serialization`, `snapshotSerialization`, `onUnknownSteps`, `onDefinitionChange`, `onError`, `onBeforeStart`, `onBeforeStep`, `onAfterStep`, `shouldRun`, `createContext`, `signal`, `strict`, `catchUnexpected`, `description`, `markdown`, `streamStore`.

### `awaitly/result-no-rethrow` (error in strict)

Flags a failed Result turned back into a throw. The failure was in the return type, where the compiler and the caller could see it; a throw puts it back in `catch (error: unknown)`. Turn it on while code moves from throws to Results: it stops new throw-backs while the old ones are paid down.

```typescript
// BAD
const saved = await saveUser(user);
if (!saved.ok) throw saved.cause;

// GOOD - hand the failure on
if (!saved.ok) return saved;

// GOOD - map it to your own error
if (!saved.ok) return err({ type: 'USER_NOT_SAVED', cause: saved.cause });
```

Any other throw under the check, such as `throw new Error('unreachable')`, is left alone.

## Why These Rules?

The #1 mistake with awaitly is forgetting the thunk:

```typescript
// This looks correct but is wrong:
const user = await step('fetchUser', fetchUser('1'), { key: 'user:1' });
```

The function `fetchUser('1')` executes **immediately** when JavaScript evaluates this line. The `step()` function receives the Promise (already started), not a function it can call.

**Common misconception**: The cache IS populated and `step_complete` events ARE emitted with the direct pattern. However, the operation has already run before step() could check the cache. This defeats:

- **Caching efficiency**: step can't skip execution on cache hit - the function already ran
- **Retries**: step can't re-call on failure - it only has the Promise
- **Resume**: step can't skip already-completed work - it already started

The correct pattern:

```typescript
const user = await step('fetchUser', () => fetchUser('1'), { key: 'user:1' });
```

Now `step()` receives a function it can call **after** checking the cache, and can skip execution entirely on cache hit.

## Configuration

To enable only specific rules:

```js
// eslint.config.js
import awaitly from 'eslint-plugin-awaitly';

export default [
  {
    plugins: {
      awaitly,
    },
    rules: {
      'awaitly/step-no-immediate-execution': 'error',
      // disable others if needed
    },
  },
];
```

## License

MIT
