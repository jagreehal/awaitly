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
    paths: [[]],
    leaving: [],
    unreachedSagaSteps: [],
    decisions: new Map(),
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
  sagaSteps: Array<{ nodeId: string; compensationNodeId?: string; branches: string[] }>;
  /**
   * The paths that reach the node being rendered, each the branches it took: `<decision id>=<branch>`, outermost
   * first. Two saga steps on different branches of the same decision never both run, so neither is undone for the
   * other's failure. A step reached by several paths (after a conditional break, or by falling through a case) is
   * recorded once per path.
   */
  paths: string[][];
  /**
   * The switches and loops being rendered, innermost last. A branch that leaves (break, return, throw, continue)
   * inside a switch case goes on after the switch; its ends and, for a break, its paths are collected here.
   */
  leaving: Array<{ kind: "switch" | "loop"; nodes: string[]; paths: string[][] }>;
  /** Saga steps no path reaches, as after a case's endless loop: drawn, with nothing to undo when they fail */
  unreachedSagaSteps: string[];
  /** The choices of each decision other than an if's `true` and `false`: a switch's cases, a case exit's stop and go */
  decisions: Map<string, string[]>;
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
  // Concurrent branches and loop bodies may run in part or not at all: what follows them is on the paths before
  if (node.type === "parallel" || node.type === "race" || node.type === "loop") {
    const before = context.paths;
    try {
      return renderNodeOfType(node, context, lines);
    } finally {
      context.paths = before;
    }
  }
  return renderNodeOfType(node, context, lines);
}

function renderNodeOfType(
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
    // The step it undoes, then what it calls: undos often share a helper, removed(Model, id), and would read alike
    const undoes = node.compensationCallee ? extractFunctionName(node.compensationCallee) : undefined;
    const compensationLabel = node.name ? `undo ${node.name}${undoes ? `: ${undoes}` : ""}` : `undo: ${undoes ?? "step"}`;
    lines.push(`  ${compensationNodeId}["${escapeLabel(compensationLabel)}"]`);
    context.styleClasses.set(compensationNodeId, "compensationStyle");
  }

  for (const path of context.paths) context.sagaSteps.push({ nodeId, compensationNodeId, branches: path });
  if (context.paths.length === 0) context.unreachedSagaSteps.push(nodeId);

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

  // Each compensation edge once, however many failures share it
  const drawn = new Set<string>();
  const draw = (from: string, to: string, label: string): void => {
    const key = `${from}|${to}|${label}`;
    if (drawn.has(key)) return;
    drawn.add(key);
    context.edges.push({ from, to, label, dashed: true });
  };

  type Undoable = { nodeId: string; compensationNodeId: string; branches: string[] };
  const undoables = context.sagaSteps.filter((entry): entry is Undoable => Boolean(entry.compensationNodeId));

  // How each undo goes on once it has run, drawn the first time a failure may reach it. It does not depend on which
  // step failed: that failure's own branches only rule out undos, never add one
  const chained = new Set<Undoable>();
  const chain = (later: Undoable): void => {
    if (chained.has(later)) return;
    chained.add(later);
    const before = undoables
      .slice(0, undoables.indexOf(later))
      .filter((entry) => entry.nodeId !== later.nodeId && onTheSamePath(entry.branches, later.branches));
    // On a path where none of the undos before it ran, the saga ends with the original error
    if (mayNoneHaveRun(context.decisions, later.branches, before)) draw(later.compensationNodeId, originalFailureId, "original error");
    // Then the undos that may run just before it: each may have run with it, on a path where none between them ran
    before.forEach((candidate, at) => {
      const both = [...candidate.branches, ...later.branches];
      const between = before.slice(at + 1).filter((entry) => onTheSamePath(entry.branches, both));
      if (mayNoneHaveRun(context.decisions, both, between)) draw(later.compensationNodeId, candidate.compensationNodeId, "then");
    });
  };

  for (let index = 0; index < context.sagaSteps.length; index++) {
    const step = context.sagaSteps[index]!;
    // The compensable steps that may have run before this one: those on its own path
    const pool = context.sagaSteps
      .slice(0, index)
      .filter((entry): entry is Undoable =>
        Boolean(entry.compensationNodeId) && entry.nodeId !== step.nodeId && onTheSamePath(entry.branches, step.branches));
    // The undos that may come first: each may have run on a path where none of the later ones did
    const first = pool.filter((entry, at) => {
      const ran = [...step.branches, ...entry.branches];
      return mayNoneHaveRun(context.decisions, ran, pool.slice(at + 1).filter((later) => onTheSamePath(later.branches, ran)));
    });
    // On a path where none of them ran, there is nothing to undo
    if (mayNoneHaveRun(context.decisions, step.branches, pool)) draw(step.nodeId, originalFailureId, "error");
    for (const entry of first) {
      draw(step.nodeId, entry.compensationNodeId, "error · rollback");
    }
    for (const entry of pool) chain(entry);
  }

  for (const entry of context.sagaSteps) {
    if (entry.compensationNodeId) draw(entry.compensationNodeId, compensationFailureId, "failure");
  }
  // A step on no path (after an endless loop, say) still has its own failure drawn
  for (const nodeId of context.unreachedSagaSteps) draw(nodeId, originalFailureId, "error");
}

/** Renders on a branch: the paths reaching it take the branch. Returns the paths that complete it, too. */
function onBranch(context: RenderContext, branch: string, render: () => RenderResult): RenderResult & { paths: string[][] } {
  const before = context.paths;
  context.paths = before.map((path) => [...path, branch]);
  try {
    const result = render();
    return { ...result, paths: context.paths };
  } finally {
    context.paths = before;
  }
}

/**
 * The paths that go on after a decision: those that complete its branches, simplified so that sequences of ifs
 * and switches do not multiply them. Paths that differ only at one decision, and between them take every one of
 * its branches, are one path without it; a path that takes every branch another takes, and more, is covered by it.
 */
function joinPaths(context: RenderContext, ends: string[][]): string[][] {
  const decisionOf = (branch: string) => branch.slice(0, branch.lastIndexOf("="));
  const key = (path: string[]) => [...path].sort().join("\n");
  let paths = [...new Map(ends.map((path) => [key(path), path])).values()];
  for (let changed = true; changed; ) {
    changed = false;
    // Merge: group by everything but one decision's branch
    const groups = new Map<string, { rest: string[]; decision: string; choices: Set<string>; members: string[][] }>();
    for (const path of paths) {
      for (const branch of path) {
        const decision = decisionOf(branch);
        const rest = path.filter((other) => other !== branch);
        const id = `${decision}\n${key(rest)}`;
        const group = groups.get(id) ?? { rest, decision, choices: new Set<string>(), members: [] };
        group.choices.add(branch.slice(decision.length + 1));
        group.members.push(path);
        groups.set(id, group);
      }
    }
    for (const group of groups.values()) {
      const domain = context.decisions.get(group.decision) ?? ["true", "false"];
      if (!domain.every((choice) => group.choices.has(choice))) continue;
      const merged = new Set(group.members);
      paths = [...paths.filter((path) => !merged.has(path)), group.rest];
      changed = true;
      break;
    }
    // Subsume: drop a path whose branches include all of another's
    const sets = paths.map((path) => new Set(path));
    const kept = paths.filter((path, at) =>
      !paths.some((other, otherAt) => otherAt !== at && other.length < path.length && other.every((branch) => sets[at]!.has(branch))));
    if (kept.length < paths.length) changed = true;
    paths = [...new Map(kept.map((path) => [key(path), path])).values()];
  }
  return paths;
}

/**
 * Where a branch that never completes goes: inside a switch case, on after the switch (its ends, and its paths
 * when it breaks); anywhere else its ends join the others as before, and its paths stop.
 */
function leaveBranch(context: RenderContext, ends: string[], paths: string[][], leaves: "break" | "jump", lastNodeIds: string[]): void {
  const frame = context.leaving.at(-1);
  if (frame?.kind !== "switch") {
    lastNodeIds.push(...ends);
    return;
  }
  frame.nodes.push(...ends);
  if (leaves === "break") frame.paths.push(...paths);
}

/** What a path asks of each decision: the branch it takes there. A branch is `<decision id>=<choice>`. */
function constraints(branches: string[]): Map<string, Set<string>> {
  const asked = new Map<string, Set<string>>();
  for (const branch of branches) {
    const at = branch.lastIndexOf("=");
    const decision = branch.slice(0, at);
    const choice = branch.slice(at + 1);
    const before = asked.get(decision);
    asked.set(decision, new Set(before && !before.has(choice) ? [] : [choice]));
  }
  return asked;
}

/**
 * Whether, on the path `fixed` is on, none of `entries` may have run: some choice at each decision the path
 * leaves open misses every one of them. An if has two branches; a switch has its cases, and none of them unless
 * it has a default.
 */
function mayNoneHaveRun(decisionBranches: Map<string, string[]>, fixed: string[], entries: Array<{ branches: string[] }>): boolean {
  const path = constraints(fixed);
  // An entry that cannot run on this path is missed already
  const needs = entries
    .filter((entry) => onTheSamePath(fixed, entry.branches))
    .map((entry) => [...constraints(entry.branches)]);
  const domain = (decision: string) =>
    (decisionBranches.get(decision) ?? ["true", "false"]).filter((choice) => path.get(decision)?.has(choice) ?? true);

  // Search only the decisions of an entry not yet missed, so each entry that must run cuts the search short
  const chosen = new Map<string, string>();
  const search = (): boolean => {
    const open = needs.find((need) => !need.some(([decision, choices]) => chosen.has(decision) && !choices.has(chosen.get(decision)!)));
    if (!open) return true;
    const [decision, choices] = open.find(([decision]) => !chosen.has(decision)) ?? [];
    // Every decision it needs is taken its way: it runs
    if (!decision) return false;
    for (const choice of domain(decision).filter((choice) => !choices!.has(choice))) {
      chosen.set(decision, choice);
      if (search()) return true;
    }
    chosen.delete(decision);
    // Taking its way here leaves the entry to be missed at another of its decisions
    const way = domain(decision).filter((choice) => choices!.has(choice));
    for (const choice of way) {
      chosen.set(decision, choice);
      if (search()) return true;
    }
    chosen.delete(decision);
    return false;
  };
  return search();
}

/** Whether two steps can both run: at each decision, some choice reaches both. */
function onTheSamePath(first: string[], second: string[]): boolean {
  return [...constraints([...first, ...second]).values()].every((choices) => choices.size > 0);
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
  const before = context.paths;
  // The paths that complete a branch, and go on after the conditional
  const going: string[][] = [];

  // A branch that ends the run (return/throw) goes to End instead of
  // continuing past the conditional; one that leaves a switch case goes on after the switch.
  const renderBranch = (nodes: StaticFlowNode[], label: string, exits: boolean, leaves: "break" | "jump" | undefined): void => {
    const result = onBranch(context, `${decisionId}=${label}`, () => renderNodes(nodes, context, lines));
    if (result.firstNodeId) {
      context.edges.push({ from: decisionId, to: result.firstNodeId, label });
    } else if (exits) {
      context.edges.push({ from: decisionId, to: END_NODE_ID, label });
      return;
    }
    const ends = result.firstNodeId ? result.lastNodeIds : [decisionId];
    if (exits) {
      for (const id of ends) context.edges.push({ from: id, to: END_NODE_ID });
    } else if (leaves) {
      leaveBranch(context, ends, result.paths, leaves, lastNodeIds);
    } else {
      // A branch with no steps goes straight on from the decision
      for (const id of ends) if (!lastNodeIds.includes(id)) lastNodeIds.push(id);
      going.push(...result.paths);
    }
  };

  // True/consequent branch
  const negated = node.helper === "unless" || node.helper === "unlessOr";
  renderBranch(node.consequent, negated ? "false" : "true", node.consequentExits === true, node.consequentLeaves);

  // False/alternate branch
  if ((node.alternate && node.alternate.length > 0) || node.alternateExits || node.alternateLeaves) {
    renderBranch(node.alternate ?? [], negated ? "true" : "false", node.alternateExits === true, node.alternateLeaves);
  } else {
    // No alternate - decision can skip directly
    lastNodeIds.push(decisionId);
    going.push(...before.map((path) => [...path, `${decisionId}=${negated ? "true" : "false"}`]));
  }
  context.paths = joinPaths(context, going);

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

  const before = context.paths;
  // The paths that complete a branch, and go on after the decision
  const going: string[][] = [];
  const renderBranch = (nodes: StaticFlowNode[], branch: "true" | "false", label: string, leaves: "break" | "jump" | undefined): void => {
    const result = onBranch(context, `${nodeId}=${branch}`, () => renderNodes(nodes, context, lines));
    if (result.firstNodeId) {
      context.edges.push({ from: nodeId, to: result.firstNodeId, label });
    }
    const ends = result.firstNodeId ? result.lastNodeIds : [nodeId];
    if (leaves) {
      leaveBranch(context, ends, result.paths, leaves, lastNodeIds);
    } else {
      // A branch with no steps goes straight on from the decision
      for (const id of ends) if (!lastNodeIds.includes(id)) lastNodeIds.push(id);
      going.push(...result.paths);
    }
  };

  // True/consequent branch
  renderBranch(node.consequent, "true", trueBranchLabel, node.consequentLeaves);

  // False/alternate branch
  if ((node.alternate && node.alternate.length > 0) || node.alternateLeaves) {
    renderBranch(node.alternate ?? [], "false", falseBranchLabel, node.alternateLeaves);
  } else {
    // No alternate - decision can skip directly
    lastNodeIds.push(nodeId);
    going.push(...before.map((path) => [...path, `${nodeId}=false`]));
  }
  context.paths = joinPaths(context, going);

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

  // A choice is the case the switch enters at; with no default, it may match none. A case runs on into the next
  // when it falls through, on the paths that got to its end
  const cases = node.cases;
  const choice = (caseIndex: number) => (cases[caseIndex]!.isDefault ? "default" : String(caseIndex));
  const hasDefault = cases.some((caseClause) => caseClause.isDefault);
  const domain = [...cases.map((_, caseIndex) => choice(caseIndex)), ...(hasDefault ? [] : ["<none>"])];
  context.decisions.set(switchId, domain);
  // A graph from before exits were recorded: each case runs to its end, then leaves or falls through
  const exitsOf = (caseIndex: number) => {
    const caseClause = cases[caseIndex]!;
    return caseClause.exits ?? (caseClause.fallsThrough ? [] : [{ at: caseClause.body.length, afterSwitch: true }]);
  };

  const before = context.paths;
  // The paths that go on after the switch
  const after: string[][] = [];
  if (!hasDefault) {
    lastNodeIds.push(switchId);
    after.push(...before.map((path) => [...path, `${switchId}=<none>`]));
  }
  const frame: RenderContext["leaving"][number] = { kind: "switch", nodes: [], paths: [] };
  context.leaving.push(frame);

  // What falls into the next case: the paths that reach the end of this one, and the ends of its steps
  let fallingPaths: string[][] = [];
  let falling: Array<{ from: string; label?: string }> = [];
  for (const [caseIndex, caseClause] of cases.entries()) {
    const caseLabel = caseClause.isDefault ? "default" : truncate(caseClause.value ?? "", 15);
    context.paths = [...fallingPaths, ...before.map((path) => [...path, `${switchId}=${choice(caseIndex)}`])];
    // Where control is before the next steps: the switch entering the case, or the ends of the steps before them
    let frontier = [...falling, { from: switchId, label: caseLabel }];
    const body = caseClause.body;
    const exits = exitsOf(caseIndex);
    const leaveAt = (position: number) => {
      for (const exit of exits.filter((candidate) => candidate.at === position)) {
        lastNodeIds.push(...frontier.map((entry) => entry.from));
        // The case ends here on every path that gets this far: it neither falls through nor runs on
        if (position === body.length && !caseClause.fallsThrough) {
          if (exit.afterSwitch) after.push(...context.paths);
          context.paths = [];
          continue;
        }
        // Otherwise it leaves here on some paths, and runs on on others
        const leave = `${switchId}_exit_${caseIndex}_${position}`;
        context.decisions.set(leave, ["stop", "go"]);
        if (exit.afterSwitch) after.push(...context.paths.map((path) => [...path, `${leave}=stop`]));
        context.paths = context.paths.map((path) => [...path, `${leave}=go`]);
      }
    };
    leaveAt(0);
    const cuts = [...new Set([0, ...exits.map((exit) => exit.at), body.length])].sort((first, second) => first - second);
    for (let at = 0; at + 1 < cuts.length; at++) {
      const [from, to] = [cuts[at]!, cuts[at + 1]!];
      const segment = renderNodes(body.slice(from, to), context, lines);
      if (segment.firstNodeId) {
        for (const entry of frontier) context.edges.push({ from: entry.from, to: segment.firstNodeId, ...(entry.label ? { label: entry.label } : {}) });
        frontier = segment.lastNodeIds.map((id) => ({ from: id }));
      }
      leaveAt(to);
    }
    // Steps that run on into the next case reach it by falling through; the switch enters it by its own labels
    fallingPaths = caseClause.fallsThrough ? context.paths : [];
    falling = caseClause.fallsThrough
      ? frontier.map((entry) => (entry.from === switchId ? entry : { from: entry.from, label: "falls through" }))
      : [];
  }
  context.leaving.pop();
  lastNodeIds.push(...frame.nodes);
  after.push(...frame.paths);
  context.paths = joinPaths(context, after);

  // If no cases with bodies, switch itself is the end
  if (lastNodeIds.length === 0) {
    lastNodeIds.push(switchId);
  }

  return {
    firstNodeId: switchId,
    lastNodeIds: [...new Set(lastNodeIds)],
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
  // A break in the body leaves the loop, not a switch around it
  context.leaving.push({ kind: "loop", nodes: [], paths: [] });
  const bodyResult = renderNodes(node.body, context, lines);
  context.leaving.pop();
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
