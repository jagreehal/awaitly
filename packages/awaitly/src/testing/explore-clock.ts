/**
 * A clock for `exploreWorkflow` that covers every order timers can fire in.
 *
 * A dep call can take any time, and a jittered retry delay any time in its range,
 * so a run has no single "next timer". The clock keeps what must hold between
 * the moments of a run ("at least 100 ms after", "at most 125 ms after"), and
 * offers each timer that could fire next while all of it still holds.
 *
 * Two things need a number, not a range. `now()` is a choice between the earliest
 * and latest the moment can be, and settles it. A jittered delay is reported
 * before its timer fires, so `delays()` works out afterwards what it could have
 * been, for the explorer to report or try on another run.
 */

import { resolveOnAbort } from "../clock";
import type { Clock, DelayRange } from "../clock";

/** One thing that can happen next while the workflow waits. */
export interface Move {
  label: string;
  /** Tells apart moves that share a label, the same way in every run. */
  id: string;
  /** The promise, if any, ends when all the move does is done. */
  take: () => void | Promise<void>;
}

/** Something the workflow waits on, and what can happen to it next. */
export interface Held<T> {
  value: T;
  moves: () => Array<Move>;
}

/**
 * Moment `to` comes at least `gap` ms after moment `from`, or more than that when `strict`.
 * A negative gap says how much earlier it may come.
 */
interface Gap {
  from: number;
  to: number;
  gap: number;
  strict?: boolean;
}

interface Timer {
  id: number;
  /** The moment it was started */
  start: number;
  min: number;
  max: number;
  /** The last moment it was still waiting */
  waiting: number;
  /** The last moment it must fire later than, not with */
  after: number;
  /** The moment it fired */
  fired?: number;
  fire: () => void;
}

/** The least time between two moments that are not the same. */
const INSTANT = 1e-3;

/** What a clock can show, so what reported times use when the path leaves room for it. */
const MILLISECOND = 1;

/** How long a timer takes: whole milliseconds, at least one. */
const whole = (ms: number): number => Math.trunc(ms) || MILLISECOND;

/** How late a moment is when nothing limits it: long enough to pass any expiry. */
const LATE = 365 * 24 * 60 * 60 * 1000;

/** The earliest each moment can be with `apart` ms between different ones, or undefined when the gaps contradict each other. */
function earliest(gaps: ReadonlyArray<Gap>, moments: number, apart = INSTANT): Array<number> | undefined {
  const at = Array.from({ length: moments }, () => 0);

  for (let round = 0; round <= moments; round++) {
    let moved = false;

    for (const { from, to, gap, strict } of gaps) {
      const soonest = at[from] + gap + (strict === true ? apart : 0);

      if (soonest > at[to] + INSTANT / 10) {
        at[to] = soonest;
        moved = true;
      }
    }

    if (!moved) {
      return at;
    }
  }

  return undefined;
}

/** The longest `moment` can come after `since`, or Infinity. */
function longest(gaps: ReadonlyArray<Gap>, [since, moment]: [since: number, moment: number], apart = INSTANT): number {
  const moments = Math.max(...gaps.flatMap((g) => [g.from, g.to]), since, moment) + 1;
  const back = Array.from({ length: moments }, (_, m) => (m === moment ? 0 : -Infinity));

  for (let round = 0; round < moments; round++) {
    for (const { from, to, gap, strict } of gaps) {
      back[to] = Math.max(back[to], back[from] + gap + (strict === true ? apart : 0));
    }
  }

  return -back[since];
}

/** What bounds a wait: the gaps that hold, and the least time between two moments that are not the same. */
interface Limits {
  within: ReadonlyArray<Gap>;
  apart: number;
}

/** `moment` comes before the last time `timer` can fire, or with it unless `strict`. */
const before = (moment: number, timer: Timer, strict: boolean): Gap => ({
  from: moment,
  to: timer.start,
  gap: -timer.max,
  strict,
});

const describe = ({ min, max }: Timer): string => (min === max ? `${min} ms` : `${min}–${max} ms`);

export interface HeldClock extends Held<Clock> {
  /** A dep was called. Returns how it can settle at a later stop, or undefined while a timer has to fire first. */
  called: () => () => (() => void) | undefined;
  /** Whether something waits for a timer that never fires. */
  isEndless: () => boolean;
  /** The run is over: later reads of the time choose nothing. */
  close: () => void;
  /** For each jittered wait, in order, delays that fit what happened. */
  delays: () => Fitting;
}

export interface Fitting {
  /** What to report: these agree with the times the clock showed */
  likely: Array<number>;
  shortest: Array<number>;
  longest: Array<number>;
  /** The shortest and longest each delay can be on its own */
  ends: Array<DelayRange>;
  /** Whether the delays reported during the run fit too */
  reported: boolean;
}

export interface ClockOptions {
  onSleep: (range: DelayRange) => void;
  choose: (moves: Array<Move>) => Move;
  /** What to report for a jittered delay. Its timer can still fire at any time in the range. */
  pickDelay: (range: DelayRange) => number;
  /** Whether the workflow acts on the delays reported */
  acts: boolean;
}

/** A clock that stands still until one of its timers is taken as a move. */
export function holdClock({ onSleep, choose, pickDelay, acts }: ClockOptions): HeldClock {
  const timers = new Set<Timer>();
  /** Those that last until they are aborted, so they are never a move */
  const endless = new Set<Timer>();
  /** Every jittered delay reported, with the timer that waited for it. */
  const picked = new Map<DelayRange, { delay: number; timer?: Timer }>();
  let closed = false;
  let gaps: Array<Gap> = [];
  /** The latest moment: 0 is the start of the run. */
  let last = 0;
  let started = 0;

  const holds = (more: ReadonlyArray<Gap>): boolean => earliest([...gaps, ...more], last + 2) !== undefined;

  /** What it means for `timer` to fire as the next moment. */
  const firing = (timer: Timer): Array<Gap> => [
    { from: last, to: last + 1, gap: 0 },
    { from: timer.start, to: last + 1, gap: timer.min },
    { from: timer.after, to: last + 1, gap: 0, strict: timer.after !== timer.start },
    before(last + 1, timer, false),
  ];

  /** The gaps for `timer` to fire first, or undefined when it cannot. Timers due together fire oldest first. */
  const first = (timer: Timer): Array<Gap> | undefined => {
    const others = [...timers].filter((other) => other !== timer);
    const added = [...firing(timer), ...others.map((other) => before(last + 1, other, other.id < timer.id))];

    return holds(added) ? added : undefined;
  };

  const advance = (added: ReadonlyArray<Gap>) => {
    gaps = [...gaps, ...added];
    last += 1;
  };

  /** The timers still waiting saw this moment pass. They can still be due at it, but not one older than a timer that fired. */
  const outlive = (fired?: Timer) => {
    for (const timer of timers) {
      timer.waiting = last;

      if (fired && timer.id < fired.id) {
        timer.after = last;
      }
    }
  };

  /** Each timer that could fire next. */
  const candidates = (): Array<{ timer: Timer; added: Array<Gap> }> =>
    [...timers].flatMap((timer) => {
      const added = first(timer);

      return added ? [{ timer, added }] : [];
    });

  /**
   * The gaps for a dep called at moment `since` to settle next, or undefined when it cannot.
   * It settles before the next timer is due. One that takes no time can settle while
   * a timer is due, but not if it was called before the moment it is now.
   */
  const settling = (since: number): Array<Gap> | undefined => {
    const next: Gap = { from: last, to: last + 1, gap: 0 };
    const until = (strict: boolean): Array<Gap> => [next, ...[...timers].map((timer) => before(last + 1, timer, strict))];
    const atOnce: Array<Gap> = [...until(false), { from: last + 1, to: since, gap: 0 }];
    const later = until(true);

    const withTimer = [...timers].some((timer) => holds([...atOnce, { from: timer.start, to: last + 1, gap: timer.max }]));

    if (!withTimer) {
      return holds(later) ? later : undefined;
    }

    return holds(later) ? until(false) : atOnce;
  };

  /** Only this one, even when others are due: all it leads to comes before the next timer, as in a real event loop. */
  const fire = (timer: Timer, added: ReadonlyArray<Gap>) => {
    advance(added);
    timer.fire();
    outlive(timer);
  };

  /** What it means for `timer` to last exactly `delay`. */
  const lasting = ({ start, fired, waiting, after }: Timer, delay: number): Array<Gap> =>
    fired === undefined
      ? [{ from: waiting, to: start, gap: -delay }, { from: after, to: start, gap: -delay, strict: after !== start }]
      : [{ from: start, to: fired, gap: delay }, { from: fired, to: start, gap: -delay }];

  /** The gaps, and what they are when each timer lasts as long as was reported. */
  const withReported = (): Array<Gap> => [
    ...gaps,
    ...[...picked.values()].flatMap(({ delay, timer }) => (timer ? lasting(timer, delay) : [])),
  ];

  /** A time for each moment, with every dep call as quick as it can be. */
  const times = (from: ReadonlyArray<Gap> = gaps): Array<number> =>
    earliest(from, last + 1, MILLISECOND) ?? earliest(from, last + 1) ?? [0];

  /** A choice between two values the workflow is about to see. */
  const either = (...values: Array<[value: number, label: string]>): number => {
    let [[seen]] = values;

    void choose(
      values.map(([value, label]) => ({
        label,
        id: label,
        take() {
          seen = value;
        },
      }))
    ).take();

    return seen;
  };

  /** The least and most a jittered wait can have lasted, with `apart` ms between different moments. */
  const bounds = ({ start, fired, waiting, after, min, max }: Timer, { within, apart }: Limits): DelayRange => {
    if (fired === undefined) {
      // One that had to fire later than the last moment lasted longer than it was seen to wait.
      const waited = -longest(within, [waiting, start], apart);
      const least = after === waiting && after !== start ? Math.floor(waited + INSTANT / 2) + MILLISECOND : Math.ceil(waited - INSTANT / 2);

      return { min: Math.max(min, Math.min(max, least)), max };
    }

    return { min: -longest(within, [fired, start], apart), max: longest(within, [start, fired], apart) };
  };

  /** One delay for each jittered wait that all fit together, each as near to `end` as the ones before it allow. */
  const together = (end: "min" | "max"): Array<number> => {
    const apart = earliest(gaps, last + 1, MILLISECOND) ? MILLISECOND : INSTANT;
    let within = gaps;

    return [...picked].map(([range, { timer }]) => {
      if (!timer) {
        return range[end];
      }

      const delay = bounds(timer, { within, apart })[end];
      within = [...within, ...lasting(timer, delay)];

      return delay;
    });
  };

  /** The delays when every dep call is as quick as it can be, which is the time the clock shows. */
  const likely = (): Array<number> => {
    const at = times();

    return [...picked].map(([range, { timer }]) => {
      if (!timer) {
        return range.min;
      }

      // One that never fired was longer than it was seen to wait, or due together with what stopped it.
      const waited = timer.fired === undefined ? at[timer.waiting] + MILLISECOND : at[timer.fired];

      return Math.max(timer.min, Math.min(timer.max, waited - at[timer.start]));
    });
  };

  /** The whole milliseconds at each end of what a wait can have lasted, whatever the others did. */
  const ends = (): Array<DelayRange> =>
    [...picked].map(([range, { timer }]) => {
      const { min, max } = timer ? bounds(timer, { within: gaps, apart: INSTANT }) : range;

      return { min: Math.ceil(min - INSTANT / 2), max: Math.floor(max + INSTANT / 2) };
    });

  const now = (): number => {
    // The workflow has seen the delays, so the time agrees with them when it can.
    const reported = withReported();
    const agreed = acts && earliest(reported, last + 1) ? reported : gaps;
    const first = times(agreed)[last];
    const bound = longest(agreed, [0, last]);
    const late = bound === Infinity ? first + LATE : Math.floor(bound);

    if (closed || late - first < 1) {
      return first;
    }

    const time = either([first, `clock at ${first} ms`], [late, `clock at ${bound === Infinity ? "any later time" : `${late} ms`}`]);
    gaps = [...gaps, { from: 0, to: last, gap: time }, { from: last, to: 0, gap: -time }];

    return time;
  };

  return {
    value: {
      now,
      pickDelay(range) {
        if (closed) {
          return range.min;
        }

        const delay = pickDelay(range);
        picked.set(range, { delay });

        return delay;
      },
      sleep(ms, signal, range) {
        const min = whole(range?.min ?? ms);
        const max = whole(range?.max ?? ms);
        const reported = range && picked.get(range);

        // The delay picked decides: at 0 ms there is no timer.
        return resolveOnAbort(ms, signal, (resolve) => {
          const timer: Timer = {
            id: started++,
            start: last,
            min,
            max,
            waiting: last,
            after: last,
            fire() {
              timer.fired = last;
              timers.delete(timer);
              resolve();
            },
          };

          if (min === Infinity) {
            endless.add(timer);
          } else {
            timers.add(timer);

            if (reported) {
              reported.timer = timer;
            }
          }

          onSleep({ min, max });

          return {
            cancel() {
              timers.delete(timer);
              endless.delete(timer);
            },
          };
        });
      },
    },
    called() {
      const since = last;

      return () => {
        const added = settling(since);

        return added && (() => { advance(added); outlive(); });
      };
    },
    isEndless: () => endless.size > 0,
    close() {
      closed = true;
    },
    delays: () => ({
      likely: likely(),
      shortest: together("min"),
      longest: together("max"),
      ends: ends(),
      reported: earliest(withReported(), last + 1) !== undefined,
    }),
    moves() {
      const next = candidates();

      return next.map(({ timer, added }) => ({
        label: next.length === 1 ? "time passes" : `time passes (${describe(timer)})`,
        id: `time passes (timer ${timer.id + 1})`,
        take() {
          fire(timer, added);
        },
      }));
    },
  };
}
