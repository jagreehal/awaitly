import { afterAll, beforeAll, expect, it } from "vitest";
import { err, ok, TaggedError } from "awaitly";
import { richSerdes, withDurableExecution } from "./index";
import { LocalDurableTestRunner } from "./testing";

beforeAll(() => LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }));
afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

const context = { entityId: "1", durableExecutionArn: "arn" };
const roundTrip = async (value: unknown) => richSerdes.deserialize(await richSerdes.serialize(value, context), context);

it("gives a step's value back as the type it was returned as, also on replay", async () => {
  const seen: unknown[] = [];
  const handler = withDurableExecution(async (_event: void, ctx) => {
    const order = await ctx.step("load", async () => ok({ placedAt: new Date(0), total: 10n }), { serdes: richSerdes });
    await ctx.wait("pause", { seconds: 5 });
    if (!order.ok) return "err";
    seen.push(order.value.placedAt.getTime(), order.value.total);
    return "done";
  });

  const execution = await new LocalDurableTestRunner({ handlerFunction: handler }).run();

  expect(execution.getResult()).toBe("done");
  expect(execution.getInvocations().length).toBeGreaterThanOrEqual(2);
  expect(seen).toEqual([0, 10n]);
});

it("restores the values JSON drops or changes", async () => {
  const value = { map: new Map([["a", new Set([1])]]), url: new URL("https://a.test/x"), gap: [undefined, Number.NaN] };
  expect(await roundTrip(value)).toEqual(value);
  expect(await roundTrip(undefined)).toBeUndefined();
});

it("gives a Buffer back as a Buffer", async () => {
  const restored = (await roundTrip({ body: Buffer.from("héllo") })) as { body: Buffer };
  expect(restored.body).toBeInstanceOf(Buffer);
  expect(restored.body.toString("utf8")).toBe("héllo");
});

it("keeps one instance for an error that refers to itself", async () => {
  const error = Object.assign(new Error("cycle"), { owner: {} as { error?: Error } });
  error.cause = error;
  error.owner.error = error;
  const restored = (await roundTrip({ error })) as { error: typeof error };
  expect(restored.error.cause).toBe(restored.error);
  expect(restored.error.owner.error).toBe(restored.error);
});

it("keeps an error's message, stack, cause and fields", async () => {
  const cause = Object.assign(new TypeError("socket closed"), { code: "ECONNRESET" });
  const result = (await roundTrip(err({ type: "DOWN" as const }, { cause }))) as { error: unknown; cause: Error };

  expect(result.error).toEqual({ type: "DOWN" });
  expect(result.cause).toBeInstanceOf(Error);
  expect(result.cause).toMatchObject({ name: "TypeError", message: "socket closed", code: "ECONNRESET" });
  expect(result.cause.stack).toBe(cause.stack);
});

it("keeps the errors inside an AggregateError, as Promise.any throws", async () => {
  const thrown = await Promise.any([Promise.reject(new TypeError("a")), Promise.reject(new Error("b"))]).catch(
    (error: unknown) => error
  );
  const restored = (await roundTrip(thrown)) as AggregateError;

  expect(restored).toMatchObject({ name: "AggregateError", message: "All promises were rejected" });
  expect(restored.errors.map((error: Error) => [error instanceof Error, error.name, error.message])).toEqual([
    [true, "TypeError", "a"],
    [true, "Error", "b"],
  ]);
  expect(Object.keys(restored)).toEqual([]);
});

it("keeps a TaggedError's own wire format, which leaves out the stack", async () => {
  class NotFound extends TaggedError("NotFound")<{ id: string }> {}
  const error = new NotFound({ id: "u1" });
  expect(await roundTrip(error)).toEqual(error.toJSON());
});

it("rejects a class instance instead of losing its methods", async () => {
  class Money {
    amount = 1;
  }
  await expect(roundTrip({ price: new Money() })).rejects.toThrow(/non-POJO/);
});
