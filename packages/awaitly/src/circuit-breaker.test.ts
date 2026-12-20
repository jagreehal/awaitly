import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createCircuitBreaker,
  CircuitOpenError,
  isCircuitOpenError,
  circuitBreakerPresets,
} from "./circuit-breaker";
import { ok, err } from "./core";

const pending = () => {
  const settle: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  const operation = () => new Promise<void>((resolve, reject) => { settle.push({ resolve, reject }); });

  return { settle, operation };
};

const halfOpen = async (halfOpenMax: number) => {
  const breaker = createCircuitBreaker("test", { failureThreshold: 1, resetTimeout: 1000, halfOpenMax });
  await breaker.execute(() => { throw new Error("fail"); }).catch(() => {});
  vi.advanceTimersByTime(1000);

  return breaker;
};

describe("Circuit Breaker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("createCircuitBreaker", () => {
    it("does not admit an untracked probe when the clock crosses the reset deadline", async () => {
      const now = vi.fn(() => 2000);
      const onStateChange = vi.fn<(from: string, to: string, name: string) => void>();

      const breaker = createCircuitBreaker("test", {
        resetTimeout: 1000,
        halfOpenMax: 1,
        clock: { now, sleep: () => Promise.resolve() },
        onStateChange,
      });

      breaker.forceOpen();
      now.mockReturnValueOnce(2999).mockReturnValue(3000);

      const probe = breaker.execute(() => onStateChange.mock.lastCall?.[1]);

      expect(await probe.catch(() => "blocked")).not.toBe("OPEN");
    });

    it("reports the remaining open time when the circuit opened at time zero", async () => {
      vi.setSystemTime(0);
      const breaker = createCircuitBreaker("test", { resetTimeout: 1000 });
      breaker.forceOpen();
      vi.advanceTimersByTime(400);

      await expect(breaker.execute(() => "blocked")).rejects.toMatchObject({ retryAfterMs: 600 });
    });

    it("should start in CLOSED state", () => {
      const breaker = createCircuitBreaker("test");
      expect(breaker.getState()).toBe("CLOSED");
    });

    it("tries again after the reset timeout when the system clock was put back", async () => {
      vi.setSystemTime(3_600_000);
      const breaker = createCircuitBreaker("test", { resetTimeout: 1000 });
      breaker.forceOpen();

      vi.setSystemTime(0);
      await expect(breaker.execute(() => "blocked")).rejects.toThrow(CircuitOpenError);
      vi.advanceTimersByTime(1000);
      expect(await breaker.execute(() => "through")).toBe("through");
    });

    it("should execute operations when CLOSED", async () => {
      const breaker = createCircuitBreaker("test");
      const result = await breaker.execute(() => "success");
      expect(result).toBe("success");
    });

    it("should track successful operations", async () => {
      const breaker = createCircuitBreaker("test");
      await breaker.execute(() => "success");
      await breaker.execute(() => "success");

      const stats = breaker.getStats();
      expect(stats.successCount).toBe(2);
      expect(stats.failureCount).toBe(0);
    });

    it("should track failed operations", async () => {
      const breaker = createCircuitBreaker("test", { failureThreshold: 10 });

      for (let i = 0; i < 3; i++) {
        try {
          await breaker.execute(() => {
            throw new Error("fail");
          });
        } catch {
          // Expected
        }
      }

      const stats = breaker.getStats();
      expect(stats.failureCount).toBe(3);
    });

    it("should open circuit after failure threshold", async () => {
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 3,
        resetTimeout: 30000,
      });

      // Cause 3 failures
      for (let i = 0; i < 3; i++) {
        try {
          await breaker.execute(() => {
            throw new Error("fail");
          });
        } catch {
          // Expected
        }
      }

      expect(breaker.getState()).toBe("OPEN");
    });

    it("should throw CircuitOpenError when OPEN", async () => {
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 1,
        resetTimeout: 30000,
      });

      // Trip the circuit
      try {
        await breaker.execute(() => {
          throw new Error("fail");
        });
      } catch {
        // Expected
      }

      expect(breaker.getState()).toBe("OPEN");

      // Next call should throw CircuitOpenError
      await expect(breaker.execute(() => "success")).rejects.toThrow(
        CircuitOpenError
      );
    });

    it("should transition to HALF_OPEN after resetTimeout", async () => {
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 1,
        resetTimeout: 30000,
      });

      // Trip the circuit
      try {
        await breaker.execute(() => {
          throw new Error("fail");
        });
      } catch {
        // Expected
      }

      expect(breaker.getState()).toBe("OPEN");

      // Advance time past resetTimeout
      vi.advanceTimersByTime(30001);

      expect(breaker.getState()).toBe("HALF_OPEN");
    });

    it("should close circuit after successful HALF_OPEN requests", async () => {
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 1,
        resetTimeout: 30000,
        halfOpenMax: 2,
      });

      // Trip the circuit
      try {
        await breaker.execute(() => {
          throw new Error("fail");
        });
      } catch {
        // Expected
      }

      // Advance to HALF_OPEN
      vi.advanceTimersByTime(30001);
      expect(breaker.getState()).toBe("HALF_OPEN");

      // Two successful requests should close the circuit
      await breaker.execute(() => "success");
      await breaker.execute(() => "success");

      expect(breaker.getState()).toBe("CLOSED");
    });

    it("should reopen circuit on failure in HALF_OPEN", async () => {
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 1,
        resetTimeout: 30000,
        halfOpenMax: 3,
      });

      // Trip the circuit
      try {
        await breaker.execute(() => {
          throw new Error("fail");
        });
      } catch {
        // Expected
      }

      // Advance to HALF_OPEN
      vi.advanceTimersByTime(30001);
      expect(breaker.getState()).toBe("HALF_OPEN");

      // Failure should reopen
      try {
        await breaker.execute(() => {
          throw new Error("fail");
        });
      } catch {
        // Expected
      }

      expect(breaker.getState()).toBe("OPEN");
    });

    describe("HALF_OPEN test requests", () => {
      it("lets only halfOpenMax through", async () => {
        const breaker = await halfOpen(2);
        const { settle, operation } = pending();
        const calls = [breaker.execute(operation), breaker.execute(operation)];

        await expect(breaker.execute(operation)).rejects.toMatchObject({ state: "HALF_OPEN", retryAfterMs: 1000 });
        expect(settle).toHaveLength(2);

        for (const { resolve } of settle) {
          resolve();
        }

        await Promise.all(calls);
        expect(breaker.getState()).toBe("CLOSED");
      });

      it("allows a new set when the first never settles", async () => {
        const breaker = await halfOpen(1);
        void breaker.execute(pending().operation);
        vi.advanceTimersByTime(1000);

        await expect(breaker.execute(() => "up")).resolves.toBe("up");
        expect(breaker.getState()).toBe("CLOSED");
      });

      it("starts a new set when a probe hangs, also when the set was not full", async () => {
        const breaker = await halfOpen(3);
        const { settle, operation } = pending();
        const hung = breaker.execute(operation).catch(() => {});
        vi.advanceTimersByTime(1000);
        await breaker.execute(() => "next");
        settle[0].reject(new Error("late"));
        await hung;

        expect(breaker.getState()).toBe("HALF_OPEN");
      });

      it("closes when tests succeed, also when each takes longer than the reset timeout", async () => {
        const breaker = await halfOpen(2);
        const { settle, operation } = pending();
        const slow = [breaker.execute(operation), breaker.execute(operation)];
        vi.advanceTimersByTime(1000);
        slow.push(breaker.execute(operation));

        for (const { resolve } of settle.slice(0, 2)) {
          resolve();
        }

        await Promise.all(slow.slice(0, 2));
        expect(breaker.getState()).toBe("CLOSED");
      });

      it("closes after enough probes, however far apart they are", async () => {
        const breaker = await halfOpen(2);
        await breaker.execute(() => "one");
        vi.advanceTimersByTime(5000);
        await breaker.execute(() => "two");

        expect(breaker.getState()).toBe("CLOSED");
      });

      it("gives the first probe its timeout even when HALF_OPEN was observed earlier", async () => {
        const breaker = await halfOpen(1);
        expect(breaker.getState()).toBe("HALF_OPEN");
        vi.advanceTimersByTime(1000);

        const { settle, operation } = pending();
        const probe = breaker.execute(operation);

        try {
          await expect(breaker.execute(() => "extra probe")).rejects.toMatchObject({ state: "HALF_OPEN" });
        } finally {
          settle[0].resolve();
          await probe;
        }
      });

      it.each(["resolve", "reject"] as const)("ignores a call from before the circuit opened that %ss", async (how) => {
        const breaker = createCircuitBreaker("test", { failureThreshold: 1, resetTimeout: 1000, halfOpenMax: 1 });
        const { settle, operation } = pending();
        const old = breaker.execute(operation).catch(() => {});
        await breaker.execute(() => { throw new Error("fail"); }).catch(() => {});
        vi.advanceTimersByTime(1000);
        expect(breaker.getState()).toBe("HALF_OPEN");

        settle[0][how](new Error("late"));
        await old;
        expect(breaker.getState()).toBe("HALF_OPEN");
      });
    });

    it("should clean up old failures outside window", async () => {
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 5,
        windowSize: 60000,
      });

      // Cause 3 failures
      for (let i = 0; i < 3; i++) {
        try {
          await breaker.execute(() => {
            throw new Error("fail");
          });
        } catch {
          // Expected
        }
      }

      expect(breaker.getStats().failureCount).toBe(3);

      // Advance time past the window
      vi.advanceTimersByTime(61000);

      // Failures should be cleaned up
      expect(breaker.getStats().failureCount).toBe(0);
    });
  });

  describe("executeResult", () => {
    it("should return Result on success", async () => {
      const breaker = createCircuitBreaker("test");
      const result = await breaker.executeResult(() => ok("success"));

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toBe("success");
      }
    });

    it("should track err results as failures", async () => {
      const breaker = createCircuitBreaker("test", { failureThreshold: 2 });

      await breaker.executeResult(() => err("ERROR"));
      await breaker.executeResult(() => err("ERROR"));

      expect(breaker.getState()).toBe("OPEN");
    });

    it("should return CircuitOpenError result when OPEN", async () => {
      const breaker = createCircuitBreaker("test", { failureThreshold: 1 });

      // Trip the circuit
      await breaker.executeResult(() => err("ERROR"));

      const result = await breaker.executeResult(() => ok("success"));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(isCircuitOpenError(result.error)).toBe(true);
      }
    });
  });

  describe("manual controls", () => {
    it("should reset circuit to CLOSED", async () => {
      const breaker = createCircuitBreaker("test", { failureThreshold: 1 });

      // Trip the circuit
      try {
        await breaker.execute(() => {
          throw new Error("fail");
        });
      } catch {
        // Expected
      }

      expect(breaker.getState()).toBe("OPEN");

      breaker.reset();
      expect(breaker.getState()).toBe("CLOSED");
    });

    it("should force open circuit", () => {
      const breaker = createCircuitBreaker("test");
      expect(breaker.getState()).toBe("CLOSED");

      breaker.forceOpen();
      expect(breaker.getState()).toBe("OPEN");
    });

    it("should record manual success", () => {
      const breaker = createCircuitBreaker("test");
      breaker.recordSuccess();
      breaker.recordSuccess();

      expect(breaker.getStats().successCount).toBe(2);
    });

    it("should record manual failure", () => {
      const breaker = createCircuitBreaker("test", { failureThreshold: 2 });
      breaker.recordFailure();
      breaker.recordFailure();

      expect(breaker.getState()).toBe("OPEN");
    });
  });

  describe("onStateChange callback", () => {
    it("keeps failures recorded when the close callback starts a new operation", async () => {
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 2,
        halfOpenMax: 1,
        resetTimeout: 1000,
        onStateChange(_from, to) {
          if (to === "CLOSED") {
            void breaker.execute(() => { throw new Error("first failure after closing"); }).catch(() => {});
          }
        },
      });

      breaker.forceOpen();
      vi.advanceTimersByTime(1000);
      await breaker.execute(() => "probe");
      await expect(breaker.execute(() => { throw new Error("second failure after closing"); })).rejects.toThrow("second failure after closing");
      expect(breaker.getState()).toBe("OPEN");
    });

    it("lets no call through when the callback opens the circuit again", async () => {
      let now = 0;

      const breaker = createCircuitBreaker("test", {
        resetTimeout: 1000,
        clock: { now: () => now, sleep: () => Promise.resolve() },
        onStateChange(_from, to) {
          if (to === "HALF_OPEN") {
            breaker.forceOpen();
          }
        },
      });

      breaker.forceOpen();
      now = 1000;
      const operation = vi.fn();

      await expect(breaker.execute(operation)).rejects.toBeInstanceOf(CircuitOpenError);
      expect(operation).not.toHaveBeenCalled();
    });

    it("gives the result of an operation when the callback throws", async () => {
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 1,
        resetTimeout: 0,
        halfOpenMax: 1,
        onStateChange() {
          throw new Error("handler failed");
        },
      });

      await expect(breaker.execute(() => Promise.reject(new Error("down")))).rejects.toThrow("down");
      await expect(breaker.execute(() => "up")).resolves.toBe("up");
    });

    it("should call onStateChange when state changes", async () => {
      const onStateChange = vi.fn();
      const breaker = createCircuitBreaker("test", {
        failureThreshold: 1,
        resetTimeout: 30000,
        onStateChange,
      });

      // Trip the circuit
      try {
        await breaker.execute(() => {
          throw new Error("fail");
        });
      } catch {
        // Expected
      }

      expect(onStateChange).toHaveBeenCalledWith("CLOSED", "OPEN", "test");

      // Advance to HALF_OPEN
      vi.advanceTimersByTime(30001);
      breaker.getState(); // Trigger check

      expect(onStateChange).toHaveBeenCalledWith("OPEN", "HALF_OPEN", "test");
    });
  });

  describe("CircuitOpenError", () => {
    it("should have correct properties", async () => {
      const breaker = createCircuitBreaker("my-api", {
        failureThreshold: 1,
        resetTimeout: 30000,
      });

      // Trip the circuit
      try {
        await breaker.execute(() => {
          throw new Error("fail");
        });
      } catch {
        // Expected
      }

      try {
        await breaker.execute(() => "success");
      } catch (error) {
        expect(error).toBeInstanceOf(CircuitOpenError);
        const circuitError = error as CircuitOpenError;
        expect(circuitError.circuitName).toBe("my-api");
        expect(circuitError.state).toBe("OPEN");
        expect(circuitError.retryAfterMs).toBeGreaterThan(0);
      }
    });
  });

  describe("isCircuitOpenError", () => {
    it("should return true for CircuitOpenError", () => {
      const error = new CircuitOpenError({
        circuitName: "test",
        state: "OPEN",
        retryAfterMs: 30000,
      });
      expect(isCircuitOpenError(error)).toBe(true);
    });

    it("should return false for other errors", () => {
      expect(isCircuitOpenError(new Error("test"))).toBe(false);
      expect(isCircuitOpenError(null)).toBe(false);
      expect(isCircuitOpenError(undefined)).toBe(false);
      expect(isCircuitOpenError("string")).toBe(false);
    });
  });

  describe("presets", () => {
    it("should have critical preset", () => {
      const breaker = createCircuitBreaker("test", circuitBreakerPresets.critical);
      expect(breaker.getState()).toBe("CLOSED");
    });

    it("should have standard preset", () => {
      const breaker = createCircuitBreaker("test", circuitBreakerPresets.standard);
      expect(breaker.getState()).toBe("CLOSED");
    });

    it("should have lenient preset", () => {
      const breaker = createCircuitBreaker("test", circuitBreakerPresets.lenient);
      expect(breaker.getState()).toBe("CLOSED");
    });
  });
});

it("does not count an in-flight failure from before a closed-state reset", async () => {
  const breaker = createCircuitBreaker("reset", { failureThreshold: 1 });
  const { operation, settle } = pending();
  const result = breaker.execute(operation);
  const failure = new Error("started before reset");

  breaker.reset();
  settle[0].reject(failure);

  await expect(result).rejects.toBe(failure);
  expect(breaker.getState()).toBe("CLOSED");
});

it("supports reading stats through the standalone getStats function", () => {
  const { getStats } = createCircuitBreaker("standalone-stats");

  expect(getStats()).toMatchObject({ state: "CLOSED", failureCount: 0 });
});
