import type { Scope, SourceCode } from 'eslint';
import type { Identifier, Literal, MemberExpression, Node, Property, TemplateLiteral } from 'estree';

export function findVariable(sourceCode: SourceCode, node: Identifier): Scope.Variable | undefined {
  let scope: Scope.Scope | null = sourceCode.getScope(node);
  while (scope) {
    const variable = scope.set.get(node.name);
    if (variable) return variable;
    scope = scope.upper;
  }
  return undefined;
}

/** Only literal property names are knowable without evaluating user code: `ns.run`, `ns['run']` and `ns[\`run\`]` read "run". */
export function staticPropertyName(node: MemberExpression | Property): string | undefined {
  const key = node.type === 'MemberExpression' ? node.property : node.key;

  if (!node.computed && key.type === 'Identifier') {
    return key.name;
  }

  return node.computed && key.type === 'TemplateLiteral' ? templateText(key) : literalText(key);
}

/** `\`key\`` with nothing interpolated. */
const templateText = (key: TemplateLiteral): string | undefined => (key.expressions.length === 0 ? (key.quasis[0]?.value.cooked ?? undefined) : undefined);

const isStringLiteral = (key: Node): key is Literal & { value: string } => key.type === 'Literal' && typeof key.value === 'string';

const literalText = (key: Node): string | undefined => (isStringLiteral(key) ? key.value : undefined);

/** Whether `callee` is the export `name`, imported (named or via namespace) from one of `modules`. */
export function isImportOf(callee: Node, name: string, modules: ReadonlySet<string>, sourceCode: SourceCode): boolean {
  if (callee.type === 'Identifier') {
    const def = findVariable(sourceCode, callee)?.defs[0];
    return (
      def?.type === 'ImportBinding' &&
      def.node.type === 'ImportSpecifier' &&
      def.node.imported.type === 'Identifier' &&
      def.node.imported.name === name &&
      def.parent.type === 'ImportDeclaration' &&
      modules.has(String(def.parent.source.value))
    );
  }
  if (callee.type === 'MemberExpression' && staticPropertyName(callee) === name && callee.object.type === 'Identifier') {
    const def = findVariable(sourceCode, callee.object)?.defs[0];
    return (
      def?.type === 'ImportBinding' &&
      def.node.type === 'ImportNamespaceSpecifier' &&
      def.parent.type === 'ImportDeclaration' &&
      modules.has(String(def.parent.source.value))
    );
  }
  return false;
}
