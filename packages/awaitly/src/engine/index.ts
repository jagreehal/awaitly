import { randomUUID } from "node:crypto";
import { context, propagation } from "@opentelemetry/api";
import { resolveTelemetry, withEngineJobSpan } from "../core/opentelemetry";
import { LONGEST_TIMER } from "../clock";
import type { WorkflowSnapshot } from "../persistence";
import { durable } from "../durable";
import { copyOfInput } from "../durable/json-values";
import { reservedIn } from "../durable/store";
import { createJobQueue, ENQUEUE_ID, EVERY_ENTRY, HAD_TO_WAIT, WAITED_IN, withEngineState } from "./job-queue";
import type { Claim } from "./job-queue";
import type {
  Engine,
  EngineOptions,
  EngineEvent,
  EnqueueOptions,
  ScheduleOptions,
} from "./types";

export type { Engine, EngineOptions, EngineEvent, EnqueueOptions, ScheduleOptions, WorkflowRegistration } from "./types";


/** How often a tick looks through the whole store, not only its newest entries. */
const SWEEP_INTERVAL_MS = 60_000;

function assertInterval(name: string, ms: number): void {
  if (!(ms >= 0 && ms <= LONGEST_TIMER)) {
    throw new RangeError(`${name} must be from 0 to ${LONGEST_TIMER} ms (about 24 days), which is as long as a timer can wait`);
  }
}

/** The id for a new job. Throws when the store could hold another kind of row under it. */
function jobId(workflowName: string, chosen?: string): string {
  const generated = `${workflowName}:${randomUUID()}`;
  // A workflow can have a name like that, but its jobs need other ids.
  const id = chosen ?? (reservedIn(generated) === undefined ? generated : `job:${generated}`);
  const reserved = reservedIn(id);

  if (reserved !== undefined) {
    throw new Error(`Workflow id '${id}' starts with '${reserved}', which awaitly keeps for its own rows.`);
  }

  return id;
}

export function createEngine(options: EngineOptions): Engine {
  const {
    store,
    workflows,
    concurrency = 5,
    onEvent,
    onError,
  } = options;

  const telemetry = resolveTelemetry(options.telemetry);

  const schedules = new Map<string, ReturnType<typeof setInterval>>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let running = false;
  let tickInFlight = false;
  let lastSweep = -Infinity;

  function emit(event: EngineEvent): void {
    try {
      onEvent?.(event);
    } catch {
      // Don't let event handlers break the engine
    }
  }

  const reportError: NonNullable<EngineOptions["onError"]> = (error) => {
    try { onError?.(error); } catch { /* ignore */ }
  };

  const queue = createJobQueue({ store, workflows }, reportError);

  async function enqueue(name: string, { id: chosenId, idempotencyKey, input = null, metadata }: EnqueueOptions = {}): Promise<string> {
    const wf = Object.hasOwn(workflows, name) ? workflows[name] : undefined;

    if (!wf) {
      throw new Error(`Unknown workflow: '${name}'. Registered: ${Object.keys(workflows).join(", ")}`);
    }

    const id = jobId(name, chosenId);
    const traceContext: Record<string, string> = {};
    propagation.inject(context.active(), traceContext);

    // Save a "queued" snapshot that tick() will pick up
    const snapshot: WorkflowSnapshot = {
      formatVersion: 1,
      workflowName: name,
      steps: {},
      execution: {
        status: "running",  // "running" so durable.run can resume it
        lastUpdated: new Date().toISOString(),
      },
      metadata: {
        // First, so that it cannot replace what the queue goes by.
        ...metadata,
        engineState: "queued",
        workflowName: name,
        // As it is now: a store in memory keeps what it is given, and the caller can change its own.
        input: copyOfInput(input) as string | number | boolean | null,
        idempotencyKey,
        enqueuedAt: new Date().toISOString(),
        [ENQUEUE_ID]: randomUUID(),
        [WAITED_IN]: undefined,
        [HAD_TO_WAIT]: undefined,
        ...(Object.keys(traceContext).length > 0
          ? { awaitlyTraceContext: traceContext }
          : {}),
      },
    };

    // No other job can have a generated id.
    await (chosenId === undefined ? store.save(id, snapshot) : queue.add(id, snapshot));

    emit({ type: "workflow_enqueued", workflowName: name, id, ts: Date.now() });

    return id;
  }

  /**
   * Restore the context captured when the workflow was enqueued, so baggage and
   * anything else riding on context reaches the workflow run.
   */
  function enqueueContext(snapshot: WorkflowSnapshot) {
    const carrier = snapshot.metadata?.awaitlyTraceContext;

    if (typeof carrier !== "object" || carrier === null) {
      return context.active();
    }

    return propagation.extract(context.active(), carrier as Record<string, string>);
  }

  /** Run one claimed job to its end. Returns false when its lease was lost before it started. */
  async function runJob(job: Claim): Promise<boolean> {
    const { id, workflowName } = job;
    const wf = workflows[workflowName];

    if (!(await job.write(id, withEngineState(job.snapshot, "running")))) {
      return false;
    }

    emit({ type: "workflow_started", workflowName, id, ts: Date.now() });

    const result = await durable.run(wf.deps, wf.fn, {
      id,
      store: job.store,
      idempotencyKey: job.key,
      input: job.snapshot.metadata?.input,
      ...wf.durableDefaults,
      // Part of a lease that cannot be renewed has gone by now.
      ...(job.endsAt !== undefined && { lockTtlMs: Math.max(job.endsAt - Date.now(), 1) }),
    });

    if (result.ok) {
      if (await queue.finish(job)) {
        emit({ type: "workflow_completed", workflowName, id, ts: Date.now() });
      }
    } else if (await queue.stop(job, result)) {
      emit({ type: "workflow_failed", workflowName, id, error: result.error, ts: Date.now() });
    }

    return true;
  }

  /** Run a claimed job and give up its lease. Returns whether it ran without an engine error. */
  async function process(job: Claim): Promise<boolean> {
    try {
      return await context.with(enqueueContext(job.snapshot), () =>
        withEngineJobSpan(
          { enabled: telemetry, workflowName: job.workflowName, workflowId: job.id },
          () => runJob(job)
        )
      );
    } catch (error) {
      reportError(error);

      return false;
    } finally {
      await job.release().catch(reportError);
    }
  }

  async function tick(): Promise<number> {
    if (tickInFlight) {
      return 0;
    }

    tickInFlight = true;

    const jobs: Array<Promise<boolean>> = [];

    try {
      // Stores list the newest first, so jobs older than the rows in front of them need a full look.
      // Either way, as the clock can be set back.
      const sweep = Math.abs(Date.now() - lastSweep) >= SWEEP_INTERVAL_MS;
      // Each job of the last tick can have left two rows: itself, if it failed, and the record that it ended.
      const entries = await store.list({ limit: sweep ? EVERY_ENTRY : concurrency * 4 });

      if (concurrency > 0) {
        for await (const job of queue.claimFrom(entries)) {
          // Start at once: a lease runs down while it waits.
          jobs.push(process(job));

          if (jobs.length >= concurrency) {
            break;
          }
        }
      }

      // A full tick may have left older jobs, so the next one looks through everything.
      if (jobs.length >= concurrency) {
        lastSweep = -Infinity;
      } else if (sweep) {
        lastSweep = Date.now();
      }

      if (sweep) {
        await queue.forgetEnded(entries);
      }
    } finally {
      await Promise.all(jobs);
      tickInFlight = false;
    }

    const processed = (await Promise.all(jobs)).filter(Boolean).length;
    emit({ type: "engine_tick", ts: Date.now(), processed });

    return processed;
  }

  function schedule(name: string, opts: ScheduleOptions & EnqueueOptions): string {
    assertInterval("intervalMs", opts.intervalMs);
    const scheduleId = opts.id ? `schedule:${opts.id}` : `schedule:${randomUUID()}`;

    if (opts.immediate) {
      void enqueue(name, opts).catch(reportError);
    }

    // A schedule with the same id is replaced.
    clearInterval(schedules.get(scheduleId));

    const interval = setInterval(() => {
      void enqueue(name, opts).catch(reportError);
    }, opts.intervalMs);

    schedules.set(scheduleId, interval);
    emit({ type: "schedule_created", workflowName: name, scheduleId, intervalMs: opts.intervalMs, ts: Date.now() });

    return scheduleId;
  }

  function unschedule(scheduleId: string): boolean {
    const interval = schedules.get(scheduleId);

    if (!interval) {
      return false;
    }

    clearInterval(interval);
    schedules.delete(scheduleId);
    emit({ type: "schedule_removed", scheduleId, ts: Date.now() });

    return true;
  }

  function start(pollIntervalMs = 1000): void {
    assertInterval("pollIntervalMs", pollIntervalMs);

    if (running) {
      return;
    }

    running = true;

    const poll = () => {
      if (running) {
        void tick().catch(reportError);
      }
    };

    pollTimer = setInterval(poll, pollIntervalMs);

    // After the timer is set, as the handler can call `stop`.
    emit({ type: "engine_start", ts: Date.now() });

    poll();
  }

  async function stop(): Promise<void> {
    const wasRunning = running;
    running = false;

    // Clear poll timer
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }

    // Clear all schedules
    for (const [id, interval] of schedules) {
      clearInterval(interval);
      schedules.delete(id);
    }

    // Wait for in-flight tick to complete
    while (tickInFlight) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    if (wasRunning) {
      emit({ type: "engine_stop", ts: Date.now() });
    }
  }

  return {
    enqueue,
    schedule,
    unschedule,
    start,
    stop,
    tick,
    status: () => ({ running, pendingSchedules: schedules.size }),
  };
}
