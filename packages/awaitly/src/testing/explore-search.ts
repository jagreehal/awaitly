/**
 * The choices that make up a path, and the order `exploreWorkflow` tries them in.
 */

import type { DelayRange } from "../clock";
import type { Fitting, Move } from "./explore-clock";

interface Option {
  label: string;
  /** Tells apart options that share a label. Stands in for the label where they do. */
  id: string;
}

/** What the workflow did up to a choice: for each kind of thing, what was different about each one, in order. */
type Seen = ReadonlyMap<string, ReadonlyArray<Facts>>;

/** What sets one thing the workflow did apart, by where it is in it. */
export type Facts = ReadonlyMap<string, string>;

/** A delay a retry could report. */
interface DelayOption extends Option {
  delay: number;
}

/** A point where the workflow waited or asked for a value: the options it had, and the one taken. */
export interface Choice {
  options: ReadonlyArray<Option>;
  index: number;
  seen: Seen;
}

const idsOf = (options: Choice["options"]): Array<string> => options.map((o) => o.id);

const sameOptions = (before: Choice["options"], now: Choice["options"]): boolean =>
  before.length === now.length && before.every(({ id }, i) => id === now[i].id);

/** A dep or outcome name for a label. In quotes when it has a character that labels, paths and messages use themselves. */
export const written = (name: string): string => (/[(),"→]/.test(name) ? JSON.stringify(name) : name);

const nameOf = ({ options, index }: Choice): string => {
  const { label, id } = options[index];

  return options.filter((o) => o.label === label).length > 1 ? id : label;
};

/** An option without a label is one where nothing happens. */
export const pathOf = (taken: ReadonlyArray<Choice>): string => taken.flatMap((c) => nameOf(c) || []).join(" → ");

const notDeterministic = (difference: string): Error =>
  new Error(`the workflow is not deterministic: after the same path, ${difference}`);

const couldTake = (before: Choice, now: string): Error =>
  notDeterministic(`one run could take [${idsOf(before.options).join(", ")}] and the next ${now}`);

/** Each value with how many times it came before, which makes every one unique. */
const numbered = (values: ReadonlyArray<string>): Array<string> =>
  values.map((value, i) => `${values.slice(0, i).filter((v) => v === value).length} ${value}`);

const withoutDigits = (value: string): string => value.replaceAll(/\d/g, "");

/** Whether a value changed places with one unlike it. Values that differ only in digits can be times, which move when a run starts later. */
const displaced = (was: ReadonlyArray<string>, is: ReadonlyArray<string>): boolean =>
  was.some((value, i) => /[a-z]/i.test(value) && i < is.length && withoutDigits(value) !== withoutDigits(is[i]) && is.includes(value));

/** An ISO date or milliseconds since 1970: the next run can have the same one somewhere else. */
const isTime = (value: string): boolean => /\d{4}-\d{2}-\d{2}T\d{2}:|\b\d{13}\b/.test(value);

/** The values that `other` has too, in order. */
const inBoth = (list: ReadonlyArray<string>, other: ReadonlyArray<string>): Array<string> =>
  list.filter((value) => other.includes(value) && !isTime(value));

/** Whether the values both lists have come in another order. A value only one has is new in every run, such as a random id. */
function permuted(before: ReadonlyArray<string>, now: ReadonlyArray<string>): boolean {
  const [was, is] = [numbered(before), numbered(now)];
  const shared = inBoth(is, was);

  return displaced(was, is) || inBoth(was, is).some((value, i) => value !== shared[i]);
}

/** Whether the same things were done in another order. Compares a place at a time, because a call can have both new values and the same ones. */
function reordered(before: ReadonlyArray<Facts>, now: ReadonlyArray<Facts>): boolean {
  const places = new Set(before.flatMap((facts) => [...facts.keys()]));
  const at = (all: ReadonlyArray<Facts>, place: string) => all.map((facts) => facts.get(place) ?? "");

  return [...places].some((place) => permuted(at(before, place), at(now, place)));
}

/** One run's choices: those in `script` first, then the first option at every new one. */
export interface Replay {
  taken: ReadonlyArray<Choice>;
  /** The workflow did something, such as call a dep. Runs of one path have to do the same in the same order. */
  saw: (kind: string, what: Facts) => void;
  choose: (moves: Array<Move>) => Move;
  /** Like `choose`, for options that can still be added to. */
  pick: <T extends Option>(options: ReadonlyArray<T>) => T;
  /** Throws when the run ended with choices in the script left to take. */
  end: () => void;
}

export function replay(script: ReadonlyArray<Choice>): Replay {
  const taken: Array<Choice> = [];
  const seen = new Map<string, ReadonlyArray<Facts>>();

  const pick = <T extends Option>(options: ReadonlyArray<T>): T => {
    const choice = script.at(taken.length) ?? { options, index: 0, seen: new Map(seen) };

    for (const [kind, before] of choice.seen) {
      if (reordered(before, seen.get(kind) ?? [])) {
        throw notDeterministic(`two runs ${kind} in a different order`);
      }
    }

    const option = options.at(choice.index);

    if (option === undefined || !sameOptions(choice.options, options)) {
      throw couldTake(choice, `could take [${idsOf(options).join(", ")}]`);
    }

    taken.push(choice);

    return option;
  };

  return {
    taken,
    saw(kind, what) {
      seen.set(kind, [...(seen.get(kind) ?? []), what]);
    },
    choose: pick,
    pick,
    end() {
      const missed = script.at(taken.length);

      if (missed !== undefined) {
        throw couldTake(missed, "ended");
      }
    },
  };
}

/** The next untried path: the last choice with an option left takes it, and later choices start over. */
export function nextScript(taken: ReadonlyArray<Choice>): Array<Choice> | undefined {
  const script = [...taken];

  for (let last = script.pop(); last !== undefined; last = script.pop()) {
    if (last.index + 1 < last.options.length) {
      return [...script, { ...last, index: last.index + 1 }];
    }
  }

  return undefined;
}

const optionFor = (delay: number): DelayOption => ({
  label: `retry delay ${delay} ms`,
  id: `retry delay ${delay} ms`,
  delay,
});

/** A replay in which each jittered delay is a choice too. */
export interface DelayReplay extends Replay {
  pickDelay: (range: DelayRange) => number;
  /** Add the delays that fit this path to the options of the choices that led to it. */
  learn: (fitting: Fitting) => void;
}

/**
 * Replays for a workflow that acts on its retry delays. A choice starts with the
 * ends of the jitter's range. Each path then adds the shortest and longest delay
 * that fit its order, so an order only a delay in between allows is tried too.
 * The options grow in place: a choice's later options are reached after every
 * path below its earlier ones, which is when those paths have added theirs.
 */
export function delayReplays(): (script: ReadonlyArray<Choice>) => DelayReplay {
  const known = new Map<string, Array<DelayOption>>();

  return (script) => {
    const path = replay(script);
    const picks: Array<Array<DelayOption>> = [];

    return {
      ...path,
      pickDelay(range) {
        const at = JSON.stringify(path.taken.map((c) => c.options[c.index].id));
        const options = known.get(at) ?? [...new Set([range.min, range.max])].map((delay) => optionFor(delay));
        known.set(at, options);
        picks.push(options);

        return path.pick(options).delay;
      },
      learn({ ends }) {
        for (const [i, options] of picks.entries()) {
          for (const delay of [ends[i].min, ends[i].max]) {
            if (ends[i].min <= ends[i].max && options.every((o) => o.delay !== delay)) {
              options.push(optionFor(delay));
            }
          }
        }
      },
    };
  };
}
