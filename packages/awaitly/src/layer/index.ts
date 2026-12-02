/**
 * Layer: build services from plain factories, in explicit groups. Exported from the root `awaitly` entry.
 *
 *   const app = Layer.empty
 *     .add({ tracks: createTracks })                     // group 1
 *     .add({ users: createUsers, billing: createBilling }); // group 2, built concurrently
 *   const built = await app.build({ db, stripe });
 *
 * Factories are plain `(deps, scope) => service`. Each group sees what you pass to
 * build() plus every earlier group, never its own group or a later one, so the
 * construction order is the order you wrote. What a group needs and no earlier
 * group provides becomes a requirement of build().
 *
 * Compile errors, at the .add() that causes them:
 * - a service needed by an earlier group: add it before its consumer
 * - a service that needs another one from its own group: move that one to an earlier .add()
 * - a name that is already added, or "close"
 * - an earlier service whose type doesn't match what this group declares
 *
 * Policies:
 * - Startup: groups run in order; services in a group run concurrently. Every
 *   service in a failing group is allowed to finish, so its cleanup is known.
 * - Failure: a thrown factory becomes LAYER_THREW; a factory may also return an
 *   err Result, whose error joins build()'s error union. With several failures in
 *   one group, the first in key order is returned.
 * - Cleanup order: later groups before earlier ones; within a group, services in
 *   reverse key order; each service's own callbacks in reverse of registration.
 *   Deterministic, so not the timing-dependent order concurrent factories
 *   registered in. Every callback runs, even when some throw.
 *   close() returns a Result and never throws; concurrent calls share one run.
 *   When a failed build's cleanup also fails, the build error is returned and the
 *   cleanup failure is on the Err's `cause` as a LayerCleanupError.
 */
import { errAny, ok, type AsyncResult, type Result } from "../core";
import { isDepResultShaped } from "../core/bound-steps";
export interface LayerScope {
  onClose(fn: () => void | Promise<void>): void;
}
export type LayerThrewError = { type: "LAYER_THREW"; service: string; cause: unknown };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFactory = (deps: any, scope: LayerScope) => unknown;
type Factories = Record<string, AnyFactory>;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

// Distributive, so a factory returning `1 | err(...)` yields service 1 and error E, as at runtime.
// A `{ ok: boolean; value }` object is unwrapped at runtime when ok is true, like any dep (isDepResultShaped),
// so its type is honest about both outcomes. To keep such an object as the service, return ok(service).
type UnwrapOk<R> = R extends { ok: true; value: infer T } ? T
  : R extends { ok: false; error: unknown } ? never
  : R extends { ok: boolean; value: infer T } ? T | R
  : R;
// Same detector as runtime: any boolean `ok` with an `error` can fail with that error.
type UnwrapErr<R> = R extends { ok: false; error: infer E } ? E : R extends { ok: boolean; error: infer E } ? E : never;
type ServiceOf<F extends AnyFactory> = UnwrapOk<Awaited<ReturnType<F>>>;
type ErrorOf<F extends AnyFactory> = UnwrapErr<Awaited<ReturnType<F>>>;
// {} not unknown, also for an `unknown`/`any` parameter: unknown would absorb the union in Needs and hide every requirement.
// NonNullable: a defaulted parameter (`({ port = 3000 } = {})`) is typed `T | undefined`, and undefined would poison the intersection.
/** Named keys only: an index signature (`Record<string, unknown>`) names no specific requirement. */
type KnownKeys<T> = { [K in keyof T as string extends K ? never : number extends K ? never : symbol extends K ? never : K]: T[K] };
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type NeedsOf<F extends AnyFactory> = Parameters<F> extends [] ? {} : unknown extends Parameters<F>[0] ? {} : KnownKeys<NonNullable<Parameters<F>[0]>>;

export type ServicesOf<F extends Factories> = { [K in keyof F]: ServiceOf<F[K]> };
type Needs<F extends Factories> = UnionToIntersection<{ [K in keyof F]: NeedsOf<F[K]> }[keyof F]>;
type Errors<F extends Factories> = { [K in keyof F]: ErrorOf<F[K]> }[keyof F];

/** Reported where the layer is defined, as a missing property whose name is the message. */
type Checked<Problem extends string> = [Problem] extends [never] ? unknown : { [P in Problem]: P };

type Cleanup = Array<() => void | Promise<void>>;

/** Runs every callback, last service first and each service's last registration first, even when some throw. */
async function drain(stacks: Cleanup[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (let stack = stacks.pop(); stack; stack = stacks.pop()) {
    while (stack.length) {
      try { await stack.pop()!(); } catch (e) { failures.push(e); }
    }
  }
  return failures;
}

export type LayerCleanupError = { type: "LAYER_CLEANUP_FAILED"; errors: unknown[] };
export type LayerError = LayerThrewError;

type Msg<S extends string> = `awaitly Layer: ${S}`;
type AddProblem<Out, In, G extends Factories> =
  | { [K in keyof G & keyof Out]: Msg<`service "${K & string}" is already added`> }[keyof G & keyof Out]
  | { [K in keyof G & keyof In]: Msg<`service "${K & string}" is needed by an earlier group; add it before its consumer`> }[keyof G & keyof In]
  | { [K in keyof G]: { [N in keyof NeedsOf<G[K]> & keyof G]:
      Msg<`service "${K & string}" needs "${N & string}" from its own group; add "${N & string}" in an earlier .add()`> }[keyof NeedsOf<G[K]> & keyof G] }[keyof G]
  | { [K in keyof Needs<G> & keyof Out]: Out[K] extends Needs<G>[K] ? never
      : Msg<`service "${K & string}" does not match the type its consumers declare`> }[keyof Needs<G> & keyof Out]
  | ("close" extends keyof G ? Msg<'"close" is reserved'> : never);

export type Built<Out> = Simplify<Out> & { close(): AsyncResult<void, LayerCleanupError> };

export interface Layer<Out, E, In> {
  /** A new layer with one more group; this one is unchanged. */
  add<G extends Factories>(group: G & Checked<AddProblem<Out, In, G>>): Layer<
    // Dropping keyof G changes nothing in valid code (the ordering rules forbid the overlap); after a
    // mistake it keeps build() from repeating the error the .add() already reports.
    Out & ServicesOf<G>, E | Errors<G>, Omit<In, keyof G> & Omit<Needs<G>, keyof Out | keyof G>
  >;
  /** Builds fresh services on every call. */
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- "every requirement is optional"
  build(...deps: {} extends Simplify<In> ? [deps?: Simplify<In>] : [deps: Simplify<In>]): AsyncResult<Built<Out>, E | LayerError>;
}

type Outcome = { result: Result<unknown, unknown>; cleanup: Cleanup };

/**
 * One cleanup stack per service, kept for the whole build: a callback registered later (a resource
 * opened on first use) joins its own service's stack, so shutdown order stays grouped by service.
 */
function scopeFor(cleanup: Cleanup, closing: { started: boolean }): LayerScope {
  return {
    onClose(fn) {
      // close() has started: run it now. Its error has no Result left to report to.
      if (closing.started) void Promise.resolve().then(fn).catch(() => undefined);
      else cleanup.push(fn);
    },
  };
}

/** Every property a value exposes, including getters on its prototype chain (a class instance). */
function readAll(deps: object | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (let o = deps; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Object.getOwnPropertyNames(o)) {
      if (key !== "constructor" && !Object.hasOwn(out, key)) out[key] = (deps as Record<string, unknown>)[key];
    }
  }
  return out;
}

async function runFactory(group: Factories, name: string, view: object, closing: { started: boolean }): Promise<Outcome> {
  const cleanup: Cleanup = [];
  try {
    const made = await group[name](view, scopeFor(cleanup, closing));
    return { result: isDepResultShaped(made) ? made : ok(made), cleanup };
  } catch (cause) {
    return { result: errAny({ type: "LAYER_THREW", service: name, cause }), cleanup };
  }
}

function make(groups: readonly Factories[]): Layer<never, never, never> {
  return {
    add: (group: Factories) => make([...groups, group]),
    async build(deps?: object) {
      const services: Record<string, unknown> = Object.create(null);
      const stacks: Cleanup[] = [];
      const closingState = { started: false };
      const infra = readAll(deps);
      let closing: Promise<Result<void, LayerCleanupError>> | undefined;
      const close = () => (closing ??= (closingState.started = true, drain(stacks)).then((errors) =>
        errors.length ? errAny({ type: "LAYER_CLEANUP_FAILED" as const, errors }) : ok(undefined)));

      for (const group of groups) {
        // One frozen snapshot per group: build() deps plus earlier groups, nothing else.
        const view = Object.freeze(Object.assign(Object.create(null), infra, services));
        const names = Object.keys(group);
        const outcomes = await Promise.all(names.map((name) => runFactory(group, name, view, closingState)));
        let failure: Result<unknown, unknown> | undefined;
        outcomes.forEach(({ result, cleanup }, i) => {
          stacks.push(cleanup); // key order, so cleanup order doesn't depend on timing
          if (result.ok) services[names[i]] = result.value;
          else failure ??= result;
        });
        if (failure && !failure.ok) {
          const closed = await close();
          return closed.ok ? failure : errAny(failure.error, { cause: closed.error });
        }
      }
      return ok(Object.assign(Object.create(null), services, { close }));
    },
  } as unknown as Layer<never, never, never>;
}

// PURE so apps that never use Layer don't keep this call: dist is one bundled file.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export const Layer: { readonly empty: Layer<{}, never, {}> } = { empty: /* @__PURE__ */ make([]) as never };
