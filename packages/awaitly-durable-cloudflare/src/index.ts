/**
 * awaitly-durable-cloudflare
 *
 * Typed Cloudflare Workflows for awaitly. Cloudflare owns persistence, durable
 * sleeps, events and retries; this package adds types around it:
 *
 * - {@link defineWorkflow} builds a `WorkflowEntrypoint` class from a `run`
 *   function, optionally validating params with any Standard Schema library.
 * - {@link typedWorkflow} types a Workflow binding, so `create` checks params
 *   and `instance.status()` returns the workflow's own output type, such as
 *   its Result union.
 *
 * Steps that return awaitly `Result`s need nothing extra: `step.do` checkpoints
 * a returned `err(...)` like any other value, without retrying it. Only a throw
 * triggers the step's retry config.
 */
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowDelayDuration,
  type WorkflowDelayFunction,
  type WorkflowStep,
  type WorkflowStepConfig,
  type WorkflowStepContext,
  type WorkflowStepRollbackOptions,
} from "cloudflare:workers";
import { err, type Err } from "awaitly";

/**
 * The members of the Standard Schema v1 interface used here, copied as the
 * spec intends (see https://github.com/standard-schema/standard-schema), so
 * this package's types add no dependency for consumers.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
    readonly validate: (value: unknown) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
  };
}

type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | {
      readonly issues: ReadonlyArray<{
        readonly message: string;
        readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
      }>;
    };

type InferInput<S extends StandardSchemaV1> = NonNullable<S["~standard"]["types"]>["input"];
type InferOutput<S extends StandardSchemaV1> = NonNullable<S["~standard"]["types"]>["output"];

/** Returned, as the instance output, when params do not match the schema. */
export type InvalidParamsError = {
  readonly type: "INVALID_PARAMS";
  readonly message: string;
  /** One entry per problem; `path` is dotted, e.g. `items.0.sku`. */
  readonly issues: ReadonlyArray<{ readonly message: string; readonly path?: string }>;
};

/**
 * awaitly's `Err` carries `cause?: unknown`, outside the native
 * `Rpc.Serializable` constraint. This leaves `cause` out of the check and
 * keeps checking every other field.
 */
type WithoutCause<T> = T extends { readonly ok: false; readonly cause?: unknown } ? Omit<T, "cause"> : T;

/**
 * The native `WorkflowStep`, with a `do` that accepts callbacks returning
 * awaitly Results. Same object at runtime.
 *
 * A native `WorkflowEntrypoint` subclass can use it too:
 * `async run(event: WorkflowEvent<Params>, step: ResultStep)`.
 *
 * Keep an `Err`'s `cause` an `Error` or plain data, since workerd stores it.
 */
export type ResultStep = Omit<WorkflowStep, "do"> & {
  do<T extends Rpc.Serializable<WithoutCause<T>>>(
    name: string,
    callback: (ctx: WorkflowStepContext) => Promise<T>,
    rollbackOptions?: WorkflowStepRollbackOptions<T>
  ): Promise<T>;
  // Mirrors the native overloads, in the same order: the config's `retries.delay` decides
  // whether the callback and rollback context carry a resolved delay. The broad one stays last.
  do<T extends Rpc.Serializable<WithoutCause<T>>>(
    name: string,
    config: StepConfigWithDelayFunction,
    callback: (ctx: WorkflowStepContext<WorkflowDelayFunction>) => Promise<T>,
    rollbackOptions?: WorkflowStepRollbackOptions<T, WorkflowDelayFunction>
  ): Promise<T>;
  do<T extends Rpc.Serializable<WithoutCause<T>>>(
    name: string,
    config: StepConfigWithStaticDelay,
    callback: (ctx: WorkflowStepContext<WorkflowDelayDuration | number>) => Promise<T>,
    rollbackOptions?: WorkflowStepRollbackOptions<T, WorkflowDelayDuration | number>
  ): Promise<T>;
  do<T extends Rpc.Serializable<WithoutCause<T>>>(
    name: string,
    config: WorkflowStepConfig,
    callback: (ctx: WorkflowStepContext) => Promise<T>,
    rollbackOptions?: WorkflowStepRollbackOptions<T>
  ): Promise<T>;
};

// The native step configs with `retries.delay` pinned, as workers-types defines them internally (not exported there).
type StepRetries<Delay> = Omit<NonNullable<WorkflowStepConfig["retries"]>, "delay"> & { delay: Delay };
// `retries` is required here, so a config without retries (`{ timeout }`) falls through to the static overload.
type StepConfigWithDelayFunction = Omit<WorkflowStepConfig, "retries"> & { retries: StepRetries<WorkflowDelayFunction> };
type StepConfigWithStaticDelay = Omit<WorkflowStepConfig, "retries"> & {
  retries?: StepRetries<WorkflowDelayDuration | number>;
};

/** A workflow body: the native `run(event, step)` plus the Worker's env. */
export type WorkflowRun<Params, Env, Result> = (
  event: Readonly<WorkflowEvent<Params>>,
  step: ResultStep,
  env: Env
) => Promise<Result>;

declare const workflowResult: unique symbol;

/** A `WorkflowEntrypoint` class whose `run` resolves to `Result`. */
export type TypedWorkflowClass<Params, Result, Env = unknown> = new (
  ctx: ExecutionContext,
  env: Env
) => {
  // First in the intersection, so a direct `run()` call resolves to this typed signature.
  run(event: Readonly<WorkflowEvent<Params>>, step: WorkflowStep): Promise<Result>;
  /** Type-level only: never set at runtime. Lets {@link WorkflowResult} read `Result` regardless of overload order. */
  readonly [workflowResult]?: { readonly result: Result };
} & WorkflowEntrypoint<Env, Params>;

const formatPath = (path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string =>
  path.map((segment) => String(typeof segment === "object" ? segment.key : segment)).join(".");

/**
 * Build a Workflow class from a `run` function. Export it under the
 * `class_name` your wrangler config names:
 *
 * ```typescript
 * export const PublishPost = defineWorkflow({
 *   params: z.object({ slug: z.string(), publishAt: z.iso.datetime() }),
 *   async run({ payload }, step, env: Env) {
 *     await step.sleepUntil("publication time", new Date(payload.publishAt));
 *     return step.do("publish", () => publish(env, payload.slug));
 *   },
 * });
 * ```
 *
 * With `params`, an invalid payload completes the instance with
 * `err({ type: "INVALID_PARAMS", issues })` before any step runs, and callers
 * see the schema's input type. Cloudflare re-runs `run` from the top after
 * every sleep, event and retry, so the schema must be deterministic.
 */
export function defineWorkflow<S extends StandardSchemaV1, Result, Env = unknown>(definition: {
  params: S;
  run: WorkflowRun<InferOutput<S>, Env, Result>;
}): TypedWorkflowClass<InferInput<S>, Result | Err<InvalidParamsError>, Env>;
export function defineWorkflow<Params, Result, Env = unknown>(definition: {
  params?: undefined;
  run: WorkflowRun<Params, Env, Result>;
}): TypedWorkflowClass<Params, Result, Env>;
export function defineWorkflow(definition: {
  params?: StandardSchemaV1;
  run: WorkflowRun<unknown, unknown, unknown>;
}): TypedWorkflowClass<unknown, unknown> {
  const { params: schema, run } = definition;
  return class extends WorkflowEntrypoint {
    override async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep): Promise<unknown> {
      if (!schema) return run(event, step as ResultStep, this.env);
      const result = await schema["~standard"].validate(event.payload);
      if (result.issues) {
        const issues = result.issues.map(({ message, path }) =>
          path && path.length > 0 ? { message, path: formatPath(path) } : { message }
        );
        return err<InvalidParamsError>({
          type: "INVALID_PARAMS",
          message: `Invalid params: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")}`,
          issues,
        });
      }
      return run({ ...event, payload: result.value as Readonly<unknown> }, step as ResultStep, this.env);
    }
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches any constructor signature
type AnyClass = abstract new (...args: any[]) => unknown;

/** The params a Workflow class accepts: a schema's input, or `run`'s payload. */
export type WorkflowParams<W extends AnyClass> =
  InstanceType<W> extends WorkflowEntrypoint<unknown, infer Params> ? Params : never;

/** The value a Workflow class's `run` resolves to: its instance output. */
export type WorkflowResult<W extends AnyClass> = typeof workflowResult extends keyof InstanceType<W>
  ? // Unwrapping the box keeps null/undefined that `Result` itself contains.
    InstanceType<W> extends { readonly [workflowResult]?: { readonly result: infer Result } }
    ? Result
    : never
  : InstanceType<W> extends { run(...args: never[]): Promise<infer Result> }
    ? Result
    : never;

/** An instance status whose `output` has the workflow's result type. */
export type TypedInstanceStatus<Result> = Omit<InstanceStatus, "output"> & { output?: Result };

/** A `WorkflowInstance` whose `status()` is typed. */
export type TypedWorkflowInstance<Result> = Omit<WorkflowInstance, "status"> & {
  status(): Promise<TypedInstanceStatus<Result>>;
};

/** A Workflow binding typed by the class it runs. */
export type TypedWorkflow<W extends AnyClass> = Omit<Workflow<WorkflowParams<W>>, "get" | "create" | "createBatch"> & {
  get(id: string): Promise<TypedWorkflowInstance<WorkflowResult<W>>>;
  create(options?: WorkflowInstanceCreateOptions<WorkflowParams<W>>): Promise<TypedWorkflowInstance<WorkflowResult<W>>>;
  createBatch(
    options: WorkflowBatchCreateOptions<WorkflowParams<W>>
  ): Promise<Omit<WorkflowBatchCreateResult, "created"> & { created: TypedWorkflowInstance<WorkflowResult<W>>[] }>;
};

/**
 * Type a Workflow binding by the class deployed behind it, so `create` checks
 * params and `status().output` carries the workflow's result:
 *
 * ```typescript
 * const publish = typedWorkflow<typeof PublishPost>(env.PUBLISH_POST);
 * const instance = await publish.create({ params: { slug, publishAt } });
 * const { output } = await instance.status();
 * //      ^? Result union returned by PublishPost's run
 * ```
 *
 * Works for classes from {@link defineWorkflow} and for native
 * `WorkflowEntrypoint` subclasses alike. Types only: at runtime it returns
 * the binding itself.
 */
export function typedWorkflow<W extends AnyClass>(binding: Workflow<never> | Workflow<unknown>): TypedWorkflow<W> {
  return binding as unknown as TypedWorkflow<W>;
}
