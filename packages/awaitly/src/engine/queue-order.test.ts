import { expect, it, vi } from "vitest";
import { createEngine } from ".";
import type { DurableStore } from "../durable";
import { createTestStore, left, testDeps, testFn } from "./test-helpers";

it("still sweeps for jobs after the wall clock is set back", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 3_600_000 });

  try {
    const store = createTestStore();
    const workflows = { greet: { deps: testDeps, fn: testFn } };
    const worker = createEngine({ store, workflows, concurrency: 1 });

    expect(await worker.tick()).toBe(0);
    vi.setSystemTime(0);
    await worker.enqueue("greet", { id: "hidden" });

    for (const id of ["one", "two", "three", "four"]) {
      await store.save(id, left("greet", "failed"));
    }

    vi.setSystemTime(60_001);
    expect(await worker.tick()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it("runs the older job first when two enqueues share a store timestamp", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });

  try {
    const started: Array<string> = [];

    const worker = createEngine({
      store: createTestStore(),
      workflows: { greet: { deps: testDeps, fn: testFn } },
      concurrency: 1,
      onEvent(event) {
        if (event.type === "workflow_started") {
          started.push(event.id);
        }
      },
    });

    await worker.enqueue("greet", { id: "older" });
    await worker.enqueue("greet", { id: "newer" });

    expect(await worker.tick()).toBe(1);
    expect(started).toEqual(["older"]);
  } finally {
    vi.useRealTimers();
  }
});

it("leaves the state of a createWorkflow run alone", async () => {
  const jobs = createTestStore();
  const state = { steps: new Map() };

  const store: DurableStore = {
    ...jobs,
    load: (id) => (id === "resumable" ? Promise.resolve(state) : jobs.load(id)),
    list: async (options) => [{ id: "resumable", updatedAt: new Date().toISOString() }, ...(await jobs.list(options))],
  };

  const worker = createEngine({ store, workflows: { greet: { deps: testDeps, fn: testFn } } });
  await worker.enqueue("greet", { id: "job" });

  expect(await worker.tick()).toBe(1);
  expect(await jobs.load("job")).toBeNull();
});
