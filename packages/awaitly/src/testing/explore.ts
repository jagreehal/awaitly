/**
 * Run a workflow down every path its deps can send it.
 *
 * Every dep call is held open. Whenever the workflow can do nothing more on its
 * own, one pending call settles with one of its declared outcomes, or a timer
 * that could be next fires. The search re-runs the workflow until each such choice has
 * been taken, so the workflow itself decides which paths exist.
 *
 * State that several workflows use waits its turn the same way, and a process
 * can crash and start again wherever it waits.
 */

import { scheduler } from "node:timers/promises";
import type { Clock } from "../clock";
import type { Err, Ok, Result, WorkflowEvent } from "../core";
import { holdCalls, shareWith } from "./explore-calls";
import type { HeldCalls, Share } from "./explore-calls";
import { holdClock } from "./explore-clock";
import type { ClockOptions, Fitting } from "./explore-clock";
import { printed } from "./explore-print";
import { crashableClock, hasCrashed, holdProcesses, isAtOnce, unlessCrashed } from "./explore-process";
import type { Crashable } from "./explore-process";
import { delayReplays, nextScript, pathOf, replay } from "./explore-search";
import type { Choice, Facts, Replay } from "./explore-search";
import type { ThrowOutcome } from "./index";

// =============================================================================
// Types
// =============================================================================

type DepOutcome = Result<unknown, unknown> | ThrowOutcome;

/** For each dep, the outcomes a call to it can have, by name. */
export type DepOutcomes = Record<string, Record<string, DepOutcome>>;

/** Deps that return the declared outcomes. */
export type ExploredDeps<O extends DepOutcomes> = {
  [K in keyof O]: (
    ...args: Array<unknown>
  ) => Promise<Extract<O[K][keyof O[K]], Ok<unknown> | Err<unknown>>>;
};

/** A dep call the workflow made. `outcome` is undefined when the run ended or its process crashed first. */
export type ExploredCall<O extends DepOutcomes> = {
  [K in keyof O]: { dep: K; args: Array<unknown>; outcome: keyof O[K] | undefined };
}[keyof O];

/** Pass `deps`, `clock` and `onEvent` to the workflow's run config. */
export interface ExploreContext<O extends DepOutcomes> {
  deps: ExploredDeps<O>;
  clock: Clock;
  onEvent: (event: WorkflowEvent<unknown, unknown>) => void;
  /**
   * Wrap state that several workflows use, or that outlives a crash, such as a store.
   * Each call to one of its async methods waits its turn, so other workflows can get in between calls.
   * The search waits for the method to finish, so it can do real I/O, but not wait for a dep, `clock` or another worker.
   * An object inside `value` is handed out as it is, so change state through the methods.
   * Two workers that use one wrapped store are one process to `durable.run`, which does not run an id twice at a time.
   * For two processes, wrap the same store once in each.
   */
  shared: Share;
  /**
   * Run a process that can crash once, wherever it waits or after a last `shared` call, and then starts again.
   * Calls it was waiting on are lost: their `outcome` stays undefined.
   */
  crashable: Crashable;
}

export interface ExploredRun<O extends DepOutcomes, R> {
  /** What happened, in order: `reserve held → charge declined → release released` */
  path: string;
  calls: Array<ExploredCall<O>>;
  result: R;
  events: Array<WorkflowEvent<unknown, unknown>>;
}

export interface ExploreOptions<O extends DepOutcomes, R> {
  /** Runs once for each path returned, straight after its run. Throw to fail it: the error names the path. */
  check?: (run: ExploredRun<O, R>) => void | Promise<void>;
  /** Throw when more paths than this exist. Default 1000. */
  maxRuns?: number;
}

type Run<R> = (context: ExploreContext<DepOutcomes>) => PromiseLike<R>;

// =============================================================================
// One run
// =============================================================================

type Named = Array<[name: string, outcome: DepOutcome]>;

/** What `dep` can return. Throws when that is nothing: a call to it could never settle. */
function outcomesOf(outcomes: DepOutcomes, dep: string): Named {
  const named = Object.entries(new Map(Object.entries(outcomes)).get(dep) ?? {});

  if (named.length === 0) {
    throw new Error(`exploreWorkflow: "${dep}" has no outcomes, so a call to it could never settle.`);
  }

  return named;
}

/** Each dep with a way to build fresh outcomes for one call. */
type Declared = ReadonlyMap<string, () => Named>;

function declare(outcomes: () => DepOutcomes): Declared {
  const first = outcomes();

  return new Map(
    Object.keys(first).map((dep) => {
      outcomesOf(first, dep);

      return [dep, () => outcomesOf(outcomes(), dep)];
    })
  );
}

/** Deps whose calls stay pending until one of their outcomes is taken. Each call gets fresh outcomes. */
function holdDeps(
  declared: Declared,
  { hold }: HeldCalls,
  onCall: (call: ExploredCall<DepOutcomes>) => void
): ExploredDeps<DepOutcomes> {
  const depOf = (dep: string, outcomes: () => Named) => (...args: Array<unknown>) =>
    unlessCrashed(async () => {
      const call: ExploredCall<DepOutcomes> = { dep, args, outcome: undefined };

      const settled = hold(dep, () =>
        outcomes().map(([name, value]) => ({
          label: name,
          settle() {
            call.outcome = name;

            return value;
          },
        }))
      );

      onCall(call);
      const outcome = await settled;

      if ("ok" in outcome) {
        return outcome;
      }

      throw outcome.error;
    });

  return Object.fromEntries([...declared].map(([dep, outcomes]) => [dep, depOf(dep, outcomes)]));
}

/** A macrotask later, everything the workflow could do on its own is done. */
const quiet = async (): Promise<false> => {
  // Fake timers replace `setImmediate` everywhere it can be imported from, which would stall the search. They leave this.
  await scheduler.yield();

  return false;
};

/** The workflow under test, with its deps' outcomes. */
interface Subject<R> {
  declared: Declared;
  run: Run<R>;
}

type RunRecord<R> = Omit<ExploredRun<DepOutcomes, R>, "path">;

interface Finished<R> {
  /** Throws what the run threw. */
  record: () => RunRecord<R>;
  /** The jittered delays that fit what happened */
  delays: Fitting;
}

/** Where a run's choices come from. */
type Choices = Pick<ClockOptions, "choose" | "pickDelay" | "acts"> & Pick<Replay, "saw">;

/** Run the workflow to its end, asking for a move each time it can only wait, and a value each time it needs one. */
async function runOnce<R>({ declared, run }: Subject<R>, { choose, pickDelay, acts, saw }: Choices): Promise<Finished<R>> {
  const calls: Array<ExploredCall<DepOutcomes>> = [];
  const events: Array<WorkflowEvent<unknown, unknown>> = [];
  let wake: (() => void) | undefined;

  // The workflow's own code can catch what these throw, so keep it to throw from here.
  const failed: Array<unknown> = [];

  const keep =
    <A, T>(ask: (about: A) => T) =>
    (about: A): T => {
      try {
        return ask(about);
      } catch (error) {
        failed.push(error);
        throw error;
      }
    };

  /** A `shared` method that waits for a dep or a timer would wait for ever: those move only once it is done. */
  const mustBeFree = keep((waitsFor: string) => {
    if (isAtOnce()) {
      throw new Error(`exploreWorkflow: a method passed to shared() waits for ${waitsFor}. Call it outside the method.`);
    }
  });

  const clock = holdClock({
    onSleep({ min, max }) {
      mustBeFree("a timer");
      saw("started timers", new Map([["range", `${min}–${max} ms`]]));
      wake?.();
    },
    choose: keep(choose),
    pickDelay: keep(pickDelay),
    acts,
  });

  const held = holdCalls(clock.called);
  const processes = holdProcesses(() => wake?.());

  const sawCall = (name: string, args: Array<unknown>) => {
    saw(`called "${name}"`, printed(args));
    wake?.();
  };

  const deps = holdDeps(declared, held, (call) => {
    mustBeFree(`"${call.dep}"`);
    calls.push(call);
    sawCall(call.dep, call.args);
  });

  const onEvent = (event: WorkflowEvent<unknown, unknown>) => {
    if (hasCrashed()) {
      return;
    }

    events.push(event);

    if (event.type === "step_start") {
      saw("started steps", new Map([["name", event.name ?? event.stepId]]));
    }
  };

  const running = Promise.resolve(run({
    deps,
    clock: crashableClock(clock.value),
    onEvent,
    shared: shareWith(held, sawCall),
    crashable: processes.value,
  }));

  const ended = running.then(() => true, () => true);

  const settled = running.then(
    (result) => () => result,
    (error: unknown) => () => {
      throw error;
    }
  );

  while (!(await Promise.race([ended, quiet()]))) {
    // What crashed has unwound by now.
    if (processes.restart()) {
      continue;
    }

    const ending = processes.ending();

    if (ending) {
      await choose(ending).take();
      continue;
    }

    const moves = [...held.moves(), ...clock.moves()];
    const crashes = processes.moves();

    // With nothing else to do, a crash is only a move when that could go on for ever. Real I/O takes another time in
    // each run, so a crash during it could not be replayed.
    if (moves.length > 0 || (crashes.length > 0 && clock.isEndless())) {
      await choose([...moves, ...crashes]).take();
    } else {
      // Waiting on something outside the deps and clock, such as real I/O.
      await Promise.race([ended, new Promise<void>((resolve) => { wake = resolve; })]);
    }
  }

  clock.close();

  if (failed.length > 0) {
    throw failed[0];
  }

  const result = await settled;
  // Copies: work the workflow left running can still call deps and report events.
  const seen = { calls: [...calls], events: [...events] };

  return { record: () => ({ ...seen, result: result() }), delays: clock.delays() };
}

// =============================================================================
// The search
// =============================================================================

/** Follow `path`, reporting the jittered delays given, or the shortest each could be. */
async function follow<R>(subject: Subject<R>, path: Replay, delays: Array<number> = []): Promise<Finished<R>> {
  const left = [...delays];
  const finished = await runOnce(subject, { choose: path.choose, saw: path.saw, pickDelay: (range) => left.shift() ?? range.min, acts: false });
  path.end();

  return finished;
}

/** An event without how long things took, which changes with the delay whatever the workflow does. */
const untimed = (event: WorkflowEvent<unknown, unknown>) => ({
  ...event,
  ts: 0,
  durationMs: 0,
  delayMs: 0,
  diagnostics: "diagnostics" in event ? { ...event.diagnostics, cumulativeDurationMs: 0 } : undefined,
});

/** Everything a run did, to compare with another. Undefined when it threw or went another way than `taken`. */
async function factsWith<R>(subject: Subject<R>, taken: ReadonlyArray<Choice>, delays: Array<number>): Promise<Facts | undefined> {
  const path = replay(taken);

  try {
    const { calls, events, result } = (await follow(subject, path, delays)).record();

    return path.taken.length === taken.length ? printed([calls, result, events.map((event) => untimed(event))]) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether one path goes another way, or does something else on the way, for another delay that fits it. */
async function differs<R>(subject: Subject<R>, taken: ReadonlyArray<Choice>, { shortest, longest }: Fitting): Promise<boolean> {
  const short = await factsWith(subject, taken, shortest);
  const long = await factsWith(subject, taken, longest);

  if (!short || !long) {
    return true;
  }

  const different = [...new Set([...short.keys(), ...long.keys()])].filter((place) => short.get(place) !== long.get(place));

  if (different.length === 0) {
    return false;
  }

  // A new id or a measured time differs every time, whatever the delay. What the delay changes comes out the same again.
  // Long twice in a row, so that something which takes turns, such as a pool, differs too.
  const longAgain = await factsWith(subject, taken, longest);
  const shortAgain = await factsWith(subject, taken, shortest);

  if (!shortAgain || !longAgain) {
    return true;
  }

  return different.some((place) => short.get(place) === shortAgain.get(place) && long.get(place) === longAgain.get(place));
}

/** Whether the workflow acts on its retry delays, on any path from `script` on. Assume so when there are too many to try. */
async function actsOnDelays<R>(subject: Subject<R>, from: ReadonlyArray<Choice>, maxRuns: number): Promise<boolean> {
  let script: ReadonlyArray<Choice> | undefined = from;

  for (let tried = 0; script !== undefined && tried < maxRuns; tried++) {
    const path = replay(script);

    try {
      const { delays } = await follow(subject, path);

      if (delays.shortest.length > 0 && (await differs(subject, path.taken, delays))) {
        return true;
      }
    } catch {
      // The search itself will meet this error, and report its path.
      return false;
    }

    script = nextScript(path.taken);
  }

  return script !== undefined;
}

/** Do something for a path. When it fails, the error names the path. */
async function onPath<T>({ taken }: Replay, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${pathOf(taken)}\n${reason}`, { cause: error });
  }
}

interface Taken<R> {
  path: Replay;
  /** Undefined when no timing allows the delays the path reported */
  record: RunRecord<R> | undefined;
}

type RunPath<R> = (script: ReadonlyArray<Choice>) => Promise<Taken<R>>;

/** Each path reports delays that fit it. A retry reports its delay too early to know, so that takes a second run. */
const fitDelays =
  <R>(subject: Subject<R>): RunPath<R> =>
  async (script) => {
    const path = replay(script);

    return onPath(path, async () => {
      const { delays, record } = await follow(subject, path);
      const fitted = delays.likely.length === 0 ? record : (await follow(subject, replay(path.taken), delays.likely)).record;

      return { path, record: fitted() };
    });
  };

/** Each delay is a step of the path. */
const chooseDelays = <R>(subject: Subject<R>): RunPath<R> => {
  const replayWith = delayReplays();

  return async (script) => {
    const path = replayWith(script);

    return onPath(path, async () => {
      const { delays, record } = await runOnce(subject, { choose: path.choose, saw: path.saw, pickDelay: path.pickDelay, acts: true });
      path.end();
      path.learn(delays);

      return { path, record: delays.reported ? record() : undefined };
    });
  };
};

/**
 * Paths without a jittered retry are the same either way. At the first that has
 * one, look ahead to see whether the workflow acts on its delays.
 */
const runPaths = <R>(subject: Subject<R>, maxRuns: number): RunPath<R> => {
  let decided: RunPath<R> | undefined;

  return async (script) => {
    if (decided) {
      return decided(script);
    }

    const path = replay(script);
    const { delays, record } = await onPath(path, () => follow(subject, path));

    if (delays.shortest.length === 0) {
      return onPath(path, () => Promise.resolve().then(() => ({ path, record: record() })));
    }

    decided = (await actsOnDelays(subject, script, maxRuns)) ? chooseDelays(subject) : fitDelays(subject);

    return decided(script);
  };
};

/**
 * Run a workflow once for every order and combination of dep outcomes, and
 * check each run.
 *
 * `outcomes` is called for every dep call, so a run that changes a value it was
 * given cannot affect another. Build the workflow's input inside `run` for the
 * same reason.
 *
 * Declare every dep the workflow uses. Pass `clock` as well, and retry delays
 * and timeouts become part of the search instead of real waiting. A dep call can
 * take any time and jitter any value, so each timer that could fire next is a path.
 *
 * @example
 * ```typescript
 * const runs = await exploreWorkflow(
 *   () => ({
 *     reserve: { held: ok({ id: 'r1' }), soldOut: err({ type: 'SOLD_OUT' }) },
 *     charge: { charged: ok({ id: 'c1' }), declined: err({ type: 'DECLINED' }) },
 *     release: { released: ok(undefined) },
 *   }),
 *   ({ deps, clock, onEvent }) => checkout.run(checkoutSteps, { deps, clock, onEvent }),
 *   {
 *     check({ calls, result }) {
 *       const held = calls.some((c) => c.dep === 'reserve' && c.outcome === 'held');
 *       const released = calls.some((c) => c.dep === 'release');
 *       expect(released).toBe(held && !result.ok);
 *     },
 *   }
 * );
 * ```
 */
export async function exploreWorkflow<const O extends DepOutcomes, R>(
  outcomes: () => O,
  run: (context: ExploreContext<O>) => PromiseLike<R>,
  options?: ExploreOptions<O, R>
): Promise<Array<ExploredRun<O, R>>>;
export async function exploreWorkflow<R>(
  outcomes: () => DepOutcomes,
  run: Run<R>,
  { check, maxRuns = 1000 }: ExploreOptions<DepOutcomes, R> = {}
): Promise<Array<ExploredRun<DepOutcomes, R>>> {
  const runPath = runPaths({ declared: declare(outcomes), run }, maxRuns);
  const runs: Array<ExploredRun<DepOutcomes, R>> = [];
  let script: Array<Choice> | undefined = [];

  while (script !== undefined) {
    const { path, record } = await runPath(script);

    if (record) {
      if (runs.length === maxRuns) {
        throw new Error(
          `exploreWorkflow: more than ${maxRuns} paths. Declare fewer outcomes, use a smaller input, or raise maxRuns.`
        );
      }

      const explored = { path: pathOf(path.taken), ...record };
      await onPath(path, async () => check?.(explored));
      runs.push(explored);
    }

    script = nextScript(path.taken);
  }

  return runs;
}
