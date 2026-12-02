/**
 * Reads the service graph a Layer chain builds, from source alone.
 * Every `Layer.empty.add({ name: factory })` call is one group; a factory's requirements
 * are the properties of its first parameter's type. Requirements no earlier service in the
 * same chain provides are external: what build() asks for.
 */
import { loadTsMorph } from "./ts-morph-loader";
import { escapeLabel } from "./output/mermaid";
import type { Node as TsNode, SourceFile } from "ts-morph";

const LAYER_MODULES = new Set(["awaitly"]);

/** `Layer` imported from awaitly: `Layer` (possibly renamed) or `ns.Layer` through a namespace import. */
function isLayerRef(node: TsNode): boolean {
  const { Node } = loadTsMorph();
  // The identifier's own (lexical) symbol: an import alias for the import, a parameter when shadowed.
  // Not getDefinitionNodes(): that follows a resolvable import into the implementation.
  const declarations = (id: TsNode) => (Node.isIdentifier(id) ? id.getSymbol()?.getDeclarations() ?? [] : []);
  const fromAwaitly = (d: TsNode) => {
    const decl = d.getFirstAncestor((a) => Node.isImportDeclaration(a));
    return decl !== undefined && Node.isImportDeclaration(decl) && LAYER_MODULES.has(decl.getModuleSpecifierValue());
  };
  if (Node.isIdentifier(node)) return declarations(node).some((d) => Node.isImportSpecifier(d) && d.getName() === "Layer" && fromAwaitly(d));
  if (Node.isPropertyAccessExpression(node) && node.getName() === "Layer") {
    return declarations(node.getExpression()).some((d) => Node.isNamespaceImport(d) && fromAwaitly(d));
  }
  return false;
}

/** The expression without parentheses, `as`, `satisfies`, `!` or `<T>`: the value the runtime sees. */
function unwrap(node: TsNode): TsNode {
  const { Node } = loadTsMorph();
  let current = node;
  while (
    Node.isParenthesizedExpression(current) || Node.isAsExpression(current) || Node.isSatisfiesExpression(current) ||
    Node.isNonNullExpression(current) || Node.isTypeAssertion(current)
  ) current = current.getExpression();
  return current;
}

/**
 * The value an identifier holds where it is used: a const's initializer, or for a let/var the
 * last assignment (or initializer) that completes before this use. Straight-line code only.
 */
function valueAt(id: TsNode): TsNode | undefined {
  const { Node, SyntaxKind } = loadTsMorph();
  if (!Node.isIdentifier(id)) return undefined;
  const symbol = id.getSymbol();
  const decl = symbol?.getDeclarations().find((d) => Node.isVariableDeclaration(d));
  if (!decl || !Node.isVariableDeclaration(decl)) return undefined;
  const candidates: Array<{ end: number; value: TsNode }> = [];
  const init = decl.getInitializer();
  if (init) candidates.push({ end: decl.getEnd(), value: init });
  if (decl.getVariableStatement()?.getDeclarationKind() !== "const") {
    for (const bin of id.getSourceFile().getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      const left = bin.getLeft();
      if (bin.getOperatorToken().getKind() === SyntaxKind.EqualsToken && Node.isIdentifier(left) && left.getSymbol() === symbol) {
        candidates.push({ end: bin.getEnd(), value: bin.getRight() });
      }
    }
  }
  return candidates.filter((c) => c.end <= id.getStart()).sort((a, b) => b.end - a.end)[0]?.value;
}

/**
 * The chain a layer expression evaluates to: its `Layer.empty` and the `.add()` calls from
 * there, in order. Undefined when the expression isn't a layer chain.
 */
function chainOf(expr: TsNode, seen = new Set<TsNode>()): { root: TsNode; adds: TsNode[] } | undefined {
  const { Node } = loadTsMorph();
  const node = unwrap(expr);
  if (seen.has(node)) return undefined;
  seen.add(node);
  if (Node.isPropertyAccessExpression(node)) {
    return node.getName() === "empty" && isLayerRef(unwrap(node.getExpression())) ? { root: node, adds: [] } : undefined;
  }
  if (Node.isCallExpression(node)) {
    const callee = node.getExpression();
    if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "add") return undefined;
    const before = chainOf(callee.getExpression(), seen);
    return before && { root: before.root, adds: [...before.adds, node] };
  }
  const value = valueAt(node);
  return value ? chainOf(value, seen) : undefined;
}

export interface ServiceNode {
  name: string;
  /** Property names of the factory's first parameter; undefined when the factory couldn't be resolved. */
  requires: string[] | undefined;
  /** For each requirement, the index in `services` of the earlier service that provides it, or null when build() must. */
  providers: Array<number | null>;
  line: number;
  /** Which `Layer.empty` in the file, in source order. */
  chain: number;
  /** 0-based position of its `.add()` within its chain. */
  group: number;
  /** Which `.add()` call, in source order: branches off a shared layer get different ones. */
  add: number;
}
export interface ServiceGraph {
  services: ServiceNode[];
  /** Requirements no earlier service provides: what build() asks for. */
  external: string[];
}

export function analyzeServiceGraph(sourceFile: SourceFile): ServiceGraph {
  const { Node, SyntaxKind } = loadTsMorph();
  type Found = Omit<ServiceNode, "providers" | "chain" | "add"> & { root: TsNode; call: TsNode; ancestors: TsNode[] };
  const found: Found[] = [];

  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const chain = chainOf(call);
    const arg = call.getArguments()[0];
    if (!chain || !arg || !Node.isObjectLiteralExpression(arg)) continue;
    const at = { root: chain.root, call, ancestors: chain.adds.slice(0, -1), group: chain.adds.length - 1 };
    for (const prop of arg.getProperties()) {
      const line = prop.getStartLineNumber();
      if (Node.isMethodDeclaration(prop)) {
        found.push({ name: propertyName(prop.getNameNode()), requires: requirementsOf(prop), line, ...at });
        continue;
      }
      if (!Node.isPropertyAssignment(prop) && !Node.isShorthandPropertyAssignment(prop)) continue;
      const target = Node.isPropertyAssignment(prop) ? prop.getInitializerOrThrow() : prop.getNameNode();
      found.push({ name: propertyName(prop.getNameNode()), requires: requirementsOf(resolveFactory(target)), line, ...at });
    }
  }
  // Calls are visited outermost first (a chain's last .add()); number everything in source order.
  const bySource = (a: TsNode, b: TsNode) => a.getStart() - b.getStart();
  const roots = [...new Set(found.map((s) => s.root))].sort(bySource);
  // Nested .add() calls all start where the chain starts; order them by their `add` token instead.
  const addToken = (call: TsNode) => (Node.isCallExpression(call) && Node.isPropertyAccessExpression(call.getExpression()) ? call.getExpression().getLastChildOrThrow() : call);
  const calls = [...new Set(found.map((s) => s.call))].sort((a, b) => bySource(addToken(a), addToken(b)));
  found.sort((a, b) => roots.indexOf(a.root) - roots.indexOf(b.root) || a.group - b.group || calls.indexOf(a.call) - calls.indexOf(b.call) || a.line - b.line);

  // A requirement is provided only by a service from this .add()'s own ancestors, never a sibling branch.
  const services: ServiceNode[] = found.map((s) => ({
    name: s.name,
    requires: s.requires,
    providers: (s.requires ?? []).map((r) => {
      const i = found.findIndex((p) => s.ancestors.includes(p.call) && p.name === r);
      return i === -1 ? null : i;
    }),
    line: s.line,
    chain: roots.indexOf(s.root),
    group: s.group,
    add: calls.indexOf(s.call),
  }));
  const external = [...new Set(services.flatMap((s) => (s.requires ?? []).filter((_, i) => s.providers[i] === null)))];
  return { services, external };
}

/** The key as the runtime sees it: `"db"` and `db` are both db. */
function propertyName(node: TsNode): string {
  const { Node } = loadTsMorph();
  return Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node) || Node.isNumericLiteral(node)
    ? String(node.getLiteralValue())
    : node.getText();
}

function resolveFactory(node: TsNode): TsNode | undefined {
  const { Node } = loadTsMorph();
  if (Node.isArrowFunction(node) || Node.isFunctionExpression(node) || Node.isFunctionDeclaration(node)) return node;
  if (Node.isIdentifier(node)) {
    for (const def of node.getDefinitionNodes()) {
      if (Node.isVariableDeclaration(def)) { const init = def.getInitializer(); if (init) return resolveFactory(init); }
      if (Node.isFunctionDeclaration(def)) return def;
    }
  }
  return undefined;
}

function requirementsOf(fn: TsNode | undefined): string[] | undefined {
  const { Node } = loadTsMorph();
  if (!fn || !(Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isFunctionDeclaration(fn) || Node.isMethodDeclaration(fn))) return undefined;
  const param = fn.getParameters()[0];
  if (!param) return [];
  return param.getType().getNonNullableType().getProperties().map((p) => p.getName());
}

export function analyzeServiceGraphFile(path: string): ServiceGraph {
  const { Project } = loadTsMorph();
  return analyzeServiceGraph(new Project({ skipAddingFilesFromTsConfig: true }).addSourceFileAtPath(path));
}

export function renderServiceGraphMermaid(graph: ServiceGraph): string {
  // Generated IDs, not sanitized names: names like `end` are Mermaid keywords, sanitizing collides
  // (a-b, a_b), and two chains in one file may each have a service with the same name.
  const label = (name: string) => '"' + escapeLabel(name, true) + '"';
  const externalId = new Map(graph.external.map((e, i) => [e, "x" + i]));
  const manyChains = new Set(graph.services.map((s) => s.chain)).size > 1;

  const lines = ["flowchart LR"];
  for (const [name, id] of externalId) lines.push("  " + id + "[(" + label(name) + ")]");
  // One box per .add() call, so branches off a shared layer stay apart.
  for (const add of [...new Set(graph.services.map((s) => s.add))]) {
    const members = graph.services.map((s, i) => [s, i] as const).filter(([s]) => s.add === add);
    const { chain, group } = members[0][0];
    const title = (manyChains ? "chain " + (chain + 1) + " · " : "") + "group " + (group + 1);
    lines.push("  subgraph a" + add + '["' + title + '"]');
    for (const [s, i] of members) lines.push("    s" + i + "[" + label(s.name) + "]");
    lines.push("  end");
  }
  graph.services.forEach((s, i) => {
    if (!s.requires) lines.push("  s" + i + ' -.- unresolved{{"?"}}');
    (s.requires ?? []).forEach((r, k) => {
      const from = s.providers[k];
      lines.push("  " + (from === null || from === undefined ? externalId.get(r) : "s" + from) + " --> s" + i);
    });
  });
  return lines.join("\n");
}
