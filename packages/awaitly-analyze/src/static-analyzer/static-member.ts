import type { Node } from "ts-morph";
import { loadTsMorph } from "../ts-morph-loader";
import { decodeJsonKey, JSON_KEY } from "../types";

/** A member read whose key is known statically: `obj.key`, `obj["key"]` or `obj[\`key\`]`. */
export interface StaticMember {
  object: Node;
  name: string;
}

/** `obj.key` and `obj["key"]` read the same property, so the analyzer treats them alike. */
export function staticMember(node: Node | undefined): StaticMember | undefined {
  const { Node: N } = loadTsMorph();

  if (node === undefined) {
    return undefined;
  }

  if (N.isPropertyAccessExpression(node)) {
    return { object: node.getExpression(), name: node.getName() };
  }

  if (!N.isElementAccessExpression(node)) {
    return undefined;
  }

  const key = node.getArgumentExpression();
  const isStaticKey = key !== undefined && (N.isStringLiteral(key) || N.isNoSubstitutionTemplateLiteral(key));

  return isStaticKey ? { object: node.getExpression(), name: key.getLiteralValue() } : undefined;
}

/** A callee's text with identifier keys written as dots: `step["retry"]` reads as `step.retry`, `deps["load-user"]` stays bracketed. */
export function memberText(node: Node): string {
  const member = staticMember(node);

  if (!member) {
    return node.getText();
  }

  // Normalised all the way down, so a bracket key in the text is always our JSON, never raw source escapes.
  const object = memberText(member.object);

  return /^[A-Za-z_$][\w$]*$/.test(member.name) ? `${object}.${member.name}` : `${object}[${JSON.stringify(member.name)}]`;
}

/** `deps.load`, `ctx.deps.load` or `deps["load-user"]` as a callee names a dep: its key. */
// The bracket form accepts JSON escapes only, so raw source such as "\x61" is left unmatched.
const DEP_CALLEE = new RegExp(String.raw`^(?:deps|ctx\.deps)(?:\.([A-Za-z_$][\w$]*)|\[(${JSON_KEY})\])`);

export function depKeyOf(callee: string | undefined): string | undefined {
  const match = callee?.match(DEP_CALLEE);

  if (!match) {
    return undefined;
  }

  const [, dotted, quoted] = match;

  if (dotted) {
    return dotted;
  }

  return decodeJsonKey(quoted);
}

/** An argument as the runtime sees it: without parentheses, `as`, `satisfies`, `<T>` or `!`. */
export function unwrapExpression(node: Node): Node {
  const { Node: N } = loadTsMorph();
  let current = node;

  while (
    N.isParenthesizedExpression(current) ||
    N.isAsExpression(current) ||
    N.isSatisfiesExpression(current) ||
    N.isTypeAssertion(current) ||
    N.isNonNullExpression(current)
  ) {
    current = current.getExpression();
  }

  return current;
}

/** A `const` declaration's initializer; undefined for `let`, `var` or `declare const`. */
export function constInitializer(declaration: Node): Node | undefined {
  const { Node: N, VariableDeclarationKind } = loadTsMorph();

  if (!N.isVariableDeclaration(declaration) || declaration.getVariableStatement()?.getDeclarationKind() !== VariableDeclarationKind.Const) {
    return undefined;
  }

  return declaration.getInitializer();
}
