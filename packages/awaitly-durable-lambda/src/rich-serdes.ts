/** A serdes that gives a step's value back as the type TypeScript says it is. */
import type { AnySerdes, SerdesContext } from "@aws/durable-execution-sdk-js";
import { parse, stringify } from "devalue";

type ErrorFields = Pick<Error, "name" | "message" | "stack" | "cause"> & {
  /** The built-in type. Earlier versions did not save it. */
  type?: string | undefined;
  errors: AggregateError["errors"] | undefined;
  props: object;
};

const hasToJSON = (value: unknown): value is { toJSON: () => string | object } =>
  typeof value === "object" && value !== null && "toJSON" in value && typeof value.toJSON === "function";

const errorTypes = new Map(
  [EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError].map((type) => [type.name, type])
);

const typeOf = (error: Error): string =>
  error instanceof AggregateError ? "AggregateError" : [...errorTypes].find(([, type]) => error instanceof type)?.[0] ?? "Error";

/** With its symbols and a `__proto__`, so that those fail the operation, as they do on any other object. */
const ownFields = ({ ...fields }: Error) => fields;

const reducers: Parameters<typeof stringify>[1] = {
  Buffer: (value) => Buffer.isBuffer(value) && [value.toString("base64")],
  // Types with their own wire format keep it, including awaitly's TaggedError.
  // Date and URL have a toJSON too, but devalue restores those.
  Wire: (value) => hasToJSON(value) && !(value instanceof Date) && !(value instanceof URL) && [value.toJSON()],
  Error: (value): ErrorFields | false =>
    value instanceof Error && {
      type: typeOf(value),
      name: value.name,
      message: value.message,
      stack: value.stack,
      cause: value.cause,
      errors: value instanceof AggregateError ? value.errors : undefined,
      props: ownFields(value),
    },
};

const revived = new WeakMap<ErrorFields, Error>();

const errorOf = ({ name, type = name, message }: ErrorFields): Error =>
  type === "AggregateError" ? new AggregateError([], message) : new (errorTypes.get(type) ?? Error)(message);

/** Stand-ins for values with a `toJSON`, met inside what that returned, by the array it was saved in */
const standIns = new WeakMap<[unknown], object>();

const hasPlainObject = (saved: [unknown]): saved is [object] => Object.prototype.toString.call(saved[0]) === "[object Object]";

const revivers = {
  Buffer: ([base64]: [string]) => Buffer.from(base64, "base64"),
  Wire: (saved: [unknown]) => {
    // Still empty: what `toJSON` returned refers back to its owner.
    if (!(0 in saved)) {
      const standIn = {};
      standIns.set(saved, standIn);

      return standIn;
    }

    const standIn = standIns.get(saved);

    if (!standIn) {
      return saved[0];
    }

    if (!hasPlainObject(saved)) {
      throw new TypeError("A toJSON() result that refers back to its owner must be a plain object");
    }

    Object.setPrototypeOf(standIn, Reflect.getPrototypeOf(saved[0]));

    return Object.assign(standIn, saved[0]);
  },
  Error: (fields: ErrorFields) => {
    // An error that refers to itself is revived twice, first with its fields still
    // incomplete: both calls must fill in the same instance.
    const error = revived.get(fields) ?? errorOf(fields);

    revived.set(fields, error);

    // Its own stack leads here. The saved one is set below, if there is one.
    Reflect.deleteProperty(error, "stack");

    for (const key of ["name", "message", "stack", "cause", "errors"] as const) {
      if (fields[key] === undefined) {
        continue;
      }

      Object.defineProperty(error, key, { configurable: true, writable: true, enumerable: false, value: fields[key] });
    }

    return Object.assign(error, fields.props);
  },
};

/** Fits a `Serdes` of any type, and leaves that type to be inferred from the operation's own function. */
export type RichSerdes = {
  serialize: AnySerdes["serialize"];
  deserialize: {
    <T>(data: string | undefined, context: SerdesContext): Promise<T | undefined>;
    // TypeScript infers from the last overload, where `undefined` adds nothing to the operation's type.
    // `unknown` would be truer for `ReturnType`, but then every step with this serdes gives `unknown`.
    (data: string | undefined, context: SerdesContext): Promise<undefined>;
  };
};

function deserialize<T>(data: string | undefined): Promise<T | undefined>;
function deserialize(data: string | undefined): Promise<undefined>;
function deserialize(data: string | undefined) {
  return new Promise((resolve) => {
    resolve(data === undefined ? undefined : parse(data, revivers));
  });
}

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
 * back with its name, message, stack, cause, fields, and an `AggregateError`'s
 * `errors`. It is an instance of its built-in type, such as `TypeError`, but
 * not of a class of your own. A function, or a class instance without
 * `toJSON`, fails the operation.
 *
 * Set it per operation: `context.configureSerdes` would also apply it to
 * `context.invoke` payloads, which the invoked function reads as JSON.
 */
export const richSerdes: RichSerdes = {
  // In a promise, so a value that cannot be stored rejects and does not throw.
  serialize: (value) =>
    new Promise((resolve) => {
      const data = stringify(value, reducers);

      // What a toJSON() returned can refer back to its owner in a way that cannot be restored. That has to show now, not on replay.
      if (data.includes('["Wire",')) {
        parse(data, revivers);
      }

      resolve(data);
    }),
  deserialize,
};
