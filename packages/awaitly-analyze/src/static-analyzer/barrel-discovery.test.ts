import { Project, ts } from "ts-morph";
import { describe, expect, it } from "vitest";
import { findWorkflowCalls } from "./discovery";

const OPTIONS = {
  tsConfigPath: "./tsconfig.json",
  resolveReferences: true,
  maxReferenceDepth: 5,
  includeLocations: true,
  assumeImported: false,
  detect: "all",
  fileName: "workflow.ts",
} as const;

const AWAITLY_TYPES = "export declare function run(fn: (ctx: any) => unknown): unknown;\nexport declare function ok<T>(value: T): T;\n";

const CALL = 'declare const load: () => Promise<number>;\nexport const go = () => CALL(async ({ step }) => step("load", () => load()));\n';

/** Runs discovery on workflow.ts beside lib.ts, in a checkout folder named awaitly with awaitly installed. */
function discover(lib: string, workflow: string, extra: Record<string, string> = {}): number {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext } });
  const root = "/checkout/awaitly";

  const fs = project.getFileSystem();

  fs.writeFileSync(`${root}/node_modules/awaitly/package.json`, JSON.stringify({ name: "awaitly", types: "index.d.ts" }));
  project.createSourceFile(`${root}/node_modules/awaitly/index.d.ts`, AWAITLY_TYPES);
  fs.writeFileSync(`${root}/package.json`, JSON.stringify({ name: "my-app" }));
  project.createSourceFile(`${root}/lib.ts`, lib);

  for (const [name, text] of Object.entries(extra)) {
    project.createSourceFile(`${root}/${name}`, text);
  }


  return findWorkflowCalls(project.createSourceFile(`${root}/workflow.ts`, workflow), OPTIONS).length;
}

describe("run through a barrel", () => {
  it("finds a run a local barrel re-exports from awaitly, beside an awaitly namespace", () => {
    expect(discover('export { run } from "awaitly";\n', 'import * as aw from "awaitly";\nimport { run } from "./lib";\nexport const value = aw.ok(1);\n' + CALL.replace("CALL", "run"))).toBe(1);
  });

  it("follows a renamed import through the barrel", () => {
    expect(discover('export { run } from "awaitly";\n', 'import { run as execute } from "./lib";\n' + CALL.replace("CALL", "execute"))).toBe(1);
  });

  it("finds run.strict through a renamed barrel import", () => {
    expect(discover('export { run } from "awaitly";\n', 'import { run as execute } from "./lib";\n' + CALL.replace("CALL", "execute.strict"))).toBe(1);
  });

  it("finds a run from an export-star barrel by awaitly's package.json", () => {
    expect(discover('export * from "awaitly";\n', 'import { run } from "./lib";\n' + CALL.replace("CALL", "run"))).toBe(1);
  });

  it("skips a local run that isn't awaitly's, even in a folder named awaitly", () => {
    expect(discover('export * from "./impl";\n', 'import { run } from "./lib";\n' + CALL.replace("CALL", "run"), { "impl.ts": "export function run(fn: unknown) { return fn; }\n" })).toBe(0);
    expect(discover("export function run(fn: unknown) { return fn; }\n", 'import { run } from "./lib";\n' + CALL.replace("CALL", "run"))).toBe(0);
  });

  it("skips awaitly's other export re-exported as run", () => {
    expect(discover('export { ok as run } from "awaitly";\n', 'import { run } from "./lib";\n' + CALL.replace("CALL", "run"))).toBe(0);
  });
});
