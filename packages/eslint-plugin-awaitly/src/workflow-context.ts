import type { SourceCode } from 'eslint';
import { findVariable } from './bindings.js';
import type {
  ArrowFunctionExpression,
  Identifier,
  FunctionDeclaration,
  FunctionExpression,
  MemberExpression,
  Node,
  Pattern,
  Property,
} from 'estree';

/** Only literal property names are knowable without evaluating user code. */
export function staticPropertyName(node: MemberExpression | Property): string | undefined {
  const key = node.type === 'MemberExpression' ? node.property : node.key;
  if (!node.computed && key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return undefined;
}

type FunctionNode = ArrowFunctionExpression | FunctionExpression | FunctionDeclaration;

/** Whether a module is awaitly or one of its entry points: `awaitly`, `awaitly/durable`. */
export const isAwaitlyModule = (source: unknown): boolean => source === 'awaitly' || String(source).startsWith('awaitly/');

/** The import a name resolves to where `node` uses it: its source, and the export it names (`*` for a namespace). */
function importOf(node: Identifier, sourceCode: SourceCode): { source: unknown; imported: string } | undefined {
  const def = findVariable(sourceCode, node)?.defs[0];
  if (def?.type !== 'ImportBinding' || def.parent.type !== 'ImportDeclaration') return undefined;
  const specifier = def.node;
  const imported = specifier.type === 'ImportNamespaceSpecifier' ? '*'
    : specifier.type === 'ImportDefaultSpecifier' ? 'default'
    : specifier.imported.type === 'Identifier' ? specifier.imported.name : String(specifier.imported.value);
  return { source: def.parent.source.value, imported };
}

/**
 * Whether a callee runs a workflow by its name: `awaitly` for awaitly's `run`, imported under any name
 * (`import { run as execute }`) or through a namespace (`aw.run`); `named` for a `run` or `.run` not known
 * to be awaitly's (a local helper, `workflow.run`); `false` for anything else, `import { ok as run }` among them.
 */
export function runCallee(callee: Node, sourceCode: SourceCode): 'awaitly' | 'named' | false {
  if (callee.type === 'Identifier') {
    const binding = importOf(callee, sourceCode);
    if (binding) return isAwaitlyModule(binding.source) && binding.imported === 'run' ? 'awaitly' : false;
    return callee.name === 'run' ? 'named' : false;
  }
  if (callee.type !== 'MemberExpression' || staticPropertyName(callee) !== 'run') return false;
  if (callee.object.type === 'Identifier') {
    const binding = importOf(callee.object, sourceCode);
    if (binding?.imported === '*' && isAwaitlyModule(binding.source)) return 'awaitly';
  }
  return 'named';
}

/** Whether `fn` is the callback of deps-first `run(deps, fn)`, awaitly's run under any name. */
export function isDepsFirstRunCallback(fn: FunctionNode, sourceCode: SourceCode): boolean {
  const parent = (fn as Node & { parent?: Node }).parent;
  if (parent?.type !== 'CallExpression' || parent.arguments[1] !== fn) return false;
  const kind = runCallee(parent.callee, sourceCode);
  return kind === 'awaitly' || (kind === 'named' && parent.callee.type === 'Identifier');
}

const unwrapDefault = (param: Pattern | undefined): Pattern | undefined =>
  param?.type === 'AssignmentPattern' ? param.left : param;

/** Deps-first run binds steps first and context second; other callbacks bind context first. */
export function workflowContextParam(fn: FunctionNode, sourceCode: SourceCode): Pattern | undefined {
  return unwrapDefault(fn.params[isDepsFirstRunCallback(fn, sourceCode) ? 1 : 0]);
}

/** The bound-steps parameter of deps-first `run(deps, (s) => ...)`. */
export function boundStepsParam(fn: FunctionNode, sourceCode: SourceCode): Pattern | undefined {
  return isDepsFirstRunCallback(fn, sourceCode) ? unwrapDefault(fn.params[0]) : undefined;
}
