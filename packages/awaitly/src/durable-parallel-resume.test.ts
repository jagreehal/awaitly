import { expect, it } from "vitest";
import { ok } from "./core";
import { createMemorySnapshotStore, durable } from "./durable";
import { serializeError } from "./persistence";
import type { StepResult, WorkflowSnapshot } from "./persistence";

const thrown: StepResult = {
  ok: false,
  error: "interrupted",
  cause: serializeError(new Error("interrupted")),
  meta: { origin: "throw" },
};

const saved: StepResult = { ok: true, value: "saved" };

const checkpoint = (steps: Record<string, StepResult>): WorkflowSnapshot => ({
  formatVersion: 1,
  steps,
  execution: { status: "running", lastUpdated: new Date().toISOString() },
  metadata: { stepOrder: Object.keys(steps) },
});

it("retries a thrown parallel step and keeps its saved sibling", async () => {
  const store = createMemorySnapshotStore();
  await store.save("parallel", checkpoint({ first: thrown, second: saved }));

  const result = await durable.run({}, ({ step }) => Promise.all([
    step("first", () => ok("retried")),
    step("second", () => ok("ran again")),
  ]), { id: "parallel", store });

  expect(result).toEqual(ok(["retried", "saved"]));
});

it("goes on with another step in place of the last one, which threw", async () => {
  const store = createMemorySnapshotStore();
  await store.save("replaced", checkpoint({ first: saved, second: thrown }));

  const result = await durable.run({}, async ({ step }) => [
    await step("first", () => ok("ran again")),
    await step("other", () => ok("other")),
  ], { id: "replaced", store });

  expect(result).toEqual(ok(["saved", "other"]));
});
