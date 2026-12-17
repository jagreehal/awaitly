import { err, ok } from "../index";
import type { Err, Ok } from "../index";

type Shipping = {
  ship: { shipped: Ok<string>; down: Err<{ type: "DOWN" }> };
};

type Loading = {
  load: { ok: Ok<number> };
};

export const unused = (): never => {
  throw new Error("a real dep was called");
};

export const shipOutcomes = (): Shipping => ({
  ship: { shipped: ok("s"), down: err({ type: "DOWN" }) },
});

export const loads = (): Loading => ({ load: { ok: ok(1) } });

/** Gives each value in turn, so each run of a workflow gets another one. */
export function turns<T>(...values: Array<T>): () => T {
  let turn = 0;

  return () => values[turn++ % values.length];
}
