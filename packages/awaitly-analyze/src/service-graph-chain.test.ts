/** @vitest-environment jsdom */
import { beforeAll, describe, expect, it } from "vitest";
import { initialize, parse as parseMermaid } from "mermaid";
import { loadTsMorph } from "./ts-morph-loader";
import { analyzeServiceGraph, renderServiceGraphMermaid } from "./service-graph";

beforeAll(() => { initialize({ startOnLoad: false, securityLevel: "loose" }); });

const parse = (code: string) => {
  const { Project } = loadTsMorph();
  return new Project({ useInMemoryFileSystem: true }).createSourceFile("app.ts", code);
};

const SOURCE = `
import { Layer } from "awaitly";
type Db = { q(): void };
const createTracks = ({ db }: { db: Db }) => ({ db });
const createUsers = ({ tracks, cache }: { tracks: unknown; cache: string }) => ({ tracks });
const createBilling = ({ stripe }: { stripe: string }) => ({ stripe });
const core = Layer.empty.add({ tracks: createTracks });
export const app = core
  .add({ users: createUsers, billing: createBilling })
  .add({ audit({ users }: { users: unknown }) { return users; } });
`;

describe("service graph: .add() chains", () => {
  it("reads every group, following a const in the chain", () => {
    const g = analyzeServiceGraph(parse(SOURCE));
    expect(g.services.map((s) => [s.name, s.group, s.requires])).toEqual([
      ["tracks", 0, ["db"]],
      ["users", 1, ["tracks", "cache"]],
      ["billing", 1, ["stripe"]],
      ["audit", 2, ["users"]],
    ]);
    expect(g.external).toEqual(["db", "cache", "stripe"]);
  });

  it("ignores .add() on things that aren't layer chains", () => {
    const g = analyzeServiceGraph(parse(`import { Layer } from "awaitly";
      const set = new Set(); set.add({ a: () => 1 });
      function f(Layer: { empty: { add(x: unknown): void } }) { Layer.empty.add({ b: () => 1 }); }`));
    expect(g.services).toEqual([]);
  });

  it("renders groups as parseable subgraphs", async () => {
    const diagram = renderServiceGraphMermaid(analyzeServiceGraph(parse(SOURCE)));
    expect(diagram).toContain('subgraph a0["group 1"]');
    expect(diagram).toContain('subgraph a2["group 3"]');
    await expect(parseMermaid(diagram)).resolves.toBeTruthy();
  });
});
