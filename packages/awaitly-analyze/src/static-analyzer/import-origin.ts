/**
 * Where an imported binding comes from: whether `run`, `durable` or a namespace is awaitly's,
 * following local barrels (`export { run } from "awaitly"`, `export * from "awaitly"`) to the package.
 */

import type { Node, ImportDeclaration, SourceFile } from "ts-morph";
import { loadTsMorph } from "../ts-morph-loader";

/**
 * Whether an identifier is awaitly's `exported` (`*` for a namespace or default import): true,
 * false for a local binding or another module's import, undefined when nothing declares it.
 */
export function bindsImport(node: Node, exported: string): boolean | undefined {
  const { Node: N } = loadTsMorph();
  const declarations = N.isIdentifier(node) ? node.getSymbol()?.getDeclarations() : undefined;

  if (declarations === undefined || declarations.length === 0) {
    return undefined;
  }

  // A local declaration merged with the import (a conflicting `function run`) wins at runtime.
  const verdicts = declarations.map((d) => importsFromAwaitly(d, exported));

  return verdicts.includes(false) ? false : verdicts.every(Boolean) || undefined;
}

/** true or false when the import is known to be awaitly's `exported` or not; undefined for a local module it can't follow. */
function importsFromAwaitly(declaration: Node, exported: string): boolean | undefined {
  const { Node: N } = loadTsMorph();
  const moduleName = importOf(declaration, exported)?.getModuleSpecifierValue();
  const isWhole = exported === "*";

  if (moduleName === undefined) {
    return false;
  }

  if (isAwaitlyModule(moduleName)) {
    return isWhole || (N.isImportSpecifier(declaration) && declaration.getName() === exported);
  }

  // A path alias (`@app/workflows`) resolves like a relative import; an unresolved package is not awaitly.
  return reexportsAwaitly(declaration, isWhole ? undefined : exported) ?? (moduleName.startsWith(".") ? undefined : false);
}

/** The import a declaration comes from, when it is the kind `exported` needs: namespace or default for `*`, named otherwise. */
function importOf(declaration: Node, exported: string): ImportDeclaration | undefined {
  const { Node: N, SyntaxKind } = loadTsMorph();
  const isWhole = N.isNamespaceImport(declaration) || N.isImportClause(declaration);
  const fits = isWhole ? exported === "*" : exported !== "*" && N.isImportSpecifier(declaration) && !declaration.isTypeOnly();
  const importDeclaration = fits ? declaration.getFirstAncestorByKind(SyntaxKind.ImportDeclaration) : undefined;

  // `import type { run }` binds no value to call.
  return importDeclaration?.isTypeOnly() === true ? undefined : importDeclaration;
}

/**
 * Follows a local import through re-exports (`export { run } from "awaitly"`) to whether it is
 * awaitly's `exported`: undefined when a hop can't be resolved, or for a whole-module import.
 */
function reexportsAwaitly(declaration: Node, exported: string | undefined): boolean | undefined {
  // `import * as aw from "./barrel"` stays unknown, and discovery falls back to the import scan.
  if (exported === undefined) {
    return undefined;
  }

  let hop: Node | undefined = declaration;

  for (let depth = 0; depth < 8 && hop !== undefined; depth++) {
    hop = hop.getSymbol()?.getImmediatelyAliasedSymbol()?.getDeclarations()[0];
    const verdict = hopVerdict(hop, exported);

    if (verdict !== "next") {
      return verdict;
    }
  }

  return undefined;
}

/** One re-export hop: the answer at an import from awaitly or a plain declaration, "next" to keep following. */
function hopVerdict(hop: Node | undefined, exported: string): boolean | undefined | "next" {
  const { Node: N } = loadTsMorph();

  if (hop === undefined) {
    return undefined;
  }

  if (!N.isImportSpecifier(hop) && !N.isExportSpecifier(hop)) {
    // `export * from "awaitly"` lands on the package's own declaration, with no specifier to read.
    const owner = packageNameOf(hop.getSourceFile());

    return owner === undefined ? undefined : owner === "awaitly" && hop.getSymbol()?.getName() === exported;
  }

  const from = N.isImportSpecifier(hop) ? hop.getImportDeclaration().getModuleSpecifierValue() : hop.getExportDeclaration().getModuleSpecifierValue();

  return from !== undefined && isAwaitlyModule(from) ? hop.getName() === exported : "next";
}

/** The `name` in the nearest package.json above a file, or undefined when none can be read. */
function packageNameOf(file: SourceFile): string | undefined {
  const fs = file.getProject().getFileSystem();

  for (let dir: string = file.getDirectoryPath(), depth = 0; depth < 32; depth++) {
    const manifest = `${dir}/package.json`;

    if (fs.fileExistsSync(manifest)) {
      return manifestName(fs.readFileSync(manifest));
    }

    const parent = dir.slice(0, dir.lastIndexOf("/"));

    if (parent === dir || parent === "") {
      return undefined;
    }

    dir = parent;
  }

  return undefined;
}

function manifestName(text: string): string | undefined {
  try {
    const manifest: unknown = JSON.parse(text);

    return isNamed(manifest) ? manifest.name : undefined;
  } catch {
    return undefined;
  }
}

function isNamed(manifest: unknown): manifest is { name: string } {
  return typeof manifest === "object" && manifest !== null && "name" in manifest && typeof manifest.name === "string";
}

function isAwaitlyModule(moduleName: string): boolean {
  return moduleName === "awaitly" || moduleName.startsWith("awaitly/");
}
