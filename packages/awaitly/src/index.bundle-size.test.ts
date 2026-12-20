import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Bundle budgets for the public entries.
 *
 * Two size contracts, enforced against what a consumer's bundler keeps
 * (dist is shipped UNMINIFIED so consumer bundlers can tree-shake —
 * pre-minifying strips @__PURE__ annotations and rewrites patterns into
 * unshakeable forms; that single setting once cost every consumer ~27KB):
 *
 * 1. `awaitly/result` — the guarantee entry. The WHOLE entry minifies
 *    under ~10KB with zero bundler trust required. This is the
 *    serverless/size story (the neverthrow-class claim).
 * 2. `awaitly` — the front door. Carries the engine, but minimal imports
 *    must tree-shake to a few KB; the engine itself has a ceiling.
 */
describe("bundle budgets", () => {
  // Every case spawns esbuild, so the default 5s timeout is too tight when the
  // rest of the suite is competing for CPU.
  const ESBUILD_TIMEOUT_MS = 120_000;

  const distEntry = (name: string) => resolve(__dirname, `../dist/${name}.js`);
  const rootDist = distEntry("index");
  const resultDist = distEntry("result");
  const esbuildBin = resolve(__dirname, "../node_modules/.bin/esbuild");

  const built = () => existsSync(rootDist) && existsSync(resultDist);

  const minifiedSize = (entrySource: string): number => {
    const dir = mkdtempSync(join(tmpdir(), "awaitly-bundle-"));
    try {
      const entry = join(dir, "entry.mjs");
      const out = join(dir, "out.mjs");
      writeFileSync(entry, entrySource);
      execFileSync(esbuildBin, [entry, "--bundle", "--minify", "--platform=node", "--format=esm", `--outfile=${out}`]);
      return statSync(out).size;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const importProbe = (dist: string, names: string[]) =>
    `import { ${names.join(", ")} } from ${JSON.stringify(dist)};\nconsole.log(${names.join(", ")});\n`;

  it("guarantees awaitly/result: the whole entry stays small (no tree-shaking required)", () => {
    if (!built()) return; // Hermetic: run after build to enforce.
    expect(minifiedSize(importProbe(resultDist, ["ok"]).replace(/import \{ ok \}.*\n/, `export * from ${JSON.stringify(resultDist)};\n`))).toBeLessThan(10_000);
  }, ESBUILD_TIMEOUT_MS);

  it("guarantees awaitly/result: primitives import stays tiny", () => {
    if (!built()) return;
    expect(minifiedSize(importProbe(resultDist, ["ok", "err", "isOk", "isErr"]))).toBeLessThan(4_000);
  }, ESBUILD_TIMEOUT_MS);

  it("keeps minimal Result imports from the root entry tree-shakeable", () => {
    if (!built()) return;
    // The front door must not tax primitive users with the engine.
    expect(minifiedSize(importProbe(rootDist, ["ok", "err", "isOk", "isErr"]))).toBeLessThan(6_000);
  }, ESBUILD_TIMEOUT_MS);

  it("keeps Layer small and out of bundles that don't import it", () => {
    if (!built()) return;
    // Layer pulls in only Result helpers; the primitives budget above proves it is dropped when unused.
    expect(minifiedSize(importProbe(rootDist, ["Layer"]))).toBeLessThan(6_000);
  }, ESBUILD_TIMEOUT_MS);

  it("keeps automatically instrumented run + policies within the engine ceiling", () => {
    if (!built()) return;
    // The pre-OTel ceiling was 40 KB. The OpenTelemetry API and awaitly's
    // run/step/scope instrumentation get a 10 KB allowance, plus 5 KB for
    // metrics, span events, call sites and inherited attributes. Set above the
    // measured size with room to spare: a ceiling within a few hundred bytes
    // of current turns this into a tripwire for unrelated changes.
    expect(
      minifiedSize(importProbe(rootDist, ["ok", "err", "run", "retry", "timeout", "fallback"]))
    ).toBeLessThan(55_000);
  }, ESBUILD_TIMEOUT_MS);

  it("keeps createWorkflow reachable from the root without taxing primitive users", () => {
    if (!built()) return;
    // createWorkflow lives in the root entry so the common case is one import.
    // The guard that matters is the tree-shaking test above: pulling in the
    // workflow engine must not change what an `ok`/`err` consumer ships.
    expect(
      minifiedSize(importProbe(rootDist, ["createWorkflow", "run", "ok"]))
    ).toBeLessThan(80_000);
  }, ESBUILD_TIMEOUT_MS);

  it("keeps each public entry within its whole-entry budget", () => {
    if (!built()) return;

    const budgets = {
      // Heavy production machinery: durable execution, persistence, saga,
      // HITL, streaming, webhook, engine. Deliberately off the root.
      durable: 150_000,
      // Includes run(), so it carries the same bounded OTel API cost, plus
      // the span-tree helpers, exploreWorkflow and the store contract.
      testing: 115_000,
    } as const;

    for (const [name, budget] of Object.entries(budgets)) {
      const entry = distEntry(name);
      expect(existsSync(entry), `missing dist/${name}.js`).toBe(true);
      expect(
        minifiedSize(`export * from ${JSON.stringify(entry)};\n`),
        `${name} exceeded its ${budget}-byte whole-entry budget`,
      ).toBeLessThan(budget);
    }
  }, ESBUILD_TIMEOUT_MS);

  it("ships exactly the four public entries", () => {
    if (!built()) return;
    // Consolidated from twelve. Adding a fifth is a deliberate act: it splits
    // the install story again, which is what this collapse was meant to fix.
    for (const name of ["index", "result", "durable", "testing"]) {
      expect(existsSync(distEntry(name)), `missing dist/${name}.js`).toBe(true);
    }
    for (const gone of ["run", "workflow", "reliability", "persistence", "saga", "hitl", "streaming", "webhook", "engine"]) {
      expect(existsSync(distEntry(gone)), `dist/${gone}.js should be absorbed`).toBe(false);
    }
  }, ESBUILD_TIMEOUT_MS);

  it("keeps the raw root entry below its ceiling", () => {
    if (!existsSync(rootDist)) return;
    // Root now includes the workflow engine by design. The ceiling still
    // catches the durable/saga/engine machinery leaking in from `awaitly/durable`.
    expect(statSync(rootDist).size).toBeLessThan(260_000);
  }, ESBUILD_TIMEOUT_MS);
});
