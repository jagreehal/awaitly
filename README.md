<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/awaitly-animated-morph-dark.svg">
    <img src="brand/awaitly-animated-morph.svg" alt="awaitly logo" width="120" height="120">
  </picture>
</p>

<h1 align="center">awaitly</h1>

<p align="center">
  <em>Good things come to those who a-<strong>wait</strong>-ly.</em>
</p>

Stop writing `try/catch` in every async handler.

awaitly lets you:

- return errors as data (`ok` / `err`)
- compose async steps linearly
- TypeScript knows **all possible errors** automatically
- map errors at the boundary (HTTP, RPC, jobs)

No exceptions for expected failures. No manual error unions.

```bash
npm install awaitly
```

Four entry points, and you only need the first: `awaitly` is the front door: Result, `run()`, `createWorkflow()`, and reliability. `awaitly/durable` holds the production machinery (durable execution, persistence, saga, human-in-the-loop, streaming, webhooks, engine). `awaitly/result` is the size guarantee: Result primitives only, tiny with zero bundler trust required. `awaitly/testing` is test helpers.

📚 **[Full Documentation](https://jagreehal.github.io/awaitly/)** - guides, API reference, and examples.

---

## The Problem

JavaScript async code conflates two kinds of failures:

- **Expected**: "User not found", "Payment declined". These are business outcomes
- **Unexpected**: Network timeout, SDK crash, OOM. These are bugs

Traditional try/catch loses type information:

```typescript
try {
  const user = await getUser(id);
  const order = await createOrder(user);
} catch (error) {
  // What type is error? unknown.
  // Was it "user not found" or a network crash? No idea.
}
```

awaitly separates these: expected failures become typed data, unexpected failures become `UnexpectedError`.

---

## Results as Data

Functions that can fail return `AsyncResult<SuccessType, ErrorType>`:

```typescript
import { err, ok, type AsyncResult } from 'awaitly';

type User = { id: string; name: string };
type UserNotFound = { type: 'USER_NOT_FOUND'; userId: string };

async function getUser(id: string): AsyncResult<User, UserNotFound> {
  if (id === 'u-1') return ok({ id, name: 'Alice' });
  return err({ type: 'USER_NOT_FOUND', userId: id });
}

const result = await getUser('u-2');
if (result.ok) {
  console.log(result.value.name); // TypeScript knows this is User
} else {
  console.log(result.error.userId); // TypeScript knows this is UserNotFound
}
```

No exceptions. TypeScript tracks every possible error.

> A `Result` is an object, `{ ok: true, value }` or `{ ok: false, error }`, never a bare
> error value. Always narrow on `result.ok` first, then read `result.error`. Switching on the
> `Result` itself (`switch (result)`) gets you
> `Type 'string' is not comparable to type 'Result<...>'` (TS2678); you want
> `switch (result.error.type)`.

---

## The Composition Problem

When you compose multiple Result-returning functions, you hit boilerplate:

```typescript
// ❌ Every call needs: if (!result.ok) return result
async function processOrder(orderId: string) {
  const orderResult = await getOrder(orderId);
  if (!orderResult.ok) return orderResult; // boilerplate

  const userResult = await getUser(orderResult.value.userId);
  if (!userResult.ok) return userResult; // more boilerplate

  const paymentResult = await charge(orderResult.value.total);
  if (!paymentResult.ok) return paymentResult; // even more

  return paymentResult;
}
```

10 steps = 10 if-checks. This is what `run()` solves.

---

## run(), Simple Composition

Pass your functions to `run()`. It hands you a steps object that mirrors them. Each call unwraps the `ok` value and exits early on `err`:

```typescript
import { run } from 'awaitly';

const result = await run({ getOrder, getUser, charge }, async (s) => {
  const order = await s.getOrder(orderId); // unwraps ok, exits on err
  const user = await s.getUser(order.userId); // same
  const payment = await s.charge(order.total); // same
  return payment;
}, { workflowName: 'checkout' });
// result.error: { type: 'ORDER_NOT_FOUND' } | { type: 'USER_NOT_FOUND' } | { type: 'CHARGE_DECLINED' } | UnexpectedError
```

**The happy path reads linearly**, and TypeScript infers every possible error from the functions you passed. No type parameters, no string IDs, no wrappers. It looks like the code you already write.

Three things you get for free:

- **Plain functions are valid deps.** A function that throws instead of returning a Result works unchanged: its value passes through, its failures become `UnexpectedError`. Wrap existing code today, adopt typed errors one function at a time.
- **Loops are safe.** Calling the same dep twice auto-suffixes the step key (`getUser`, `getUser#2`, ...), so every iteration is a distinct step.
- **The classic `step` is still there** when you need per-step options like retries or timeouts: `run(deps, async (s, { step }) => ...)`.

### The explicit form: run(fn) with step('id', () => fn())

When dependencies are dynamic or you're building abstractions, use the callback-only form and spell out (or derive) the error union yourself:

```typescript
import { run, type ErrorOf, type Errors } from 'awaitly';

// Derive the union from your functions instead of writing it by hand
type AllErrors = Errors<[typeof getOrder, typeof getUser, typeof charge]>;
// e.g. { type: 'ORDER_NOT_FOUND' } | { type: 'USER_NOT_FOUND' } | { type: 'CHARGE_DECLINED' }

const result = await run<Payment, AllErrors>(async ({ step }) => {
  const order = await step('getOrder', () => getOrder(orderId));
  const user = await step('getUser', () => getUser(order.userId));
  const payment = await step('charge', () => charge(order.total));
  return payment;
});
```

`ErrorOf<typeof fn>` extracts the error type from a single function; `Errors<[typeof fn1, typeof fn2, ...]>` unions several. Both work with any function that returns `Result` or `AsyncResult`.

**When to use which:**

| Approach | Use when |
| --- | --- |
| `run(deps, fn)` | Default, errors inferred automatically, steps auto-bound |
| `createWorkflow(deps)` | Production handlers: caching, resume, retries, events |
| `run<T, Errors<[...]>>(fn)` | Dynamic deps with a derived error union |
| `run<T, { type: 'ERR_A' } \| { type: 'ERR_B' }>(fn)` | You want to spell out the error union manually |
| `run(fn)` (no type params) | You don't need typed errors (quick scripts, prototyping) |

> **Watch the last row.** `run(fn)` with no deps and no type parameters types `result.error` as `UnexpectedError` alone. Your step errors are still returned at runtime, but the compiler has nothing to infer them from, and the code looks identical to the form that infers everything. If you want typed errors, pass deps first (`run(deps, fn)`) or give the type parameters (`run<T, E>(fn)`).

### Why thunks in the explicit form? `step('id', () => fn())` not `step('id', fn())`

(The deps-first form has no thunks; `s.getUser(id)` is already the controlled call.) In the explicit form, `step()` requires a string ID as the first argument, and the operation must be wrapped in a function (thunk):

```typescript
step('getUser', () => getUser(id)); // ✅ Correct - step controls when it runs
step('getUser', getUser(id)); // ❌ Wrong - executes immediately
````

Thunks enable:

- **Caching**: step checks cache before calling
- **Retries**: step can re-call on failure
- **Timeouts**: step can abort mid-execution

### UnexpectedError, The Safety Net

If code throws instead of returning a Result, `run()` catches it:

```typescript
import { isUnexpectedError } from 'awaitly';

if (!result.ok && isUnexpectedError(result.error)) {
  console.error('Bug or SDK error:', result.error.cause);
}
```

- **Expected failures** → your typed errors
- **Unexpected failures** → `UnexpectedError`

TypeScript forces you to handle both.

---

## createWorkflow

`createWorkflow()` is `run(deps, fn)` plus production machinery: step caching, save & resume, events, and human-in-the-loop. The same bound steps object is there as `steps`:

```typescript
import { createWorkflow } from 'awaitly';

const deps = {
  getUser: async (id: string): AsyncResult<User, UserNotFound> => {
    /* ... */
  },
  getOrder: async (id: string): AsyncResult<Order, OrderNotFound> => {
    /* ... */
  },
};

const workflow = createWorkflow(deps);

const result = await workflow.run(async ({ steps }) => {
  const user = await steps.getUser(userId);
  const order = await steps.getOrder(orderId);
  return { user, order };
});
// TypeScript KNOWS: result.error is UserNotFound | OrderNotFound | UnexpectedError
```

The classic `step` and raw `deps` remain available in the same callback (`async ({ steps, step, deps, ctx }) => ...`) for per-step options like retries, timeouts, or explicit cache keys.

### When to use which?

Both share the same error inference and the same bound steps. The difference is machinery:

| `run(deps, fn)`            | `createWorkflow(deps)`       |
| -------------------------- | ---------------------------- |
| Simple one-off composition | Production handlers          |
| Lightweight, no caching    | Caching, save & resume       |
| Fire and forget            | Events, human-in-the-loop    |

---

## How It Works

```mermaid
flowchart TD
    subgraph "step('id', fn) unwraps Results, exits early on error"
        S1["step('fetchUser', () => deps.fetchUser(...))"] -->|ok| S2["step('fetchPosts', () => deps.fetchPosts(...))"]
        S2 -->|ok| S3["step('sendEmail', () => deps.sendEmail(...))"]
        S3 -->|ok| S4["✓ Success"]

        S1 -.->|error| EXIT["Return error"]
        S2 -.->|error| EXIT
        S3 -.->|error| EXIT
    end
```

Each `step()` unwraps a `Result`. If it's `ok`, you get the value and continue. If it's an error, the workflow exits immediately, no manual `if (!result.ok)` checks needed. The happy path stays clean.

---

## Key Concepts

| Concept                                                 | What it does                                                                                   |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Result**                                              | `ok(value)` or `err(error)`, typed success/failure, no exceptions                             |
| **Workflow**                                            | Wraps your dependencies and tracks their error types automatically                             |
| **step()**                                              | `step('id', fn, opts?)`, unwraps a Result, short-circuits on failure, enables caching/retries |
| **step.try / retry / sleep / withTimeout / fromResult** | Same: **id first** (e.g. `step.retry('id', fn, opts)`, `step.sleep('id', duration, opts?)`)    |
| **OpenTelemetry + events**                              | Automatic run, step, retry, scope, saga, and compensation spans; `onEvent` remains available for custom metrics and logs |
| **Resume**                                              | Save completed steps, pick up later (great for approvals or crashes)                           |
| **UnexpectedError**                                     | Safety net for throws outside your declared errors; map it to HTTP 500 at the boundary         |

---

## Quickstart

Now that you understand the concepts, the complete pattern looks like this:

```typescript
import { err, ok, type AsyncResult, createWorkflow } from 'awaitly';

type Task = { id: string };
type TaskNotFound = { type: 'TASK_NOT_FOUND'; id: string };

// 1. Define dependencies that return Results
const deps = {
  loadTask: async (id: string): AsyncResult<Task, TaskNotFound> => {
    if (id === 't-1') return ok({ id });
    return err({ type: 'TASK_NOT_FOUND', id });
  },
};

// 2. Create and run a workflow
const workflow = createWorkflow(deps);

const result = await workflow.run(async ({ steps }) => {
  return await steps.loadTask('t-1');
});

// 3. Handle the result
console.log(result.ok ? result.value : result.error);
```

### What happened

- `deps.loadTask` returns a Result (`ok` or `err`)
- `createWorkflow(deps)` groups dependencies and infers all possible errors
- `steps.loadTask(...)` runs the dependency as a step and unwraps the success value
- if a step returns `err`, the workflow exits early

---

## Before & After: See Why This Matters

Let's build a money transfer - a real-world case where error handling matters. Same operation, two different approaches.

**Traditional approach: try/catch with manual error handling**

```typescript
// ❌ TypeScript sees: Promise<{ transactionId: string } | { error: string }>
async function transferMoney(
  fromUserId: string,
  toUserId: string,
  amount: number,
): Promise<{ transactionId: string } | { error: string }> {
  try {
    // Get sender - but what if this throws? What type of error?
    const fromUser = await getUser(fromUserId);
    if (!fromUser) {
      return { error: 'User not found' }; // Lost type information! Which user?
    }

    // Get recipient
    const toUser = await getUser(toUserId);
    if (!toUser) {
      return { error: 'User not found' }; // Same generic error - can't distinguish
    }

    // Validate balance
    if (fromUser.balance < amount) {
      return { error: 'Insufficient funds' }; // No details about how much needed
    }

    // Execute transfer
    const transaction = await executeTransfer(fromUser, toUser, amount);
    if (!transaction) {
      return { error: 'Transfer failed' }; // No reason why - was it network? DB? API?
    }

    return transaction;
  } catch (error) {
    // What kind of error? Unknown! Could be network, database, anything
    // TypeScript can't help you here - it's all `unknown`
    return { error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

// Helper functions that return null on failure (typical pattern)
async function getUser(
  userId: string,
): Promise<{ id: string; balance: number } | null> {
  // Simulate: might throw, might return null - who knows?
  if (userId === 'unknown') return null;
  return { id: userId, balance: 1000 };
}

async function executeTransfer(
  from: { id: string },
  to: { id: string },
  amount: number,
): Promise<{ transactionId: string } | null> {
  // Might fail for many reasons - all become null
  return { transactionId: 'tx-12345' };
}
```

**With workflow: typed errors, automatic inference, clean code**

```typescript
import { err, isUnexpectedError, ok, type AsyncResult, createWorkflow } from 'awaitly';

type User = { id: string; balance: number };
type UserNotFound = { type: 'USER_NOT_FOUND'; userId: string };
type InsufficientFunds = {
  type: 'INSUFFICIENT_FUNDS';
  required: number;
  available: number;
};
type TransferFailed = { type: 'TRANSFER_FAILED'; reason: string };

const deps = {
  getUser: async (userId: string): AsyncResult<User, UserNotFound> => {
    if (userId === 'unknown') return err({ type: 'USER_NOT_FOUND', userId });
    return ok({ id: userId, balance: 1000 });
  },

  validateBalance: (
    user: User,
    amount: number,
  ): AsyncResult<void, InsufficientFunds> => {
    if (user.balance < amount) {
      return err({
        type: 'INSUFFICIENT_FUNDS',
        required: amount,
        available: user.balance,
      });
    }
    return ok(undefined);
  },

  executeTransfer: async (): AsyncResult<
    { transactionId: string },
    TransferFailed
  > => {
    return ok({ transactionId: 'tx-12345' });
  },
};

const transfer = createWorkflow(deps);

// In an HTTP handler
async function handler(fromUserId: string, toUserId: string, amount: number) {
  const result = await transfer.run(async ({ step, deps }) => {
    const fromUser = await step('getUser', () => deps.getUser(fromUserId));
    const toUser = await step('getUser', () => deps.getUser(toUserId));
    await step('validateBalance', () => deps.validateBalance(fromUser, amount));
    return await step('executeTransfer', () => deps.executeTransfer());
  });

  // TypeScript knows ALL possible errors - map them to HTTP responses
  if (result.ok) return { statusCode: 200, body: result.value };

  if (isUnexpectedError(result.error)) {
    return { statusCode: 500, body: { message: 'Internal error' } };
  }

  switch (result.error.type) {
    case 'USER_NOT_FOUND':
      return {
        statusCode: 404,
        body: { message: 'User not found', userId: result.error.userId },
      };
    case 'INSUFFICIENT_FUNDS':
      return { statusCode: 400, body: result.error };
    case 'TRANSFER_FAILED':
      return { statusCode: 500, body: { message: 'Internal error' } };
  }
}
```

**How it works:** TypeScript knows **all possible errors** from your dependencies. Add a step? The errors update automatically. Remove one? They update. You'll never miss an error case.

The `if`/`switch` above spells out the mechanics. Once they're familiar, collapse the whole boundary into one exhaustive [`match`](#mapping-errors-at-the-boundary), which fails to compile the moment a new error joins the union.

---

## Mental model

Think of awaitly like this:

- Leaf functions return data OR an error (never throw for expected cases)
- A workflow runs steps in order
- `step()`:
  - gives you the value on success
  - exits immediately on error
- The boundary (HTTP, job, CLI) decides how to respond

---

## Mapping errors at the boundary

The final result maps to HTTP responses, job statuses, or CLI exit codes in **one exhaustive expression**: every exit point of the railway, named once:

```typescript
import { match } from 'awaitly';

// In an HTTP handler
return match(result, {
  ok: (task) => ({ statusCode: 200, body: task }),
  TASK_NOT_FOUND: (e) => ({ statusCode: 404, body: { message: `No task ${e.id}` } }),
  TimeoutError: () => ({ statusCode: 504, body: { message: 'Upstream timeout' } }),
  UnexpectedError: (e) => {
    console.error('Unexpected error:', e.cause);
    return { statusCode: 500, body: { message: 'Internal error' } };
  },
});
```

TypeScript enforces the arms exhaustively from the inferred union. Add a step that can fail a new way, and this `match` won't compile until the boundary handles it. Arms may return different shapes; the result is the union of every arm's return type. One error model everywhere: string errors match themselves, tagged objects match on `type`, and awaitly's system errors (`TimeoutError`, `UnexpectedError`) are matched by the same key. The `{ ok, err }` two-arm form remains when you want a catch-all.

`if`/`switch` on `result.error.type` works too, `match` is the same thing with exhaustiveness checking.

**Why `UnexpectedError`?**

- Expected failures → your typed errors (e.g., `TASK_NOT_FOUND`)
- Unexpected failures (bugs, SDK throws) → `UnexpectedError`

TypeScript will force you to handle both. This is intentional.

---

## Key Features

### 🛡️ Built-in Reliability

Add resilience exactly where you need it - no nested try/catch or custom retry loops.

```typescript
const result = await workflow.run(async ({ step, deps }) => {
  // Retry 3 times with exponential backoff, timeout after 5 seconds
  const task = await step.retry('loadTask', () => deps.loadTask('t-1'), {
    attempts: 3,
    backoff: 'exponential',
    timeout: { ms: 5000 },
  });
  return task;
});
```

### 💾 Smart Caching (Never Double-Charge a Customer)

Use stable keys to ensure a step only runs once, even if the workflow crashes and restarts.

```typescript
const result = await processPayment.run(async ({ step }) => {
  // If the workflow crashes after charging but before saving,
  // the next run skips the charge - it's already cached.
  const charge = await step('chargeCard', () => chargeCard(amount), {
    key: `charge:${order.idempotencyKey}`,
  });

  await step('saveToDatabase', () => saveToDatabase(charge), {
    key: `save:${charge.id}`,
  });

  return charge;
});
```

### 💾 Save & Resume (Persist Workflows Across Restarts)

Save workflow state to a database and resume later from exactly where you left off. Perfect for long-running workflows, crash recovery, or pausing for approvals.

**Step 1: Collect state during execution**

```typescript
import { createResumeStateCollector, createWorkflow } from 'awaitly';

// Create a collector to automatically capture step results
const collector = createResumeStateCollector();

const workflow = createWorkflow(
  { fetchUser, fetchPosts },
  {
    onEvent: collector.handleEvent, // Automatically collects step_complete events
  },
);

await workflow.run(async ({ step, deps }) => {
  // Only steps with keys are saved
  const user = await step('fetchUser', () => deps.fetchUser('1'), {
    key: 'user:1',
  });
  const posts = await step('fetchPosts', () => deps.fetchPosts(user.id), {
    key: `posts:${user.id}`,
  });
  return { user, posts };
});

// Get the collected state
const state = collector.getResumeState(); // Returns ResumeState
```

**Step 2: Save to database**

```typescript
import { serializeResumeState } from 'awaitly/durable';

// Serialize to a JSON-safe object
const workflowId = '123';
const json = JSON.stringify(serializeResumeState(state));

// Save to your database
await db.workflowStates.create({
  id: workflowId,
  state: json,
  createdAt: new Date(),
});
```

**Step 3: Resume from saved state**

```typescript
// Load from database
import { deserializeResumeState } from 'awaitly/durable';

const workflowId = '123';
const saved = await db.workflowStates.findUnique({ where: { id: workflowId } });
const savedState = deserializeResumeState(JSON.parse(saved.state));

// Resume workflow - cached steps skip execution
const workflow = createWorkflow(
  { fetchUser, fetchPosts },
  {
    resumeState: savedState, // Pre-populates cache from saved state
  },
);

await workflow.run(async ({ step, deps }) => {
  const user = await step('fetchUser', () => deps.fetchUser('1'), {
    key: 'user:1',
  }); // ✅ Cache hit
  const posts = await step('fetchPosts', () => deps.fetchPosts(user.id), {
    key: `posts:${user.id}`,
  }); // ✅ Cache hit
  return { user, posts };
});
```

**With a database adapter (Postgres, MongoDB, libSQL)**

The adapter packages give you a ready-made store. Pass it to `durable.run` and save/load/resume is handled for you:

```typescript
import { durable } from 'awaitly/durable';
import { postgres } from 'awaitly-postgres'; // or awaitly-mongo, awaitly-libsql

const store = postgres(process.env.DATABASE_URL);

const result = await durable.run(
  { fetchUser, fetchPosts },
  async ({ step, deps }) => {
    const user = await step('fetchUser', () => deps.fetchUser('1'), {
      key: 'user:1',
    });
    const posts = await step('fetchPosts', () => deps.fetchPosts(user.id), {
      key: `posts:${user.id}`,
    });
    return { user, posts };
  },
  { id: 'user-posts-123', store }, // same id + store = resume on re-run
);
```

**Key points:**

- Only steps with `key` options are saved (unkeyed steps execute fresh on resume)
- Error results are preserved with metadata for proper replay
- You can also pass an async function: `resumeState: async () => await loadFromDB()`
- Works with HITL approvals and crash recovery

On AWS Lambda durable functions, Lambda stores the checkpoints. [`awaitly-durable-lambda`](./packages/awaitly-durable-lambda) wraps the native SDK with typed handlers, typed `context.invoke`, event validation, failure logs, and typed test runners, and keeps every native signature.

On Cloudflare Workflows, Cloudflare stores the checkpoints and owns durable sleeps. [`awaitly-durable-cloudflare`](./packages/awaitly-durable-cloudflare) lets `step.do` return awaitly Results, validates params with any Standard Schema library, and types `instance.status()` output with your Result union.

### 🧑‍💻 Human-in-the-Loop

Pause for manual approvals (large transfers, deployments, refunds) and resume exactly where you left off.

```typescript
const requireApproval = createApprovalStep({
  key: 'approve:refund',
  checkApproval: async () => {
    const status = await db.getApprovalStatus('refund_123');
    return status
      ? { status: 'approved', value: status }
      : { status: 'pending' };
  },
});

const result = await refundWorkflow.run(async ({ step, deps }) => {
  const refund = await step('calculateRefund', () =>
    deps.calculateRefund(orderId),
  );

  // Workflow pauses here until someone approves
  const approval = await step('approve', () => requireApproval(), {
    key: 'approve:refund',
  });

  return await step('processRefund', () =>
    deps.processRefund(refund, approval),
  );
});

if (!result.ok && isPendingApproval(result.error)) {
  // Notify Slack, send email, etc.
  // Later: injectApproval(savedState, { stepKey, value })
}
```

### 📊 Visualize What Happened

Hook into the event stream to generate diagrams for logs, PRs, or dashboards.

```typescript
import { createVisualizer } from 'awaitly-visualizer';

const viz = createVisualizer({ workflowName: 'checkout' });
const workflow = createWorkflow(
  { fetchOrder, chargeCard },
  {
    onEvent: viz.handleEvent,
  },
);

await workflow.run(async ({ step, deps }) => {
  const order = await step('fetchOrder', () => deps.fetchOrder('order_456'));
  const payment = await step('chargeCard', () => deps.chargeCard(order.total));
  return { order, payment };
});

console.log(viz.renderAs('mermaid'));
```

### 🔍 See What a Change Does to a Workflow

A diff shows which lines moved. `awaitly-analyze review` reads the same change as workflow structure. Add a fraud check to checkout, and the review reports a new step and a new way for checkout to fail:

```bash
npx awaitly-analyze review --base origin/main
```

| File | Workflow | Change | Steps | Errors |
|---|---|---|---|---|
| `checkout.ts` | `checkout` | +1 steps, errors +FRAUD_FLAGGED | 3 → 4 | 3 → 4 |

TypeScript backs it up: every `match()` on checkout's result stops compiling until someone handles `FRAUD_FLAGGED`. Run the review on each pull request with the [GitHub Action](https://jagreehal.github.io/awaitly/guides/github-action/).

For an interactive chart, `awaitly-analyze checkout.ts --format=xstate` exports the workflow as XState MachineJSON. [autovisualizer](https://github.com/jagreehal/autovisualizer) draws it in the browser, and its `base` attribute marks what a change added and removed.

---

## What's next?

You have the foundation. Pick one:

- **If you need retries/timeouts:** [Reliability guide](https://jagreehal.github.io/awaitly/advanced/policies/)
- **If you need crash recovery:** [Persistence guide](https://jagreehal.github.io/awaitly/guides/persistence/)
- **If you want observability:** [Visualization guide](https://jagreehal.github.io/awaitly/guides/visualization/)

## Advanced Features (when you need them)

- **Retries / timeouts / backoff** → [Reliability guide](https://jagreehal.github.io/awaitly/advanced/policies/)
- **Building services at startup (typed failures, cleanup, service graph)** → [Wiring Dependencies](https://jagreehal.github.io/awaitly/foundations/wiring-dependencies/)
- **Step caching with keys** → [Caching guide](https://jagreehal.github.io/awaitly/guides/caching/)
- **Save & resume** → [Persistence guide](https://jagreehal.github.io/awaitly/guides/persistence/)
- **Human-in-the-loop approvals** → [HITL guide](https://jagreehal.github.io/awaitly/guides/human-in-loop/)
- **Visualization via `onEvent`** → [Visualization guide](https://jagreehal.github.io/awaitly/guides/visualization/)
- **Review workflow changes in PRs** → [GitHub Action guide](https://jagreehal.github.io/awaitly/guides/github-action/)

---

## Common Patterns (quick reference)

```typescript
// Wrap throwing code — id first, then operation, then options
const data = await step.try('fetch', () => fetch(url).then((r) => r.json()), {
  error: { type: 'HTTP_FAILED' },
});

// Retries with backoff — id first
const user = await step.retry('fetchUser', () => deps.fetchUser(id), {
  attempts: 3,
  backoff: 'exponential',
});

// Timeout protection — id first
const result = await step.withTimeout('slowOp', () => deps.slowOperation(), {
  ms: 5000,
});

// Caching (use thunk + key)
const user = await step('fetchUser', () => deps.fetchUser(id), {
  key: `user:${id}`,
});
```

---

## Processing Collections

Use `step.forEach()` for statically analyzable loops instead of manual `for` loops with dynamic keys:

```typescript
// ❌ Problematic - dynamic keys defeat static analysis
for (const payment of payments) {
  await step('processPayment', () => processPayment(payment), {
    key: `payment-${payment.id}`,
  });
}

// ✅ Better - step.forEach() is statically analyzable
await step.forEach('process-payments', payments, {
  stepIdPattern: 'payment-{i}',
  run: async (payment) => {
    await step('processPayment', () => processPayment(payment));
  },
});
```

`step.forEach()` provides:

- Static analysis support (awaitly-analyze can enumerate paths)
- Automatic indexing with `stepIdPattern` — the same name for the diagram and the checkpoint
- Resume support (each iteration gets its own checkpoint, so a resume skips completed items)

---

## Closing the Error Union

By default, workflows include `UnexpectedError` in the error union. `catchUnexpected` replaces it with a type you own, which closes the union:

```typescript
// Default - open error union includes UnexpectedError
const workflow = createWorkflow(deps);
// Result error: { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | UnexpectedError

// Closed error union - UnexpectedError is mapped to your own type
const workflow = createWorkflow(deps, {
  catchUnexpected: (cause) => ({ type: 'UNEXPECTED', cause }),
});
// Result error: { type: 'NOT_FOUND' } | { type: 'ORDER_FAILED' } | { type: 'UNEXPECTED', cause }
```

No `as const` on `'UNEXPECTED'`: the type parameter is `const`, so the literal survives.

## Declaring Extra Errors

An error introduced by `step.try`, rather than by a dep, is declared with `errors`. Each entry joins the workflow's error union, so the step type-checks:

```typescript
const wf = createWorkflow('ingest', { fetchRow }, {
  errors: ['PARSE_FAILED'],
});

await wf.run(async ({ step, deps }) => {
  const row = await step('fetchRow', () => deps.fetchRow(id));
  return await step.try('parse', () => JSON.parse(row.body), {
    error: { type: 'PARSE_FAILED' },
  });
});
// result.error: { type: 'ROW_NOT_FOUND' } | { type: 'PARSE_FAILED' } | UnexpectedError
```

The same list is what the analyzer validates against. `strict: true` is a **per-run** option, `workflow.run(fn, { strict: true })`. That turns a mismatch between declared and computed errors into an analyzer failure.

---

## When to use awaitly

**Use it when:**

- You want Result types with async/await (not method chains)
- You need automatic error inference from dependencies
- You're building workflows that benefit from caching, retries, or resume

**Skip it when:**

- You prefer functional chaining (consider neverthrow)

### vs neverthrow

| awaitly                             | neverthrow                 |
| ----------------------------------- | -------------------------- |
| async/await with `step('id', fn)`   | `.andThen()` method chains |
| Automatic error inference           | Manual error unions        |
| Built-in retries, timeouts, caching | DIY                        |

**neverthrow:** Minimal bundle, functional chaining.
**awaitly:** async/await syntax + orchestration built in.

## Quick Reference

| API                                | Description                                          |
| ---------------------------------- | ---------------------------------------------------- |
| `run(deps, fn)`                    | Compose with auto-bound steps. Errors inferred.      |
| `createWorkflow(deps)`             | Production form. Adds caching, resume, events.       |
| `steps.fn(args)`                   | Bound step: unwraps ok, exits on err. Key = dep name.|
| `step('id', () => deps.fn())`      | Classic step with per-step options. ID required.     |
| `step.retry(id, fn, opts)`         | Retry with backoff. ID required.                     |
| `step.withTimeout(id, fn, { ms })` | Timeout protection. ID required.                     |
| `step.try(id, fn, opts)`           | Wrap throwing code; map to typed error. ID required. |
| `step.sleep(id, duration, opts?)`  | Pause execution. ID required.                        |
| `ok(value)` / `err(error)`         | Construct Results.                                   |

See [full API reference](https://jagreehal.github.io/awaitly/reference/api/) for `run()`, `step.fromResult`, combinators, circuit breakers, and more.

### run()

The deps-first form is the default, errors inferred, no type parameters:

```typescript
import { run } from 'awaitly';

const result = await run({ fetchUser }, async (s) => {
  return s.fetchUser(userId);
}, { workflowName: 'loadUser' });
```

The explicit callback-only form exists for dynamic dependencies or when you're building abstractions and want manual control of the error union:

```typescript
const result = await run<Output, { type: 'NOT_FOUND' } | { type: 'FETCH_ERROR' }>(
  async ({ step }) => {
    const user = await step('fetchUser', () => fetchUser(userId)); // thunk for consistency
    return user;
  },
  { onError: (e) => console.log('Failed:', e) },
);
```

For production handlers, use `createWorkflow()`: same inference and bound steps, plus caching and resume.

### Imports

Most apps only need:

```typescript
import { err, isUnexpectedError, ok, type AsyncResult, createWorkflow } from 'awaitly';
```

Everything else is optional and documented in the [guides](https://jagreehal.github.io/awaitly/).

## Common Pitfalls

**Use thunks for caching.** `step('fetchUser', deps.fetchUser('1'))` executes immediately. Use `step('fetchUser', () => deps.fetchUser('1'), { key })` for caching to work.

**Keys must be stable.** Use `user:${id}`, not `user:${Date.now()}`.

**Don't cache writes blindly.** Payments need carefully designed idempotency keys.

**Catch mistakes automatically.** Use [eslint-plugin-awaitly](./packages/eslint-plugin-awaitly) to detect these patterns at lint time.

## Troubleshooting & FAQ

- **Why is `UnexpectedError` in my result?** It's a safety net for unexpected throws. Map it to HTTP 500 at the boundary.
- **How do I inspect what ran?** Pass `onEvent` and log `step_*` / `workflow_*` events or feed them into `createVisualizer()` for diagrams.
- **A workflow is stuck waiting for approval. Now what?** Use `isPendingApproval(error)` to detect the state, notify operators, then call `injectApproval(state, { stepKey, value })` to resume.
- **Cache is not used between runs.** Supply a stable `{ key }` per step and provide a cache/resume adapter in `createWorkflow(deps, { cache })`.
- **I only need a single run with dynamic dependencies.** Use `run()` instead of `createWorkflow()` and pass dependencies directly to the executor.

## Agent Skills

Teach Claude Code, Codex, Cursor and other agents the awaitly patterns:

```bash
npx skills add jagreehal/awaitly
```

| Skill | Use it for |
| --- | --- |
| `awaitly-patterns` | Writing workflows, migrating from try/catch, debugging `Result` types |
| `awaitly-analyze` | Static analysis: complexity, path enumeration, diagram generation |
| `awaitly-visualizer` | Event capture, renderers, collectors, time-travel, export URLs |

Install one with `--skill <name>`, or list them with `--list`. See the [Agent Skills guide](https://jagreehal.github.io/awaitly/guides/claude-skill/).

## Next Steps

**If you only read one guide next:** [Retries & Timeouts](https://jagreehal.github.io/awaitly/guides/retries-timeouts/) - most apps need reliability.

**Other guides:**

- [Persistence](https://jagreehal.github.io/awaitly/guides/persistence/) - save & resume workflows
- [Testing](https://jagreehal.github.io/awaitly/guides/testing/) - deterministic harness
- [Full API Reference](https://jagreehal.github.io/awaitly/reference/api/)

---

## You're done

If you understand:

- `ok` / `err`
- `createWorkflow`
- `step()`
- mapping Result at the boundary

You already know ~80% of awaitly.

---

## Development validation

Start the isolated validation databases:

```bash
docker compose up -d --wait
```

`pnpm test:db` does this, and then runs the PostgreSQL and MongoDB adapter tests against them.

PostgreSQL listens on `55432`. The disposable MongoDB instance on `57017` is
reserved for recovery tests; an existing local MongoDB on `27019` can be used
for ordinary adapter tests:

```bash
TEST_POSTGRES_CONNECTION_STRING=postgresql://postgres:postgres@127.0.0.1:55432/test_awaitly \
TEST_MONGODB_URI=mongodb://127.0.0.1:27019/test_awaitly \
pnpm quality

pnpm test:recovery
pnpm --filter awaitly mutation
```

Use port `57017` for ordinary MongoDB tests if no other local instance is
running. A configured database or CI database must be available: connection
failures fail the tests. Only unconfigured local database suites are skipped.
`pnpm test:release` verifies this behavior with deliberately unreachable URLs.

`pnpm smoke` installs each published tarball into its own clean consumer,
checks all public ESM and CommonJS types and runtime exports, and starts any
published CLI. CI runs these checks on Node 22 and 24. Publishing waits for
the same commit's complete validation, including recovery tests.

Mutation tests run on pull requests that change `packages/awaitly/src`. Stryker
reuses the latest results from `main` and re-tests only the mutants whose code
or covering tests changed. A nightly run on `main` re-tests every mutant. Run
`pnpm --filter awaitly mutation:incremental` for the same incremental run locally.

The recovery suite starts real worker processes and interrupts only services
in this Compose project. It verifies heartbeat renewal, competing workers,
`SIGKILL` recovery, and database outage/reconnection. A checkpointed step must
not execute again after recovery. The baseline is four workers completing
100 two-step workflows per adapter, at least five workflows per second, and
recovery within 15 seconds with a one-second lease. These are repeatable local
acceptance targets; measure your application workload on its deployment
hardware before selecting capacity limits. Measurements are written to
`reports/recovery.json` and uploaded by CI.

The PostgreSQL adapter reports idle connection errors through its optional
`onPoolError` callback without terminating the process. Caller-supplied pools
retain their own error handling and lifecycle. Internally created local
libSQL connections wait up to five seconds for SQLite writer contention;
remote and caller-supplied clients retain their own busy policy.

Stop and remove the isolated test databases when finished:

```bash
docker compose down -v
```

## License

MIT
