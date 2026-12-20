import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { err, ok } from "awaitly";
import { failureLog, withDurableExecution } from './index';
import type { DurableContext, FailureLogEntry } from './index';
import { LocalDurableTestRunner } from "./testing";

beforeAll(() => LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }));

afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

async function entriesFor<T>(run: (context: DurableContext) => Promise<T>) {
  const entries: Array<FailureLogEntry> = [];

  const handler = withDurableExecution(async (_event: undefined, context) => run(context), {
    plugins: [failureLog({ log: (entry) => entries.push(entry) })],
  });

  const execution = await new LocalDurableTestRunner({ handlerFunction: handler }).run();

  return { status: execution.getStatus(), entries };
}

describe("failureLog", () => {
  it("logs a failed execution once, with its stack", async () => {
    const { status, entries } = await entriesFor(async (context) => {
      await context.wait("pause", { seconds: 5 });
      throw new RangeError("bad total");
    });

    expect(status).toBe("FAILED");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: "ERROR", errorType: "RangeError", errorMessage: "bad total" });
    expect(entries[0]?.stack).toContain("failure-log.test.ts");
    expect(entries[0]?.executionArn).toBeTruthy();
  });

  it("logs a returned err, which Lambda records as SUCCEEDED, without its other fields", async () => {
    const { status, entries } = await entriesFor(async (context) =>
      context.step("charge", async () => err({ type: "DECLINED", message: "No funds", card: "4242" }))
    );

    expect(status).toBe("SUCCEEDED");
    expect(entries).toEqual([
      expect.objectContaining({ level: "WARN", errorType: "DECLINED", errorMessage: "No funds" }),
    ]);
    expect(JSON.stringify(entries)).not.toContain("4242");
  });

  it.each([
    [429, "number"],
    [false, "boolean"],
    [null, "object"],
    ["DECLINED", "DECLINED"],
  ])("logs a returned err(%s) as %s", async (error, errorType) => {
    const { entries } = await entriesFor(async () => ({ ok: false, error }));

    expect(entries).toEqual([expect.objectContaining({ level: "WARN", errorType })]);
  });

  it("stays quiet when the execution works", async () => {
    expect((await entriesFor(async (context) => context.step("a", async () => ok(1)))).entries).toEqual([]);
    expect((await entriesFor(async () => null)).entries).toEqual([]);
  });

  it("explains a replay violation", async () => {
    let invocation = 0;

    const { entries } = await entriesFor(async (context) => {
      invocation += 1;
      await context.step(invocation === 1 ? "first" : "second", async () => 1);
      await context.wait("pause", { seconds: 5 });
    });

    expect(entries).toEqual([expect.objectContaining({ explanation: expect.stringContaining('named "first"') })]);
  });

  it.each([
    ["Text", expect.stringMatching(/^\{"source":"awaitly-durable-lambda",.*"errorType":"NOPE".*\}$/)],
    ["JSON", expect.objectContaining({ source: "awaitly-durable-lambda", errorType: "NOPE" })],
  ])("writes a returned err as one warning in Lambda's %s log format", async (format, line) => {
    vi.stubEnv("AWS_LAMBDA_LOG_FORMAT", format);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = withDurableExecution(async () => err({ type: "NOPE" }), { plugins: [failureLog()] });
    await new LocalDurableTestRunner({ handlerFunction: handler }).run();
    const { calls } = warn.mock;
    warn.mockRestore();
    vi.unstubAllEnvs();

    expect(calls).toEqual([[line]]);
  });
});
