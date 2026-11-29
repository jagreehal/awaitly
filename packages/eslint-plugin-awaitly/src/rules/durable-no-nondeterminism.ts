import type { Rule } from 'eslint';
import type { CallExpression, NewExpression, Node } from 'estree';
import { findVariable } from '../bindings.js';
import { durableZoneAt, isFunctionNode } from '../durable-context.js';
import { isStepCall, stepNamesAt } from '../detect-step.js';
import { staticPropertyName } from '../workflow-context.js';

/** `<object>.<property>()` calls that return a different value on every run. */
const NONDETERMINISTIC_MEMBERS: Record<string, ReadonlySet<string>> = {
  Date: new Set(['now']),
  Math: new Set(['random']),
  crypto: new Set(['randomUUID', 'getRandomValues']),
  performance: new Set(['now']),
};

/** Named imports from node:crypto that are nondeterministic. */
const CRYPTO_IMPORTS = new Set(['randomUUID', 'randomBytes', 'randomInt']);

function describeCall(node: CallExpression, sourceCode: Rule.RuleContext['sourceCode']): string | undefined {
  const callee = node.callee;
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    callee.property.type === 'Identifier' &&
    NONDETERMINISTIC_MEMBERS[callee.object.name]?.has(callee.property.name) &&
    // A local binding named Date/Math/crypto is not the global.
    !findVariable(sourceCode, callee.object)?.defs.length
  ) {
    return `${callee.object.name}.${callee.property.name}()`;
  }
  if (callee.type === 'Identifier') {
    if (callee.name === 'Date' && !findVariable(sourceCode, callee)?.defs.length) return 'Date()';
    const def = findVariable(sourceCode, callee)?.defs[0];
    if (
      def?.type === 'ImportBinding' &&
      def.node.type === 'ImportSpecifier' &&
      def.node.imported.type === 'Identifier' &&
      CRYPTO_IMPORTS.has(def.node.imported.name) &&
      def.parent.type === 'ImportDeclaration' &&
      ['crypto', 'node:crypto'].includes(String(def.parent.source.value))
    ) {
      return `${def.node.imported.name}()`;
    }
  }
  return undefined;
}

type WithParent = Node & { parent?: Node };

/** `durable.run` with `durable` imported from awaitly/durable (aliases included). */
function isAwaitlyDurableRun(callee: Node, sourceCode: Rule.RuleContext['sourceCode']): boolean {
  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return false;
  if (callee.property.name !== 'run' || callee.object.type !== 'Identifier') return false;
  const def = findVariable(sourceCode, callee.object)?.defs[0];
  return (
    def?.type === 'ImportBinding' &&
    def.node.type === 'ImportSpecifier' &&
    def.node.imported.type === 'Identifier' &&
    def.node.imported.name === 'durable' &&
    def.parent.type === 'ImportDeclaration' &&
    def.parent.source.value === 'awaitly/durable'
  );
}

/** Step helpers whose callbacks run on every replay instead of being checkpointed. */
const REPLAYED_HELPERS = new Set(['if', 'label', 'branch', 'forEach', 'item', 'race']);
/** Helpers checkpointed only when given a `key`, with the index of their options argument. */
const KEYED_HELPERS: Record<string, number> = { all: 2, map: 3 };

/** `undefined`, `void 0` or `null`: a key that turns caching off. */
const isNoKey = (value: Node): boolean =>
  (value.type === 'Identifier' && value.name === 'undefined') ||
  (value.type === 'UnaryExpression' && value.operator === 'void') ||
  (value.type === 'Literal' && value.value === null);

const keyOption = (options: Node | undefined): Node | undefined => {
  if (options?.type !== 'ObjectExpression') return undefined;
  const key = options.properties.find((p) => p.type === 'Property' && staticPropertyName(p) === 'key');
  return key?.type === 'Property' ? key.value : undefined;
};

const hasKeyOption = (call: CallExpression, index: number): boolean => {
  const key = keyOption(call.arguments[index]);
  return key !== undefined && !isNoKey(key);
};

/** Helpers for which `key: undefined` turns the checkpoint off; the rest fall back to the step id. */
const UNDEFINED_KEY_DISABLES = new Set(['step', 'all', 'map']);

/** An options object passing `key: undefined` turns the step's checkpoint off. */
const disablesKey = (call: CallExpression): boolean =>
  call.arguments.some((arg) => {
    const key = keyOption(arg);
    return key !== undefined && isNoKey(key);
  });
/** Function-valued step options that run on every replay. */
const REPLAYED_OPTIONS = new Set(['run', 'item']);

/**
 * Where a node sits in awaitly's own `durable.run(deps, fn, { id })`: the callback
 * replays on every resume (orchestration), checkpointed operation callbacks run
 * once (step), and `id` must name the same run on every delivery (id).
 */
function awaitlyDurableZone(node: Node, sourceCode: Rule.RuleContext['sourceCode']): 'orchestration' | 'step' | 'id' | undefined {
  let lastProperty: Node | undefined;
  for (let child = node, cur = (node as WithParent).parent; cur; child = cur, cur = (cur as WithParent).parent) {
    if (cur.type === 'Property' && cur.value === child) lastProperty = cur;
    if (cur.type !== 'CallExpression' || !cur.arguments.includes(child as never)) continue;
    if (isAwaitlyDurableRun(cur.callee, sourceCode)) {
      if (cur.arguments[1] === child) return 'orchestration';
      const isId =
        cur.arguments[2] === child &&
        lastProperty?.type === 'Property' &&
        (lastProperty as WithParent).parent === child &&
        staticPropertyName(lastProperty) === 'id';
      return isId ? 'id' : undefined;
    }
    if (!isStepCall(cur, stepNamesAt(cur, sourceCode))) continue;
    // Only a checkpointed operation callback is exempt: keys, other option values and
    // step.if / step.forEach callbacks are evaluated again on every resume.
    const helper = cur.callee.type === 'MemberExpression' && cur.callee.property.type === 'Identifier' ? cur.callee.property.name : 'step';
    if (REPLAYED_HELPERS.has(helper)) continue;
    if (helper in KEYED_HELPERS && !hasKeyOption(cur, KEYED_HELPERS[helper]!)) continue;
    if (UNDEFINED_KEY_DISABLES.has(helper) && disablesKey(cur)) continue;
    const option =
      lastProperty?.type === 'Property' && (lastProperty as WithParent).parent === child ? lastProperty : undefined;
    const isOperation = isFunctionNode(child) || (option !== undefined && isFunctionNode(option.value) && !REPLAYED_OPTIONS.has(staticPropertyName(option) ?? ''));
    if (isOperation) return 'step';
  }
  return undefined;
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow time, randomness, and IDs in durable orchestration code; compute them in a step so replays see the checkpointed value.',
      recommended: true,
    },
    schema: [],
    messages: {
      nondeterministic:
        '{{api}} returns a different value when this durable function replays. Compute it inside context.step(...) so the value is checkpointed.',
      nondeterministicRun:
        '{{api}} returns a different value when durable.run resumes this workflow, so the resumed run can take another path. Compute it inside step(...) so the value is checkpointed.',
      nondeterministicId:
        "{{api}} in the durable.run id gives every call a new run: a crashed run can't resume and a redelivered event runs every step again. Derive the id from the input (an order or event id).",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const check = (node: Node, api: string | undefined) => {
      if (!api) return;
      if (durableZoneAt(node, sourceCode)?.kind === 'orchestration') {
        context.report({ node, messageId: 'nondeterministic', data: { api } });
        return;
      }
      const zone = awaitlyDurableZone(node, sourceCode);
      if (zone === 'orchestration') context.report({ node, messageId: 'nondeterministicRun', data: { api } });
      if (zone === 'id') context.report({ node, messageId: 'nondeterministicId', data: { api } });
    };
    return {
      CallExpression(node: CallExpression) {
        check(node, describeCall(node, sourceCode));
      },
      NewExpression(node: NewExpression) {
        const isNewDate =
          node.callee.type === 'Identifier' &&
          node.callee.name === 'Date' &&
          node.arguments.length === 0 &&
          !findVariable(sourceCode, node.callee)?.defs.length;
        check(node, isNewDate ? 'new Date()' : undefined);
      },
    };
  },
};

export default rule;
