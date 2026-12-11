/** One log line for each execution that fails or returns an `err(...)`. */
import type { DurableInstrumentationPluginFactory } from "@aws/durable-execution-sdk-js";
import { explainReplayViolation } from "./replay-diagnostics";

export type FailureLogEntry = {
  /** ERROR when the execution failed, WARN when it returned an `err(...)`. */
  readonly level: "ERROR" | "WARN";
  readonly message: "Durable execution failed" | "Durable execution returned an error";
  readonly executionArn: string;
  readonly requestId: string;
  /** The thrown error's name, or the `type` of the returned one. */
  readonly errorType: string;
  readonly errorMessage?: string;
  readonly stack?: string;
  /** For a replay violation: why it happened and what to change. */
  readonly explanation?: string;
};

export type FailureLogOptions = {
  /** Where entries go. Defaults to one JSON line through `console`, which Lambda sends to CloudWatch Logs. */
  readonly log?: (entry: FailureLogEntry) => void;
};

/** The error of a returned `err(...)`, or undefined for any other result. */
export function returnedError(result: unknown): { error: unknown } | undefined {
  if (typeof result !== "object" || result === null || !("ok" in result) || result.ok !== false) return undefined;
  return "error" in result ? { error: result.error } : undefined;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** Only the type and message: the rest of an expected error may hold customer data. */
export function describeReturned(error: unknown): Pick<FailureLogEntry, "errorType" | "errorMessage"> {
  if (typeof error !== "object" || error === null) return { errorType: text(error) ?? typeof error };
  const { type, name, message } = error as { type?: unknown; name?: unknown; message?: unknown };
  return { errorType: text(type) ?? text(name) ?? "unknown", errorMessage: text(message) };
}

/**
 * A durable instrumentation plugin factory that logs failed executions, and
 * those that return an `err(...)`:
 *
 * ```typescript
 * export const handler = withDurableExecution(myHandler, { plugins: [failureLog()] });
 * ```
 *
 * Replay violations come with the explanation `replayDiagnostics()` gives, so
 * use one or the other.
 */
export function failureLog(options: FailureLogOptions = {}): DurableInstrumentationPluginFactory {
  const log =
    options.log ??
    ((entry) => {
      const line = { source: "awaitly-durable-lambda", ...entry };
      const write = entry.level === "WARN" ? console.warn : console.error;
      // With Lambda's JSON log format, an object stays searchable by field; a string would be escaped.
      write(process.env.AWS_LAMBDA_LOG_FORMAT === "JSON" ? line : JSON.stringify(line));
    });
  return {
    createPlugin: () => ({
      async onInvocationEnd({ status, executionArn, requestId, executionError, executionResult }) {
        if (status === "FAILED") {
          log({
            level: "ERROR",
            message: "Durable execution failed",
            executionArn,
            requestId,
            errorType: executionError?.name ?? "unknown",
            errorMessage: executionError?.message,
            stack: executionError?.stack,
            explanation: explainReplayViolation(executionError)?.explanation,
          });
          return;
        }
        const returned = status === "SUCCEEDED" && returnedError(executionResult);
        if (returned) {
          log({
            level: "WARN",
            message: "Durable execution returned an error",
            executionArn,
            requestId,
            ...describeReturned(returned.error),
          });
        }
      },
    }),
  };
}
