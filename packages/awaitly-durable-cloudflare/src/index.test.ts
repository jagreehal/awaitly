import { describe, expect, expectTypeOf, it } from "vitest";
import { err, ok, type AsyncResult, type Err, type Ok } from "awaitly";
import { WorkflowEntrypoint, type WorkflowDelayDuration, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { defineWorkflow, typedWorkflow, type InvalidParamsError, type WorkflowParams, type WorkflowResult } from "./index";

type Env = { GREETING: string };

const event = <T>(payload: T) => ({ payload, timestamp: new Date(0), instanceId: "i-1", workflowName: "wf" });

// Runs step.do callbacks inline, like a first (non-replayed) execution.
const step = {
  do: (_name: string, ...args: unknown[]) => (args.at(-1) as () => Promise<unknown>)(),
} as unknown as WorkflowStep;

async function getUser(id: string): AsyncResult<{ id: string }, { type: "NOT_FOUND" }> {
  return id === "missing" ? err({ type: "NOT_FOUND" }) : ok({ id });
}

const Greet = defineWorkflow({
  params: z.object({ name: z.string().min(1), times: z.coerce.number().int().positive() }),
  async run({ payload }, step, env: Env) {
    return step.do("greet", async () => ok(`${env.GREETING} ${payload.name} x${payload.times}`));
  },
});

const Untyped = defineWorkflow({
  async run(event: { payload: { id: string } }, step) {
    const user = await step.do("getUser", () => getUser(event.payload.id));
    if (!user.ok) return user;
    return ok(user.value.id);
  },
});

describe("defineWorkflow", () => {
  it("passes the parsed payload and env to run", async () => {
    const wf = new Greet({} as ExecutionContext, { GREETING: "hi" });
    await expect(wf.run(event({ name: "ada", times: "2" as unknown as number }), step)).resolves.toEqual(ok("hi ada x2"));
  });

  it("returns INVALID_PARAMS with dotted paths and runs no step", async () => {
    const wf = new Greet({} as ExecutionContext, { GREETING: "hi" });
    const doSpy = { do: () => Promise.reject(new Error("step ran")) } as unknown as WorkflowStep;
    const result = await wf.run(event({ name: "", times: 1 }), doSpy);
    expect(result).toEqual(
      err({ type: "INVALID_PARAMS", message: expect.stringContaining("name:"), issues: [expect.objectContaining({ path: "name" })] })
    );
  });

  it("passes the event through unchanged without a schema", async () => {
    const wf = new Untyped({} as ExecutionContext, {});
    await expect(wf.run(event({ id: "u1" }), step)).resolves.toEqual(ok("u1"));
    await expect(wf.run(event({ id: "missing" }), step)).resolves.toEqual(err({ type: "NOT_FOUND" }));
  });
});

describe("types", () => {
  it("preserves null and undefined in workflow results", () => {
    const Nullable = defineWorkflow({
      async run(): Promise<string | null | undefined> {
        return null;
      },
    });
    expectTypeOf<WorkflowResult<typeof Nullable>>().toEqualTypeOf<string | null | undefined>();
    void Nullable;
  });

  it("preserves the result type when calling the generated class run method", () => {
    const wf = new Greet({} as ExecutionContext, { GREETING: "hi" });
    const run = () => wf.run(event({ name: "ada", times: 2 }), step);
    expectTypeOf(run).returns.toEqualTypeOf<Promise<Ok<string> | Err<InvalidParamsError>>>();
  });

  it("preserves native context types when a config omits retries", () => {
    const check = (workflowStep: WorkflowStep) => workflowStep.do(
      "default retries", { timeout: "1 minute" },
      async (ctx) => {
        expectTypeOf(ctx.config.retries?.delay).toEqualTypeOf<WorkflowDelayDuration | number | undefined>();
        return ok("done");
      },
      {
        rollback: async ({ ctx }) => {
          expectTypeOf(ctx.config.retries?.delay).toEqualTypeOf<WorkflowDelayDuration | number | undefined>();
        },
      }
    );
    void check;
    defineWorkflow({
      async run(_event, step) {
        return step.do("default retries", { timeout: "1 minute" }, async (ctx) => {
          expectTypeOf(ctx.config.retries?.delay).toEqualTypeOf<WorkflowDelayDuration | number | undefined>();
          return ok("done");
        }, {
          rollback: async ({ ctx }) => {
            expectTypeOf(ctx.config.retries?.delay).toEqualTypeOf<WorkflowDelayDuration | number | undefined>();
          },
        });
      },
    });
  });

  it("omits the resolved delay from context when retries use a delay function", () => {
    defineWorkflow({
      async run(_event, step) {
        return step.do("dynamic retry", { retries: { limit: 2, delay: () => "1 second" as const } }, async (ctx) => {
          // Native WorkflowStep omits this field for a dynamic delay function.
          // @ts-expect-error Dynamic retry contexts have no resolved delay.
          void ctx.config.retries?.delay;
          return ok("done");
        }, {
          rollback: async ({ ctx }) => {
            // @ts-expect-error Dynamic retry rollback contexts have no resolved delay either.
            void ctx.config.retries?.delay;
          },
        });
      },
    });
  });

  it("keeps the resolved delay for a static retry delay, in callbacks and rollbacks", () => {
    defineWorkflow({
      async run(_event, step) {
        return step.do("static retry", { retries: { limit: 2, delay: "1 second" } }, async (ctx) => {
          expectTypeOf(ctx.config.retries?.delay).toEqualTypeOf<WorkflowDelayDuration | number | undefined>();
          return ok("done");
        }, {
          rollback: async ({ ctx }) => {
            expectTypeOf(ctx.config.retries?.delay).toEqualTypeOf<WorkflowDelayDuration | number | undefined>();
          },
        });
      },
    });
  });

  it("still reads the result of a native WorkflowEntrypoint subclass", () => {
    class Native extends WorkflowEntrypoint<unknown, { id: string }> {
      override async run(event: Readonly<WorkflowEvent<{ id: string }>>): Promise<Ok<number>> {
        return ok(event.payload.id.length);
      }
    }
    expect(Native).toBeTypeOf("function");
    expectTypeOf<WorkflowResult<typeof Native>>().toEqualTypeOf<Ok<number>>();
    expectTypeOf<WorkflowParams<typeof Native>>().toEqualTypeOf<{ id: string }>();
  });

  it("infers params from the schema input and results from run", () => {
    expectTypeOf<WorkflowParams<typeof Greet>>().toEqualTypeOf<{ name: string; times: unknown }>();
    expectTypeOf<WorkflowResult<typeof Greet>>().toEqualTypeOf<Ok<string> | Err<InvalidParamsError>>();
    expectTypeOf<WorkflowParams<typeof Untyped>>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<WorkflowResult<typeof Untyped>>().toEqualTypeOf<Ok<string> | Err<{ type: "NOT_FOUND" }>>();
  });

  it("types a binding's create params and status output", async () => {
    const binding = {} as Workflow<unknown>;
    const greet = typedWorkflow<typeof Greet>(binding);
    expectTypeOf(greet.create).parameter(0).toEqualTypeOf<WorkflowInstanceCreateOptions<{ name: string; times: unknown }> | undefined>();
    type Output = Awaited<ReturnType<Awaited<ReturnType<typeof greet.get>>["status"]>>["output"];
    expectTypeOf<Output>().toEqualTypeOf<Ok<string> | Err<InvalidParamsError> | undefined>();
  });
});
