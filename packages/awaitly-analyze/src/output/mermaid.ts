/**
 * Mermaid Diagram Generator
 *
 * Generates Mermaid flowchart diagrams from static workflow analysis.
 * Shows all possible paths, not just executed ones.
 */

import { durableStepKindSuffix } from "../static-analyzer/durable";
import {
  extractFunctionName,
  getStaticChildren,
  type StaticWorkflowIR,
  type StaticFlowNode,
  type StaticStepNode,
  type StaticSequenceNode,
  type StaticParallelNode,
  type StaticRaceNode,
  type StaticConditionalNode,
  type StaticDecisionNode,
  type StaticSwitchNode,
  type StaticLoopNode,
  type StaticWorkflowRefNode,
  type StaticStreamNode,
  type StaticSagaStepNode,
} from "../types";
import type { WorkflowTrace } from "../trace";

// =============================================================================
// Options
// =============================================================================

export interface MermaidOptions {
  /** Diagram direction: TD/TB (top-down), LR (left-right), etc. */
  direction?: "TD" | "TB" | "LR" | "BT" | "RL";
  /** Show step keys in labels */
  showKeys?: boolean;
  /** Show condition labels on edges */
  showConditions?: boolean;
  /** Use subgraphs for parallel/race blocks */
  useSubgraphs?: boolean;
  /** Show inline error exit nodes on main flow for steps with declared errors */
  showInlineErrors?: boolean;
  /** Expand retry steps into separate retry logic nodes */
  expandRetry?: boolean;
  /** Use merge nodes after conditionals so sequential when/unless render as same-level (decision → branches → merge → next decision) */
  sameLevelConditionals?: boolean;
  /** Group steps by domain into Mermaid subgraphs */
  groupByDomain?: boolean;
  /**
   * Show saga error entry points, LIFO compensation order, and rollback failure.
   * When omitted, enabled automatically if the IR has any compensated saga step.
   */
  showSagaCompensations?: boolean;
  /** Custom node styles */
  styles?: MermaidStyles;
}

export interface MermaidStyles {
  step?: string;
  sagaStep?: string;
  stream?: string;
  parallel?: string;
  race?: string;
  conditional?: string;
  /** Merge nodes after conditionals (when sameLevelConditionals); distinct from conditional reduces "pink overload" */
  merge?: string;
  switch?: string;
  loop?: string;
  workflowRef?: string;
  start?: string;
  end?: string;
  errorExit?: string;
  retryLogic?: string;
  compensation?: string;
}

const DEFAULT_OPTIONS: Required<MermaidOptions> = {
  direction: "TD",
  showKeys: false,
  showConditions: true,
  useSubgraphs: true,
  showInlineErrors: false,
  expandRetry: false,
  sameLevelConditionals: false,
  groupByDomain: false,
  showSagaCompensations: false,
  styles: {
    step: "fill:#e1f5fe,stroke:#01579b",
    sagaStep: "fill:#e8eaf6,stroke:#1a237e",
    stream: "fill:#e0f7fa,stroke:#006064",
    parallel: "fill:#e8f5e9,stroke:#1b5e20",
    race: "fill:#fff3e0,stroke:#e65100",
    conditional: "fill:#fce4ec,stroke:#880e4f",
    merge: "fill:#e3f2fd,stroke:#1565c0",
    switch: "fill:#f3e5f5,stroke:#4a148c",
    loop: "fill:#f3e5f5,stroke:#4a148c",
    workflowRef: "fill:#e0f2f1,stroke:#004d40",
    start: "fill:#c8e6c9,stroke:#2e7d32",
    end: "fill:#ffcdd2,stroke:#c62828",
    errorExit: "fill:#ffcdd2,stroke:#c62828,stroke-width:2px",
    retryLogic: "fill:#fff3e0,stroke:#e65100",
    compensation: "fill:#f5f3ff,stroke:#7c3aed,stroke-dasharray:4 3",
  },
};

// =============================================================================
// Main Generator
// =============================================================================

/**
 * Internal: render the static Mermaid flowchart and return structured result
 * for reuse by renderEnhancedMermaid.
 */
function renderStaticMermaidInternal(
  ir: StaticWorkflowIR,
  opts: Required<MermaidOptions>,
  stepLabelAnnotations?: Map<string, string[]>
): { lines: string[]; context: RenderContext } {
  const context: RenderContext = {
    opts,
    nodeCounter: 0,
    edges: [],
    subgraphs: [],
    styleClasses: new Map(),
    stepIdMap: new Map(),
    decisionIdMap: new Map(),
    stepLabelAnnotations,
    domainNodes: new Map(),
    sagaSteps: [],
  };

  const lines: string[] = [];

  // Flowchart header
  lines.push(`flowchart ${opts.direction}`);
  lines.push("");

  // Add workflow title as comment
  lines.push(`  %% Workflow: ${ir.root.workflowName}`);
  lines.push("");

  // Add start node
  const startId = "start";
  lines.push(`  ${startId}((Start))`);

  // Process workflow body
  const { firstNodeId, lastNodeIds } = renderNodes(
    ir.root.children,
    context,
    lines
  );

  if (opts.showSagaCompensations && context.sagaSteps.length > 0) {
    renderSagaCompensationPaths(context, lines);
  }

  // Connect start to first node
  if (firstNodeId) {
    context.edges.push({ from: startId, to: firstNodeId });
  }

  // Add end node and connect last nodes to it
  const endId = END_NODE_ID;
  lines.push(`  ${endId}((End))`);

  for (const lastId of lastNodeIds) {
    context.edges.push({ from: lastId, to: endId });
  }

  // Add subgraphs
  for (const subgraph of context.subgraphs) {
    lines.push("");
    lines.push(`  subgraph ${subgraph.id}[${subgraph.label}]`);
    for (const line of subgraph.content) {
      lines.push(`    ${line}`);
    }
    lines.push("  end");
  }

  // Add domain subgraphs (groupByDomain)
  if (opts.groupByDomain && context.domainNodes.size > 0) {
    const usedSubgraphIds = new Set<string>();
    for (const [domain, nodeIds] of context.domainNodes) {
      let subgraphId = `domain_${sanitizeId(domain)}`;
      // Deduplicate: distinct domain strings that sanitize to the same token
      let suffix = 2;
      while (usedSubgraphIds.has(subgraphId)) {
        subgraphId = `domain_${sanitizeId(domain)}_${suffix++}`;
      }
      usedSubgraphIds.add(subgraphId);
      lines.push("");
      lines.push(`  subgraph ${subgraphId}["${escapeLabel(domain)}"]`);
      for (const id of nodeIds) {
        lines.push(`    ${id}`);
      }
      lines.push("  end");
    }
  }

  // Add edges
  lines.push("");
  lines.push("  %% Edges");
  for (const edge of context.edges) {
    const arrow = edge.dashed ? "-.->" : "-->";
    if (edge.label && opts.showConditions) {
      lines.push(`  ${edge.from} ${arrow}|${escapeLabel(edge.label)}| ${edge.to}`);
    } else {
      lines.push(`  ${edge.from} ${arrow} ${edge.to}`);
    }
  }

  // Add styles for classes that actually appear on a node.
  lines.push("");
  lines.push("  %% Styles");
  const usedStyles = new Set<string>(["startStyle", "endStyle", ...context.styleClasses.values()]);
  for (const [key, style] of Object.entries(opts.styles)) {
    const className = `${key}Style`;
    if (style && usedStyles.has(className)) {
      lines.push(`  classDef ${className} ${style}`);
    }
  }

  // Apply styles
  lines.push(`  class ${startId} startStyle`);
  lines.push(`  class ${endId} endStyle`);

  for (const [nodeId, styleClass] of context.styleClasses) {
    lines.push(`  class ${nodeId} ${styleClass}`);
  }

  return { lines, context };
}

// =============================================================================
// Runtime overlay
// =============================================================================

/** Mermaid style per executed-step status, appended over the static styles. */
const TRACE_STYLES: Record<string, string> = {
  success: "fill:#052e16,stroke:#22c55e,stroke-width:3px,color:#dcfce7",
  error: "fill:#450a0a,stroke:#ef4444,stroke-width:3px,color:#fee2e2",
  aborted: "fill:#431407,stroke:#f97316,stroke-width:3px,color:#ffedd5",
  skipped: "fill:#1e1b4b,stroke:#6366f1,stroke-width:2px,stroke-dasharray:4 3,color:#e0e7ff",
  "cache-hit": "fill:#042f2e,stroke:#14b8a6,stroke-width:2px,color:#ccfbf1",
  running: "fill:#422006,stroke:#eab308,stroke-width:3px,color:#fef9c3",
  decision: "fill:#1e3a5f,stroke:#38bdf8,stroke-width:3px,color:#e0f2fe",
};

function iterationScope(instanceId: string, stepId: string): string {
  const prefix = `${stepId}@`;
  return instanceId.startsWith(prefix) ? instanceId.slice(prefix.length) : instanceId;
}

function collectBodyStepIds(nodes: StaticFlowNode[]): string[] {
  const ids: string[] = [];
  for (const node of nodes) {
    if (node.type === "step" && node.stepId) ids.push(node.stepId);
    ids.push(...collectBodyStepIds(getStaticChildren(node)));
  }
  return ids;
}

/** Shallow-copy each node, replacing every child list with `visit(children)`. */
function mapTree(
  nodes: StaticFlowNode[],
  visit: (nodes: StaticFlowNode[]) => StaticFlowNode[]
): StaticFlowNode[] {
  return nodes.map((node) => {
    const copy: StaticFlowNode = { ...node };
    switch (copy.type) {
      case "sequence":
      case "parallel":
      case "race":
        copy.children = visit(copy.children);
        break;
      case "conditional":
      case "decision":
        copy.consequent = visit(copy.consequent);
        if (copy.alternate) copy.alternate = visit(copy.alternate);
        break;
      case "switch":
        copy.cases = copy.cases.map((clause) => ({ ...clause, body: visit(clause.body) }));
        break;
      case "loop":
        copy.body = visit(copy.body);
        break;
      default:
        break;
    }
    return copy;
  });
}

function rewriteStepsForScope(nodes: StaticFlowNode[], scope: string): StaticFlowNode[] {
  return mapTree(nodes, (children) => rewriteStepsForScope(children, scope)).map((node) => {
    if (node.type === "step" && node.stepId) {
      node.name = `${node.name ?? node.stepId} (${scope})`;
      node.stepId = `${node.stepId}@${scope}`;
    }
    return node;
  });
}

/**
 * Replace a forEach whose body appears as multiple runtime instances with a
 * sequence of copies, one per observed iteration. The static skeleton is
 * unchanged; this is overlay-only.
 */
function unrollLoopsForTrace(ir: StaticWorkflowIR, trace: WorkflowTrace): StaticWorkflowIR {
  return { ...ir, root: { ...ir.root, children: unrollNodes(ir.root.children, trace) } };
}

function unrollNodes(nodes: StaticFlowNode[], trace: WorkflowTrace): StaticFlowNode[] {
  return nodes.flatMap((node) => {
    if (node.type === "loop") {
      const bodyIds = new Set(collectBodyStepIds(node.body));
      const scopes: string[] = [];
      for (const step of trace.steps) {
        if (!step.instanceId || !bodyIds.has(step.stepId)) continue;
        const scope = iterationScope(step.instanceId, step.stepId);
        if (!scopes.includes(scope)) scopes.push(scope);
      }
      if (scopes.length > 1) {
        return scopes.flatMap((scope) => rewriteStepsForScope(node.body, scope));
      }
    }
    return mapTree([node], (children) => unrollNodes(children, trace));
  });
}

/**
 * Render the static diagram with a runtime trace overlaid: every step the run
 * touched is restyled by its status (success / error / aborted / skipped /
 * cache-hit / running), and untouched steps stay in the base style — the
 * XState-inspect view of "whole shape + the path this run took".
 *
 * Matching is exact when the workflow is diagrammable (literal step ids); a
 * trace step whose id has no static node is reported via the returned
 * `unmatched` list rather than silently dropped. forEach iterations that share
 * a literal id are unrolled onto the overlay when the trace carries instance keys.
 */
export function renderStaticMermaidWithTrace(
  ir: StaticWorkflowIR,
  trace: WorkflowTrace,
  options: MermaidOptions = {}
): { mermaid: string; matched: string[]; unmatched: string[] } {
  const opts = resolveMermaidOptions(ir, options);
  const overlayIr = unrollLoopsForTrace(ir, trace);
  const { lines, context } = renderStaticMermaidInternal(overlayIr, opts);

  const usedStatuses = new Set<string>();
  const overlay: string[] = [];
  const matched: string[] = [];
  const unmatched: string[] = [];

  for (const step of trace.steps) {
    const matchKey = step.instanceId ?? step.stepId;
    const nodeId = context.stepIdMap.get(matchKey);
    if (!nodeId) {
      unmatched.push(matchKey);
      continue;
    }
    matched.push(matchKey);
    usedStatuses.add(step.status);
    // Appended last, so this class assignment wins over the base step style.
    overlay.push(`  class ${nodeId} trace_${step.status}`);
  }

  // Decisions: mark evaluated decision diamonds by the branch the run took.
  let decisionTaken = false;
  for (const decision of trace.decisions ?? []) {
    const nodeId = context.decisionIdMap.get(decision.decisionId);
    if (!nodeId) {
      unmatched.push(decision.decisionId);
      continue;
    }
    matched.push(decision.decisionId);
    decisionTaken = true;
    overlay.push(`  class ${nodeId} trace_decision`);
  }

  if (overlay.length > 0) {
    // classDefs first, then the (winning) class assignments.
    for (const status of usedStatuses) {
      lines.push(`  classDef trace_${status} ${TRACE_STYLES[status]}`);
    }
    if (decisionTaken) {
      lines.push(`  classDef trace_decision ${TRACE_STYLES.decision}`);
    }
    lines.push(...overlay);
  }

  return { mermaid: lines.join("\n"), matched, unmatched };
}

/** True when any saga step in the IR declared a `compensate` callback. */
export function hasCompensatedSagaSteps(nodes: StaticFlowNode[]): boolean {
  for (const node of nodes) {
    if (node.type === "saga-step" && node.hasCompensation) return true;
    if (node.type === "workflow-ref" && node.inlinedIR) {
      if (hasCompensatedSagaSteps(node.inlinedIR.root.children)) return true;
    }
    const children = getStaticChildren(node);
    if (children.length > 0 && hasCompensatedSagaSteps(children)) return true;
  }
  return false;
}

function resolveMermaidOptions(
  ir: StaticWorkflowIR,
  options: MermaidOptions = {}
): Required<MermaidOptions> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  if (options.showSagaCompensations === undefined) {
    opts.showSagaCompensations = hasCompensatedSagaSteps(ir.root.children);
  }
  return opts;
}

/**
 * Generate a Mermaid flowchart from static workflow IR.
 */
export function renderStaticMermaid(
  ir: StaticWorkflowIR,
  options: MermaidOptions = {}
): string {
  const opts = resolveMermaidOptions(ir, options);
  const { lines } = renderStaticMermaidInternal(ir, opts);
  return lines.join("\n");
}

// =============================================================================
// Internal Types
// =============================================================================

/** The End node every renderer emits; branches that exit early connect to it. */
const END_NODE_ID = "end_node";

interface RenderContext {
  opts: Required<MermaidOptions>;
  nodeCounter: number;
  edges: Edge[];
  subgraphs: Subgraph[];
  styleClasses: Map<string, string>;
  /** Map from IR stepId to mermaid node ID (for overlay features) */
  stepIdMap: Map<string, string>;
  /** Map from IR decisionId to mermaid node ID (for overlay features) */
  decisionIdMap: Map<string, string>;
  /** Optional label annotations appended to step labels (stepId -> annotation lines) */
  stepLabelAnnotations?: Map<string, string[]>;
  /** When rendering inside a loop, annotate step labels as per-iteration */
  inLoop?: { loopType: string; iterSource?: string };
  /** Map from domain name to mermaid node IDs belonging to that domain */
  domainNodes: Map<string, string[]>;
  /** Saga steps in source order, used to draw possible LIFO rollback paths */
  sagaSteps: Array<{ nodeId: string; compensationNodeId?: string }>;
}

interface Edge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
}

interface Subgraph {
  id: string;
  label: string;
  content: string[];
}

interface RenderResult {
  firstNodeId: string | null;
  lastNodeIds: string[];
}

// =============================================================================
// Node Rendering
// =============================================================================

function renderNodes(
  nodes: StaticFlowNode[],
  context: RenderContext,
  lines: string[]
): RenderResult {
  if (nodes.length === 0) {
    return { firstNodeId: null, lastNodeIds: [] };
  }

  let firstNodeId: string | null = null;
  let prevLastNodeIds: string[] = [];

  for (const node of nodes) {
    const result = renderNode(node, context, lines);

    // Track first node
    if (firstNodeId === null && result.firstNodeId) {
      firstNodeId = result.firstNodeId;
    }

    // Connect previous nodes to current first node
    if (result.firstNodeId) {
      for (const prevId of prevLastNodeIds) {
        context.edges.push({ from: prevId, to: result.firstNodeId });
      }
    }

    prevLastNodeIds = result.lastNodeIds;
  }

  return {
    firstNodeId,
    lastNodeIds: prevLastNodeIds,
  };
}

function renderNode(
  node: StaticFlowNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  switch (node.type) {
    case "step":
      return renderStepNode(node, context, lines);

    case "saga-step":
      return renderSagaStepNode(node, context, lines);

    case "stream":
      return renderStreamNode(node, context, lines);

    case "sequence":
      return renderSequenceNode(node, context, lines);

    case "parallel":
      return renderParallelNode(node, context, lines);

    case "race":
      return renderRaceNode(node, context, lines);

    case "conditional":
      return renderConditionalNode(node, context, lines);

    case "decision":
      return renderDecisionNode(node, context, lines);

    case "switch":
      return renderSwitchNode(node, context, lines);

    case "loop":
      return renderLoopNode(node, context, lines);

    case "workflow-ref":
      return renderWorkflowRefNode(node, context, lines);

    case "unknown":
      return renderUnknownNode(node, context, lines);

    default:
      return { firstNodeId: null, lastNodeIds: [] };
  }
}

/**
 * Step kind suffix for Mermaid label from callee and node metadata.
 * Returns empty string if callee is not a known step.* helper.
 */
function getStepKindSuffix(node: StaticStepNode): string {
  const durable = durableStepKindSuffix(node);
  if (durable) return durable;
  const callee = node.callee;
  if (!callee) return "";
  if (callee === "step.sleep") {
    return node.sleepDuration ? ` (Sleep: ${node.sleepDuration})` : " (Sleep)";
  }
  if (callee === "step.retry") {
    return formatRetrySuffix(node.retry);
  }
  if (callee === "step.withTimeout") {
    const ms = node.timeout?.ms;
    return ms != null && ms !== "<dynamic>" ? ` (Timeout: ${ms}ms)` : " (Timeout)";
  }
  if (callee === "step.try") return " (Try)";
  if (callee === "step.fromResult") return " (FromResult)";
  if (callee === "step.run") return " (Run)";
  if (callee === "step.andThen") return " (AndThen)";
  if (callee === "step.match") return " (Match)";
  if (callee === "step.map") return " (Map)";
  if (callee === "step.withFallback") return " (Fallback)";
  if (callee === "step.withResource") return " (Resource)";
  if (callee === "step.workflow") return " (Workflow)";
  return "";
}

function renderStepNode(
  node: StaticStepNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const nodeId = `step_${++context.nodeCounter}`;
  let label = node.name ?? (node.callee ? extractFunctionName(node.callee) : "step");

  // Determine if retry should be expanded into a separate node
  const isRetryStep =
    node.callee === "step.retry" ||
    (!node.callee?.startsWith("step.") && node.retry);
  const shouldExpandRetry = context.opts.expandRetry && isRetryStep && node.retry;

  const kindSuffix = getStepKindSuffix(node);
  if (shouldExpandRetry) {
    // When expanding retry, don't add retry suffix to the step label
    // Strip retry suffix from kind suffix if present
    if (kindSuffix && !kindSuffix.includes("Retry")) {
      label += kindSuffix;
    }
  } else if (kindSuffix) {
    label += kindSuffix;
  } else {
    // When callee is a regular step() with retry/timeout options
    if (node.retry) {
      label += formatRetrySuffix(node.retry);
    }
    if (node.timeout) {
      const ms = node.timeout.ms;
      label += ms != null && ms !== "<dynamic>" ? ` (Timeout: ${ms}ms)` : " (Timeout)";
    }
  }

  if (context.opts.showKeys && node.key) {
    label = `${label}\\n[${node.key}]`;
  }

  // dep source info is shown in step details table, not in diagram labels

  // Apply label annotations from enhanced renderer (data flow, errors)
  if (context.stepLabelAnnotations && node.stepId) {
    const annotations = context.stepLabelAnnotations.get(node.stepId);
    if (annotations) {
      for (const annotation of annotations) {
        label += `\\n${annotation}`;
      }
    }
  }

  // Append tags as small annotation text
  if (node.tags && node.tags.length > 0) {
    label += `\\n[${node.tags.join(", ")}]`;
  }

  if (node.workflowRef) {
    // A step whose dep runs a child workflow. Subroutine shape and ref styling to
    // match an inline `childWorkflow.run(...)`, keeping the step's own name so the
    // diagram still says which step makes the call.
    lines.push(`  ${nodeId}[["${escapeLabel(`${label} (${node.workflowRef})`)}"]]`);
    context.styleClasses.set(nodeId, "workflowRefStyle");
  } else {
    lines.push(`  ${nodeId}["${escapeLabel(label)}"]`);
    context.styleClasses.set(nodeId, "stepStyle");
  }

  // Track step ID -> mermaid node ID for overlay features
  if (node.stepId) {
    context.stepIdMap.set(node.stepId, nodeId);
  }

  // Track domain membership for groupByDomain subgraphs
  if (context.opts.groupByDomain && node.domain) {
    const domainList = context.domainNodes.get(node.domain);
    if (domainList) {
      domainList.push(nodeId);
    } else {
      context.domainNodes.set(node.domain, [nodeId]);
    }
  }

  // Track the last node IDs that continue the normal flow
  let lastNodeIds: string[] = [nodeId];

  // Expand retry into a separate retry logic node
  if (shouldExpandRetry) {
    const retryId = `retry_${context.nodeCounter}`;
    const attempts = node.retry!.attempts;
    const retryLabel =
      attempts != null && attempts !== "<dynamic>"
        ? `Retry Logic (${attempts} attempts)`
        : "Retry Logic";
    lines.push(`  ${retryId}{"${escapeLabel(retryLabel)}"}`);
    context.styleClasses.set(retryId, "retryLogicStyle");

    // Step connects to retry node
    context.edges.push({ from: nodeId, to: retryId });

    // Retry node has two outcomes
    const retrySuccessId = `retry_ok_${context.nodeCounter}`;
    lines.push(`  ${retrySuccessId}["Success"]`);
    context.styleClasses.set(retrySuccessId, "stepStyle");
    context.edges.push({ from: retryId, to: retrySuccessId, label: "Success" });

    // "Retries Exhausted" terminal node
    const retryFailId = `retry_fail_${context.nodeCounter}`;
    lines.push(`  ${retryFailId}["Retries Exhausted"]`);
    context.styleClasses.set(retryFailId, "errorExitStyle");
    context.edges.push({
      from: retryId,
      to: retryFailId,
      label: "Retries Exhausted",
    });

    lastNodeIds = [retrySuccessId];
  }

  // Inline error exit nodes for steps with declared errors
  if (context.opts.showInlineErrors && node.errors && node.errors.length > 0) {
    for (const errorName of node.errors) {
      const errNodeId = `err_${nodeId}_${sanitizeId(errorName)}`;
      lines.push(`  ${errNodeId}["${escapeLabel(errorName)}"]`);
      context.styleClasses.set(errNodeId, "errorExitStyle");
      context.edges.push({
        from: nodeId,
        to: errNodeId,
        label: errorName,
      });
    }
  }

  return {
    firstNodeId: nodeId,
    lastNodeIds,
  };
}

function renderSagaStepNode(
  node: StaticSagaStepNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const nodeId = `saga_step_${++context.nodeCounter}`;
  let label = node.name ?? (node.callee ? extractFunctionName(node.callee) : "saga-step");

  if (context.opts.showKeys && node.key) {
    label = `${label}\\n[${node.key}]`;
  }

  if (node.hasCompensation) {
    label += "\\n(compensable)";
  }
  if (node.isTryStep) {
    label += "\\n(try)";
  }

  lines.push(`  ${nodeId}["${escapeLabel(label)}"]`);
  context.styleClasses.set(nodeId, "sagaStepStyle");

  if (node.name) {
    context.stepIdMap.set(node.name, nodeId);
  }

  let compensationNodeId: string | undefined;
  if (context.opts.showSagaCompensations && node.hasCompensation) {
    const compensationIndex = context.sagaSteps.filter(
      (step) => step.compensationNodeId,
    ).length + 1;
    compensationNodeId = `compensation_${compensationIndex}`;
    const compensationLabel = node.compensationCallee
      ? `undo: ${extractFunctionName(node.compensationCallee)}`
      : `undo: ${node.name ?? "step"}`;
    lines.push(`  ${compensationNodeId}["${escapeLabel(compensationLabel)}"]`);
    context.styleClasses.set(compensationNodeId, "compensationStyle");
  }

  context.sagaSteps.push({ nodeId, compensationNodeId });

  return {
    firstNodeId: nodeId,
    lastNodeIds: [nodeId],
  };
}

/**
 * Draw every possible saga failure entry point. A failure rolls back the
 * compensable steps that completed before it, in reverse source order.
 */
function renderSagaCompensationPaths(
  context: RenderContext,
  lines: string[],
): void {
  const originalFailureId = "saga_original_failure";
  const compensationFailureId = "saga_compensation_failure";
  lines.push(`  ${originalFailureId}["Original failure"]`);
  lines.push(`  ${compensationFailureId}["SagaCompensationError"]`);
  context.styleClasses.set(originalFailureId, "errorExitStyle");
  context.styleClasses.set(compensationFailureId, "errorExitStyle");

  for (let index = 0; index < context.sagaSteps.length; index++) {
    const step = context.sagaSteps[index]!;
    const priorCompensations = context.sagaSteps
      .slice(0, index)
      .map((entry) => entry.compensationNodeId)
      .filter((id): id is string => Boolean(id))
      .reverse();
    context.edges.push({
      from: step.nodeId,
      to: priorCompensations[0] ?? originalFailureId,
      label: priorCompensations.length > 0 ? "error · rollback" : "error",
      dashed: true,
    });
  }

  const compensations = context.sagaSteps
    .map((entry) => entry.compensationNodeId)
    .filter((id): id is string => Boolean(id));
  for (let index = compensations.length - 1; index >= 0; index--) {
    const compensationId = compensations[index]!;
    context.edges.push({
      from: compensationId,
      to: compensations[index - 1] ?? originalFailureId,
      label: index > 0 ? "then" : "original error",
      dashed: true,
    });
    context.edges.push({
      from: compensationId,
      to: compensationFailureId,
      label: "failure",
      dashed: true,
    });
  }
}

function renderStreamNode(
  node: StaticStreamNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const nodeId = `stream_${++context.nodeCounter}`;
  const label = node.namespace ? `stream:${node.namespace}` : `stream:${node.streamType}`;

  lines.push(`  ${nodeId}[/"${escapeLabel(label)}"/]`);
  context.styleClasses.set(nodeId, "streamStyle");

  return {
    firstNodeId: nodeId,
    lastNodeIds: [nodeId],
  };
}

function renderSequenceNode(
  node: StaticSequenceNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  return renderNodes(node.children, context, lines);
}

function renderParallelNode(
  node: StaticParallelNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const forkId = `parallel_fork_${++context.nodeCounter}`;
  const joinId = `parallel_join_${++context.nodeCounter}`;

  // Fork node (diamond shape for parallel) - include name if present
  const modeLabel = node.mode === "allSettled" ? "AllSettled" : node.mode;
  const parallelLabel = node.name
    ? `${escapeLabel(node.name)} (${modeLabel})`
    : `Parallel (${modeLabel})`;
  lines.push(`  ${forkId}{{"${parallelLabel}"}}`);
  context.styleClasses.set(forkId, "parallelStyle");

  // Join node
  lines.push(`  ${joinId}{{"Join"}}`);
  context.styleClasses.set(joinId, "parallelStyle");

  // Render each branch
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    const branchResult = renderNode(child, context, lines);

    // Connect fork to branch start
    if (branchResult.firstNodeId) {
      context.edges.push({
        from: forkId,
        to: branchResult.firstNodeId,
        label: `branch ${i + 1}`,
      });
    }

    // Connect branch end to join; a step.allSettled branch says which errors it keeps
    const last = child.type === "sequence" ? child.children.at(-1) : child;
    const kept = last?.type === "step" && last.collectedErrors?.length
      ? `keeps ${last.collectedErrors.join(", ")}`
      : undefined;
    for (const lastId of branchResult.lastNodeIds) {
      context.edges.push({ from: lastId, to: joinId, ...(kept && { label: kept }) });
    }
  }

  return {
    firstNodeId: forkId,
    lastNodeIds: [joinId],
  };
}

function renderRaceNode(
  node: StaticRaceNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const forkId = `race_fork_${++context.nodeCounter}`;
  const joinId = `race_join_${++context.nodeCounter}`;

  // Fork node (hexagon for race) - include name if present
  const raceLabel = node.name ? escapeLabel(node.name) : "Race";
  lines.push(`  ${forkId}{{"${raceLabel}"}}`);
  context.styleClasses.set(forkId, "raceStyle");

  // Join node
  lines.push(`  ${joinId}{{"Winner"}}`);
  context.styleClasses.set(joinId, "raceStyle");

  // Render each competing branch
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    const branchResult = renderNode(child, context, lines);

    // Connect fork to branch start
    if (branchResult.firstNodeId) {
      context.edges.push({
        from: forkId,
        to: branchResult.firstNodeId,
        label: `racer ${i + 1}`,
      });
    }

    // Connect branch end to join (dashed - only winner proceeds)
    for (const lastId of branchResult.lastNodeIds) {
      context.edges.push({ from: lastId, to: joinId });
    }
  }

  return {
    firstNodeId: forkId,
    lastNodeIds: [joinId],
  };
}

function renderConditionalNode(
  node: StaticConditionalNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const decisionId = `decision_${++context.nodeCounter}`;

  // Decision diamond
  const conditionLabel = truncate(node.condition, 30);
  lines.push(`  ${decisionId}{"${escapeLabel(conditionLabel)}"}`);
  context.styleClasses.set(decisionId, "conditionalStyle");
  // Register the derived id so a runtime trace can highlight this branch the
  // same way it highlights an authored step.if decision.
  if (node.derivedId) {
    context.decisionIdMap.set(node.derivedId, decisionId);
  }

  const lastNodeIds: string[] = [];

  // A branch that ends the run (return/throw) goes to End instead of
  // continuing past the conditional.
  const renderBranch = (nodes: StaticFlowNode[], label: string, exits: boolean): void => {
    const result = renderNodes(nodes, context, lines);
    if (result.firstNodeId) {
      context.edges.push({ from: decisionId, to: result.firstNodeId, label });
      if (exits) {
        for (const id of result.lastNodeIds) context.edges.push({ from: id, to: END_NODE_ID });
      } else {
        lastNodeIds.push(...result.lastNodeIds);
      }
    } else if (exits) {
      context.edges.push({ from: decisionId, to: END_NODE_ID, label });
    }
  };

  // True/consequent branch
  const negated = node.helper === "unless" || node.helper === "unlessOr";
  renderBranch(node.consequent, negated ? "false" : "true", node.consequentExits === true);

  // False/alternate branch
  if ((node.alternate && node.alternate.length > 0) || node.alternateExits) {
    renderBranch(node.alternate ?? [], negated ? "true" : "false", node.alternateExits === true);
  } else {
    // No alternate - decision can skip directly
    lastNodeIds.push(decisionId);
  }

  if (context.opts.sameLevelConditionals && lastNodeIds.length > 0) {
    const mergeId = `merge_${++context.nodeCounter}`;
    lines.push(`  ${mergeId}["Merge"]`);
    context.styleClasses.set(mergeId, "mergeStyle");
    for (const id of lastNodeIds) {
      context.edges.push({ from: id, to: mergeId });
    }
    return {
      firstNodeId: decisionId,
      lastNodeIds: [mergeId],
    };
  }

  return {
    firstNodeId: decisionId,
    lastNodeIds,
  };
}

function renderDecisionNode(
  node: StaticDecisionNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const nodeId = `decision_${++context.nodeCounter}`;

  // Decision diamond - use conditionLabel for better readability
  const label = node.conditionLabel || truncate(node.condition, 30);
  lines.push(`  ${nodeId}{"${escapeLabel(label)}"}`);
  context.styleClasses.set(nodeId, "conditionalStyle");
  if (node.decisionId && node.decisionId !== "<dynamic>") {
    context.decisionIdMap.set(node.decisionId, nodeId);
  }

  const lastNodeIds: string[] = [];

  // Determine semantic edge labels from conditionLabel
  const hasSemanticLabel =
    node.conditionLabel && node.conditionLabel !== "<dynamic>";
  const trueBranchLabel = hasSemanticLabel ? node.conditionLabel : "true";
  const falseBranchLabel = hasSemanticLabel
    ? `Not ${node.conditionLabel}`
    : "false";

  // True/consequent branch
  const trueResult = renderNodes(node.consequent, context, lines);
  if (trueResult.firstNodeId) {
    context.edges.push({
      from: nodeId,
      to: trueResult.firstNodeId,
      label: trueBranchLabel,
    });
    lastNodeIds.push(...trueResult.lastNodeIds);
  }

  // False/alternate branch
  if (node.alternate && node.alternate.length > 0) {
    const falseResult = renderNodes(node.alternate, context, lines);
    if (falseResult.firstNodeId) {
      context.edges.push({
        from: nodeId,
        to: falseResult.firstNodeId,
        label: falseBranchLabel,
      });
      lastNodeIds.push(...falseResult.lastNodeIds);
    }
  } else {
    // No alternate - decision can skip directly
    lastNodeIds.push(nodeId);
  }

  if (context.opts.sameLevelConditionals && lastNodeIds.length > 0) {
    const mergeId = `merge_${++context.nodeCounter}`;
    lines.push(`  ${mergeId}["Merge"]`);
    context.styleClasses.set(mergeId, "mergeStyle");
    for (const id of lastNodeIds) {
      context.edges.push({ from: id, to: mergeId });
    }
    return {
      firstNodeId: nodeId,
      lastNodeIds: [mergeId],
    };
  }

  return {
    firstNodeId: nodeId,
    lastNodeIds,
  };
}

function renderSwitchNode(
  node: StaticSwitchNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const switchId = `switch_${++context.nodeCounter}`;

  // Switch diamond
  const exprLabel = truncate(node.expression, 30);
  lines.push(`  ${switchId}{"${escapeLabel(`switch: ${exprLabel}`)}"}`);
  context.styleClasses.set(switchId, "switchStyle");

  const lastNodeIds: string[] = [];

  // Each case branch
  for (const caseClause of node.cases) {
    if (caseClause.body.length === 0) continue;

    const caseResult = renderNodes(caseClause.body, context, lines);
    if (caseResult.firstNodeId) {
      const caseLabel = caseClause.isDefault
        ? "default"
        : truncate(caseClause.value ?? "", 15);
      context.edges.push({
        from: switchId,
        to: caseResult.firstNodeId,
        label: caseLabel,
      });
      lastNodeIds.push(...caseResult.lastNodeIds);
    }
  }

  // If no cases with bodies, switch itself is the end
  if (lastNodeIds.length === 0) {
    lastNodeIds.push(switchId);
  }

  return {
    firstNodeId: switchId,
    lastNodeIds,
  };
}

function renderLoopNode(
  node: StaticLoopNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const loopStartId = `loop_start_${++context.nodeCounter}`;
  const loopEndId = `loop_end_${++context.nodeCounter}`;

  // Loop start (stadium shape)
  lines.push(`  ${loopStartId}(["${escapeLabel(formatLoopStartLabel(node), true)}"])`);
  context.styleClasses.set(loopStartId, "loopStyle");

  // Loop body (mark context so step labels get "per-iteration")
  const prevInLoop = context.inLoop;
  context.inLoop = { loopType: node.loopType, iterSource: node.iterSource };
  const bodyResult = renderNodes(node.body, context, lines);
  context.inLoop = prevInLoop;

  // Connect loop start to body
  if (bodyResult.firstNodeId) {
    context.edges.push({
      from: loopStartId,
      to: bodyResult.firstNodeId,
      label: "iterate",
    });
  }

  // Loop end check
  lines.push(`  ${loopEndId}(["${escapeLabel(formatLoopEndLabel(node))}"])`);
  context.styleClasses.set(loopEndId, "loopStyle");

  // Connect body end to loop check
  for (const lastId of bodyResult.lastNodeIds) {
    context.edges.push({ from: lastId, to: loopEndId });
  }

  // Loop back
  context.edges.push({
    from: loopEndId,
    to: loopStartId,
    label: "next",
  });

  if (
    context.opts.showInlineErrors &&
    node.loopType === "step.forEach" &&
    node.maxIterations != null
  ) {
    const errNodeId = `err_${loopEndId}_IterationLimitError`;
    lines.push(`  ${errNodeId}["IterationLimitError"]`);
    context.styleClasses.set(errNodeId, "errorExitStyle");
    context.edges.push({
      from: loopEndId,
      to: errNodeId,
      label: "IterationLimitError",
    });
  }

  return {
    firstNodeId: loopStartId,
    lastNodeIds: [loopEndId],
  };
}

function renderWorkflowRefNode(
  node: StaticWorkflowRefNode,
  context: RenderContext,
  lines: string[]
): RenderResult {
  const nodeId = `workflow_ref_${++context.nodeCounter}`;

  // Subroutine shape for workflow reference
  const label = `[[${node.workflowName}]]`;
  lines.push(`  ${nodeId}${label}`);
  context.styleClasses.set(nodeId, "workflowRefStyle");

  return {
    firstNodeId: nodeId,
    lastNodeIds: [nodeId],
  };
}

function renderUnknownNode(
  node: StaticFlowNode & { type: "unknown" },
  context: RenderContext,
  lines: string[]
): RenderResult {
  const nodeId = `unknown_${++context.nodeCounter}`;

  lines.push(`  ${nodeId}[/"Unknown: ${escapeLabel(node.reason)}"/]`);

  return {
    firstNodeId: nodeId,
    lastNodeIds: [nodeId],
  };
}

// =============================================================================
// Utilities
// =============================================================================

/** `keepBrackets` is for quoted labels (stadium nodes), where `{i}` stays readable. */
export function escapeLabel(label: string, keepBrackets = false): string {
  const escaped = label
    .replace(/\\n/g, " ")
    .replace(/\r?\n/g, " ")
    .replace(/"/g, "'")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/#/g, "&num;")
    .replace(/\|/g, "&#124;");
  return keepBrackets ? escaped : escaped.replace(/[[{]/g, "(").replace(/[\]}]/g, ")");
}

function truncate(str: string, maxLength: number): string {
  if (str.length <= maxLength) return str;
  return str.slice(0, maxLength - 3) + "...";
}

function formatRetrySuffix(retry: StaticStepNode["retry"]): string {
  if (!retry) return " (Retry)";
  const attempts =
    retry.attempts != null && retry.attempts !== "<dynamic>"
      ? String(retry.attempts)
      : undefined;
  const backoff =
    retry.backoff != null && retry.backoff !== "<dynamic>" ? retry.backoff : undefined;
  if (attempts && backoff) return ` (Retry: ${attempts}, ${backoff})`;
  if (attempts) return ` (Retry: ${attempts})`;
  if (backoff) return ` (Retry: ${backoff})`;
  return " (Retry)";
}

/** Stadium label for a loop start node. `step.forEach` uses the loop id, not the collection expression. */
export function formatLoopStartLabel(node: StaticLoopNode): string {
  if (node.loopType === "step.forEach") {
    const name = node.loopId ?? node.name ?? "forEach";
    const details: string[] = [];
    if (node.stepIdPattern) details.push(node.stepIdPattern);
    if (node.maxIterations != null) details.push(`max ${node.maxIterations}`);
    return details.length > 0 ? `${name} (${details.join(", ")})` : name;
  }
  return node.iterSource
    ? `${node.loopType}: ${truncate(node.iterSource, 20)}`
    : node.loopType;
}

export const formatLoopEndLabel = (node: StaticLoopNode): string =>
  node.loopType === "step.forEach" ? "more items?" : "Continue?";

// =============================================================================
// Simplified Mermaid (Path-based)
// =============================================================================

/**
 * Generate a simplified Mermaid diagram showing just the paths.
 */
export function renderPathsMermaid(
  paths: Array<{
    id: string;
    steps: Array<{ name?: string; nodeId: string }>;
    conditions: Array<{ expression: string; mustBe: boolean }>;
  }>,
  options: MermaidOptions = {}
): string {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const lines: string[] = [];

  lines.push(`flowchart ${opts.direction}`);
  lines.push("");

  // Create unique node IDs for each step across all paths
  // Use nodeId as the unique key to avoid merging distinct steps with the same name
  const stepNodes = new Map<string, { id: string; name: string }>();
  let nodeCounter = 0;

  for (const path of paths) {
    for (const step of path.steps) {
      const key = step.nodeId; // Use nodeId to keep distinct steps separate
      if (!stepNodes.has(key)) {
        stepNodes.set(key, {
          id: `step_${++nodeCounter}`,
          name: step.name ?? step.nodeId,
        });
      }
    }
  }

  // Add start and end nodes
  lines.push("  start((Start))");
  lines.push("  end_node((End))");
  lines.push("");

  // Add all step nodes
  for (const [_nodeId, stepInfo] of stepNodes) {
    lines.push(`  ${stepInfo.id}["${escapeLabel(stepInfo.name)}"]`);
  }
  lines.push("");

  // Add edges for each path
  const edges = new Set<string>();

  for (const path of paths) {
    if (path.steps.length === 0) continue;

    // Start to first step
    const firstStep = path.steps[0];
    const firstStepInfo = stepNodes.get(firstStep.nodeId)!;
    edges.add(`start --> ${firstStepInfo.id}`);

    // Between steps
    for (let i = 0; i < path.steps.length - 1; i++) {
      const current = path.steps[i];
      const next = path.steps[i + 1];
      const currentInfo = stepNodes.get(current.nodeId)!;
      const nextInfo = stepNodes.get(next.nodeId)!;
      edges.add(`${currentInfo.id} --> ${nextInfo.id}`);
    }

    // Last step to end
    const lastStep = path.steps[path.steps.length - 1];
    const lastStepInfo = stepNodes.get(lastStep.nodeId)!;
    edges.add(`${lastStepInfo.id} --> end_node`);
  }

  // Add edges
  lines.push("  %% Edges");
  for (const edge of edges) {
    lines.push(`  ${edge}`);
  }

  return lines.join("\n");
}

// =============================================================================
// Enhanced Mermaid with Data Flow & Errors
// =============================================================================

import { buildDataFlowGraph } from "../data-flow";
import { analyzeErrorFlow } from "../error-flow";

/**
 * Options for enhanced Mermaid rendering.
 */
export interface EnhancedMermaidOptions extends MermaidOptions {
  /** Show data flow edges between steps */
  showDataFlow?: boolean;
  /** Show errors as annotations on steps */
  showErrors?: boolean;
  /** Show errors as separate nodes */
  showErrorNodes?: boolean;
  /** Show steps that don't declare errors with warning style */
  highlightMissingErrors?: boolean;
}

const DEFAULT_ENHANCED_OPTIONS: EnhancedMermaidOptions = {
  ...DEFAULT_OPTIONS,
  showDataFlow: true,
  showErrors: true,
  showErrorNodes: false,
  highlightMissingErrors: true,
};

/**
 * Generate an enhanced Mermaid diagram with data flow and error annotations.
 * Uses renderStaticMermaid as the base and overlays data-flow edges and
 * error annotations from the error-flow analyzer.
 */
export function renderEnhancedMermaid(
  ir: StaticWorkflowIR,
  options: EnhancedMermaidOptions = {}
): string {
  const opts = { ...DEFAULT_ENHANCED_OPTIONS, ...options };

  // Build data flow and error analysis
  const dataFlow = buildDataFlowGraph(ir);
  const errorFlow = analyzeErrorFlow(ir);

  // Build step label annotations from data flow and error analysis
  const stepLabelAnnotations = new Map<string, string[]>();
  for (const stepError of errorFlow.stepErrors) {
    const annotations: string[] = [];

    // Data flow annotation
    if (opts.showDataFlow) {
      const dataNode = dataFlow.nodes.find(n => n.id === stepError.stepId);
      if (dataNode?.writes) {
        annotations.push(`out: ${dataNode.writes}`);
      }
    }

    // Error annotation
    if (opts.showErrors && stepError.errors.length > 0) {
      const errorList = stepError.errors.slice(0, 2).join(", ");
      const suffix = stepError.errors.length > 2 ? "..." : "";
      annotations.push(`errors: ${errorList}${suffix}`);
    }

    if (annotations.length > 0) {
      stepLabelAnnotations.set(stepError.stepId, annotations);
    }
  }

  // Use static renderer with inline errors enabled as the base
  const baseOpts: Required<MermaidOptions> = {
    ...resolveMermaidOptions(ir, opts),
    showInlineErrors: opts.showInlineErrors ?? false,
    expandRetry: opts.expandRetry ?? false,
  };
  const { lines, context } = renderStaticMermaidInternal(ir, baseOpts, stepLabelAnnotations);

  // Use stepIdMap from the static renderer context
  const stepIdMap = context.stepIdMap;

  // Overlay: data flow edges
  if (opts.showDataFlow && dataFlow.edges.length > 0) {
    lines.push("");
    lines.push("  %% Data Flow");
    for (const edge of dataFlow.edges) {
      const fromId = stepIdMap.get(edge.from);
      const toId = stepIdMap.get(edge.to);
      if (fromId && toId) {
        lines.push(`  ${fromId} -.->|${edge.key}| ${toId}`);
      }
    }
  }

  // Overlay: error nodes in subgraph (from error-flow analysis)
  if (opts.showErrorNodes && errorFlow.allErrors.length > 0) {
    lines.push("");
    lines.push("  %% Error Types");
    lines.push("  subgraph Errors");
    for (const error of errorFlow.allErrors) {
      lines.push(`    err_${sanitizeId(error)}(["${error}"])`);
    }
    lines.push("  end");
    lines.push("");
    lines.push("  %% Error Edges");
    for (const step of errorFlow.stepErrors) {
      const mermaidId = stepIdMap.get(step.stepId);
      if (mermaidId) {
        for (const error of step.errors) {
          lines.push(`  ${mermaidId} -.->|throws| err_${sanitizeId(error)}`);
        }
      }
    }
  }

  // Overlay: additional enhanced styles
  lines.push("  classDef errorStyle fill:#ffcdd2,stroke:#c62828");
  lines.push("  classDef noErrorStyle fill:#fff3cd,stroke:#856404");
  lines.push("  classDef dataFlowStyle stroke:#1565c0,stroke-width:2px,stroke-dasharray:5");

  // Apply missing-error highlighting
  if (opts.highlightMissingErrors) {
    for (const [stepId, mermaidId] of stepIdMap) {
      const hasErrors = errorFlow.stepErrors.find(s => s.stepId === stepId)?.errors.length ?? 0;
      if (hasErrors === 0) {
        lines.push(`  class ${mermaidId} noErrorStyle`);
      }
    }
  }

  // Style error subgraph nodes
  if (opts.showErrorNodes) {
    for (const error of errorFlow.allErrors) {
      lines.push(`  class err_${sanitizeId(error)} errorStyle`);
    }
  }

  return lines.join("\n");
}

/**
 * Sanitize a string for use as a Mermaid node ID.
 */
function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_]/g, "_");
}
