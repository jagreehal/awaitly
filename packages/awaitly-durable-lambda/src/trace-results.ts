/** Shows a step's returned `err(...)` on its span in AWS's OpenTelemetry trace. */
import type { DurableInstrumentationPluginFactory } from "@aws/durable-execution-sdk-js";
import { annotateSpan } from "awaitly";
import { describeReturned, isReturnedErr } from "./failure-log";

/**
 * Wrap AWS's OpenTelemetry plugin factory so a returned `err(...)` can be found
 * in traces:
 *
 * ```typescript
 * export const handler = withDurableExecution(myHandler, {
 *   plugins: [traceResults(createOtelPluginFactory())],
 * });
 * ```
 *
 * The span of a step attempt that returned an `err` gets
 * `awaitly.outcome: "error"` and the error's type as `error.type`. Its status
 * stays OK, which AWS's plugin sets last. {@link failureLog} covers an `err`
 * returned outside a step, such as `validateEvent`'s.
 *
 * Needs a registered OpenTelemetry context manager, which `NodeSDK`,
 * `provider.register()` and autotel's `init()` set up.
 */
export function traceResults(otel: DurableInstrumentationPluginFactory): DurableInstrumentationPluginFactory {
  return {
    createPlugin(invocation) {
      const plugin = otel.createPlugin(invocation);

      if (!plugin) {
        return plugin;
      }

      const wrapAttempt = plugin.wrapOperationAttemptFn?.bind(plugin);

      // The factory makes a new instance per invocation, so changing this one affects no other.
      if (wrapAttempt) {
        // Marking inside the plugin's own wrapper is what makes the attempt's span the active one.
        plugin.wrapOperationAttemptFn = (info, fn) =>
          wrapAttempt(info, async () => {
            const result = await fn();

            // The attributes awaitly's own spans use.
            if (isReturnedErr(result)) {
              annotateSpan({ "awaitly.outcome": "error", "error.type": describeReturned(result).errorType });
            }

            return result;
          });
      }

      return plugin;
    },
  };
}
