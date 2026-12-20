import { describe, it, expect } from "vitest";
import {
  AWAITLY_SYSTEM_ERROR_CLASSES,
  TimeoutError,
  RetryExhaustedError,
  IterationLimitError,
  RateLimitError,
  CircuitBreakerOpenError,
  CompensationError,
  UnexpectedError,
} from "./errors";
import { isAwaitlySlug } from "./slugs";

describe("AWAITLY_SYSTEM_ERROR_CLASSES roster", () => {
  it("contains exactly the six awaitly-system error classes", () => {
    expect(AWAITLY_SYSTEM_ERROR_CLASSES).toHaveLength(7);
    expect(AWAITLY_SYSTEM_ERROR_CLASSES).toContain(TimeoutError);
    expect(AWAITLY_SYSTEM_ERROR_CLASSES).toContain(RetryExhaustedError);
    expect(AWAITLY_SYSTEM_ERROR_CLASSES).toContain(IterationLimitError);
    expect(AWAITLY_SYSTEM_ERROR_CLASSES).toContain(RateLimitError);
    expect(AWAITLY_SYSTEM_ERROR_CLASSES).toContain(CircuitBreakerOpenError);
    expect(AWAITLY_SYSTEM_ERROR_CLASSES).toContain(CompensationError);
    expect(AWAITLY_SYSTEM_ERROR_CLASSES).toContain(UnexpectedError);
  });

  it("each class produces an instance with a registered slug", () => {
    const samples = [
      new TimeoutError({ operation: "x", ms: 1 }),
      new RetryExhaustedError({ operation: "x", attempts: 1 }),
      new IterationLimitError({ stepId: "x", maxIterations: 1 }),
      new RateLimitError({ retryAfterMs: 1 }),
      new CircuitBreakerOpenError({ circuitName: "x" }),
      new CompensationError({ step: "x" }),
      new UnexpectedError({ cause: "x" }),
    ];

    for (const instance of samples) {
      expect(typeof instance.code).toBe("string");
      expect(isAwaitlySlug(instance.code!)).toBe(true);
      expect(typeof instance.hint).toBe("string");
      expect(instance.hint!.length).toBeGreaterThan(0);
      expect(typeof instance.docsUrl).toBe("string");
    }
  });
});
