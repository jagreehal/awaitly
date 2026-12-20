/**
 * Time as a value: read `now()` and `sleep()` through a `Clock` so retry,
 * timeout, and sleep can be driven by `createTestClock` in tests.
 *
 * Production code uses {@link systemClock}. Tests pass a test clock into
 * `run`, `createWorkflow`, `retry`, `timeout`, or `createCircuitBreaker`.
 * Policy wrappers do not pick up `run({ clock })` automatically — pass
 * `clock` at wrap time, or use `step.retry` / `step.sleep` / `step.withTimeout`
 * inside a run that has `clock`.
 */

/**
 * Source of wall time and delays for control-flow waits.
 *
 * `sleep` **resolves** when the duration elapses or when `signal` aborts.
 * It never rejects. Callers that treat abort as failure (`step.sleep`)
 * throw after it returns if the signal is aborted.
 */
export interface Clock {
  /** Current Unix time in milliseconds. */
  now(): number;
  /**
   * Wait `ms` milliseconds, or until `signal` aborts.
   * `ms <= 0` and an already-aborted signal resolve immediately.
   *
   * `range` is what a jittered `ms` was picked from. A clock can ignore it;
   * `exploreWorkflow` uses it to cover every delay the jitter allows.
   */
  sleep(ms: number, signal?: AbortSignal, range?: DelayRange): Promise<void>;
  /** Pick a jittered delay. Without it, the delay is random. */
  pickDelay?(range: DelayRange): number;
}

/** The shortest and longest a jittered wait can be, in milliseconds. */
export interface DelayRange {
  min: number;
  max: number;
}

/** @internal A wait that ends when `schedule` resolves it or `signal` aborts. */
export const resolveOnAbort = (
  ms: number,
  signal: AbortSignal | undefined,
  schedule: (resolve: () => void) => { cancel: () => void }
): Promise<void> => {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const state: { onAbort?: () => void } = {};
    const { cancel } = schedule(() => {
      if (state.onAbort) signal?.removeEventListener("abort", state.onAbort);
      resolve();
    });
    state.onAbort = () => {
      cancel();
      resolve();
    };
    signal?.addEventListener("abort", state.onAbort, { once: true });
  });
};

/** @internal The longest one timer can wait, about 24.8 days. Node fires a longer one at once. */
export const LONGEST_TIMER = 2 ** 31 - 1;

/** @internal Reads `now`, but stands still where that goes back, as a system clock does when it is corrected. */
export function steadyTime(now: () => number): () => number {
  let last = now();
  let lost = 0;

  return () => {
    const time = now();
    lost += Math.max(0, last - time);
    last = time;

    return time + lost;
  };
}

/**
 * Real wall clock. `now()` is `Date.now()`. `sleep` uses as many timers in a
 * row as the wait needs. A wait of `Infinity` lasts until `signal` aborts.
 */
export const systemClock: Clock = {
  now: () => Date.now(),
  sleep(ms, signal) {
    return resolveOnAbort(ms, signal, (resolve) => {
      let id: ReturnType<typeof setTimeout>;

      const wait = (left: number) => {
        id = setTimeout(() => {
          if (left > LONGEST_TIMER) {
            wait(left - LONGEST_TIMER);
          } else {
            resolve();
          }
        }, Math.min(left, LONGEST_TIMER));
      };

      wait(ms);

      return { cancel: () => clearTimeout(id) };
    });
  },
};
