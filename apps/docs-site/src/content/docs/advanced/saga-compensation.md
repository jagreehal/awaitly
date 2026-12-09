---
title: Saga / Compensation
description: Define compensating actions for rollback on failures
---

Define compensating actions for steps that need rollback on downstream failures. When a step fails, compensations run in reverse order automatically.

## The whole API

`saga.run(fn)` runs your callback. Each `step(id, op, { compensate })` records its compensation on success. If anything later fails, compensations run in reverse. That's it.

```typescript
import { createSagaWorkflow, isSagaCompensationError } from 'awaitly/durable';

const checkout = createSagaWorkflow('checkout', {
  reserveInventory, releaseInventory,
  chargeCard, refundPayment,
  sendConfirmation,
});

const result = await checkout.run(async ({ step, deps }) => {
  const reservation = await step('reserve', () => deps.reserveInventory(items), {
    compensate: (r) => deps.releaseInventory(r.reservationId),
  });

  const payment = await step('charge', () => deps.chargeCard(amount), {
    compensate: (p) => deps.refundPayment(p.transactionId),
  });

  // If this fails, compensations run automatically:
  //   1. refundPayment(payment.transactionId)
  //   2. releaseInventory(reservation.reservationId)
  await step('confirm', () => deps.sendConfirmation(email));

  return { reservation, payment };
});
```

## Compensation order

Compensations run in reverse order of completion (LIFO):

```
Step 1: reserve-inventory ✓
Step 2: charge-card ✓
Step 3: send-confirmation ✗

Compensation order:
1. refund charge-card
2. release reserve-inventory
```

## Handling compensation errors

```typescript
if (!result.ok && isSagaCompensationError(result.error)) {
  console.log('Saga failed, compensations may have partially succeeded');
  console.log('Compensation errors:', result.error.compensationErrors);
  // Manual intervention may be needed
}
```

## Steps without compensation

Not every step needs compensation:

```typescript
const result = await checkoutSaga.run(async ({ step, deps }) => {
  // No compensation needed for reads
  const user = await step('fetch-user', () => deps.fetchUser(userId));

  // Needs compensation
  const payment = await step(
    'charge-card',
    () => deps.chargeCard(amount),
    { compensate: (p) => deps.refundPayment(p.transactionId) }
  );

  // Idempotent operation - no compensation
  await step('send-email', () => deps.sendEmail(user.email));

  return { payment };
});
```

## Designing steps you can undo

A compensation undoes what its step did, and only that. Four things it cannot do on its own.

### A step that fails has nothing to undo

A compensation is recorded when its step succeeds. A step that writes and then fails, such as a save that writes a record and then copies it elsewhere, leaves the write behind, and no compensation runs for it. Make the step clean up after itself. Give the record its id before the write, so you know what to take away:

```typescript
/** A new order saved, or nothing of it left. */
const orderSaved = async (order: Order): AsyncResult<Order, SaveFailed> => {
  const saved = await saveOrder(order); // writes, then copies to the warehouse: can fail after the write
  if (saved.ok) return saved;
  await removeOrder(order.id); // the id was set before the save

  return saved;
};

const checkout = createSagaWorkflow('checkout', { orderSaved, /* ... */ });

await checkout.run(async ({ step, deps }) => {
  const order = newOrder(items); // its id is known now
  await step('saveOrder', () => deps.orderSaved(order), {
    compensate: () => removeOrder(order.id),
  });
});
```

If the clean-up can fail too, answer with a failure of your own that says so, as a failed compensation does.

### Undo what the step changed elsewhere

A write can change other records: a copy saved somewhere else, a flag recalculated on a related record. Deleting the record a step made leaves those behind. The compensation undoes them too: it takes away the copies, and recalculates what the write recalculated.

### Undo only what the step changed

A compensation that puts back a whole record, as it was read before the step, also takes back what other requests changed on it meanwhile. Undo the change itself: pull the one value the step added, decrement what it incremented.

```typescript
// Puts back what other requests changed since `before` was read
compensate: () => Users.replaceOne({ _id: user.id }, before),

// Takes back the step's own change, and nothing else
compensate: () => Users.updateOne({ _id: user.id }, { $pull: { orderIds: order.id } }),
```

### Put what cannot be undone last

An email that was sent, or a payment to an outside party, cannot be taken back. Run it after every step that can fail. Keep the record it needs in an earlier step with its own compensation, so a failure before the email takes the record away, and none after it can:

```typescript
const user = await step('saveUser', () => deps.saveUser(newUser), {
  compensate: (made) => deps.removeUser(made.id),
});
await step('saveContract', () => deps.saveContract(contract), {
  compensate: (made) => deps.removeContract(made.id),
});
// Last: nothing after it can fail and undo the user it was sent to
await step('invite', () => deps.sendInvite(user));
```

An invite that is sent and then not noted on the user is still sent: log the failure to note it, and do not fail the step.

A provider can send the invite and then time out before it answers. `sendInvite` fails, the saga undoes the contract and the user, and the recipient holds an invite to records that are gone. An error from an outside call can arrive after the call took effect.

For that case, write the invite as a pending row in the same transaction as the record it needs (an outbox), and end the saga there. A separate sender delivers pending rows, passes the row id to the provider as an idempotency key so a retry sends once, and marks each row sent. A failed send stays pending for the next attempt, and the saga keeps its records.

```typescript
await step('saveContract', () => deps.saveContractWithInvite(contract, user), {
  // One transaction: the contract and a pending invite row, or neither
  compensate: (made) => deps.removeContractAndInvite(made.id),
});
// The saga ends here. A sender delivers pending invites outside it.
```

If the provider takes no idempotency key, ask it whether the invite went out before you retry.

## step.try for throwing code

Use `step.try` to catch exceptions from external libraries:

```typescript
import { runSaga } from 'awaitly/durable';

const result = await runSaga<OrderResult, OrderError>(async ({ step }) => {
  const reservation = await step(
    'reserve-inventory',
    () => reserveInventory(items),
    { compensate: (res) => releaseInventory(res.id) }
  );

  // step.try catches throws and converts to error
  const payment = await step.try(
    'charge-payment',
    () => externalPaymentApi.charge(amount), // May throw
    {
      error: { type: 'PAYMENT_FAILED' },
      compensate: (p) => externalPaymentApi.refund(p.txId),
    }
  );

  return { reservation, payment };
});
```

## Low-level runSaga

For explicit error typing without deps-based inference:

```typescript
import { runSaga } from 'awaitly/durable';

type CheckoutResult = { orderId: string; chargeId: string };
type CheckoutError =
  | { type: 'INVENTORY_UNAVAILABLE' }
  | { type: 'PAYMENT_FAILED' }
  | { type: 'SEND_FAILED' };

const result = await runSaga<CheckoutResult, CheckoutError>(async ({ step }) => {
  const reservation = await step(
    'reserve-inventory',
    () => reserveInventory(items),
    { compensate: (res) => releaseInventory(res.id) }
  );

  const charge = await step(
    'charge-card',
    () => chargeCard(amount),
    { compensate: (c) => refundCharge(c.id) }
  );

  await step('send-confirmation', () => sendConfirmation(email));

  return { orderId: reservation.id, chargeId: charge.id };
});
```

## Real-world example: Order fulfillment

```typescript
const fulfillOrder = createSagaWorkflow('saga', { reserveStock,
  createShipment,
  chargePayment,
  updateOrder,
  notifyCustomer,
});

const result = await fulfillOrder.run(async ({ step, deps }) => {
  // Reserve inventory
  const stock = await step(
    'reserve-stock',
    () => deps.reserveStock(order.items),
    { compensate: (s) => deps.releaseStock(s.reservationId) }
  );

  // Create shipment record
  const shipment = await step(
    'create-shipment',
    () => deps.createShipment(order.address, stock),
    { compensate: (s) => deps.cancelShipment(s.trackingId) }
  );

  // Charge customer
  const payment = await step(
    'charge-payment',
    () => deps.chargePayment(order.total, order.paymentMethod),
    { compensate: (p) => deps.refundPayment(p.transactionId) }
  );

  // Update order status (idempotent, no compensation)
  await step(
    'update-order',
    () => deps.updateOrder(order.id, { status: 'FULFILLED', shipment, payment })
  );

  // Notify customer (can't really undo this)
  await step(
    'notify-customer',
    () => deps.notifyCustomer(order.customerId, { shipment, payment })
  );

  return { shipment, payment };
});

if (!result.ok) {
  if (isSagaCompensationError(result.error)) {
    // Log for manual review
    await alertOps('Saga compensation had errors', result.error);
  }
}
```

## When compensation fails

Compensations can fail for many reasons: network issues, service unavailable, business rules, and so on.

### Understanding compensation errors

```typescript
import { createSagaWorkflow, isSagaCompensationError } from 'awaitly/durable';

const result = await orderSaga.run(async ({ step, deps }) => {
  const reservation = await step(
    'reserve',
    () => deps.reserveStock(items),
    { compensate: (r) => deps.releaseStock(r.id) }
  );

  const payment = await step(
    'charge',
    () => deps.chargeCard(amount),
    { compensate: (p) => deps.refundPayment(p.id) }
  );

  // This fails
  await step('ship-order', () => deps.shipOrder(reservation));

  return { reservation, payment };
});

if (!result.ok && isSagaCompensationError(result.error)) {
  const { originalError, compensationErrors } = result.error;

  console.log('Original failure:', originalError);
  // The step that triggered compensations

  console.log('Compensation errors:', compensationErrors);
  // Array of { stepName, error } for each failed compensation

  // Check which compensations succeeded vs failed
  const failedCompensations = compensationErrors.map(e => e.stepName);
  console.log('Failed to compensate:', failedCompensations);
  // ['charge'] - refund failed, but releaseStock succeeded
}
```

### Compensation continues on errors

Even when a compensation fails, the saga continues running remaining compensations:

```
Step 1: reserve-stock ✓
Step 2: charge-card ✓
Step 3: ship-order ✗  <- triggers compensation

Compensations:
1. refund charge-card ✗  <- fails, but continues
2. release reserve-stock ✓  <- still runs

Result: SagaCompensationError with compensationErrors: [{stepName: 'charge', error: ...}]
```

### Alerting on compensation failures

```typescript
import { runSaga } from 'awaitly/durable';

// `SagaEvent`s come from `runSaga` — `createSagaWorkflow`'s `onEvent` receives
// ordinary `WorkflowEvent`s and never sees the compensation events.
const result = await runSaga(async ({ step }) => {
  const charge = await step('charge-card', () => chargeCard(amount), {
    compensate: (c) => refund(c.id),
  });
  return await step('reserve-stock', () => reserveStock(items), {
    compensate: (r) => releaseStock(r.id),
  });
}, {
  onEvent: async (event) => {
    // Each compensation emits `saga_compensation_step` with a success flag;
    // the saga is identified by `sagaId`.
    if (event.type === 'saga_compensation_step' && !event.success) {
      // Alert immediately when compensation fails
      await alertOps({
        severity: 'high',
        message: `Compensation failed for step: ${event.stepName}`,
        error: event.error,
        sagaId: event.sagaId,
        requiresManualIntervention: true,
      });

      // Log for audit trail
      await db.compensationFailures.create({
        data: {
          sagaId: event.sagaId,
          stepName: event.stepName,
          error: JSON.stringify(event.error),
          timestamp: new Date(),
          resolved: false,
        },
      });
    }
  },
});
```

:::note
`createSagaWorkflow(...)`'s `onEvent` receives standard `WorkflowEvent`s
(`step_start`, `step_complete`, …). The `saga_*` compensation events above are
emitted only by `runSaga`.
:::

## Partial compensation recovery

When some compensations fail, you need a recovery strategy.

### Track compensation state

```typescript
interface CompensationState {
  workflowId: string;
  originalError: unknown;
  compensations: Array<{
    stepName: string;
    status: 'succeeded' | 'failed' | 'pending';
    error?: unknown;
    value?: unknown; // The value that needs compensating
  }>;
}

async function handleSagaResult<T>(
  workflowId: string,
  result: Result<T, unknown>
): Promise<void> {
  if (!result.ok && isSagaCompensationError(result.error)) {
    const state: CompensationState = {
      workflowId,
      originalError: result.error.originalError,
      compensations: result.error.compensationErrors.map(e => ({
        stepName: e.stepName,
        status: 'failed',
        error: e.error,
        value: e.value, // What needs to be compensated
      })),
    };

    // Persist for later recovery
    await db.compensationState.create({ data: state });

    // Alert for manual review
    await alertOps('Saga needs manual recovery', state);
  }
}
```

### Retry failed compensations

```typescript
async function retryFailedCompensations(workflowId: string): Promise<void> {
  const state = await db.compensationState.findUnique({
    where: { workflowId },
  });

  if (!state) return;

  for (const comp of state.compensations) {
    if (comp.status === 'failed') {
      try {
        // Map step name to compensation function
        const compensate = getCompensationFn(comp.stepName);
        await compensate(comp.value);

        // Mark as succeeded
        await db.compensationState.updateCompensation(
          workflowId,
          comp.stepName,
          { status: 'succeeded' }
        );

        console.log(`Compensation recovered: ${comp.stepName}`);
      } catch (error) {
        console.error(`Retry failed for ${comp.stepName}:`, error);
        // Will need another retry or manual intervention
      }
    }
  }
}

function getCompensationFn(stepName: string): (value: unknown) => Promise<void> {
  const compensationMap: Record<string, (v: unknown) => Promise<void>> = {
    'charge': (v) => refundPayment((v as Payment).id),
    'reserve': (v) => releaseStock((v as Reservation).id),
    'shipment': (v) => cancelShipment((v as Shipment).trackingId),
  };

  return compensationMap[stepName] ?? (() => Promise.resolve());
}
```

## Idempotent compensation design

Compensations may run multiple times. Design them to be safe.

### Use idempotency keys

```typescript
const orderSaga = createSagaWorkflow('saga', deps);

const result = await orderSaga.run(async ({ step, deps }) => {
  const payment = await step(
    'charge',
    () => deps.chargeCard(amount),
    {
      compensate: async (p) => {
        // Use idempotency key - safe to call multiple times
        await deps.refundPayment(p.id, {
          idempotencyKey: `refund:${p.id}`,
        });
      },
    }
  );

  const reservation = await step(
    'reserve',
    () => deps.reserveStock(items),
    {
      compensate: async (r) => {
        // Check if already released
        const status = await deps.getReservationStatus(r.id);
        if (status !== 'released') {
          await deps.releaseStock(r.id);
        }
      },
    }
  );

  return { payment, reservation };
});
```

### Record compensation state

```typescript
async function createIdempotentCompensation<T>(
  compensationId: string,
  compensate: (value: T) => Promise<void>
): (value: T) => Promise<void> {
  return async (value: T) => {
    // Check if already compensated
    const existing = await db.compensations.findUnique({
      where: { id: compensationId },
    });

    if (existing?.completedAt) {
      console.log(`Compensation ${compensationId} already executed, skipping`);
      return;
    }

    // Record attempt
    await db.compensations.upsert({
      where: { id: compensationId },
      create: { id: compensationId, startedAt: new Date() },
      update: { startedAt: new Date() },
    });

    // Execute compensation
    await compensate(value);

    // Mark complete
    await db.compensations.update({
      where: { id: compensationId },
      data: { completedAt: new Date() },
    });
  };
}

// Usage
const payment = await step(
  'charge',
  () => deps.chargeCard(amount),
  {
    compensate: createIdempotentCompensation(
      `refund:${orderId}:charge`,
      (p) => deps.refundPayment(p.id)
    ),
  }
);
```

## Manual intervention workflows

When automatic recovery fails, route to humans.

### Create intervention queue

```typescript
interface ManualIntervention {
  id: string;
  workflowId: string;
  type: 'compensation_failed' | 'business_rule' | 'external_dependency';
  description: string;
  context: {
    stepName: string;
    value: unknown;
    error: unknown;
    compensationFn?: string;
  };
  status: 'pending' | 'in_progress' | 'resolved' | 'escalated';
  assignedTo?: string;
  createdAt: Date;
  resolvedAt?: Date;
  resolution?: string;
}

async function createIntervention(
  error: SagaCompensationError,
  workflowId: string
): Promise<void> {
  for (const compError of error.compensationErrors) {
    const intervention: ManualIntervention = {
      id: `int:${workflowId}:${compError.stepName}`,
      workflowId,
      type: 'compensation_failed',
      description: `Failed to compensate ${compError.stepName}: ${compError.error}`,
      context: {
        stepName: compError.stepName,
        value: compError.value,
        error: compError.error,
      },
      status: 'pending',
      createdAt: new Date(),
    };

    await db.interventions.create({ data: intervention });
    await notifyOpsTeam(intervention);
  }
}
```

### Resolution dashboard

```typescript
// API endpoint for ops team
app.post('/api/interventions/:id/resolve', async (req, res) => {
  const { id } = req.params;
  const { action, notes, operator } = req.body;

  const intervention = await db.interventions.findUnique({ where: { id } });

  if (!intervention) {
    return res.status(404).json({ error: 'Not found' });
  }

  switch (action) {
    case 'retry_compensation':
      // Retry the compensation
      try {
        const compensate = getCompensationFn(intervention.context.stepName);
        await compensate(intervention.context.value);

        await db.interventions.update({
          where: { id },
          data: {
            status: 'resolved',
            resolution: `Compensation retried successfully by ${operator}`,
            resolvedAt: new Date(),
          },
        });
      } catch (error) {
        return res.status(500).json({ error: 'Retry failed', details: error });
      }
      break;

    case 'manual_resolution':
      // Operator manually fixed the issue outside the system
      await db.interventions.update({
        where: { id },
        data: {
          status: 'resolved',
          resolution: `Manually resolved: ${notes}`,
          resolvedAt: new Date(),
        },
      });
      break;

    case 'escalate':
      await db.interventions.update({
        where: { id },
        data: { status: 'escalated', assignedTo: req.body.escalateTo },
      });
      await notifyEscalation(intervention, req.body.escalateTo);
      break;
  }

  res.json({ success: true });
});
```

### Auto-escalation

```typescript
// Run periodically to escalate stale interventions
async function autoEscalate(): Promise<void> {
  const staleThreshold = 2 * 60 * 60 * 1000; // 2 hours

  const stale = await db.interventions.findMany({
    where: {
      status: 'pending',
      createdAt: { lt: new Date(Date.now() - staleThreshold) },
    },
  });

  for (const intervention of stale) {
    await db.interventions.update({
      where: { id: intervention.id },
      data: { status: 'escalated', assignedTo: 'engineering-leads' },
    });

    await sendPagerDutyAlert({
      summary: `Saga compensation stuck for ${intervention.workflowId}`,
      severity: 'high',
      details: intervention,
    });
  }
}
```

## Best practices

1. **Compensations should be idempotent** - They may run multiple times on retries
2. **Not everything needs compensation** - Read operations and idempotent writes don't
3. **Plan for compensation failures** - Have alerting and manual recovery procedures
4. **Keep compensations simple** - Complex compensation logic is a code smell
5. **Test the failure paths** - Saga value comes from handling failures correctly
   - Fail each step in turn, and look at every record the saga touched: see [Designing steps you can undo](#designing-steps-you-can-undo)
6. **Use timeouts on compensations** - Don't let them hang forever
7. **Log everything** - Audit trail is critical for debugging and compliance
8. **Have runbooks** - Document manual recovery procedures for common scenarios
