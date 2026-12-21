import type { Rule, SourceCode } from 'eslint';
import type { CallExpression, Literal, Node, ObjectExpression, Property } from 'estree';
import { findVariable, isImportOf } from '../bindings.js';
import { staticPropertyName } from '../workflow-context.js';

/**
 * Rule: workflow-unnamed-trace
 *
 * A run with no name traces as a bare `run` span. The runtime warns about it
 * only while an SDK is recording, so tests and CI never see that warning.
 *
 * BAD:  run({ getUser }, async (s) => s.getUser(id))
 * BAD:  createWorkflow({ getUser }).run(async ({ steps }) => steps.getUser(id))
 * GOOD: run({ getUser }, async (s) => s.getUser(id), { name: 'loadUser' })
 * GOOD: run({ getUser }, async function loadUser(s) { return s.getUser(id); })
 * GOOD: createWorkflow('loadUser', { getUser })
 */

const AWAITLY = new Set(['awaitly']);
const RUN_METHODS = new Set(['run', 'runWithState']);

/** TypeScript's wrapper nodes hold the wrapped one in `expression`; estree has no types for them. */
const wraps = (node: Node): node is Node & { expression: Node } => 'expression' in node;

/** The node as the runtime sees it: without `as`, `satisfies`, `<T>` or `!`. */
function unwrap(node: Node | undefined): Node | undefined {
  let current = node;

  while (current && /^TS(As|Satisfies|NonNull)Expression$|^TSTypeAssertion$/.test(current.type) && wraps(current)) {
    current = current.expression;
  }

  return current;
}

/**
 * Follow a `const` to what it was initialized with. An object's properties can
 * change after that, so this says what kind of value it is, never what is in it.
 */
function resolve(node: Node | undefined, sourceCode: SourceCode, depth = 0): Node | undefined {
  const target = unwrap(node);

  if (target?.type !== 'Identifier') {
    return target;
  }

  const def = findVariable(sourceCode, target)?.defs[0];

  // `declare const x: string` has no initializer: the host supplies it, so keep the name (unknown).
  const init = def?.type === 'Variable' && def.parent.kind === 'const' && def.node.id.type === 'Identifier' ? def.node.init : undefined;

  // `const name = empty` follows `empty` too.
  return init && depth < 8 ? resolve(init, sourceCode, depth + 1) : target;
}

/** Only the runtime knows: a dynamic value, or options that aren't written inline. */
const UNKNOWN = Symbol('unknown');

/** An option as written: a literal's value, or UNKNOWN. */
type OptionValue = Literal['value'] | typeof UNKNOWN;

/** A key the object never sets, which a prototype may still supply. */
const ABSENT = Symbol('absent');

/** A walk's result: the key's value, or ABSENT. */
type Walked = OptionValue | typeof ABSENT;

/** The inline object an options argument is; undefined when left out, UNKNOWN when not written inline. */
function optionsObject(options: Node | undefined, sourceCode: SourceCode): ObjectExpression | undefined | typeof UNKNOWN {
  const object = unwrap(options);

  if (object === undefined || isGlobalUndefined(object, sourceCode)) {
    return undefined;
  }

  return object.type === 'ObjectExpression' ? object : UNKNOWN;
}

/**
 * An option's literal value; undefined when it is left out. Reads inline objects only. `ownOnly`
 * reads what a copy (`{ ...config }`) keeps; otherwise a `__proto__: {...}` setter supplies
 * inherited keys, as the runtime reads them.
 */
function readOption(options: Node | undefined, { key, sourceCode, ownOnly = false }: Lookup & { ownOnly?: boolean }): OptionValue {
  const object = optionsObject(options, sourceCode);

  if (object === undefined || object === UNKNOWN) {
    return object;
  }

  const value = walkObject(object, ABSENT, { key, sourceCode });

  if (value !== ABSENT) {
    return value;
  }

  return ownOnly ? undefined : inherited(object, key, sourceCode);
}

/** The key as the prototype a `__proto__: ...` setter gives supplies it. */
function inherited(object: ObjectExpression, key: string, sourceCode: SourceCode): OptionValue {
  const setter = object.properties.find(
    // Only `__proto__: value` sets the prototype: not a method, accessor, shorthand or computed key.
    (p) => p.type === 'Property' && p.kind === 'init' && !p.method && !p.computed && !p.shorthand && staticPropertyName(p) === '__proto__',
  );

  if (setter?.type !== 'Property') {
    return undefined;
  }

  const proto = unwrap(setter.value);

  // `null` leaves no prototype, and a primitive one is ignored.
  if (proto?.type === 'Literal' || proto?.type === 'TemplateLiteral' || isGlobalUndefined(proto, sourceCode)) {
    return undefined;
  }

  return proto?.type === 'ObjectExpression' ? readOption(proto, { key, sourceCode }) : UNKNOWN;
}

/** The option a walk reads, and the source it resolves names in. */
type Lookup = { key: string; sourceCode: SourceCode };

/** Walks an object literal in order, from what the key held before it. */
function walkObject(object: ObjectExpression, start: Walked, lookup: Lookup): Walked {
  const { key, sourceCode } = lookup;
  let value = start;

  for (const prop of object.properties) {
    if (prop.type === 'SpreadElement') {
      value = afterSpread(prop.argument, value, lookup);
      continue;
    }

    const name = keyName(prop);

    if (name === undefined) {
      value = UNKNOWN;
    } else if (name === key) {
      value = literalValue(resolve(prop.value, sourceCode), sourceCode);
    }
  }

  return value;
}

/**
 * The key after `...spread`. An inline object copies only the keys it lists;
 * `undefined`, an array or a literal copies no named key. Anything else can copy any key.
 */
function afterSpread(spread: Node, current: Walked, lookup: Lookup): Walked {
  const source = unwrap(spread);

  const copiesNoNamedKey =
    isGlobalUndefined(source, lookup.sourceCode) ||
    source?.type === 'ArrayExpression' ||
    source?.type === 'Literal' ||
    source?.type === 'TemplateLiteral';

  if (copiesNoNamedKey) {
    return current;
  }

  return source?.type === 'ObjectExpression' ? walkObject(source, current, lookup) : UNKNOWN;
}

/** What a literal holds, or UNKNOWN when only the runtime knows. */
function literalValue(node: Node | undefined, sourceCode: SourceCode): OptionValue {
  if (node?.type === 'Literal') {
    return node.value;
  }

  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked;
  }

  // `-0` and `+0` are still zero; another signed number names the span.
  if (node?.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+')) {
    const zero = node.argument.type === 'Literal' && (node.argument.value === 0 || node.argument.value === 0n);

    return zero ? 0 : UNKNOWN;
  }

  if (isGlobal(node, 'NaN', sourceCode)) {
    return Number.NaN;
  }

  return isGlobalUndefined(node, sourceCode) ? undefined : UNKNOWN;
}

/** `void x`, or the global `undefined` rather than a local binding that shadows it. */
function isGlobalUndefined(node: Node | undefined, sourceCode: SourceCode): boolean {
  if (node?.type === 'UnaryExpression' && node.operator === 'void') {
    return true;
  }

  return isGlobal(node, 'undefined', sourceCode);
}

/** The global `name`, not a local binding that shadows it. */
function isGlobal(node: Node | undefined, name: string, sourceCode: SourceCode): boolean {
  return node?.type === 'Identifier' && node.name === name && (findVariable(sourceCode, node)?.defs.length ?? 0) === 0;
}

/**
 * Only `telemetry: false` turns a run's span off (`option ?? global` at runtime). Anything else, unknown
 * included, may still trace a bare span, so it is worth a report.
 */
const knownOff = (telemetry: OptionValue): boolean => telemetry === false;

function isFunction(node: Node | undefined): boolean {
  const fn = unwrap(node);

  return fn?.type === 'ArrowFunctionExpression' || fn?.type === 'FunctionExpression';
}

/** A property's key as the runtime sees it: `[1]`, `0x1` and `1n` all name "1". */
function keyName(prop: Property): string | undefined {
  const named = staticPropertyName(prop);

  if (named !== undefined) {
    return named;
  }

  if (prop.computed && prop.key.type === 'TemplateLiteral' && prop.key.expressions.length === 0) {
    return prop.key.quasis[0]?.value.cooked ?? undefined;
  }

  if (prop.key.type !== 'Literal') {
    return undefined;
  }

  if ('bigint' in prop.key) {
    return BigInt(prop.key.bigint).toString();
  }

  return Number.isFinite(prop.key.value) ? String(prop.key.value) : undefined;
}

/** A run() call's callback and options, wherever they sit. */
type RunArgs = { callback: Node | undefined; options: Node | undefined };

/** run(fn), run(fn, options), run(deps, fn) or run(deps, fn, options). */
function runArgs(args: CallExpression['arguments'], sourceCode: SourceCode): RunArgs {
  if (args.length >= 3) {
    return { callback: args.at(1), options: args.at(2) };
  }

  const first = args.at(0);
  const second = args.at(1);

  // Two arguments are run(fn, options) when the first is a function or the second an object literal.
  return isFunction(first) || resolve(second, sourceCode)?.type === 'ObjectExpression'
    ? { callback: first, options: second }
    : { callback: second ?? first, options: undefined };
}

/** A known name that `??` keeps but leaves the span unnamed: '', false, 0. */
const isFalsyName = (name: OptionValue): boolean => name === '' || name === false || name === 0 || name === 0n || Number.isNaN(name);

/** The name the runtime uses: `name ?? workflowName`. */
function runName(options: Node | undefined, sourceCode: SourceCode): OptionValue {
  return readOption(options, { key: 'name', sourceCode }) ?? readOption(options, { key: 'workflowName', sourceCode });
}

function isAnonymousFunction(node: Node | undefined): boolean {
  const fn = unwrap(node);

  return fn?.type === 'ArrowFunctionExpression' || (fn?.type === 'FunctionExpression' && !fn.id);
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Require a name on every run() and createWorkflow(), so its OpenTelemetry span is not a bare "run".',
      recommended: true,
    },
    schema: [],
    messages: {
      unnamedRun:
        "This run traces as a bare 'run' span. Pass { name: '...' } after the callback, or a named function.",
      emptyName:
        "This run traces as a bare 'run' span: an empty name overrides the callback's name. Pass { name: '...' }.",
      unnamedWorkflow:
        "This workflow traces as a bare 'run' span: the runtime cannot see the variable name. Pass the name first: createWorkflow('checkout', deps).",
    },
  },

  create(context) {
    const { sourceCode } = context;
    /** Reported once however many runs it has. */
    const reported = new Set<Node>();

    function checkRun(node: CallExpression): void {
      const { callback, options } = runArgs(node.arguments, sourceCode);

      if (knownOff(readOption(options, { key: 'telemetry', sourceCode }))) {
        return;
      }

      const name = runName(options, sourceCode);

      // An empty or falsy name wins over the callback's own name.
      if (isFalsyName(name)) {
        context.report({ node, messageId: 'emptyName' });
      } else if ((name === undefined || name === null) && isAnonymousFunction(callback)) {
        context.report({ node, messageId: 'unnamedRun' });
      }
    }

    /** `workflow.run(fn, config?)` or `workflow.run(id, fn, config?)`: the id names no span. */
    function checkWorkflowRun(node: CallExpression): void {
      const created = unnamedWorkflowOf(node);

      if (!created || reported.has(created)) {
        return;
      }

      const { callback, options } = runArgs(node.arguments, sourceCode);
      // runWithState copies its config (`{ ...config }`), which keeps own keys only.
      const copies = node.callee.type === 'MemberExpression' && staticPropertyName(node.callee) === 'runWithState';
      // As at runtime, the workflow's setting applies when the call leaves it unset.
      const own = readOption(options, { key: 'telemetry', sourceCode, ownOnly: copies });
      // `??` at runtime: a `null` call setting falls back to the workflow's too.
      const telemetry = own ?? readOption(created.arguments[1], { key: 'telemetry', sourceCode });

      if (!isAnonymousFunction(callback) || knownOff(telemetry)) {
        return;
      }

      reported.add(created);
      context.report({ node: created, messageId: 'unnamedWorkflow' });
    }

    /** The deps-first createWorkflow() that a `.run()` or `.runWithState()` call is made on: it has no name. */
    function unnamedWorkflowOf(node: CallExpression): CallExpression | undefined {
      if (node.callee.type !== 'MemberExpression' || !RUN_METHODS.has(staticPropertyName(node.callee) ?? '')) {
        return undefined;
      }

      const created = resolve(node.callee.object, sourceCode);

      const isDepsFirst =
        created?.type === 'CallExpression' &&
        isImportOf(created.callee, 'createWorkflow', AWAITLY, sourceCode) &&
        // createWorkflow(deps, options?) has no name; anything else in front is one.
        resolve(created.arguments[0], sourceCode)?.type === 'ObjectExpression';

      return isDepsFirst ? created : undefined;
    }

    /** awaitly's `run`, or `run.strict`, which takes the same `(fn, options)`. */
    function isRunOrStrict(callee: CallExpression['callee']): boolean {
      if (isImportOf(callee, 'run', AWAITLY, sourceCode)) {
        return true;
      }

      return callee.type === 'MemberExpression' && staticPropertyName(callee) === 'strict' && isImportOf(callee.object, 'run', AWAITLY, sourceCode);
    }

    return {
      CallExpression(node: CallExpression) {
        if (isRunOrStrict(node.callee)) {
          checkRun(node);
        } else {
          checkWorkflowRun(node);
        }
      },
    };
  },
};

export default rule;
