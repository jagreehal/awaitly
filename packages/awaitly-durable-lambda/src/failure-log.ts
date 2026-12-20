/** One log line for each execution that fails or returns an `err(...)`. */
import type { DurableInstrumentationPluginFactory, InvocationEndInfo } from "@aws/durable-execution-sdk-js";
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

/** Whether a step or an execution came back with an `err(...)`. */
export const isReturnedErr = (result: unknown): result is { ok: false; error: unknown } =>
  typeof result === "object" && result !== null && "ok" in result && result.ok === false && "error" in result;

const isText = (value: unknown): value is string => typeof value === "string";

const TYPES = ["number", "boolean", "bigint", "symbol", "undefined", "function", "object"] as const;

const isOfType = (value: unknown, type: (typeof TYPES)[number]): value is typeof value => typeof value === type;

const hasFields = (error: unknown): error is { type?: unknown; name?: unknown; message?: unknown } =>
  typeof error === "object" && error !== null;

/** Only the type and message: the rest of an expected error may hold customer data. */
export function describeReturned({ error }: { error: unknown }): Pick<FailureLogEntry, "errorType" | "errorMessage"> {
  if (!hasFields(error)) {
    return { errorType: isText(error) ? error : TYPES.find((type) => isOfType(error, type)) ?? "unknown" };
  }

  return {
    errorType: [error.type, error.name].find((value) => isText(value)) ?? "unknown",
    errorMessage: isText(error.message) ? error.message : undefined,
  };
}

function writeLine(output: Pick<Console, "warn" | "error">, entry: FailureLogEntry): void {
  const line = { source: "awaitly-durable-lambda", ...entry };
  // With Lambda's JSON log format, an object stays searchable by field; a string would be escaped.
  output[entry.level === "WARN" ? "warn" : "error"](process.env.AWS_LAMBDA_LOG_FORMAT === "JSON" ? line : JSON.stringify(line));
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
  const log = options.log ?? ((entry) => {
    writeLine(console, entry);
  });

  function record({ status, executionArn, requestId, executionError, executionResult }: InvocationEndInfo): void {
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
    } else if (status === "SUCCEEDED" && isReturnedErr(executionResult)) {
      log({
        level: "WARN",
        message: "Durable execution returned an error",
        executionArn,
        requestId,
        ...describeReturned(executionResult),
      });
    }
  }

  return {
    createPlugin: () => ({
      onInvocationEnd: (info) =>
        new Promise((resolve) => {
          record(info);
          resolve();
        }),
    }),
  };
}
