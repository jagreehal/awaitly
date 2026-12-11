import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { err, ok } from "awaitly";
import { failureLog, withDurableExecution, type DurableContext, type FailureLogEntry } from "./index";
import { LocalDurableTestRunner } from "./testing";

beforeAll(() => LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }));
afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

async function entriesFor(run: (context: DurableContext) => Promise<unknown>) {
  const entries: FailureLogEntry[] = [];
  const handler = withDurableExecution(async (_event: void, context) => run(context), {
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
    ["Text", (line: unknown) => JSON.parse(String(line))],
    ["JSON", (line: unknown) => line],
  ])("writes a returned err as one warning in Lambda's %s log format", async (format, read) => {
    vi.stubEnv("AWS_LAMBDA_LOG_FORMAT", format);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = withDurableExecution(async () => err({ type: "NOPE" }), { plugins: [failureLog()] });
    await new LocalDurableTestRunner({ handlerFunction: handler }).run();
    const lines = warn.mock.calls.map(([line]) => read(line));
    warn.mockRestore();
    vi.unstubAllEnvs();

    expect(lines).toEqual([expect.objectContaining({ source: "awaitly-durable-lambda", errorType: "NOPE" })]);
  });
});
