/**
 * What a run's options set, read the way the runtime reads them: `name ?? workflowName`,
 * `telemetry`, inline spreads, `__proto__` setters and `const` names.
 */

import type { Node, ObjectLiteralExpression, Symbol as TsSymbol } from "ts-morph";
import { loadTsMorph } from "../ts-morph-loader";
import { constInitializer, unwrapExpression } from "./static-member";

/**
 * What an options object sets `key` to, read the way the runtime reads it: the
 * value's expression, `undefined` when unset (or set to `undefined`), or `null`
 * when it can't be known statically (a variable options object, a spread that
 * may override it, an unresolved computed key).
 */
export function readOption(options: Node | undefined, key: string, inherits = true): Node | undefined | null {
  const { Node: N } = loadTsMorph();

  if (options === undefined) {
    return undefined;
  }

  options = unwrapExpression(options);

  if (isUndefined(options)) {
    return undefined;
  }

  if (!N.isObjectLiteralExpression(options)) {
    return null;
  }

  const slot = slotOf(options, key, UNSET);

  if (slot.set) {
    return slot.value;
  }

  // `__proto__: {...}` sets the prototype, and the runtime reads inherited keys too,
  // unless it copies the object first (`{ ...config }`), which keeps own keys only.
  return inherits ? inherited(options, key) : undefined;
}

/** The key as the prototype a `__proto__: ...` setter gives supplies it: `null` when unknown. */
function inherited(object: ObjectLiteralExpression, key: string): Node | undefined | null {
  const { Node: N } = loadTsMorph();

  const setter = object
    .getProperties()
    .find((p) => N.isPropertyAssignment(p) && !N.isComputedPropertyName(p.getNameNode()) && propertyKey(p.getNameNode()) === "__proto__");

  if (!setter || !N.isPropertyAssignment(setter)) {
    return undefined;
  }

  const raw = setter.getInitializer();
  const proto = raw && unwrapExpression(raw);

  // `null` leaves no prototype, and a primitive one is ignored.
  if (proto !== undefined && isPrimitive(proto)) {
    return undefined;
  }

  return proto && N.isObjectLiteralExpression(proto) ? readOption(proto, key) : null;
}

/** `undefined`, `null`, a boolean, or a string, number, bigint or regex literal. */
function isPrimitive(node: Node): boolean {
  const { Node: N } = loadTsMorph();

  return isUndefined(node) || N.isLiteralExpression(node) || N.isNullLiteral(node) || N.isTrueLiteral(node) || N.isFalseLiteral(node);
}

/** What an object leaves in a key: nothing, or a value (`undefined` included; `null` when unknown). */
type Slot = { set: false } | { set: true; value: Node | undefined | null };

const UNSET: Slot = { set: false };

/**
 * Follow a `const` to its initializer, as the lint rule does; anything else stays as written.
 * `declare const x` has no initializer, so the host supplies it and it stays unknown.
 */
function resolveConst(node: Node, symbol?: TsSymbol, depth = 0): Node {
  const { Node: N } = loadTsMorph();
  const declaration = N.isIdentifier(node) && !isUndefined(node) ? (symbol ?? node.getSymbol())?.getDeclarations()[0] : undefined;
  const init = declaration && constInitializer(declaration);

  return init === undefined || depth > 8 ? node : resolveConst(unwrapExpression(init), undefined, depth + 1);
}

/** What a property assigns: `{ name: x }` reads `x`, and `{ name }` reads the binding `name`, each through a const. */
function assignedValue(prop: Node): Node | undefined {
  const { Node: N } = loadTsMorph();

  if (N.isShorthandPropertyAssignment(prop)) {
    // A shorthand name's own symbol is the property; its value symbol is the binding it reads.
    return resolveConst(prop.getNameNode(), prop.getValueSymbol());
  }

  const init = N.isPropertyAssignment(prop) ? prop.getInitializer() : undefined;

  return init && resolveConst(unwrapExpression(init));
}

/** Walks an object literal in order, from what the key held before it. */
function slotOf(object: ObjectLiteralExpression, key: string, start: Slot): Slot {
  const { Node: N } = loadTsMorph();
  let slot = start;

  for (const prop of object.getProperties()) {
    if (N.isSpreadAssignment(prop)) {
      slot = spreadSlot(prop.getExpression(), key, slot);
      continue;
    }

    const name = propertyKey(prop.getNameNode());

    if (name === null) {
      slot = { set: true, value: null };
    } else if (name === key) {
      slot = { set: true, value: slotValue(assignedValue(prop)) };
    }
  }

  return slot;
}

/** A property's value as a slot holds it: `null` when unresolved, `undefined` for a literal `undefined`. */
function slotValue(init: Node | undefined): Node | undefined | null {
  if (init === undefined) {
    return null;
  }

  return isUndefined(init) ? undefined : init;
}

/**
 * The key after `...spread`. An inline object copies only the keys it lists;
 * `undefined`, an array or a primitive literal copies no named key. Anything
 * else can copy any key, whatever its type says, since types are structural.
 */
function spreadSlot(spread: Node, key: string, current: Slot): Slot {
  const { Node: N } = loadTsMorph();
  const source = unwrapExpression(spread);

  if (isPrimitive(source) || N.isArrayLiteralExpression(source)) {
    return current;
  }

  return N.isObjectLiteralExpression(source) ? slotOf(source, key, current) : { set: true, value: null };
}

/** The `name` (or its alias `workflowName`) a run passes: the literal (spaces kept, `''` included), unset, or `null` for unknown. */
export function readWorkflowName(options: Node | undefined, durable: boolean): string | undefined | null {
  const { Node: N } = loadTsMorph();
  // durable.run takes no `name`: its spans carry the id.
  // A `null` literal is unset, as `??` treats it at runtime.
  const unset = (v: Node | undefined | null) => (v && N.isNullLiteral(v) ? undefined : v);
  const named = durable ? undefined : unset(readOption(options, "name"));
  // Same precedence as the runtime: `name ?? workflowName`.
  const value = named === undefined ? unset(readOption(options, "workflowName")) : named;

  return value ? literalName(value) : value;
}

/** The span name a literal gives: its text, '' for `false`, `0` and `0n`, or `null` when unknown. */
function literalName(value: Node): string | null {
  const { Node: N, SyntaxKind } = loadTsMorph();

  if (N.isStringLiteral(value) || N.isNoSubstitutionTemplateLiteral(value)) {
    return value.getLiteralValue();
  }

  // `-0` and `+0` are still zero.
  if (N.isPrefixUnaryExpression(value) && [SyntaxKind.MinusToken, SyntaxKind.PlusToken].includes(value.getOperatorToken())) {
    const operand = value.getOperand();

    return N.isNumericLiteral(operand) || N.isBigIntLiteral(operand) ? literalName(operand) : null;
  }

  // These win over the callback's name but name nothing, like ''.
  return isFalsyLiteral(value) ? "" : null;
}

/** `false`, `0`, `0n` or `NaN`. */
function isFalsyLiteral(value: Node): boolean {
  const { Node: N } = loadTsMorph();

  return (
    N.isFalseLiteral(value) ||
    (N.isNumericLiteral(value) && value.getLiteralValue() === 0) ||
    (N.isBigIntLiteral(value) && bigIntOf(value) === 0n) ||
    isGlobal(value, "NaN")
  );
}

/** `telemetry: false`: the run emits no span, so its name doesn't matter. */
export function telemetryOff(options: Node | undefined): boolean {
  return knownOff(readOption(options, "telemetry"));
}

/**
 * Only a literal `false` turns tracing off (`option ?? global` at runtime). Anything else, unknown
 * included, may still trace a bare span, so it is worth a report.
 */
export function knownOff(value: Node | undefined | null): boolean {
  const { Node: N } = loadTsMorph();

  return value !== undefined && value !== null && N.isFalseLiteral(value);
}

/** The `undefined` identifier: an option set to it, or left out, is the same to the runtime. */
function isUndefined(node: Node): boolean {
  const { Node: N } = loadTsMorph();

  // `void x` is always undefined.
  if (N.isVoidExpression(node)) {
    return true;
  }

  // A local binding named `undefined` shadows the global and can hold anything.
  return isGlobal(node, "undefined");
}

/** The global `name` (`undefined`, `NaN`), not a local binding that shadows it. */
function isGlobal(node: Node, name: string): boolean {
  const { Node: N } = loadTsMorph();

  // Lib globals like NaN resolve to a .d.ts declaration; `undefined` resolves to none.
  const declarations = N.isIdentifier(node) && node.getText() === name ? node.getSymbol()?.getDeclarations() : undefined;

  return N.isIdentifier(node) && node.getText() === name && (declarations ?? []).every((d) => d.getSourceFile().isDeclarationFile());
}

/** A property's key as the runtime sees it, or `null` when it is computed from something not literal. */
export function propertyKey(nameNode: Node): string | null {
  const { Node: N } = loadTsMorph();
  const key = N.isComputedPropertyName(nameNode) ? nameNode.getExpression() : nameNode;

  if (N.isStringLiteral(key) || N.isNoSubstitutionTemplateLiteral(key)) {
    return key.getLiteralValue();
  }

  // `1`, `0x1`, `[1]` and `1n` all name the key "1".
  if (N.isNumericLiteral(key)) {
    return String(key.getLiteralValue());
  }

  if (N.isBigIntLiteral(key)) {
    return bigIntOf(key)?.toString() ?? null;
  }

  if (N.isComputedPropertyName(nameNode)) {
    return null;
  }

  // An identifier's text is decoded: `n\u0061me` is the key "name".
  return N.isIdentifier(key) ? key.compilerNode.text : key.getText();
}

/** A bigint literal's value, or undefined for one still being typed (`0x_n`), which BigInt() rejects. */
function bigIntOf(literal: Node): bigint | undefined {
  try {
    return BigInt(literal.getText().slice(0, -1).replaceAll("_", ""));
  } catch {
    return undefined;
  }
}
