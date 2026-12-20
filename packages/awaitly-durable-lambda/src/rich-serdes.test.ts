import { afterAll, beforeAll, expect, expectTypeOf, it } from "vitest";
import { ok, TaggedError } from "awaitly";
import type { Ok } from "awaitly";
import { richSerdes, withDurableExecution } from "./index";
import { LocalDurableTestRunner } from "./testing";

beforeAll(() => LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }));

afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

const context = { entityId: "1", durableExecutionArn: "arn" };

const roundTrip = async <T>(value: T) => richSerdes.deserialize<T>(await richSerdes.serialize(value, context), context);

it("gives a step's value back as the type it was returned as, also on replay", async () => {
  const seen: Array<unknown> = [];

  const handler = withDurableExecution(async (_event: undefined, ctx) => {
    const order = await ctx.step("load", async () => ok({ placedAt: new Date(0), total: 10n }), { serdes: richSerdes });
    expectTypeOf(order).toEqualTypeOf<Ok<{ placedAt: Date; total: bigint }>>();
    await ctx.wait("pause", { seconds: 5 });

    seen.push(order.value.placedAt.getTime(), order.value.total);

    return "done";
  });

  const execution = await new LocalDurableTestRunner({ handlerFunction: handler }).run();

  expect(execution.getResult()).toBe("done");
  expect(execution.getInvocations().length).toBeGreaterThanOrEqual(2);
  expect(seen).toEqual([0, 10n]);
});

it("does not give a wrapper's result a type that fits everything", () => {
  expectTypeOf<Awaited<ReturnType<typeof richSerdes.deserialize>>>().not.toBeNever();
});

it("gives unknown when it is called without a type", () => {
  const value = richSerdes.deserialize("[1]", context);
  expectTypeOf(value).resolves.toBeUnknown();
});

it("restores the values JSON drops or changes", async () => {
  const value = { map: new Map([["a", new Set([1])]]), url: new URL("https://a.test/x"), gap: [undefined, Number.NaN] };
  expect(await roundTrip(value)).toEqual(value);
  expect(await roundTrip(undefined)).toBeUndefined();
});

it("gives a Buffer back as a Buffer", async () => {
  const restored = await roundTrip({ body: Buffer.from("héllo") });
  expect(restored?.body).toBeInstanceOf(Buffer);
  expect(restored?.body.toString("utf8")).toBe("héllo");
});

it("keeps one instance for an error that refers to itself", async () => {
  interface Owner {
    error?: Error;
  }

  const owner: Owner = {};
  const error = Object.assign(new Error("cycle"), { owner });
  error.cause = error;
  error.owner.error = error;
  const restored = await roundTrip({ error });
  expect(restored?.error).toBeInstanceOf(Error);
  expect(restored?.error.cause).toBe(restored?.error);
  expect(restored?.error.owner.error).toBe(restored?.error);
});

it("keeps an error's message, stack, cause and fields", async () => {
  const cause = Object.assign(new TypeError("socket closed"), { code: "ECONNRESET" });
  const result = await roundTrip({ error: { type: "DOWN" }, cause });

  expect(result?.error).toEqual({ type: "DOWN" });
  expect(result?.cause).toBeInstanceOf(TypeError);
  expect(result?.cause).toMatchObject({ name: "TypeError", message: "socket closed", code: "ECONNRESET" });
  expect(result?.cause.stack).toBe(cause.stack);
});

it("keeps the built-in error class when its display name changes", async () => {
  const error = new TypeError("invalid amount");
  error.name = "InvalidAmount";

  const restored = await roundTrip(error);

  expect(restored).toBeInstanceOf(TypeError);
  expect(restored?.name).toBe("InvalidAmount");
});

it("preserves an absent error stack", async () => {
  const error = new Error("stack removed");
  Reflect.deleteProperty(error, "stack");

  const restored = await roundTrip(error);

  expect(restored?.stack).toBeUndefined();
});

it("rejects an error with a symbol-keyed field instead of dropping the field", async () => {
  const detail = Symbol("detail");
  const error = Object.assign(new Error("failed"), { [detail]: "important" });

  await expect(richSerdes.serialize(error, context)).rejects.toThrow(/symbolic keys/);
});

it("keeps the errors inside an AggregateError, the kind Promise.any throws", async () => {
  const thrown = new AggregateError([new TypeError("a"), new Error("b")], "All promises were rejected");
  const restored = await roundTrip(thrown);

  expect(restored).toBeInstanceOf(AggregateError);
  expect(restored).toMatchObject({ name: "AggregateError", message: "All promises were rejected" });
  expect(restored?.errors.map((error: Error) => [error instanceof Error, error.name, error.message])).toEqual([
    [true, "TypeError", "a"],
    [true, "Error", "b"],
  ]);
  expect(Object.keys(restored ?? {})).toEqual([]);
});

it("preserves a cycle that passes through a custom wire representation", async () => {
  const original = {
    toJSON() {
      return { owner: original };
    },
  };

  const restored = await roundTrip<unknown>(original);

  expect(restored).toHaveProperty("owner", restored);
});

it("does not save a cycle that it cannot restore", async () => {
  const original = { toJSON: () => [original] };

  await expect(richSerdes.serialize(original, { entityId: "step", durableExecutionArn: "arn" })).rejects.toThrow(TypeError);
});

it("preserves a null prototype in a cyclic wire representation", async () => {
  const original = {
    toJSON() {
      const wire = { owner: original };
      Object.setPrototypeOf(wire, null);

      return wire;
    },
  };

  const restored = await roundTrip<unknown>(original);

  expect(restored).toHaveProperty("owner", restored);
  expect(Object.getPrototypeOf(restored)).toBeNull();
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

it("rejects an enumerable __proto__ field on an error instead of losing it", async () => {
  const error = new Error("failed");
  Object.defineProperty(error, "__proto__", { enumerable: true, value: null });

  await expect(richSerdes.serialize(error, context)).rejects.toThrow(/__proto__/);
});
