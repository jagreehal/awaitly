import type { JSONValue, WorkflowSnapshot } from "../persistence";
import { isText } from "./checkpoint";

/** What a checkpoint says about the order its steps started in. */
interface RecordedOrder {
  stepOrder: Array<string>;
  /** A fingerprint of each step's arguments: calls to one dep can change places and keep their keys. */
  stepArgs: Array<string | null>;
  /** Steps ran in parallel, or a failed one ran again, so the same code can start them in another order. */
  stepOrderVaries?: true;
}

/** A step that is not the one the checkpoint has in its place. */
export interface Drift {
  index: number;
  expected: string;
  actual: string;
}

interface StepOrder {
  /** Call before a step reads its stored value, which is not its own when this returns a drift. */
  check: (stepKey: string, fingerprint: string | null) => Drift | undefined;
  /** The step has its result. */
  settled: (stepKey: string) => void;
  /** The first drift. */
  drift: () => Drift | undefined;
  /** What to save with the next checkpoint. */
  record: () => RecordedOrder;
}

const listIn = (list: JSONValue | undefined): Array<string | null> =>
  Array.isArray(list) ? list.map((item) => (isText(item) ? item : null)) : [];

/** Compares the steps a run starts with those in the checkpoint it resumes from. */
export function followStepOrder(checkpoint: WorkflowSnapshot | null): StepOrder {
  const { stepOrder, stepArgs, stepOrderVaries } = checkpoint?.metadata ?? {};
  const before = listIn(stepOrder).map((key) => key ?? "");
  const argsBefore = listIn(stepArgs);
  const order: Array<string> = [];
  const args: Array<string | null> = [];
  const started = new Set<string>();
  let varies = stepOrderVaries === true;
  let first: Drift | undefined;

  const isStored = (stepKey: string): boolean => Object.hasOwn(checkpoint?.steps ?? {}, stepKey);

  const compare = (index: number, stepKey: string, fingerprint: string | null): Drift | undefined => {
    if (before[index] !== stepKey) {
      return { index, expected: before[index], actual: stepKey };
    }

    // A step that runs again can have other arguments.
    const saved = isStored(stepKey) ? (argsBefore.at(index) ?? null) : null;

    // Without a fingerprint on either side, nothing is known about the arguments.
    return saved === null || fingerprint === null || saved === fingerprint
      ? undefined
      : { index, expected: `${stepKey} (args ${saved})`, actual: `${stepKey} (args ${fingerprint})` };
  };

  return {
    check(stepKey, fingerprint) {
      varies ||= started.size > 0;
      started.add(stepKey);
      const index = varies ? before.indexOf(stepKey) : order.length;
      order.push(stepKey);
      args.push(fingerprint);

      // New since the checkpoint.
      if (!(index in before)) {
        return undefined;
      }

      const drift = compare(index, stepKey, fingerprint);
      first ??= drift;
      // Without a stored result it runs again, and what follows can depend on how it goes this time.
      varies ||= !isStored(stepKey);

      return drift;
    },
    settled: (stepKey) => { started.delete(stepKey); },
    drift: () => first,
    record() {
      if (!varies) {
        return before.length > order.length ? { stepOrder: before, stepArgs: argsBefore } : { stepOrder: [...order], stepArgs: [...args] };
      }

      /** A step that ran again has the arguments of this time. */
      const argsOf = (key: string, i: number): string | null => {
        const at = isStored(key) ? -1 : order.indexOf(key);

        return (at === -1 ? argsBefore.at(i) : args[at]) ?? null;
      };

      const added = order.flatMap((key, i) => (before.includes(key) ? [] : [i]));

      return {
        stepOrder: [...before, ...added.map((i) => order[i])],
        stepArgs: [...before.map((key, i) => argsOf(key, i)), ...added.map((i) => args[i])],
        stepOrderVaries: true,
      };
    },
  };
}
