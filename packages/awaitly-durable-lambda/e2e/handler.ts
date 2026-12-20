/**
 * The function deployed for the AWS end-to-end suite, written as a native
 * durable function. The event picks the scenario, which keeps each execution
 * deterministic.
 */
import { err, ok } from 'awaitly';
import type { AsyncResult } from 'awaitly';
import { failureLog, richSerdes, withDurableExecution } from '../src/index';
import type { RetryDecision } from '../src/index';

type User = { id: string; name: string };

export type E2eEvent =
  | { scenario: "checkout"; userId: string }
  | { scenario: "approval"; userId: string }
  | { scenario: "richValues" }
  | { scenario: "alwaysThrows" };

const getUser = (id: string): AsyncResult<User, { type: "NOT_FOUND" }> =>
  Promise.resolve(id === "missing" ? err({ type: "NOT_FOUND" }) : ok({ id, name: "Ada" }));

const charge = (user: User): AsyncResult<{ receipt: string }, { type: "DECLINED" }> =>
  Promise.resolve(user.id === "broke" ? err({ type: "DECLINED" }) : ok({ receipt: `r-${user.id}` }));

// Two attempts, one second apart, so the retry scenario finishes in seconds.
const twoAttempts = (_error: Error, attempt: number): RetryDecision =>
  attempt < 2 ? { shouldRetry: true, delay: { seconds: 1 } } : { shouldRetry: false };

export const handler = withDurableExecution(async (event: E2eEvent, context) => {
  switch (event.scenario) {
    case "checkout": {
      const user = await context.step("getUser", () => getUser(event.userId));

      if (!user.ok) {
        return user;
      }

      await context.wait("coolingOff", { seconds: 3 });

      return context.step("charge", () => charge(user.value));
    }

    case "approval": {
      const user = await context.step("getUser", () => getUser(event.userId));

      if (!user.ok) {
        return user;
      }

      await context.waitForCallback("approve", async () => {}, { timeout: { minutes: 10 } });

      return context.step("charge", () => charge(user.value));
    }

    case "richValues": {
      const order = await context.step("load", () => Promise.resolve(ok({ placedAt: new Date(0), total: 10n })), {
        serdes: richSerdes,
      });

      await context.wait("pause", { seconds: 1 });

      return `${order.value.placedAt.toISOString()} ${order.value.total + 1n}`;
    }

    case "alwaysThrows":
      return context.step(
        "callApi",
        (): AsyncResult<{ receipt: string }, never> => Promise.reject(new Error("ECONNRESET")),
        { retryStrategy: twoAttempts }
      );
  }
}, { plugins: [failureLog()] });
