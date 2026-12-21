/**
 * Which expressions are a workflow's step: `step`, `ctx.step`, and the aliases and
 * destructurings that read them (`const helper = step`, `const { step } = ctx`).
 * Bindings resolve by declaration, so a local that shadows `ctx` or `step` is not one.
 */

import type { BindingElement, Node } from "ts-morph";
import { loadTsMorph } from "../ts-morph-loader";
import type { AnalysisContext } from "./bindings";
import { constInitializer, staticMember, unwrapExpression } from "./static-member";

/** A read as the binding it starts from and the keys after it. */
interface BindingRead {
  root: Node;
  /** `.step` for `ctx.step`; empty for the binding itself */
  path: string;
}

/** Whether an expression is one of the callback's step bindings. */
export function isStepBinding(node: Node, context: AnalysisContext): boolean {
  const { Node: N } = loadTsMorph();
  const binding = bindingOf(node);
  const read = readOf(binding);

  if (read.path !== "") {
    return read.root === context.contextParam && read.path === ".step";
  }

  const isDeclared = N.isParameterDeclaration(binding) || N.isBindingElement(binding);

  return isParameterOrFree(read.root) && context.stepNames.has(isDeclared ? binding.getName() : binding.getText());
}

/**
 * Whether a binding can be a step: `ctx.step` only on the workflow's own context parameter; a bare
 * name when it is a parameter (`step.item((item, i, step) => ...)`'s too) or undeclared, never a
 * local such as `const step = service`.
 */
export function canBeStep(binding: Node, context: AnalysisContext): boolean {
  const read = readOf(binding);

  return read.path === "" ? isParameterOrFree(read.root) : read.root === context.contextParam;
}

/** `<step>.dep(name, fn)` on any of the workflow's step bindings: `dep` hands back `fn`, whichever step wraps it. */
export function isStepDep(call: Node, context: AnalysisContext): boolean {
  const { Node: N } = loadTsMorph();
  const member = N.isCallExpression(call) ? staticMember(call.getExpression()) : undefined;

  return member?.name === "dep" && isStepBinding(member.object, context);
}

/**
 * What an expression is bound to, through `const` aliases (`const helper = step`): the
 * declaration, or the expression itself when nothing declares it.
 */
export function bindingOf(expression: Node, depth = 0): Node {
  const { Node: N } = loadTsMorph();
  const node = unwrapExpression(expression);
  const declaration = N.isIdentifier(node) ? node.getSymbol()?.getDeclarations()[0] : undefined;

  if (declaration === undefined) {
    return node;
  }

  const aliased = aliasOf(declaration);

  return aliased && depth < 8 ? bindingOf(aliased, depth + 1) : declaration;
}

/** What `const helper = step`, `= (step as Step)` or `= ctx.step` aliases; undefined for any other declaration. */
function aliasOf(declaration: Node): Node | undefined {
  const { Node: N } = loadTsMorph();
  const written = constInitializer(declaration);
  const init = written && unwrapExpression(written);

  return init && (N.isIdentifier(init) || staticMember(init) !== undefined) ? init : undefined;
}

function isParameterOrFree(root: Node): boolean {
  const { Node: N } = loadTsMorph();

  return N.isIdentifier(root) || N.isParameterDeclaration(root) || N.isBindingElement(root);
}

/** `ctx.step`, `alias.step` and `const { step } = ctx` all read `.step` of `ctx`. */
function readOf(binding: Node, depth = 0): BindingRead {
  const member = staticMember(unwrapExpression(binding));
  const source = member ? { from: member.object, key: member.name } : destructuredFrom(binding);

  if (source === undefined || depth >= 8) {
    return { root: binding, path: "" };
  }

  const base = readOf(bindingOf(source.from), depth + 1);

  return { root: base.root, path: `${base.path}.${source.key}` };
}

/** What `const { step } = ctx` reads: `ctx` and the key `step`; undefined for any other binding. */
function destructuredFrom(binding: Node): { from: Node; key: string } | undefined {
  const { Node: N } = loadTsMorph();

  if (!N.isBindingElement(binding)) {
    return undefined;
  }

  const declaration = binding.getParent().getParent();
  const from = N.isVariableDeclaration(declaration) && aliasOf(declaration) !== undefined ? declaration.getInitializer() : undefined;
  const key = bindingKey(binding);

  return from && key !== undefined ? { from, key } : undefined;
}

/** The key a binding element reads: `step` for `{ step }`, `{ step: s }` and `{ "step": s }`; undefined when computed. */
function bindingKey(element: BindingElement): string | undefined {
  const { Node: N } = loadTsMorph();
  const property = element.getPropertyNameNode();

  if (property === undefined) {
    return element.getName();
  }

  if (N.isIdentifier(property)) {
    return property.getText();
  }

  return N.isStringLiteral(property) || N.isNumericLiteral(property) ? property.getLiteralText() : undefined;
}
