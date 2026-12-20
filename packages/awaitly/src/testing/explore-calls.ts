/** Calls that stay pending until `exploreWorkflow` picks what each one does. */

import { AsyncLocalStorage } from "node:async_hooks";
import type { HeldClock, Move } from "./explore-clock";
import { atOnce, hasCrashed, isAtOnce, onCrash, unlessCrashed } from "./explore-process";
import { written } from "./explore-search";

/** One way a call can go. */
interface Ending<T> {
  /** Follows the call's name in the path */
  label?: string;
  settle: () => T | PromiseLike<T>;
}

export interface HeldCalls {
  hold: <T>(name: string, endings: () => Array<Ending<T>>) => Promise<T>;
  moves: () => Array<Move>;
}

export function holdCalls(called: HeldClock["called"]): HeldCalls {
  const pending = new Set<() => Array<Move>>();
  const counts = new Map<string, number>();

  return {
    hold<T>(name: string, endings: () => Array<Ending<T>>) {
      const count = (counts.get(name) ?? 0) + 1;
      counts.set(name, count);

      // A method can read what its caller put in an AsyncLocalStorage.
      const asCaller = AsyncLocalStorage.snapshot();

      return new Promise<T>((resolve, reject) => {
        const settling = called();
        let built: Array<Ending<T>> | undefined;

        const movesOf = (): Array<Move> => {
          // Built when the search asks, not here: an error thrown here would reach the workflow as the call's own.
          built ??= endings();
          const advance = settling();

          return advance
            ? built.map(({ label, settle }) => {
                const ending = label === undefined ? "" : ` ${written(label)}`;

                return {
                  label: `${written(name)}${ending}`,
                  id: `${written(name)} (call ${count})${ending}`,
                  take() {
                    advance();
                    pending.delete(movesOf);
                    forget();
                    const settled = new Promise<T>((done) => { done(asCaller(settle)); });
                    resolve(settled);

                    return settled.then(() => {}, () => {});
                  },
                };
              })
            : [];
        };

        pending.add(movesOf);

        const forget = onCrash((error) => {
          pending.delete(movesOf);
          reject(error);
        });
      });
    },
    moves: () => [...pending].flatMap((movesOf) => movesOf()),
  };
}

const isMethod = (member: unknown): member is (...args: Array<unknown>) => object => typeof member === "function";

type AsyncMember<M> = M extends (...args: Array<never>) => infer R ? (R extends PromiseLike<unknown> ? M : never) : M;

/** What `shared` takes: every method returns a promise, because each call has to wait its turn. */
export type Shareable<T> = { [K in keyof T]: AsyncMember<T[K]> };

/** Gives back `value` with each method call held until the search lets it happen. Nothing else happens until it is done. */
export type Share = <T extends object>(value: Shareable<T> & T) => T;

/** A stand-in to proxy, with nothing on it: for a read-only property, a proxy may only give back what its own target has. */
function standIn<T extends object>(value: T): T;
function standIn<T extends object>(value: T): Partial<T> {
  const empty: Partial<T> = {};
  Object.setPrototypeOf(empty, Reflect.getPrototypeOf(value));

  return empty;
}

/** Whether reading `key` runs code of the value's own. */
function isGetter<T extends object>(value: T, key: keyof T): boolean {
  for (let owner: object | null = value; owner; owner = Reflect.getPrototypeOf(owner)) {
    const property = Reflect.getOwnPropertyDescriptor(owner, key);

    if (property) {
      return property.get !== undefined;
    }
  }

  return false;
}

export const shareWith =
  ({ hold }: HeldCalls, onCall: (method: string, args: Array<unknown>) => void): Share =>
  <T extends object>(value: T) => {
    const none: Partial<T> = {};

    /** What `value` has under `key`, with a method made to wait its turn. */
    function read(key: keyof T & (string | symbol)) {
      // A getter can change the value, which a crashed process may not.
      if (hasCrashed() && isGetter(value, key)) {
        return undefined;
      }

      const member = value[key];

      // What every object has, such as `toString`, is not the value's own to share.
      if (!isMethod(member) || member === none[key]) {
        return member;
      }

      return (...args: Array<unknown>) => {
        if (isAtOnce()) {
          return member.apply(value, args);
        }

        return unlessCrashed(() => {
          const method = String(key);

          const done = hold(method, () => [
            { settle: () => atOnce(() => member.apply(value, args)) },
          ]);

          onCall(method, args);

          return done;
        });
      };
    }

    const write = (key: PropertyKey, next: T[keyof T]) => hasCrashed() || Reflect.set(value, key, next);

    return new Proxy(standIn(value), {
      has: (_target, key) => Reflect.has(value, key),
      ownKeys: () => Reflect.ownKeys(value),
      getOwnPropertyDescriptor(_target, key: keyof T & (string | symbol)) {
        const property = Reflect.getOwnPropertyDescriptor(value, key);

        return property && {
          ...property,
          ...("value" in property && { value: read(key) }),
          ...(property.get && { get: () => read(key) }),
          ...(property.set && { set: (next: T[typeof key]) => write(key, next) }),
          configurable: true,
        };
      },
      // What a crashed process sets or deletes does not get out.
      defineProperty: (_target, key, property) =>
        // A proxy may not have a property that is fixed when its own target does not.
        property.configurable !== false && (hasCrashed() || Reflect.defineProperty(value, key, property)),
      set: (_target, key, next: T[keyof T]) => write(key, next),
      deleteProperty: (_target, key) => hasCrashed() || Reflect.deleteProperty(value, key),
      get: (_target, key: keyof T & (string | symbol)) => read(key),
    });
  };
