import type { AnyResultFn, WorkflowContext } from "../workflow/types";
import type { RunStep } from "../core";
import type { DurableOptions, DurableStore } from "../durable";

/** A registered workflow definition */
export interface WorkflowRegistration<
  Deps extends Readonly<Record<string, AnyResultFn>> = Readonly<Record<string, AnyResultFn>>
> {
  /** Workflow dependencies (Result-returning functions) */
  deps: Deps;
  /** Workflow function */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: (context: { step: RunStep<any>; deps: Deps; ctx: WorkflowContext }) => any;
  /** Default durable options (version, lockTtlMs, etc.) */
  durableDefaults?: Partial<Pick<DurableOptions, 'version' | 'lockTtlMs' | 'heartbeatIntervalMs'>>;
}

export interface EnqueueOptions {
  /**
   * Custom workflow execution ID (default: auto-generated UUID). A new job replaces one with the
   * same ID that has not started. If that one has started, or is being enqueued at the same moment,
   * the new job runs after it has ended.
   */
  id?: string;
  /** Idempotency key for deduplication */
  idempotencyKey?: string;
  /** Workflow input for idempotency conflict detection. It is saved with the job, so a database store needs JSON values. */
  input?: unknown;
  /** Custom metadata. The queue's own fields, such as `workflowName` and `engineState`, win over it. */
  metadata?: Record<string, unknown>;
}

export interface ScheduleOptions {
  /** Repeat interval in milliseconds, at most 2,147,483,647 (about 24 days) */
  intervalMs: number;
  /** Run immediately on schedule creation */
  immediate?: boolean;
}

export interface EngineOptions {
  /**
   * Snapshot store for workflow persistence.
   *
   * To run several engines on one store, use one with leases (`WorkflowLock`,
   * such as `postgres({ url, lock: {} })`). An engine then takes a job's lease
   * before running it, and picks up jobs whose worker crashed once their lease
   * expires. Without leases, run one engine: a job it leaves behind in a crash
   * stays marked `running` until another job with its id takes its place.
   */
  store: DurableStore;
  /** Registered workflows keyed by name */
  workflows: Record<string, WorkflowRegistration>;
  /** Max parallel workflow runs per tick (default: 5) */
  concurrency?: number;
  /**
   * Event handler. A job's end is saved before it is reported, so that only one engine reports it.
   * If the process crashes between the two, the event is lost: do what must happen in a step.
   */
  onEvent?: (event: EngineEvent) => void;
  /** Error handler for background operations. Also hears of a job that lost its lease and will run again. */
  onError?: (error: unknown) => void;
  /** Disable automatic OpenTelemetry spans for this engine. */
  telemetry?: boolean | undefined;
}

export type EngineEvent =
  | { type: "engine_start"; ts: number }
  | { type: "engine_stop"; ts: number }
  | { type: "engine_tick"; ts: number; processed: number }
  | { type: "workflow_enqueued"; workflowName: string; id: string; ts: number }
  | { type: "workflow_started"; workflowName: string; id: string; ts: number }
  | { type: "workflow_completed"; workflowName: string; id: string; ts: number }
  | { type: "workflow_failed"; workflowName: string; id: string; error: unknown; ts: number }
  | { type: "schedule_created"; workflowName: string; scheduleId: string; intervalMs: number; ts: number }
  | { type: "schedule_removed"; scheduleId: string; ts: number };

export interface Engine {
  /** Enqueue a workflow for execution. Returns the workflow execution ID. */
  enqueue(name: string, options?: EnqueueOptions): Promise<string>;
  /** Schedule recurring workflow execution. Returns the schedule ID. */
  schedule(name: string, options: ScheduleOptions & EnqueueOptions): string;
  /** Remove a schedule */
  unschedule(scheduleId: string): boolean;
  /** Start the polling loop */
  start(pollIntervalMs?: number): void;
  /** Stop polling, remove all schedules, and wait for a tick that is still going. */
  stop(): Promise<void>;
  /** Execute a single tick manually (process pending workflows). Returns number processed. */
  tick(): Promise<number>;
  /** Get engine status */
  status(): { running: boolean; pendingSchedules: number };
}
