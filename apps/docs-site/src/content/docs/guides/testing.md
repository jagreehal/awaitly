---
title: Testing
description: Test workflows deterministically
---

Use the test harness to control step execution and verify workflow behavior.

This guide progresses through: **asserting results** → **basic workflow testing** → **advanced mocking** → **specialized testing** (time, sagas, events).

---

## Part 1: Asserting Results

**WHAT**: Type-safe utilities to assert and unwrap Result values in tests.

**WHY**: Vitest assertions don't narrow TypeScript types - these utilities do, making your tests type-safe.

### Result assertions

The `awaitly/testing` module provides type-safe assertion utilities that work with TypeScript:

```typescript
import { unwrapOk, unwrapErr, expectOk, expectErr } from 'awaitly/testing';

// Most concise - unwrap returns the value directly
const user = unwrapOk(await fetchUser('123'));
expect(user.name).toBe('Alice');

// Check for expected errors
const error = unwrapErr(await fetchUser('unknown'));
expect(error.type).toBe('NOT_FOUND');

// Async variants for cleaner code
const user = await unwrapOkAsync(fetchUser('123'));
const error = await unwrapErrAsync(fetchUser('unknown'));
```

**Why use these instead of `expect(result.ok).toBe(true)`?**

Vitest assertions don't narrow TypeScript types. After `expect(result.ok).toBe(true)`, TypeScript still sees `result` as `Result<T, E>` - you can't safely access `result.value`. The `unwrap*` and `expect*` functions throw on failure AND narrow the type:

```typescript
// ❌ TypeScript error - result.value might not exist
const result = await fetchUser('123');
expect(result.ok).toBe(true);
expect(result.value.name).toBe('Alice'); // TS error!

// ✅ Works - expectOk narrows the type
const result = await fetchUser('123');
expectOk(result);
expect(result.value.name).toBe('Alice'); // TS knows result is Ok<T>

// ✅ Even cleaner with unwrapOk
const user = unwrapOk(await fetchUser('123'));
expect(user.name).toBe('Alice');
```

### API Reference

| Function | Description |
|----------|-------------|
| `expectOk(result)` | Asserts result is Ok, throws if Err. Narrows type. |
| `expectErr(result)` | Asserts result is Err, throws if Ok. Narrows type. |
| `unwrapOk(result)` | Asserts Ok and returns the value `T`. |
| `unwrapErr(result)` | Asserts Err and returns the error `E`. |
| `unwrapOkAsync(promise)` | Awaits, asserts Ok, returns value. |
| `unwrapErrAsync(promise)` | Awaits, asserts Err, returns error. |

---

## Part 2: Basic Workflow Testing

**WHAT**: Create test harnesses with scripted or dynamic outcomes to control what each step returns.

**WHY**: Test workflows deterministically without real dependencies - script success, failure, and edge cases.

### Basic testing

```typescript
import { createWorkflowHarness, okOutcome, errOutcome } from 'awaitly/testing';
import { unwrapOk, unwrapErr } from 'awaitly/testing';
import { describe, it, expect } from 'vitest';

describe('checkout workflow', () => {
  it('completes when payment succeeds', async () => {
    // The harness takes the real deps; outcomes are scripted separately.
    const harness = createWorkflowHarness({ fetchOrder, chargeCard });
    harness.scriptStep('fetchOrder', okOutcome({ id: '123', total: 100 }));
    harness.scriptStep('chargeCard', okOutcome({ txId: 'tx-123' }));

    const result = await harness.run(async ({ step, deps }) => {
      const order = await step('fetchOrder', () => deps.fetchOrder('123'));
      const payment = await step('chargeCard', () => deps.chargeCard(order.total));
      return { order, payment };
    });

    const value = unwrapOk(result);
    expect(value.payment.txId).toBe('tx-123');
  });

  it('fails when payment is declined', async () => {
    const harness = createWorkflowHarness({ fetchOrder, chargeCard });
    harness.scriptStep('fetchOrder', okOutcome({ id: '123', total: 100 }));
    harness.scriptStep('chargeCard', errOutcome({ type: 'DECLINED' }));

    const result = await harness.run(async ({ step, deps }) => {
      const order = await step('fetchOrder', () => deps.fetchOrder('123'));
      const payment = await step('chargeCard', () => deps.chargeCard(order.total));
      return { order, payment };
    });

    const error = unwrapErr(result);
    expect(error.type).toBe('DECLINED');
  });
});
```

### Scripted outcomes

Control what each step returns. `script()` feeds outcomes in invocation order;
`scriptStep()` targets one step by name or key:

```typescript
const harness = createWorkflowHarness({ fetchUser, sendEmail, badOperation });

// In invocation order
harness.script([
  okOutcome({ id: '1', name: 'Alice' }),
  errOutcome({ type: 'EMAIL_FAILED' }),
  throwOutcome(new Error('Boom')),
]);

// Or per step
harness.scriptStep('fetchUser', okOutcome({ id: '1', name: 'Alice' }));
harness.scriptStep('sendEmail', errOutcome({ type: 'EMAIL_FAILED' }));
harness.scriptStep('badOperation', throwOutcome(new Error('Boom')));
```

### Dynamic outcomes

For input-dependent behaviour, pass a plain dep function. It returns a
`Result`, not a scripted outcome:

```typescript
const harness = createWorkflowHarness({
  fetchUser: async (id: string) =>
    id === '1' ? ok({ id, name: 'Alice' }) : err({ type: 'NOT_FOUND' }),
});
```

---

## Part 3: Advanced Mocking

**WHAT**: Mock functions that track calls, support call-specific behavior, and enable retry testing.

**WHY**: Test complex scenarios like retries, call tracking, and conditional responses.

### Prefer `withDeps()` for reusable test deps

If multiple tests share the same overrides, pre-bind them once with `withDeps()` (or `workflow.withDeps()`), then run the same workflow logic with less setup noise.

```typescript
import { createWorkflow } from 'awaitly';

const workflow = createWorkflow('checkout', {
  fetchUser: realFetchUser,
  chargeCard: realChargeCard,
  sendEmail: realSendEmail,
});

// Fluent form: pre-bind common test deps once
const testWorkflow = workflow.withDeps({
  fetchUser: async () => ok({ id: 'u-1', email: 'test@example.com' }),
  sendEmail: async () => ok(undefined),
});

const result = await testWorkflow.run(async ({ step, deps }) => {
  const user = await step('fetchUser', () => deps.fetchUser('u-1'));
  await step('chargeCard', () => deps.chargeCard(100));
  await step('sendEmail', () => deps.sendEmail(user.email));
  return user;
});
```

You can still override per test run:

```typescript
const result = await testWorkflow.run(
  async ({ step, deps }) => step('chargeCard', () => deps.chargeCard(100)),
  {
    deps: {
      chargeCard: async () => err({ type: 'DECLINED' }),
    },
  }
);
```

Precedence is:

- `createWorkflow(...)` deps
- then `withDeps(...)` deps
- then `run(..., { deps })` deps (highest precedence)

Use `withDeps()` for shared baseline mocks, and use per-run `deps` overrides for one-off test scenarios.

### Mock functions

Track calls and change behavior:

```typescript
import { createMockFn } from 'awaitly/testing';
import { ok } from 'awaitly';

// createMockFn<Value, Error>() — mocks return Results, not scripted outcomes.
const mockFetchUser = createMockFn<{ id: string; name: string }, { type: 'NOT_FOUND' }>();

// Set return value
mockFetchUser.returns(ok({ id: '1', name: 'Alice' }));

const harness = createWorkflowHarness({
  fetchUser: mockFetchUser,
});

await harness.run(async ({ step, deps }) => {
  await step('fetchUser', () => deps.fetchUser('1'));
  await step('fetchUser', () => deps.fetchUser('2'));
});

// Check calls
expect(mockFetchUser.getCallCount()).toBe(2);
expect(mockFetchUser.getCalls()[0]).toEqual(['1']);
expect(mockFetchUser.getCalls()[1]).toEqual(['2']);
```

### Testing retries

```typescript
import { unwrapOk } from 'awaitly/testing';
import { ok, err } from 'awaitly';

type NetworkError = { type: 'NETWORK_ERROR' };

const mockFetch = createMockFn<{ data: string }, NetworkError>();

// `returnsOnce` queues per-call results; `returns` is the fallback.
mockFetch
  .returnsOnce(err({ type: 'NETWORK_ERROR' }))
  .returnsOnce(err({ type: 'NETWORK_ERROR' }))
  .returns(ok({ data: 'success' }));

const harness = createWorkflowHarness({ fetchData: mockFetch });

const result = await harness.run(async ({ step, deps }) => {
  return await step.retry('fetchData', () => deps.fetchData(), { attempts: 3 });
});

const value = unwrapOk(result);
expect(value.data).toBe('success');
expect(mockFetch.getCallCount()).toBe(3);
```

---

## Part 4: Specialized Testing

**WHAT**: Tools for testing time-dependent workflows, sagas with compensation, event sequences, and debugging.

**WHY**: Production workflows involve timeouts, compensations, and complex event flows - these utilities make them testable.

### Snapshot testing

Compare workflow behavior across changes:

```typescript
import { createSnapshot, compareSnapshots } from 'awaitly/testing';

const harness = createWorkflowHarness(mocks);

const result = await harness.run(executor);
const snapshot = createSnapshot(harness.getInvocations(), result);

// Save to file or compare
expect(snapshot).toMatchSnapshot();
```

### Testing time-dependent workflows

Pass `createTestClock()` as `clock` so retry delays, `step.sleep`, `step.withTimeout`, and circuit-breaker windows do not wait on real time. Advance the clock *while* the run is pending, `await` after `advance`, not before.

```typescript
import { run, retry, timeout, createCircuitBreaker } from 'awaitly';
import { createTestClock } from 'awaitly/testing';

const clock = createTestClock();

const pending = run(
  async ({ step }) => {
    await step.sleep('wait', '1s');
    return await step.withTimeout('hang', () => new Promise(() => {}), { ms: 500 });
  },
  { clock }
);

clock.advance(1000); // sleep completes
clock.advance(500);  // timeout fires
const result = await pending;

// Policy wrappers do not pick up run({ clock }) — pass clock at wrap time.
const resilient = retry(fetchUser, {
  attempts: 3,
  delay: 1000,
  backoff: 'fixed',
  clock,
});
timeout(slowOp, 500, { clock });
createCircuitBreaker('api', { failureThreshold: 1, resetTimeout: 30_000, clock });
```

On `step.retry` / `retryAsync`, set `jitter: false` so delays are exact. The same `clock` option exists on `createWorkflow` and `workflow.run` (per-run overrides creation-time).

`createWorkflowHarness(mocks, { clock: clock.now })` is different: that `clock` is a `() => number` used only for invocation timestamps (`startedAt`, `durationMs`). It does not drive sleep, retry delay, or timeout. Pass the `Clock` object into `run` / `createWorkflow` / `retry` / `timeout` / `createCircuitBreaker` for control-flow time.

### Assertions on step invocations

```typescript
const result = await harness.run(executor);

const invocations = harness.getInvocations();

// Check order
expect(invocations[0].name).toBe('fetchOrder');
expect(invocations[1].name).toBe('chargeCard');

// Check that chargeCard was called after fetchOrder
expect(invocations[1].startedAt).toBeGreaterThan(invocations[0].completedAt);
```

### Full example

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import {
  createWorkflowHarness,
  createMockFn,
  unwrapOk,
  unwrapErr,
} from 'awaitly/testing';
import { ok, err } from 'awaitly';

type OrderNotFound = { type: 'ORDER_NOT_FOUND' };

describe('refund workflow', () => {
  let mockCalculateRefund: ReturnType<typeof createMockFn<{ amount: number }, OrderNotFound>>;
  let mockProcessRefund: ReturnType<typeof createMockFn<{ refundId: string }, never>>;
  let harness: ReturnType<typeof createWorkflowHarness>;

  beforeEach(() => {
    mockCalculateRefund = createMockFn<{ amount: number }, OrderNotFound>();
    mockProcessRefund = createMockFn<{ refundId: string }, never>();

    mockCalculateRefund.returns(ok({ amount: 50 }));
    mockProcessRefund.returns(ok({ refundId: 'ref-123' }));

    harness = createWorkflowHarness({
      calculateRefund: mockCalculateRefund,
      processRefund: mockProcessRefund,
    });
  });

  it('calculates and processes refund', async () => {
    const result = await harness.run(async ({ step, deps }) => {
      const refund = await step('calculateRefund', () => deps.calculateRefund('order-1'));
      return await step('processRefund', () => deps.processRefund(refund));
    });

    const value = unwrapOk(result);
    expect(value.refundId).toBe('ref-123');
    expect(mockCalculateRefund.getCallCount()).toBe(1);
    expect(mockProcessRefund.getCallCount()).toBe(1);
  });

  it('stops if calculation fails', async () => {
    mockCalculateRefund.returns(err({ type: 'ORDER_NOT_FOUND' }));

    const result = await harness.run(async ({ step, deps }) => {
      const refund = await step('calculateRefund', () => deps.calculateRefund('order-1'));
      return await step('processRefund', () => deps.processRefund(refund));
    });

    const error = unwrapErr(result);
    expect(error.type).toBe('ORDER_NOT_FOUND');
    expect(mockProcessRefund.getCallCount()).toBe(0); // Never called
  });
});
```

### Testing saga workflows

Use `createSagaHarness` to test workflows with compensation:

```typescript
import { createSagaHarness, unwrapErr } from 'awaitly/testing';
import { ok, err } from 'awaitly';

describe('payment saga', () => {
  it('compensates on failure', async () => {
    // Deps are functions returning Results.
    const harness = createSagaHarness({
      chargePayment: async () => ok({ id: 'pay_1', amount: 100 }),
      reserveInventory: async () => err({ type: 'OUT_OF_STOCK' }),
      refundPayment: async () => ok(undefined),
    });

    // The saga context is `saga`; `saga.step(name, operation, options?)` mirrors
    // the real SagaStep — name first.
    const result = await harness.runSaga(async ({ saga, deps }) => {
      // Charge payment - add compensation to refund if later steps fail
      const payment = await saga.step(
        'charge-payment',
        () => deps.chargePayment(),
        { compensate: (p) => void deps.refundPayment() }
      );

      // This fails - triggers compensation
      const reservation = await saga.step('reserve-inventory', () =>
        deps.reserveInventory()
      );

      return { payment, reservation };
    });

    // Assert the workflow failed
    const error = unwrapErr(result);
    expect(error.type).toBe('OUT_OF_STOCK');

    // Assert compensation ran (LIFO order)
    harness.assertCompensationOrder(['charge-payment']);
    harness.assertCompensated('charge-payment');
    harness.assertNotCompensated('reserve-inventory'); // Failed step isn't compensated
  });
});
```

#### Saga harness API

| Method | Description |
|--------|-------------|
| `runSaga(fn)` | Run a saga workflow with compensation tracking |
| `getCompensations()` | Get recorded compensation invocations (in order) |
| `assertCompensationOrder(names)` | Assert compensations ran in expected order (LIFO) |
| `assertCompensated(name)` | Assert a specific step was compensated |
| `assertNotCompensated(name)` | Assert a step was NOT compensated |

Each assertion returns `{ passed, message, expected, actual }`, assert on
`.passed`, or read `getCompensations()` directly for the raw records.

### Test every path

`exploreWorkflow` is model-based testing without writing the model. You name the outcomes each dep can have, and it runs your real workflow once for every order and combination of them: each branch, retry, timeout, parallel ordering and rollback. You write the rules that must hold on every path.

```typescript
import { createSagaWorkflow } from 'awaitly/durable';
import { exploreWorkflow } from 'awaitly/testing';
import { ok, err } from 'awaitly';

const checkout = createSagaWorkflow('checkout', { reserve, release, charge, refund, ship });

const runs = await exploreWorkflow(
  () => ({
    reserve: { held: ok({ id: 'r1' }), soldOut: err({ type: 'SOLD_OUT' }) },
    release: { released: ok(undefined) },
    charge: { charged: ok({ id: 'c1' }), declined: err({ type: 'DECLINED' }) },
    refund: { refunded: ok(undefined) },
    ship: { shipped: ok(undefined), failed: err({ type: 'SHIP_FAILED' }) },
  }),
  (config) =>
    checkout.run(async ({ step, deps }) => {
      const hold = await step('reserve', () => deps.reserve(), {
        compensate: (h) => deps.release(h.id),
      });
      await step('charge', () => deps.charge(hold.id), {
        compensate: (c) => deps.refund(c.id),
      });
      await step('ship', () => deps.ship());
    }, config),
  {
    // Runs after every path.
    check({ calls, result }) {
      const charged = calls.some((c) => c.dep === 'charge' && c.outcome === 'charged');
      const refunded = calls.some((c) => c.dep === 'refund' && c.outcome === 'refunded');
      expect(refunded).toBe(charged && !result.ok);
    },
  }
);

expect(runs.map((r) => r.path)).toEqual([
  'reserve held → charge charged → ship shipped',
  'reserve held → charge charged → ship failed → refund refunded → release released',
  'reserve held → charge declined → release released',
  'reserve soldOut',
]);
```

Remove the `refund` compensation and the test fails with the path that breaks the rule:

```
reserve held → charge charged → ship failed → release released
expected false to be true
```

- **It works with plain `run()` too.** Have your function take its deps and options, then pass them through: `({ deps, clock, onEvent }) => checkout(deps, { clock, onEvent })`, where `checkout` calls `run(fn, { clock, onEvent })`.
- **Pass the whole config to `run`**: `deps`, `clock` and `onEvent`. With `clock`, a retry delay or timeout is one more step in the path, shown as `time passes`, and takes no real time.
- **A path names the call when it has to.** With two `load` calls waiting, you get `load (call 1) ok` and `load (call 2) ok`, numbered in the order the workflow made them.
- **Every order the timing allows is a path.** A dep call can take any time, and a retry delay any value its jitter allows. So when a 100 ms retry races a 110 ms deadline, you get a path for each: `time passes (100–124 ms)` and `time passes (110 ms)`. A 200 ms retry can never beat that deadline, so it has no path. Retry events report a delay that fits the path. Timers due at the same time fire oldest first, and whatever the first one starts can finish before the second.
- **`check` runs once for each path returned.** `run` is called more often when a retry has jitter: the explorer repeats a path with its shortest and longest delay to see whether the calls, events or result change. If they do, as when `onRetry` picks a branch, the delay becomes a step of the path: `retry delay 100 ms`. So does one that can round to 0 ms, because then the retry does not wait at all. Each gets the ends of its range, plus the shortest and longest that fit each order found.
- **Code that reads `clock.now()` gets two paths per reading**: the earliest time it could be, and the latest. That covers one check such as "took at least 50 ms". It does not cover every combination when the code compares a time, or a retry delay, against several values, so test those bands directly. `Date.now()` is not part of the search.
- **Declare every dep.** A dep you leave out of `outcomes` keeps its real implementation.
- **Give a dep several `ok` outcomes when its value picks a branch**, such as `{ vip: ok({ vip: true }), plain: ok({ vip: false }) }`. If the workflow's input picks the branch, call `exploreWorkflow` once per input.
- **Use `throwOutcome(error)`** for a dep that throws.
- **A timed-out call can still answer later in the path**, as a real charge can land after you gave up on it. Check for that in your rules.
- **A call with `outcome: undefined`** was still running when the workflow ended, as when another `step.all` operation fails first. A run's record stops there: calls the leftover work makes later are not in it.
- **Build values inside the functions.** `outcomes` is called for every dep call, so a workflow that changes a value it was given cannot affect the next run. Create the workflow's input inside `run` too.
- **The workflow must do the same thing for the same path.** Each path is a fresh run, so a dep call, step or timer that comes in another order on another run throws `the workflow is not deterministic`. Values that are new every run, such as an idempotency key, are fine.
- **Keep inputs small.** Parallel calls and loop items multiply the paths. More than 1000 paths throws; raise it with `maxRuns`.

The search finds the paths. It cannot tell you a rule is missing, so start from what must never happen: charged twice, charged without an order, a hold never released.

#### Two workers and crashes

`exploreWorkflow` also gives you two helpers for bugs that need more than one run of your workflow: two requests at once, or a process that dies halfway. They work with plain `run()`, `createWorkflow` and `durable.run`.

**`shared(value)`** wraps state that several workflows use. Each call to one of its async methods waits its turn, so the search tries every order two workers can read and write in:

```typescript
import { ok, run } from 'awaitly';
import { exploreWorkflow } from 'awaitly/testing';

await exploreWorkflow(
  () => ({ charge: { charged: ok('c1') } }),
  async ({ deps, clock, onEvent, shared }) => {
    let left = 1;
    const stock = shared({
      async read() { return left; },
      async write(n: number) { left = n; },
    });

    const sell = () =>
      run(deps, async (steps, { step }) => {
        const n = await step('read', async () => ok(await stock.read()));
        if (n === 0) return 'sold out';
        await step('write', async () => ok(await stock.write(n - 1)));
        return steps.charge();
      }, { clock, onEvent });

    return Promise.all([sell(), sell()]);
  },
  { check: ({ calls }) => expect(calls).toHaveLength(1) }
);
```

It fails with the order that sells one item twice: both workers read before either writes. Make the read and write one call, as a single SQL `UPDATE ... WHERE left > 0` is, and it passes.

**`crashable(fn)`** runs `fn` as a process that can crash once, wherever it waits for `deps`, `clock` or a `shared` call, and then starts again from the top. It does not crash during other I/O, because how long that takes differs from run to run, so the path could not be repeated:

```typescript
await exploreWorkflow(
  () => ({ charge: { charged: ok('c1') }, email: { sent: ok('e1') } }),
  ({ deps, clock, onEvent, crashable }) =>
    crashable(() =>
      run(deps, async (steps) => {
        await steps.charge('order-1');
        return steps.email();
      }, { clock, onEvent })
    ),
  {
    // run() starts again from the top, so every charge needs the same idempotency key.
    check({ calls }) {
      const keys = calls.filter((c) => c.dep === 'charge').map((c) => c.args[0]);
      expect(new Set(keys).size).toBe(1);
    },
  }
);
// Paths include: charge charged → crash → charge charged → email sent
```

- **Wrap whatever outlives the process in `shared`**, such as the store you pass to `durable.run`. Create it outside `crashable`. After a crash, nothing the old process does reaches `deps`, `clock` or anything `shared`.
- **Two processes each wrap the store.** `durable.run` stops one process from running an id twice at the same time. To test two, create the store once and pass each worker its own `shared(store)`.
- **A last `shared` call can crash too.** When a process ends with one, the search also tries a crash after that call is done, so the process does it again.
- **A call lost in a crash has `outcome: undefined`.** It may or may not have happened, so treat a charge like that as one that could have gone through.
- **Nothing else happens during a `shared` call.** The search waits for the method to finish, so it can do real I/O. It can't wait for `deps`, `clock` or something another worker does, because those wait for it. Methods must return a promise. Other methods are a type error. Change state through the methods: `shared` hands out an object inside the value as it is, so a crashed process could still write to it.
- **Keep each worker short.** Two workers with four shared calls each already have 70 orders, before outcomes and crashes.

#### Check what the paths covered

`awaitly-analyze` draws the same workflow as a state machine. Count the runs against it to find the transitions no path took:

```typescript
import { analyze, countsFromTraces, renderMachineJSON, traceFromEvents } from 'awaitly-analyze';

const machine = renderMachineJSON(analyze('./checkout.ts').single());
const { counts } = countsFromTraces(machine, runs.map((r) => traceFromEvents(r.events)));

const untaken = Object.entries(counts).flatMap(([state, events]) =>
  Object.entries(events).flatMap(([event, n]) => (n === 0 ? [`${state} ${event}`] : []))
);
// ['release xstate.error.actor', 'refund xstate.error.actor', ...]
```

Here the list shows that no outcome makes `refund` or `release` fail. Add one, and the paths include a rollback that breaks partway.

### Event assertions

Assert on workflow events for detailed behavior testing:

```typescript
import {
  assertEventSequence,
  assertEventEmitted,
  assertEventNotEmitted,
} from 'awaitly/testing';
import { createWorkflow, type WorkflowEvent } from 'awaitly';

describe('event assertions', () => {
  it('verifies event sequence', async () => {
    const events: WorkflowEvent<unknown>[] = [];

    const workflow = createWorkflow('workflow', deps, {
      onEvent: (e) => events.push(e),
    });

    await workflow.run(async ({ step, deps }) => {
      const user = await step('fetch-user', () => deps.fetchUser('1'));
      const posts = await step('fetch-posts', () => deps.fetchPosts(user.id));
      return { user, posts };
    });

    // Assert events occurred in order. Each step emits `step_success` *and*
    // `step_complete`; the run ends with `workflow_success`.
    const result = assertEventSequence(events, [
      'workflow_start',
      'step_start:fetch-user',
      'step_success:fetch-user',
      'step_complete:fetch-user',
      'step_start:fetch-posts',
      'step_success:fetch-posts',
      'step_complete:fetch-posts',
      'workflow_success',
    ]);

    expect(result.passed).toBe(true);
  });

  it('verifies specific event was emitted', async () => {
    const events: WorkflowEvent<unknown>[] = [];

    const workflow = createWorkflow('workflow', deps, {
      onEvent: (e) => events.push(e),
    });

    await workflow.run(async ({ step, deps }) => {
      await step('fetch-user', () => deps.fetchUser('unknown'));
    });

    // Assert error event was emitted
    const result = assertEventEmitted(events, {
      type: 'step_error',
      name: 'fetch-user',
    });

    expect(result.passed).toBe(true);
  });

  it('verifies event was NOT emitted', async () => {
    const events: WorkflowEvent<unknown>[] = [];

    const workflow = createWorkflow('workflow', deps, {
      onEvent: (e) => events.push(e),
    });

    await workflow.run(async ({ step, deps }) => {
      const user = await step('fetch-user', () => deps.fetchUser('1'));
      return user;
    });

    // Assert no retry events (step succeeded first try)
    const result = assertEventNotEmitted(events, {
      type: 'step_retry',
    });

    expect(result.passed).toBe(true);
  });
});
```

#### Non-strict sequence matching

Allow extra events between expected ones:

```typescript
// Only checks that these events appear in order, ignores others
const result = assertEventSequence(
  events,
  ['workflow_start', 'step_complete:payment', 'workflow_success'],
  { strict: false }
);
```

### Debug helpers

Format results and events for debugging:

```typescript
import { formatResult, formatEvent, formatEvents } from 'awaitly/testing';
import { ok, err, type WorkflowEvent } from 'awaitly';

// Format results
console.log(formatResult(ok(42)));
// "Ok(42)"

console.log(formatResult(ok({ id: '1', name: 'Alice' })));
// "Ok({ id: '1', name: 'Alice' })"

console.log(formatResult(err({ type: 'NOT_FOUND' })));
// "Err({ type: 'NOT_FOUND' })"

console.log(formatResult(err({ type: 'VALIDATION_ERROR', field: 'email' })));
// "Err({ type: 'VALIDATION_ERROR', field: 'email' })"

// Format events
const event: WorkflowEvent<unknown> = {
  type: 'step_complete',
  workflowId: 'wf-1',
  stepKey: 'fetch-user',
  name: 'fetch-user',
  ts: Date.now(),
  durationMs: 42,
  result: ok({ id: '1' }),
};
console.log(formatEvent(event));
// "step_complete:fetch-user"

// Format event sequence
console.log(formatEvents(events));
// "workflow_start → step_start:fetch-user → step_success:fetch-user → step_complete:fetch-user → workflow_success"
```

#### Using debug helpers in tests

```typescript
it('debugs failing workflow', async () => {
  const events: WorkflowEvent<unknown>[] = [];
  const workflow = createWorkflow('workflow', deps, { onEvent: (e) => events.push(e) });

  const result = await workflow.run(async ({ step, deps }) => {
    const user = await step('fetchUser', () => deps.fetchUser('1'));
    return user;
  });

  // Print for debugging
  console.log('Result:', formatResult(result));
  console.log('Events:', formatEvents(events));

  // Then assert
  expectOk(result);
});
```

## Next

[Learn about Batch Processing →](guides/batch-processing/)
