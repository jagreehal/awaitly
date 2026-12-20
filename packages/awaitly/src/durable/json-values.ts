/** Inputs and results as JSON keeps them: inputs to compare with a stored one, results to save. */

import type { Result } from "../core";
import type { JSONValue, WorkflowSnapshot } from "../persistence";
import type { DurableOptions } from "./types";

// Not valid JSON, so no input can be written like this.
export const NOT_COMPARABLE = "not comparable";

/** A bigint, which JSON throws on, or a number like NaN, which it turns into null. */
const isLostNumber = (value: DurableOptions["input"]): value is bigint | number =>
  typeof value === "bigint" || (typeof value === "number" && !Number.isFinite(value));

/** JSON leaves out a field with such a value. */
const isLeftOut = (value: DurableOptions["input"]): value is undefined => ["undefined", "function", "symbol"].includes(typeof value);

/** JSON writes its fields. It unwraps a `new Number` and the like. */
const hasFields = (value: DurableOptions["input"]): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value) && ![Number, String, Boolean, BigInt].some((type) => value instanceof type);

/** `value` with its fields sorted, as the order they are in says nothing about an input. */
const sorted = (value: DurableOptions["input"]) =>
  hasFields(value) ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1))) : value;

/**
 * An input as JSON, to compare it with a stored one, whatever order its fields are in. A number that JSON cannot hold is written as a string,
 * with its position after the JSON, where no string can be. Anything else JSON throws on is NOT_COMPARABLE.
 */
function comparable(input: DurableOptions["input"]): string | undefined {
  const lostNumbers: Array<number> = [];
  let visited = 0;

  try {
    const json = JSON.stringify(input, function replace(this: Record<string, JSONValue | undefined>, _key, value: DurableOptions["input"]) {
      // Only what ends up in the JSON counts, as a field that is left out must not move the others.
      if (Array.isArray(this) || !isLeftOut(value)) {
        visited += 1;
      }

      if (!isLostNumber(value)) {
        return sorted(value);
      }

      lostNumbers.push(visited);

      return String(value);
    });

    return lostNumbers.length === 0 ? json : `${json} numbers: ${lostNumbers.join()}`;
  } catch {
    return NOT_COMPARABLE;
  }
}

/** Whether JSON gives `value` back as it is, apart from what is inside it. */
function isKeptByJson(value: DurableOptions["input"]): value is JSONValue | undefined {
  if (Array.isArray(value)) {
    // Its items and `length`, with no gaps and nothing else on it. `Array.prototype` is an array, in any realm, and that of a subclass is not.
    return Array.isArray(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === value.length + 1;
  }

  if (typeof value === "object" && value !== null) {
    const prototype: unknown = Object.getPrototypeOf(value);
    // `Object.prototype`, also from another realm. A Date, a Map or a class instance comes back as something else.
    const isPlain = prototype === null || (Object.getPrototypeOf(prototype) === null && Object.getOwnPropertyDescriptor(prototype, "isPrototypeOf") !== undefined);

    // JSON skips symbols and fields that are not enumerable.
    return isPlain && Reflect.ownKeys(value).length === Object.keys(value).length;
  }

  // -0 comes back as 0. They are equal, and a total that came out as -0 should not fail a finished run.
  return typeof value === "number" ? Number.isFinite(value) : !["bigint", "function", "symbol"].includes(typeof value);
}

function copied(input: DurableOptions["input"]): DurableOptions["input"] {
  if (!isKeptByJson(input)) {
    return input;
  }

  if (Array.isArray(input)) {
    return input.map((item) => copied(item));
  }

  return hasFields(input) ? Object.fromEntries(Object.entries(input).map(([key, value]) => [key, copied(value)])) : input;
}

/** `input` with its own arrays and plain objects, also the ones inside it. Anything else in it is the same as before, and so is all of one that refers to itself. */
export function copyOfInput<T extends DurableOptions["input"]>(input: T): T;
export function copyOfInput(input: DurableOptions["input"]): DurableOptions["input"] {
  try {
    return copied(input);
  } catch {
    return input;
  }
}

/**
 * A copy of `result` as JSON gives it back: a store in memory keeps what it is given, and the caller can change
 * its own. Throws when JSON cannot hold it, or would change it, as a retry would then get another result.
 */
export function jsonCopy(result: Result<unknown, unknown>): JSONValue {
  const json = JSON.stringify(result, function check(this: Record<string, JSONValue | undefined>, key, converted: JSONValue | undefined) {
    // From `this`, as `converted` is already a string for a Date.
    const value = this[key];

    // A field that is undefined reads the same once it is gone, so optional fields are fine. In an array it becomes null.
    // `toJSON` can have put something else in its place.
    if (!isKeptByJson(value) || converted !== value || (value === undefined && Array.isArray(this))) {
      throw new TypeError(`JSON would change or drop '${key}'`);
    }

    return converted;
  });

  const copy: unknown = JSON.parse(json);

  if (!isKeptByJson(copy) || copy === undefined) {
    throw new TypeError("JSON cannot hold the result");
  }

  return copy;
}

export interface InputRecord {
  input?: JSONValue;
  inputJson?: string;
}

/**
 * The input as idempotency records keep it. Stores may reject it (a bigint in JSON) or change it
 * (JSONB reorders keys), so `inputJson` is what later runs compare. `input` is for other readers.
 */
export function inputRecord(original: DurableOptions["input"]): InputRecord {
  const inputJson = comparable(original);

  if (inputJson === undefined) {
    // JSON leaves out a symbol or a function. It is an input all the same.
    return original === undefined ? {} : { inputJson: NOT_COMPARABLE };
  }

  try {
    // A copy: the workflow can change its input while it runs.
    const input: unknown = JSON.parse(inputJson);

    return isKeptByJson(input) ? { input, inputJson } : { inputJson };
  } catch {
    // With a number that JSON cannot hold, or NOT_COMPARABLE.
    return { inputJson };
  }
}

/** What to compare with an earlier run's record. Older versions saved only `input`. */
export const recordedInput = ({ metadata }: WorkflowSnapshot): JSONValue | undefined =>
  metadata?.inputJson ?? comparable(metadata?.input);
