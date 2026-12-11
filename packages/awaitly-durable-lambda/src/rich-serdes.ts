/** A serdes that gives a step's value back as the type TypeScript says it is. */
import type { AnySerdes } from "@aws/durable-execution-sdk-js";
import { parse, stringify } from "devalue";

type ErrorFields = Pick<Error, "name" | "message" | "stack" | "cause"> & {
  errors: unknown[] | undefined;
  props: Record<string, unknown>;
};

const hasToJSON = (value: unknown): value is { toJSON: () => unknown } =>
  typeof value === "object" && value !== null && "toJSON" in value && typeof value.toJSON === "function";

const reducers = {
  Buffer: (value: unknown) => Buffer.isBuffer(value) && [value.toString("base64")],
  // Types with their own wire format keep it, including awaitly's TaggedError.
  // Date and URL have a toJSON too, but devalue restores those.
  Wire: (value: unknown) =>
    hasToJSON(value) && !(value instanceof Date) && !(value instanceof URL) && [value.toJSON()],
  Error: (value: unknown): ErrorFields | false =>
    value instanceof Error && {
      name: value.name,
      message: value.message,
      stack: value.stack,
      cause: value.cause,
      errors: value instanceof AggregateError ? value.errors : undefined,
      props: { ...value },
    },
};

const revived = new WeakMap<ErrorFields, Error>();

const revivers = {
  Buffer: ([base64]: [string]) => Buffer.from(base64, "base64"),
  Wire: ([value]: [unknown]) => value,
  Error: (fields: ErrorFields) => {
    // An error that refers to itself is revived twice, first with its fields still
    // incomplete: both calls must fill in the same instance.
    const error = revived.get(fields) ?? new Error();
    revived.set(fields, error);
    for (const key of ["name", "message", "stack", "cause", "errors"] as const) {
      if (fields[key] === undefined) continue;
      Object.defineProperty(error, key, { configurable: true, writable: true, enumerable: false, value: fields[key] });
    }
    return Object.assign(error, fields.props);
  },
};

/**
 * Pass it to any operation that stores a result:
 *
 * ```typescript
 * const order = await context.step("load", () => loadOrder(id), { serdes: richSerdes });
 * order.value.placedAt.getTime(); // a Date, on the first run and on every replay
 * ```
 *
 * Restores `Date`, `Map`, `Set`, `BigInt`, `RegExp`, `URL`, `Buffer`, typed
 * arrays, `undefined`, and repeated and circular references. An `Error` comes
 * back as a plain `Error` with its name, message, stack, cause, fields, and an
 * `AggregateError`'s `errors`. A function, or a class instance without
 * `toJSON`, fails the operation.
 *
 * Set it per operation: `context.configureSerdes` would also apply it to
 * `context.invoke` payloads, which the invoked function reads as JSON.
 */
export const richSerdes: AnySerdes = {
  serialize: async (value) => stringify(value, reducers),
  deserialize: async (data) => (data === undefined ? undefined : parse(data, revivers)),
};
