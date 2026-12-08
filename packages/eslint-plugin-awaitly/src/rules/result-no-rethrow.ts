import type { Rule } from 'eslint';
import type { SourceCode } from 'eslint';
import type { Expression, Identifier, IfStatement, Node, ThrowStatement } from 'estree';
import { findVariable } from '../bindings.js';

/**
 * Rule: result-no-rethrow
 *
 * Disallows turning a failed Result back into a throw. The failure was in the return type, where the
 * compiler and the caller could see it; a throw puts it back into `catch (error: unknown)`.
 *
 * BAD:  if (!saved.ok) throw saved.cause;
 * BAD:  if (saved.ok) { ... } else { throw saved.error; }
 * GOOD: if (!saved.ok) return saved;
 * GOOD: if (!saved.ok) return err({ type: 'NOT_SAVED', cause: saved.cause });
 *
 * A throw of anything else under the check, such as `new Error(...)`, is left alone.
 */

const FAILURE_FIELDS = new Set(['cause', 'error']);

type WithParent = Node & { parent?: Node };

/** `x` in `x.ok`, or nothing. */
function okOf(node: Expression): Identifier | undefined {
  if (node.type !== 'MemberExpression' || node.computed) return undefined;
  if (node.object.type !== 'Identifier' || node.property.type !== 'Identifier' || node.property.name !== 'ok') return undefined;
  return node.object;
}

/** Which Result a test says has failed, and which says has succeeded. */
function checkedIn(test: Expression): { failed?: Identifier; succeeded?: Identifier } {
  if (test.type === 'UnaryExpression' && test.operator === '!') return { failed: okOf(test.argument) };
  if (test.type === 'BinaryExpression' && (test.operator === '===' || test.operator === '==')) {
    const [side, other] = test.right.type === 'Literal' ? [test.left, test.right] : [test.right, test.left];
    if (other.type === 'Literal' && other.value === false && side.type !== 'PrivateIdentifier') return { failed: okOf(side) };
  }
  return { succeeded: okOf(test) };
}

/** `x.cause` or `x.error`: `x`, or nothing. */
function failureOf(node: Expression): Identifier | undefined {
  if (node.type !== 'MemberExpression' || node.computed) return undefined;
  if (node.object.type !== 'Identifier' || node.property.type !== 'Identifier') return undefined;
  return FAILURE_FIELDS.has(node.property.name) ? node.object : undefined;
}

/** Whether the throw is on the branch where `thrown`, the same variable, has failed, in the same function. */
function onTheFailedBranch(throwNode: ThrowStatement, thrown: Identifier, sourceCode: SourceCode): boolean {
  const variable = findVariable(sourceCode, thrown);
  const same = (checked: Identifier | undefined) =>
    checked !== undefined && checked.name === thrown.name && findVariable(sourceCode, checked) === variable;
  let child: WithParent = throwNode;
  let current = (throwNode as WithParent).parent;
  while (current) {
    if (current.type === 'FunctionDeclaration' || current.type === 'FunctionExpression' || current.type === 'ArrowFunctionExpression') return false;
    if (current.type === 'IfStatement') {
      const { test, consequent, alternate } = current as IfStatement;
      const { failed, succeeded } = checkedIn(test);
      if (consequent === child && same(failed)) return true;
      if (alternate === child && same(succeeded)) return true;
    }
    child = current;
    current = (current as WithParent).parent;
  }
  return false;
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Disallow turning a failed Result back into a throw. Return the failure, or map it to your own error with err().',
      recommended: false,
    },
    schema: [],
    messages: {
      rethrow:
        "'{{name}}' failed as a Result, and is thrown again here: its error type is lost to the caller. Return it ('return {{name}}'), or map it to your own error with err().",
    },
  },

  create(context) {
    return {
      ThrowStatement(node: ThrowStatement) {
        const thrown = failureOf(node.argument);
        if (thrown === undefined || !onTheFailedBranch(node, thrown, context.sourceCode)) return;
        context.report({ node, messageId: 'rethrow', data: { name: thrown.name } });
      },
    };
  },
};

export default rule;
