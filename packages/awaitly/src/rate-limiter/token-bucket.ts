import { LONGEST_TIMER, steadyTime } from "../clock";

/** Calls waiting for a limiter, each with the timer that lets it try again. */
interface Waiters {
  /** Resolves once `tryConsume` returns 0. Until then, it returns how many ms to wait. */
  wait: (tryConsume: () => number) => Promise<void>;
  /** Let every call try again now. */
  retry: () => void;
  count: () => number;
}

export function createWaiters(): Waiters {
  const timers = new Map<() => void, ReturnType<typeof setTimeout>>();

  return {
    wait: (tryConsume) =>
      new Promise((resolve) => {
        const check = () => {
          const waitTime = tryConsume();

          if (waitTime === 0) {
            resolve();

            return;
          }

          // A call that has to wait longer than one timer can checks again, and waits on.
          timers.set(check, setTimeout(() => {
            timers.delete(check);
            check();
          }, Math.min(waitTime, LONGEST_TIMER)));
        };

        check();
      }),
    retry() {
      const waiting = [...timers];
      timers.clear();

      for (const [check, timer] of waiting) {
        clearTimeout(timer);
        check();
      }
    },
    count: () => timers.size,
  };
}

interface TokenBucket {
  /** Take `cost` tokens. Returns 0, or how many ms to wait when there are too few. */
  take: (cost: number) => number;
  /** Take `cost` tokens as soon as there are enough. */
  wait: (cost: number) => Promise<void>;
  /** How many ms it takes to refill `tokens`. */
  refillMs: (tokens: number) => number;
  available: () => number;
  waiting: () => number;
  /** Fill it, and let every waiting call try again. */
  reset: () => void;
}

/** A full bucket of `maxTokens`, which refills at `perSecond`. */
export function createTokenBucket(maxTokens: number, perSecond: number): TokenBucket {
  const readTime = steadyTime(() => Date.now());
  const waiters = createWaiters();
  let tokens = maxTokens;
  let lastRefill = readTime();

  const refillMs = (missing: number) => Math.ceil(missing / (perSecond / 1000));

  const available = () => {
    const now = readTime();
    tokens = Math.min(maxTokens, tokens + (now - lastRefill) * (perSecond / 1000));
    lastRefill = now;

    return tokens;
  };

  const take = (cost: number) => {
    if (available() < cost) {
      return refillMs(cost - tokens);
    }

    tokens -= cost;

    return 0;
  };

  return {
    take,
    wait: (cost) => waiters.wait(() => take(cost)),
    refillMs,
    available,
    waiting: waiters.count,
    reset() {
      tokens = maxTokens;
      lastRefill = readTime();
      waiters.retry();
    },
  };
}
