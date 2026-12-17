/**
 * Text for values, to tell whether two runs did the same.
 *
 * The values belong to the workflow under test, so printing them must run none of
 * its code. `util.inspect` does: formatters, class tags, getters on errors and more.
 * This reads stored properties only, and what built-in types hold through the
 * platform's own functions. A proxy shows as just that: every look at it runs its code.
 */

import { createHash } from "node:crypto";
import { inspect, types } from "node:util";

/** Any object or function. */
interface Thing {
  hasOwnProperty: (key: PropertyKey) => boolean;
}

const isThing = (value: unknown): value is Thing => Object(value) === value;

/** How to print a primitive: in full, so no two look the same. */
const IN_FULL = { breakLength: Infinity, maxStringLength: Infinity };

const isSymbol = (value: unknown): value is symbol => !isThing(value) && types.isSymbolObject(new Object(value));

interface Part {
  /** A name in quotes, or what else it is without: a symbol, or something a built-in type holds */
  label: string;
  property: PropertyDescriptor;
}

/** Where something is: its own label, and a digest of where its parent is, so a deep value has no longer a place than others. */
const placeOf = (parent: string, label: string): string => `${parent} ${label}`;
const digest = (place: string): string => createHash("sha256").update(place).digest("base64url");

/** The prototypes of an object, up to a proxy. */
function prototypesOf(thing: Thing): Array<Thing> {
  const found: Array<Thing> = [];

  for (let next = Reflect.getPrototypeOf(thing); next !== null && !types.isProxy(next); next = Reflect.getPrototypeOf(next)) {
    found.push(next);
  }

  return found;
}

/** Like `instanceof`, which a class can answer with its own code. */
const madeBy = (thing: Thing, { prototype }: { prototype: Thing }): boolean => prototypesOf(thing).includes(prototype);

/** The name of an object's class, when it is stored and not computed. */
function kindOf(thing: Thing): string {
  if (types.isProxy(thing)) {
    return "Proxy";
  }

  const names = prototypesOf(thing).slice(0, 1).flatMap((prototype) => {
    const made: unknown = Reflect.getOwnPropertyDescriptor(prototype, "constructor")?.value;
    const name: unknown = isThing(made) && !types.isProxy(made) ? Reflect.getOwnPropertyDescriptor(made, "name")?.value : undefined;

    return name === undefined || isThing(name) ? [] : [String(name)];
  });

  return names.at(0) ?? "no class name";
}

/** The types that exist here: a test environment such as jsdom can lack some. */
const existing = <T>(all: ReadonlyArray<() => T>): Array<T> =>
  all.flatMap((type) => {
    try {
      return [type()];
    } catch {
      return [];
    }
  });

/** A built-in type that holds something outside its properties. */
interface BuiltIn {
  type: { prototype: Thing };
  /** Finds one made in another realm too, such as a test runner's. Without it, the prototype decides. */
  is?: (thing: Thing) => boolean;
  /** The getters, and methods without arguments, that show what it holds */
  shows: ReadonlyArray<string>;
}

/** One of those getters or methods, as the platform defines it. */
interface Shown {
  get?: () => string | number | object;
  value?: () => string | number | object;
}

interface Collection {
  type: { prototype: Thing & { forEach: (each: (...entry: Array<unknown>) => void) => void } };
  is?: (thing: Thing) => boolean;
}

const COLLECTIONS = existing<Collection>([
  () => ({ type: Map, is: types.isMap }),
  () => ({ type: Set, is: types.isSet }),
  () => ({ type: URLSearchParams }),
  () => ({ type: Headers }),
  () => ({ type: FormData }),
]);

/** Every flag this engine has. `flags` itself would ask the expression, which can be a subclass. */
const regExpShows = Reflect.ownKeys(RegExp.prototype).map(String).filter((key) => key !== "flags" && Reflect.getOwnPropertyDescriptor(RegExp.prototype, key)?.get !== undefined);

const BUILT_IN = existing<BuiltIn>([
  () => ({ type: RegExp, is: types.isRegExp, shows: regExpShows }),
  () => ({ type: Date, is: types.isDate, shows: ["getTime"] }),
  () => ({ type: Number, is: types.isNumberObject, shows: ["valueOf"] }),
  () => ({ type: String, is: types.isStringObject, shows: ["valueOf"] }),
  () => ({ type: Boolean, is: types.isBooleanObject, shows: ["valueOf"] }),
  () => ({ type: BigInt, is: types.isBigIntObject, shows: ["valueOf"] }),
  () => ({ type: Symbol, is: types.isSymbolObject, shows: ["valueOf"] }),
  () => ({ type: Function, shows: ["toString"] }),
  () => ({ type: ArrayBuffer, is: types.isArrayBuffer, shows: ["byteLength", "detached", "resizable", "maxByteLength"] }),
  () => ({ type: SharedArrayBuffer, is: types.isSharedArrayBuffer, shows: ["byteLength", "growable", "maxByteLength"] }),
  () => ({ type: DataView, is: types.isDataView, shows: ["buffer", "byteOffset", "byteLength"] }),
  () => ({ type: URL, shows: ["href"] }),
  () => ({ type: Blob, shows: ["size", "type"] }),
  () => ({ type: File, shows: ["name", "lastModified"] }),
  () => ({
    type: Request,
    shows: ["method", "url", "headers", "mode", "credentials", "cache", "redirect", "referrer", "referrerPolicy", "integrity", "keepalive"],
  }),
  () => ({ type: Response, shows: ["status", "statusText", "type", "url", "redirected", "headers"] }),
  () => ({ type: AbortSignal, shows: ["aborted", "reason"] }),
  () => ({ type: DOMException, shows: ["name", "message"] }),
  () => ({ type: CryptoKey, shows: ["type", "extractable", "algorithm", "usages"] }),
  () => ({ type: Intl.NumberFormat, shows: ["resolvedOptions"] }),
  () => ({ type: Intl.DateTimeFormat, shows: ["resolvedOptions"] }),
]);

/** Reads a view's buffer the platform's way. */
const bufferOf = Reflect.getOwnPropertyDescriptor(Reflect.getPrototypeOf(Uint8Array.prototype) ?? Uint8Array.prototype, "buffer")?.get;
const detached = Reflect.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")?.get;

/** Add what `read` finds, or that it cannot be read: a detached buffer, or an object that only has a type's prototype. */
function attempt(held: Array<unknown>, read: () => void): void {
  try {
    read();
  } catch {
    held.push("unreadable");
  }
}

/** What a built-in type holds outside its properties, read the platform's way whatever a subclass overrides. */
function heldBy(thing: Thing): Array<unknown> {
  const held: Array<unknown> = [];
  const made = ({ type, is }: Pick<BuiltIn, "type" | "is">): boolean => is?.(thing) ?? madeBy(thing, type);

  for (const { type } of COLLECTIONS.filter((builtIn) => made(builtIn))) {
    attempt(held, () => { type.prototype.forEach.call(thing, (...entry) => { held.push(...entry.slice(0, 2)); }); });
  }

  for (const { type, shows } of BUILT_IN.filter((builtIn) => made(builtIn))) {
    for (const key of shows) {
      const shown: Shown | undefined = Reflect.getOwnPropertyDescriptor(type.prototype, key);
      attempt(held, () => { held.push((shown?.get ?? shown?.value)?.call(thing)); });
    }
  }

  if (types.isAnyArrayBuffer(thing)) {
    attempt(held, () => { held.push(new Uint8Array(thing)); });
  }

  if (ArrayBuffer.isView(thing) && !types.isDataView(thing)) {
    attempt(held, () => { held.push(detached?.call(bufferOf?.call(thing))); });
  }

  return held;
}

/** Weak, so that naming a value does not keep it. */
const names = new WeakMap<Thing | symbol, string>();
let named = 0;

/** A name for an object or symbol, given the first time it is seen. It stays the same in every run for one that outlives a run. */
function nameOf(key: Thing | symbol): string {
  // In letters: a change of digits alone can pass for a later time.
  const name = names.get(key) ?? String(named++).replaceAll(/\d/g, (digit) => "abcdefghij".charAt(Number(digit)));
  names.set(key, name);

  return name;
}

/** `Symbol.for` gives the same symbol for a key everywhere, and no weak map takes it. */
function nameOfSymbol(symbol: symbol): string {
  const key = Symbol.keyFor(symbol);

  return key === undefined ? nameOf(symbol) : `registered ${key}`;
}

/** Marks the place that says which object or symbol something is, where its place says what it looks like. */
const WHICH = " is";

function partsOf(thing: Thing): Array<Part> {
  if (types.isProxy(thing)) {
    return [];
  }

  const labels = new Map<string, number>();

  const own = Reflect.ownKeys(thing).flatMap((key) => {
    const property = Reflect.getOwnPropertyDescriptor(thing, key);

    if (!property) {
      return [];
    }

    // Symbols can share a description.
    const name = inspect(key, IN_FULL);
    const count = (labels.get(name) ?? 0) + 1;
    labels.set(name, count);
    const label = count === 1 ? name : `${name} ${count}`;

    return [{ label, property }, ...(isSymbol(key) ? [{ label: `${label} key`, property: { value: key } }] : [])];
  });

  return [...own, ...heldBy(thing).map((value, i) => ({ label: `holds ${i}`, property: { value } }))];
}

/** What is at each place in the values. Values that differ in anything stored differ here too. */
export function printed(values: ReadonlyArray<unknown>): Map<string, string> {
  const found = new Map<string, string>();
  const seen = new Map<Thing, string>();
  const left = partsOf(values).map((part) => ({ ...part, parent: "" }));

  // Grows as it goes.
  for (const { label, property, parent } of left) {
    const value: unknown = property.value;
    const place = placeOf(parent, label);

    if (!Object.hasOwn(property, "value")) {
      found.set(place, "computed");
    } else if (!isThing(value)) {
      found.set(place, inspect(value, IN_FULL));

      if (isSymbol(value)) {
        found.set(place + WHICH, nameOfSymbol(value));
      }
    } else if (seen.has(value)) {
      found.set(place, `same as ${seen.get(value)}`);
    } else {
      const within = digest(place);
      seen.set(value, within);
      found.set(place, `a ${kindOf(value)}`);
      found.set(place + WHICH, nameOf(value));

      for (const part of partsOf(value)) {
        left.push({ ...part, parent: within });
      }
    }
  }

  return found;
}
