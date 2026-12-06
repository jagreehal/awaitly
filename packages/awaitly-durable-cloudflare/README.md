# awaitly-durable-cloudflare

Typed [Cloudflare Workflows](https://developers.cloudflare.com/workflows/) for awaitly. Cloudflare stores the checkpoints and runs durable sleeps, events and retries. This package adds steps that return awaitly `Result`s, params validated with any Standard Schema library, and instance output typed with your Result union.

## Install

```bash
pnpm add awaitly-durable-cloudflare awaitly
```

Types come from your Workers project: `wrangler types` or `@cloudflare/workers-types`.

## Define a workflow

```typescript
import { defineWorkflow } from 'awaitly-durable-cloudflare';
import { z } from 'zod';

export const PublishPost = defineWorkflow({
  params: z.object({ slug: z.string().min(1), publishAt: z.iso.datetime() }),
  async run({ payload }, step, env: Env) {
    await step.sleepUntil('publication time', new Date(payload.publishAt));
    return step.do('publish', () => publish(env, payload.slug));
    //                          ^ AsyncResult<Post, { type: 'CONFLICT' }>
  },
});
```

Export the class under the `class_name` in your wrangler config:

```jsonc
{
  "workflows": [{ "name": "publish-post", "binding": "PUBLISH_POST", "class_name": "PublishPost" }]
}
```

`step.sleep`, `step.sleepUntil` and `step.waitForEvent` are the native ones: the instance hibernates and Cloudflare wakes it, so a workflow can wait days without a process running.

## Start it and read the result

```typescript
import { typedWorkflow } from 'awaitly-durable-cloudflare';

const publish = typedWorkflow<typeof PublishPost>(env.PUBLISH_POST);
const instance = await publish.create({ params: { slug: 'hello', publishAt } }); // params checked
const { status, output } = await instance.status();
// output: Ok<Post> | Err<{ type: 'CONFLICT' }> | Err<InvalidParamsError> | undefined
```

`typedWorkflow` also takes native `WorkflowEntrypoint` subclasses. It changes types only.

## Expected and thrown failures

| In the step | Cloudflare | Your code sees |
|---|---|---|
| `return ok(value)` | checkpoints the Result | `{ ok: true, value }` on the first run and every replay |
| `return err({ type: 'DECLINED' })` | checkpoints the Result, with no retry | `{ ok: false, error }`, recorded once |
| `throw new Error(...)` | retries with the step's `retries` config, then fails the instance | the instance's `errored` status |

Return `err(...)` for outcomes you expect and throw for faults you want retried. The end-to-end suite checks each row against a real account.

## Result steps

The native `step.do` requires an `Rpc.Serializable` result, and awaitly's `Err` carries `cause?: unknown`. Inside `defineWorkflow`, `step` is a `ResultStep`: the same object, with a `do` that accepts Results and checks every other field. A native subclass can opt in with `async run(event, step: ResultStep)`.

Keep a `cause` an `Error` or plain data. `status().output` arrives as JSON, so an `Error` cause reads back as `{}`.

## Validate params

With `params`, the payload is validated when the instance starts, including instances started from the dashboard or REST API. An invalid payload completes the instance with `err({ type: 'INVALID_PARAMS', message, issues })`, each issue with a dotted `path`, and runs no step. Without `params`, annotate the event: `run(event: WorkflowEvent<MyParams>, step)`.

## Unit tests in Node

Under Node the package loads a minimal `WorkflowEntrypoint`, so a test can construct a workflow class and call `run(event, step)` with a stub `step`. Wrangler and Vite pick the Workers build through the `workerd` export condition.

## Replay

Cloudflare runs `run` again from the top after every sleep, event and retry, and serves completed steps from their checkpoints. Keep code outside `step.do` deterministic, and compute time, random values and IDs inside a step:

```typescript
const id = await step.do('newId', async () => crypto.randomUUID());
```

## End-to-end tests

The suite deploys a worker to your account with your `wrangler login`, runs four checkout instances, and reads their status:

```bash
pnpm cf:deploy        # writes e2e/.deployed.json with the URL and a random access token
pnpm test:cloudflare
pnpm cf:destroy
```
