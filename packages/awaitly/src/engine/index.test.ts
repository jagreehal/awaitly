import {
  context,
  createContextKey,
  propagation,
  trace,
  type TextMapPropagator,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEngine } from ".";
import { ok } from "../core";
import type { SnapshotStore } from "../persistence";
import { createLockedStore, createTestStore, failDeps, failFn, gate, testDeps, testFn } from "./test-helpers";
import type { EngineEvent, WorkflowRegistration } from "./types";

let engine: ReturnType<typeof createEngine> | undefined;

afterEach(async () => {
  if (engine) {
    await engine.stop();
    engine = undefined;
  }
  propagation.disable();
  context.disable();
});

describe("createEngine", () => {
  it("runs an enqueued workflow registered as a non-enumerable own property", async () => {
    const workflows: Record<string, WorkflowRegistration> = {};
    Object.defineProperty(workflows, "greet", { value: { deps: testDeps, fn: testFn } });
    const worker = createEngine({ store: createTestStore(), workflows });

    await worker.enqueue("greet");

    expect(await worker.tick()).toBe(1);
  });

  it("generates a usable job ID for a workflow name with the reserved prefix", async () => {
    const worker = createEngine({
      store: createTestStore(),
      workflows: { __awaitly_greet: { deps: testDeps, fn: testFn } },
    });

    await worker.enqueue("__awaitly_greet");
    expect(await worker.tick()).toBe(1);
  });

  it("enqueue + tick: enqueues a workflow and processes it", async () => {
    const store = createTestStore();
    const events: EngineEvent[] = [];

    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
      onEvent: (e) => events.push(e),
    });

    const id = await engine.enqueue("greet");
    expect(id).toContain("greet:");

    const processed = await engine.tick();
    expect(processed).toBe(1);

    // Should have emitted enqueued, started, completed, tick events
    const types = events.map(e => e.type);
    expect(types).toContain("workflow_enqueued");
    expect(types).toContain("workflow_started");
    expect(types).toContain("workflow_completed");
    expect(types).toContain("engine_tick");
  });

  it("continues enqueue context when a queued workflow runs", async () => {
    const store = createTestStore();
    const contextManager = new AsyncLocalStorageContextManager();
    context.setGlobalContextManager(contextManager.enable());
    const parentKey = createContextKey("engine-parent");
    const propagator: TextMapPropagator = {
      inject(ctx, carrier, setter) {
        const parent = ctx.getValue(parentKey);
        if (typeof parent === "string") setter.set(carrier, "x-awaitly-parent", parent);
      },
      extract(ctx, carrier, getter) {
        const parent = getter.get(carrier, "x-awaitly-parent");
        return typeof parent === "string" ? ctx.setValue(parentKey, parent) : ctx;
      },
      fields: () => ["x-awaitly-parent"],
    };
    propagation.setGlobalPropagator(propagator);
    let observedParent: unknown;

    engine = createEngine({
      store,
      workflows: {
        traced: {
          deps: {
            observe: async () => {
              observedParent = context.active().getValue(parentKey);
              return ok(undefined);
            },
          },
          fn: async ({ step, deps }) => step("observe", () => deps.observe()),
        },
      },
    });

    await context.with(
      context.active().setValue(parentKey, "request-span"),
      () => engine?.enqueue("traced", { id: "traced-1" })
    );
    await engine.tick();

    expect(observedParent).toBe("request-span");
  });

  it("links a queued workflow to the enqueuing span instead of parenting it", async () => {
    const store = createTestStore();
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const contextManager = new AsyncLocalStorageContextManager();
    context.setGlobalContextManager(contextManager.enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    trace.setGlobalTracerProvider(provider);

    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
    });

    const requestTracer = trace.getTracer("request");
    const requestSpan = requestTracer.startSpan("POST /orders");
    await context.with(trace.setSpan(context.active(), requestSpan), () =>
      engine!.enqueue("greet", { id: "greet-linked" })
    );
    requestSpan.end();

    await engine.tick();
    await provider.forceFlush();

    const spans = exporter.getFinishedSpans();
    const jobSpan = spans.find((s) => s.name === "engine process greet");
    const request = spans.find((s) => s.name === "POST /orders");

    // A queued job can sit for hours and outlive the request that enqueued it,
    // so it starts its own trace and records causality as a link.
    expect(jobSpan).toBeDefined();
    expect(jobSpan?.parentSpanContext).toBeUndefined();
    expect(jobSpan?.spanContext().traceId).not.toBe(
      request?.spanContext().traceId
    );
    expect(jobSpan?.links).toHaveLength(1);
    expect(jobSpan?.links[0]?.context.spanId).toBe(
      request?.spanContext().spanId
    );

    await provider.shutdown();
    trace.disable();
  });

  it("throws on unknown workflow name", async () => {
    const store = createTestStore();
    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
    });

    await expect(engine.enqueue("nonexistent")).rejects.toThrow("Unknown workflow: 'nonexistent'");
  });

  it.each(["__awaitly_engine_ended__:job", "__awaitly_idem_running__:key", "idem:key"])("refuses the id %s, which awaitly keeps for its own rows", async (id) => {
    engine = createEngine({ store: createTestStore(), workflows: { greet: { deps: testDeps, fn: testFn } } });

    await expect(engine.enqueue("greet", { id })).rejects.toThrow("which awaitly keeps for its own rows");
  });

  it.each(["idem", "idem-running"])("keeps a job of the workflow %s apart from idempotency keys", async (name) => {
    const store = createLockedStore();
    const greet = vi.fn(async () => ok("hello"));
    engine = createEngine({ store, workflows: { [name]: { deps: { greet }, fn: testFn } }, concurrency: 1 });
    const jobs = [await engine.enqueue(name), await engine.enqueue(name, { id: "idem-running:order-1" })];
    await engine.enqueue(name, { id: "other", idempotencyKey: "order-1" });

    for (let i = 0; i < 3; i++) {
      await engine.tick();
    }

    expect(greet).toHaveBeenCalledTimes(3);
    expect(await Promise.all(jobs.map((id) => store.load(id)))).toEqual([null, null]);
  });

  it("runs a workflow whose generated id starts with engine-ended:", async () => {
    const store = createLockedStore();
    const greet = vi.fn(async () => ok("hello"));
    engine = createEngine({
      store,
      workflows: { "engine-ended": { deps: { greet }, fn: testFn } },
    });

    await engine.enqueue("engine-ended");

    expect(await engine.tick()).toBe(1);
    expect(greet).toHaveBeenCalledOnce();
  });

  it("respects concurrency limit", async () => {
    const store = createTestStore();
    let maxConcurrent = 0;
    let currentConcurrent = 0;

    const slowDeps = {
      slow: async () => {
        currentConcurrent++;
        maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
        await new Promise(r => setTimeout(r, 0));
        currentConcurrent--;
        return ok("done");
      },
    };
    const slowFn: WorkflowRegistration['fn'] = async ({ step, deps }) => {
      return await step("slow", () => deps.slow());
    };

    engine = createEngine({
      store,
      workflows: { slow: { deps: slowDeps, fn: slowFn } },
      concurrency: 2,
    });

    // Enqueue 10 workflows
    for (let i = 0; i < 10; i++) {
      await engine.enqueue("slow", { id: `slow:${i}` });
    }

    await engine.tick();

    // Should have processed at most 2 (concurrency limit)
    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });

  it("schedule + unschedule", () => {
    const store = createTestStore();
    const events: EngineEvent[] = [];

    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
      onEvent: (e) => events.push(e),
    });

    const scheduleId = engine.schedule("greet", { intervalMs: 60000 });
    expect(scheduleId).toContain("schedule:");
    expect(engine.status().pendingSchedules).toBe(1);

    const removed = engine.unschedule(scheduleId);
    expect(removed).toBe(true);
    expect(engine.status().pendingSchedules).toBe(0);

    // Unschedule non-existent returns false
    expect(engine.unschedule("nonexistent")).toBe(false);

    const types = events.map(e => e.type);
    expect(types).toContain("schedule_created");
    expect(types).toContain("schedule_removed");
  });

  it("unschedules every timer registered under the returned schedule ID", async () => {
    vi.useFakeTimers();

    try {
      const onEvent = vi.fn();

      const worker = createEngine({
        store: createTestStore(),
        workflows: { greet: { deps: testDeps, fn: testFn } },
        onEvent,
      });

      worker.schedule("greet", { id: "recurring", intervalMs: 100 });
      const schedule = worker.schedule("greet", { id: "recurring", intervalMs: 100 });
      expect(worker.unschedule(schedule)).toBe(true);
      await vi.advanceTimersByTimeAsync(100);

      expect(onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "workflow_enqueued" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a name that only every object has", async () => {
    await expect(createEngine({ store: createTestStore(), workflows: {} }).enqueue("toString")).rejects.toThrow("Unknown workflow");
  });

  it("does not let custom metadata change what the queue goes by", async () => {
    const onEvent = vi.fn();
    const workflows = { greet: { deps: testDeps, fn: testFn }, other: { deps: failDeps, fn: failFn } };
    const worker = createEngine({ store: createTestStore(), workflows, onEvent });

    await worker.enqueue("greet", { metadata: { engineState: "failed", workflowName: "other" } });

    expect(await worker.tick()).toBe(1);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow_completed", workflowName: "greet" }));
  });

  it("stops schedules, and waits for a tick, when it was never started", async () => {
    const work = gate();
    const seen: Array<string> = [];
    const workflows = { slow: { deps: {}, fn: () => work.opened } };
    const worker = createEngine({ store: createTestStore(), workflows, onEvent: ({ type }) => { seen.push(type); } });
    worker.schedule("slow", { intervalMs: 60_000 });
    await worker.enqueue("slow");
    const ticking = worker.tick();
    const stopping = worker.stop().then(() => { seen.push("stopped"); });
    work.open();
    await Promise.all([ticking, stopping]);

    expect(worker.status().pendingSchedules).toBe(0);
    expect(seen.slice(-2)).toEqual(["engine_tick", "stopped"]);
  });

  it("start/stop lifecycle emits events", async () => {
    const store = createTestStore();
    const events: EngineEvent[] = [];

    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
      onEvent: (e) => events.push(e),
    });

    expect(engine.status().running).toBe(false);

    engine.start(5000); // Long interval so it doesn't tick again
    expect(engine.status().running).toBe(true);

    await vi.waitFor(() => { expect(events.map(({ type }) => type)).toContain("engine_tick"); });

    await engine.stop();
    expect(engine.status().running).toBe(false);

    const types = events.map(e => e.type);
    expect(types).toContain("engine_start");
    expect(types).toContain("engine_stop");
  });

  it("emits correct event sequence", async () => {
    const store = createTestStore();
    const events: EngineEvent[] = [];

    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
      onEvent: (e) => events.push(e),
    });

    await engine.enqueue("greet", { id: "test-id" });
    await engine.tick();

    const types = events.map(e => e.type);
    expect(types).toEqual([
      "workflow_enqueued",
      "workflow_started",
      "workflow_completed",
      "engine_tick",
    ]);

    // Verify event data
    const enqueued = events.find(e => e.type === "workflow_enqueued");
    expect(enqueued).toBeDefined();
    if (enqueued && "workflowName" in enqueued) {
      expect(enqueued.workflowName).toBe("greet");
      expect(enqueued.id).toBe("test-id");
    }
  });

  it("emits workflow_failed for errored workflows", async () => {
    const store = createTestStore();
    const events: EngineEvent[] = [];

    engine = createEngine({
      store,
      workflows: { fail: { deps: failDeps, fn: failFn } },
      onEvent: (e) => events.push(e),
    });

    await engine.enqueue("fail", { id: "fail-id" });
    await engine.tick();

    const types = events.map(e => e.type);
    expect(types).toContain("workflow_started");
    expect(types).toContain("workflow_failed");

    const failed = events.find(e => e.type === "workflow_failed");
    expect(failed).toBeDefined();
    if (failed && "workflowName" in failed) {
      expect(failed.workflowName).toBe("fail");
      expect(failed.id).toBe("fail-id");
    }
    if (failed && "error" in failed) {
      expect(failed.error).toBeDefined();
    }
  });

  it("status() returns running state and schedule count", async () => {
    const store = createTestStore();

    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
    });

    expect(engine.status()).toEqual({ running: false, pendingSchedules: 0 });

    const sid = engine.schedule("greet", { intervalMs: 60000 });
    expect(engine.status()).toEqual({ running: false, pendingSchedules: 1 });

    engine.start(5000);
    expect(engine.status().running).toBe(true);
    expect(engine.status().pendingSchedules).toBe(1);

    engine.unschedule(sid);
    await engine.stop();
    expect(engine.status()).toEqual({ running: false, pendingSchedules: 0 });
  });

  it("refuses an interval that a timer cannot wait", () => {
    const thirtyDays = 30 * 24 * 60 * 60_000;
    const engine = createEngine({ store: createTestStore(), workflows: {} });

    expect(() => engine.schedule("greet", { intervalMs: thirtyDays })).toThrow(RangeError);
    expect(() => { engine.start(thirtyDays); }).toThrow(RangeError);
    expect(() => engine.schedule("greet", { intervalMs: -1000 })).toThrow(RangeError);
  });

  it("enqueue with custom id uses that id", async () => {
    const store = createTestStore();

    engine = createEngine({
      store,
      workflows: { greet: { deps: testDeps, fn: testFn } },
    });

    const id = await engine.enqueue("greet", { id: "my-custom-id" });
    expect(id).toBe("my-custom-id");
  });

  it("onError is called for rejected promises in tick", async () => {
    const store = createTestStore();
    const errors: unknown[] = [];

    // Create a store that fails on the second save (processing mark)
    let saveCount = 0;
    const brokenStore: SnapshotStore = {
      ...store,
      async save(id, snapshot) {
        saveCount++;
        if (saveCount === 2) throw new Error("store broken");
        return store.save(id, snapshot);
      },
    };

    engine = createEngine({
      store: brokenStore,
      workflows: { greet: { deps: testDeps, fn: testFn } },
      onError: (e) => errors.push(e),
    });

    await engine.enqueue("greet");
    await engine.tick();

    expect(errors.length).toBeGreaterThan(0);
  });
});
