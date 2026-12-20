/**
 * Processes that can crash while `exploreWorkflow` runs them.
 *
 * A crash cannot stop code that is already running, so it cuts it off instead:
 * every dep call, shared call and timer of a crashed process fails, then and
 * from then on. The code unwinds without reaching anything outside it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Clock } from "../clock";
import type { Held, Move } from "./explore-clock";

interface Process {
  crash: AbortController;
  /** How many dep calls, shared calls and timers it is waiting on */
  waiting: number;
  /** How many times it asked for something after it crashed */
  refused: number;
  /** Whether a `shared` call was the last thing it waited on */
  endsShared: boolean;
}

const current = new AsyncLocalStorage<Process>();

/** Past this, a crashed process is looping on its failures, and is left waiting instead. */
const MOST_REFUSALS = 1000;

const crashError = (): Error => new Error("exploreWorkflow: the process crashed");

function refuse(process: Process): Promise<never> {
  process.refused += 1;

  return process.refused > MOST_REFUSALS ? new Promise(() => {}) : Promise.reject(crashError());
}

/** Whether the code asking belongs to a process that has crashed. */
export const hasCrashed = (): boolean => current.getStore()?.crash.signal.aborted === true;

const uninterrupted = new AsyncLocalStorage<true>();

/** Run a `shared` method. The search waits for it, so it cannot wait for the search. */
export function atOnce<T>(act: () => T): T {
  const process = current.getStore();

  if (process) {
    process.endsShared = true;
  }

  return uninterrupted.run(true, act);
}

/** Whether the code asking is part of a `shared` method. */
export const isAtOnce = (): boolean => uninterrupted.getStore() === true;

/** Do something for the process asking, or fail when it has crashed. */
export async function unlessCrashed<T>(act: () => Promise<T>): Promise<T> {
  const process = current.getStore();

  if (!process) {
    return act();
  }

  if (hasCrashed()) {
    return refuse(process);
  }

  process.waiting += 1;
  process.endsShared = false;

  try {
    return await act();
  } finally {
    process.waiting -= 1;
  }
}

/** Call `stop` if the process asking crashes. Returns how to take that back. */
export function onCrash(stop: (error: Error) => void): () => void {
  const signal = current.getStore()?.crash.signal;
  const crash = () => { stop(crashError()); };

  signal?.addEventListener("abort", crash, { once: true });

  return () => { signal?.removeEventListener("abort", crash); };
}

/** `clock`, for processes that can crash: their timers stop with them. */
export const crashableClock = (clock: Clock): Clock => ({
  now: () => (hasCrashed() ? 0 : clock.now()),
  pickDelay: (range) => (hasCrashed() ? range.min : (clock.pickDelay?.(range) ?? range.min)),
  sleep: (ms, signal, range) =>
    unlessCrashed(() => {
      const crash = current.getStore()?.crash.signal;

      return clock.sleep(ms, crash && signal ? AbortSignal.any([signal, crash]) : (crash ?? signal), range);
    }),
});

/**
 * Run a process. It can crash once, at any point where it waits for a dep, the clock or a `shared` call, and then runs
 * again from the start. When a `shared` call is the last thing it does, it can also crash once that is done.
 */
export type Crashable = <T>(start: () => PromiseLike<T>) => Promise<T>;

interface HeldProcesses extends Held<Crashable> {
  /** Start the processes that crashed again. Returns whether there were any. */
  restart: () => boolean;
  /** How a process that has done everything can end: as it is, or with a crash before anyone hears of it. */
  ending: () => Array<Move> | undefined;
}

export function holdProcesses(onEnding: () => void): HeldProcesses {
  const running = new Map<Process, Move>();
  const ending: Array<Array<Move>> = [];
  const crashed: Array<() => void> = [];
  let started = 0;

  return {
    // One started inside another goes when that one crashes.
    value: <T>(start: () => PromiseLike<T>) => unlessCrashed(async () => {
      started += 1;
      const process: Process = { crash: new AbortController(), waiting: 0, refused: 0, endsShared: false };
      const { signal } = process.crash;
      const name = `process ${started}`;

      const ended = await new Promise<(() => T) | undefined>((resolve) => {
        const crash: Move = {
          label: "crash",
          id: `crash (${name})`,
          take() {
            running.delete(process);
            crashed.push(() => { resolve(undefined); });
            process.crash.abort();
          },
        };

        running.set(process, crash);

        onCrash((error) => {
          running.delete(process);
          process.crash.abort();
          resolve(() => { throw error; });
        });

        // What a crashed process ends with is lost.
        const unlessLost = (end: () => void) => {
          const finish = () => {
            running.delete(process);
            end();
          };

          if (signal.aborted) {
            return;
          }

          if (process.endsShared) {
            ending.push([{ label: "", id: `end (${name})`, take: finish }, crash]);
            onEnding();
          } else {
            finish();
          }
        };

        current.run(process, async () => start()).then(
          (result) => { unlessLost(() => { resolve(() => result); }); },
          (error: unknown) => { unlessLost(() => { resolve(() => { throw error; }); }); }
        );
      });

      return ended ? ended() : start();
    }),
    moves: () => [...running].flatMap(([{ waiting }, crash]) => (waiting > 0 ? [crash] : [])),
    ending: () => ending.shift(),
    restart() {
      const again = crashed.splice(0);

      for (const start of again) {
        start();
      }

      return again.length > 0;
    },
  };
}
