import { err, ok } from "awaitly";
import { z } from "zod";
import { defineWorkflow, typedWorkflow, type WorkflowParams } from "awaitly-durable-cloudflare";

type Env = { CHECKOUT: Workflow<unknown>; E2E_TOKEN: string };

export const Checkout = defineWorkflow({
  params: z.object({ userId: z.string().min(1), amount: z.number().positive() }),
  async run({ payload }, step) {
    const user = await step.do("getUser", async () =>
      payload.userId === "missing" ? err({ type: "NOT_FOUND" }) : ok({ id: payload.userId })
    );
    if (!user.ok) return user;

    // A throw is retried: attempt 1 fails, attempt 2 succeeds.
    const flakyAttempts = await step.do("flaky", { retries: { limit: 2, delay: "1 second" } }, async (ctx) => {
      if (ctx.attempt < 2) throw new Error("transient");
      return ctx.attempt;
    });

    await step.sleep("coolingOff", "2 seconds");

    // A returned err is checkpointed, not retried, even with retries configured.
    return step.do("charge", { retries: { limit: 3, delay: "1 second" } }, async (ctx) =>
      payload.amount > 100
        ? err({ type: "DECLINED", attempt: ctx.attempt }, { cause: new Error("card limit") })
        : ok({ userId: user.value.id, amount: payload.amount, flakyAttempts, chargeAttempt: ctx.attempt })
    );
  },
});

export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== `Bearer ${env.E2E_TOKEN}`) {
      return new Response("forbidden", { status: 403 });
    }
    const checkout = typedWorkflow<typeof Checkout>(env.CHECKOUT);
    if (request.method === "POST") {
      const params = (await request.json()) as WorkflowParams<typeof Checkout>;
      const instance = await checkout.create({ params });
      return Response.json({ id: instance.id });
    }
    const id = new URL(request.url).searchParams.get("id");
    if (!id) return new Response("missing id", { status: 400 });
    // Right after create, get(id) can throw "not found" for a few seconds.
    const status = await checkout
      .get(id)
      .then((instance) => instance.status())
      .catch((error: Error) => error);
    if (status instanceof Error) return Response.json({ notFound: status.message }, { status: 404 });
    return Response.json(status);
  },
} satisfies ExportedHandler<Env>;
