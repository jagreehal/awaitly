import { expect, it } from "vitest";
import { createEngine } from ".";
import { createTestStore, testDeps, testFn } from "./test-helpers";
import type { EngineEvent } from "./types";

it("compares a retry with the input as it was when the original job was enqueued", async () => {
  const input = { quantity: 1 };
  const events: Array<EngineEvent> = [];

  const worker = createEngine({
    store: createTestStore(),
    workflows: { greet: { deps: testDeps, fn: testFn } },
    onEvent: (event) => { events.push(event); },
  });

  await worker.enqueue("greet", { idempotencyKey: "order", input });
  input.quantity = 2;
  await worker.tick();

  const retry = await worker.enqueue("greet", { idempotencyKey: "order", input: { quantity: 1 } });
  await worker.tick();

  expect(events).toContainEqual(expect.objectContaining({ id: retry, type: "workflow_completed" }));
});

it("captures an input containing a bigint when enqueue resolves", async () => {
  const input = { quantity: 1n };
  const events: Array<EngineEvent> = [];

  const worker = createEngine({
    store: createTestStore(),
    workflows: { greet: { deps: testDeps, fn: testFn } },
    onEvent: (event) => { events.push(event); },
  });

  await worker.enqueue("greet", { idempotencyKey: "big-order", input });
  input.quantity = 2n;
  await worker.tick();

  const retry = await worker.enqueue("greet", { idempotencyKey: "big-order", input: { quantity: 1n } });
  await worker.tick();

  expect(events).toContainEqual(expect.objectContaining({ id: retry, type: "workflow_completed" }));
});
