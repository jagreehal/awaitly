/**
 * Strict Mode Diagnostics
 *
 * Validates workflows against strict mode rules and provides
 * actionable fix suggestions with exact source locations.
 */

import type {
  StaticWorkflowIR,
  StaticFlowNode,
  StaticStepNode,
  SourceLocation,
} from "./types";
import { getStaticChildren } from "./types";
import { type AwaitlySlug, slugDocsUrl } from "awaitly";

// =============================================================================
// Types
// =============================================================================

/**
 * A diagnostic issue found during strict mode validation.
 */
export interface StrictDiagnostic {
  /** Unique rule ID */
  rule: StrictRule;
  /** Canonical awaitly slug for this issue */
  code: AwaitlySlug;
  /** Severity level */
  severity: "error" | "warning";
  /** Human-readable message */
  message: string;
  /** Suggested fix */
  fix?: string;
  /** One-line actionable hint */
  hint: string;
  /** Canonical docs URL */
  docsUrl: string;
  /** Source location */
  location?: SourceLocation;
  /** Related node ID */
  nodeId?: string;
}

/**
 * Strict mode rule identifiers.
 */
export type StrictRule =
  | "missing-step-id"
  | "dynamic-step-id"
  | "missing-errors"
  | "dynamic-errors"
  | "spread-in-options"
  | "computed-property"
  | "template-literal-id"
  | "imported-config"
  | "unlabelled-conditional"
  | "unlabelled-loop"
  | "parallel-missing-errors"
  | "loop-missing-collect"
  | "unnamed-trace"
  | "timeout-without-signal"
  | "retry-without-predicate";

/**
 * Result of strict mode validation.
 */
export interface StrictValidationResult {
  /** Whether the workflow passes strict mode */
  valid: boolean;
  /** All diagnostics (errors and warnings) */
  diagnostics: StrictDiagnostic[];
  /** Just the errors */
  errors: StrictDiagnostic[];
  /** Just the warnings */
  warnings: StrictDiagnostic[];
}

/**
 * Options for strict validation.
 */
export interface StrictValidationOptions {
  /** Check for missing step IDs */
  requireStepId?: boolean;
  /** Check for missing errors declarations */
  requireErrors?: boolean;
  /** Check for labelled conditionals */
  requireLabelledConditionals?: boolean;
  /** Treat warnings as errors */
  warningsAsErrors?: boolean;
}

const DEFAULT_OPTIONS: Required<StrictValidationOptions> = {
  requireStepId: true,
  requireErrors: true,
  requireLabelledConditionals: true,
  warningsAsErrors: false,
};

/**
 * Map analyzer-internal strict-rule names to canonical awaitly slugs.
 *
 * Each strict-rule maps to the closest existing slug in awaitly/slugs. Some
 * concepts (e.g. unlabelled conditionals, loop collect) don't yet have their
 * own dedicated slugs — they map to the most semantically related existing
 * slug. Adding a dedicated slug for these would be a non-breaking change to
 * the namespace; revisit when the concept earns its own surface.
 */
export const STRICT_RULE_TO_SLUG: Record<StrictRule, AwaitlySlug> = {
  "missing-step-id": "step-require-id",
  "dynamic-step-id": "step-require-id",
  "missing-errors": "result-require-handling",
  "dynamic-errors": "result-require-handling",
  "spread-in-options": "workflow-options-position",
  "computed-property": "step-require-id",
  "template-literal-id": "step-require-id",
  "imported-config": "workflow-options-position",
  // Native control flow is diagrammable whenever its condition/iterable is
  // statically readable. These fire only when it is not, so the slug names
  // the actual defect: the expression cannot be read, not the missing DSL.
  "unlabelled-conditional": "workflow-unreadable-condition",
  "unlabelled-loop": "workflow-unreadable-iterable",
  "parallel-missing-errors": "result-require-handling",
  // Missing `collect` is fundamentally a Result-handling gap inside a loop.
  "loop-missing-collect": "result-require-handling",
  "unnamed-trace": "workflow-unnamed-trace",
  "timeout-without-signal": "step-timeout-signal",
  "retry-without-predicate": "step-retry-predicate",
};

function createDiagnostic(input: {
  rule: StrictRule;
  severity: "error" | "warning";
  message: string;
  fix?: string;
  location?: SourceLocation;
  nodeId?: string;
}): StrictDiagnostic {
  const code = STRICT_RULE_TO_SLUG[input.rule];
  return {
    ...input,
    code,
    hint: input.fix ?? "Follow the linked rule guidance.",
    docsUrl: slugDocsUrl(code),
  };
}

// =============================================================================
// Main Validation
// =============================================================================

/**
 * Validate a workflow against strict mode rules.
 */
export function validateStrict(
  ir: StaticWorkflowIR,
  options: StrictValidationOptions = {}
): StrictValidationResult {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const diagnostics: StrictDiagnostic[] = [];

  if (ir.root.unnamedTrace) diagnostics.push(unnamedTraceDiagnostic(ir.root));

  // Collect all steps and validate each
  validateNodes(ir.root.children, opts, diagnostics);

  const errors = diagnostics.filter(
    (d) => d.severity === "error" || (opts.warningsAsErrors && d.severity === "warning")
  );
  const warnings = diagnostics.filter(
    (d) => d.severity === "warning" && !opts.warningsAsErrors
  );

  return {
    valid: errors.length === 0,
    diagnostics,
    errors,
    warnings,
  };
}

/**
 * The diagrams call this workflow by the variable or function around it, but
 * the runtime cannot see that code, so its traces are a bare `run` span.
 */
function unnamedTraceDiagnostic(root: StaticWorkflowIR["root"]): StrictDiagnostic {
  const known = root.workflowName !== "anonymous" && !root.workflowName.startsWith("run@");
  const name = known ? root.workflowName : "checkout";
  // A valid single-quoted literal for any name: JSON escapes line breaks and
  // backslashes; then `"` needs no escape and `'` does.
  const literal = `'${JSON.stringify(name).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
  const fix = {
    "createWorkflow(deps)": `Name it where it is created: createWorkflow(${literal}, deps)`,
    "run(fn)": `Pass the name: run(fn, { name: ${literal} }), or pass a named function`,
    "run(deps, fn)": `Pass the name: run(deps, fn, { name: ${literal} }), or pass a named function`,
    "run.strict(fn)": `Add the name beside catchUnexpected: run.strict(fn, { name: ${literal}, catchUnexpected }), or pass a named function`,
    // An empty name wins over the callback's own name, so naming the callback can't help.
    "workflowName: ''": `Use one non-empty name: { name: ${literal} } with no empty workflowName, or remove both and pass a named function`,
  }[root.unnamedTrace ?? "run(deps, fn)"];
  return createDiagnostic({
    rule: "unnamed-trace",
    severity: "warning",
    message: known
      ? `Workflow "${name}" traces as a bare "run" span: the runtime can't see the name "${name}"`
      : `Workflow traces as a bare "run" span`,
    fix,
    location: root.location,
    nodeId: root.id,
  });
}

/**
 * Recursively validate nodes.
 */
function validateNodes(
  nodes: StaticFlowNode[],
  opts: Required<StrictValidationOptions>,
  diagnostics: StrictDiagnostic[]
): void {
  for (const node of nodes) {
    if (node.type === "step") {
      validateStep(node, opts, diagnostics);
    } else if (node.type === "conditional") {
      // Check for unlabelled conditionals with steps
      if (opts.requireLabelledConditionals) {
        const hasStepsInBranches =
          hasSteps(node.consequent) || (node.alternate && hasSteps(node.alternate));
        if (hasStepsInBranches && !node.name) {
          diagnostics.push(createDiagnostic({
              rule: "unlabelled-conditional",
              severity: "warning",
              message: "Conditional containing steps should use step.if() for stable IDs",
              fix: "Use step.if('id', 'conditionLabel', () => condition) instead of plain if/else",
              location: node.location,
              nodeId: node.id,
            }));
        }
      }
    } else if (node.type === "parallel") {
      // Check for parallel branches without errors in strict mode
      if (opts.requireErrors) {
        for (const child of node.children) {
          if (child.type === "step" && !child.errors) {
            diagnostics.push(createDiagnostic({
              rule: "parallel-missing-errors",
              severity: "warning",
              message: `Parallel branch "${child.name ?? child.id}" does not declare errors`,
              fix: "Use { fn: () => ..., errors: ['ERROR'] } form for parallel branches",
              location: child.location,
              nodeId: child.id,
            }));
          }
        }
      }
    } else if (node.type === "loop") {
      // Check for loop issues
      if (node.loopType === "step.forEach") {
        // step.forEach is already structured - check for collect requirement
        if (node.out && !node.collect) {
          diagnostics.push(createDiagnostic({
            rule: "loop-missing-collect",
            severity: "warning",
            message: `Loop "${node.name ?? node.loopId ?? node.id}" has out without collect option`,
            fix: "Add collect: 'array' or collect: 'last' when using out",
            location: node.location,
            nodeId: node.id,
          }));
        }
      } else {
        // Native loops with steps
        if (hasSteps(node.body)) {
          diagnostics.push(createDiagnostic({
            rule: "unlabelled-loop",
            severity: "warning",
            message: "Loop containing steps should use step.forEach() for structured iteration",
            fix: "Use step.forEach('id', items, { run: (item) => ... }) instead of native loop",
            location: node.location,
            nodeId: node.id,
          }));
        }
      }
    }

    // Recurse into children
    const children = getStaticChildren(node);
    if (children.length > 0) {
      validateNodes(children, opts, diagnostics);
    }
  }
}

/**
 * Validate a single step node.
 */
function validateStep(
  node: StaticStepNode,
  opts: Required<StrictValidationOptions>,
  diagnostics: StrictDiagnostic[]
): void {
  // Check for missing step ID (new API): no stepId, or analyzer set "<missing>" for legacy step(fn, opts)
  if (opts.requireStepId && (!node.stepId || node.stepId === "<missing>")) {
    diagnostics.push(createDiagnostic({
      rule: "missing-step-id",
      severity: "warning",
      message: `Step "${node.name ?? node.id}" uses legacy signature without explicit ID`,
      fix: "Use step('id', fn, opts) instead of step(fn, opts)",
      location: node.location,
      nodeId: node.id,
    }));
  }

  // Check for dynamic step ID
  if (node.stepId === "<dynamic>") {
    diagnostics.push(createDiagnostic({
      rule: "dynamic-step-id",
      severity: "error",
      message: `Step ID must be a string literal`,
      fix: "Use a string literal step ID instead of a variable or expression",
      location: node.location,
      nodeId: node.id,
    }));
  }

  // Check for missing errors declaration; a wrapper's errors are those of the steps inside it
  if (opts.requireErrors && !node.errors && !node.wrapper) {
    diagnostics.push(createDiagnostic({
      rule: "missing-errors",
      severity: "warning",
      message: `Step "${node.name ?? node.stepId ?? node.id}" does not declare its errors`,
      fix: "Add errors: ['ERROR_TAG'] or errors: [] to step options",
      location: node.location,
      nodeId: node.id,
    }));
  }

  const label = node.stepId && !node.stepId.startsWith("<") ? node.stepId : (node.name ?? node.id);
  const retries = node.retry !== undefined && node.retry.attempts !== 1;

  // A timed-out attempt keeps running unless it gets the abort signal, so the
  // retry starts the same effect while the first one may still land.
  if (retries && node.timeout && node.timeout.signal === undefined) {
    diagnostics.push(createDiagnostic({
      rule: "timeout-without-signal",
      severity: "warning",
      message: `Step "${label}" retries after a timeout, but the timed-out attempt keeps running: an effect such as a charge or an email can happen twice`,
      fix: "Add signal: true to timeout and pass the AbortSignal the operation receives to fetch or your client; or set signal: false to confirm the operation is safe to repeat",
      location: node.location,
      nodeId: node.id,
    }));
  }

  // The default predicate retries every typed error, declines and validation included.
  if (retries && node.retry?.retryOn === undefined) {
    diagnostics.push(createDiagnostic({
      rule: "retry-without-predicate",
      severity: "warning",
      message: `Step "${label}" retries every typed error, including permanent ones such as a decline or a validation failure`,
      fix: "Add retryIf: (e) => e.type === 'TIMEOUT' (the errors worth retrying), or retryIf: () => true to retry all of them on purpose",
      location: node.location,
      nodeId: node.id,
    }));
  }
}

/**
 * Check if a list of nodes contains any steps.
 */
function hasSteps(nodes: StaticFlowNode[]): boolean {
  for (const node of nodes) {
    if (node.type === "step") return true;
    const children = getStaticChildren(node);
    if (children.length > 0 && hasSteps(children)) return true;
  }
  return false;
}

// =============================================================================
// Formatting
// =============================================================================

/**
 * Format diagnostics as human-readable text.
 */
export function formatDiagnostics(result: StrictValidationResult): string {
  const lines: string[] = [];

  if (result.valid) {
    lines.push("✓ Workflow passes strict mode validation");
    if (result.warnings.length > 0) {
      lines.push(`  (${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"})`);
    }
  } else {
    lines.push(`✗ Strict mode validation failed: ${result.errors.length} error(s)`);
  }

  lines.push("");

  for (const diag of result.diagnostics) {
    const icon = diag.severity === "error" ? "✗" : "⚠";
    const loc = diag.location ? `:${diag.location.line}:${diag.location.column}` : "";
    lines.push(`${icon} [${diag.code}]${loc}`);
    lines.push(`  ${diag.message}`);
    lines.push(`  Docs: ${diag.docsUrl}`);
    if (diag.fix) {
      lines.push(`  Fix: ${diag.fix}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Format diagnostics as JSON for tooling integration.
 */
export function formatDiagnosticsJSON(result: StrictValidationResult): string {
  return JSON.stringify(
    {
      valid: result.valid,
      errorCount: result.errors.length,
      warningCount: result.warnings.length,
      diagnostics: result.diagnostics.map((d) => ({
        rule: d.rule,
        code: d.code,
        severity: d.severity,
        message: d.message,
        fix: d.fix,
        hint: d.hint,
        docsUrl: d.docsUrl,
        location: d.location
          ? {
              line: d.location.line,
              column: d.location.column,
            }
          : undefined,
      })),
    },
    null,
    2
  );
}

/**
 * Get a summary line for the validation result.
 */
export function getSummary(result: StrictValidationResult): string {
  if (result.valid && result.warnings.length === 0) {
    return "✓ All strict mode checks passed";
  }
  if (result.valid) {
    return `✓ Passed with ${result.warnings.length} warning(s)`;
  }
  return `✗ ${result.errors.length} error(s), ${result.warnings.length} warning(s)`;
}
