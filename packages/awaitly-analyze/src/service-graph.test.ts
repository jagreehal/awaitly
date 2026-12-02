import { describe, expect, it } from "vitest";
import { loadTsMorph } from "./ts-morph-loader";
import { analyzeServiceGraph, renderServiceGraphMermaid } from "./service-graph";

const SOURCE = `
import { Layer } from "awaitly";
type Db = { query(s: string): Promise<unknown[]> };
type Stripe = { charge(n: number): Promise<string> };
type Cache = { get(k: string): string | undefined };
const createTracks = ({ db }: { db: Db }) => ({ save: async (t: string) => t });
type Tracks = ReturnType<typeof createTracks>;
function createUsers({ tracks, cache }: { tracks: Tracks; cache: Cache }) { return { tracks, cache }; }
const createBilling = (deps: { stripe: Stripe; users: unknown }) => deps;
export const core = Layer.empty.add({ tracks: createTracks, clock: () => Date });
export const app = core.add({ users: createUsers }).add({ billing: createBilling });
`;

const parse = (code: string) => {
  const { Project } = loadTsMorph();
  return new Project({ useInMemoryFileSystem: true }).createSourceFile("app.ts", code);
};

describe("service graph (experiment)", () => {
  it("reads services, their requirements and external infra from source", () => {
    const g = analyzeServiceGraph(parse(SOURCE));
    expect(g.services.map((s) => [s.name, s.requires])).toEqual([
      ["tracks", ["db"]],
      ["clock", []],
      ["users", ["tracks", "cache"]],
      ["billing", ["stripe", "users"]],
    ]);
    expect(g.external).toEqual(["db", "cache", "stripe"]);
  });

  it("marks factories it cannot resolve instead of guessing", () => {
    const g = analyzeServiceGraph(parse(`import { Layer } from "awaitly"; import { createX } from "elsewhere"; Layer.empty.add({ x: createX });`));
    expect(g.services).toEqual([{ name: "x", requires: undefined, providers: [], line: 1, chain: 0, group: 0, add: 0 }]);
  });

  it("only counts Layer imported from awaitly", () => {
    const local = analyzeServiceGraph(parse(`const Layer = { empty: { add: (x: unknown) => x } }; Layer.empty.add({ a: ({ db }: { db: number }) => db });`));
    expect(local.services).toEqual([]);
    const renamed = analyzeServiceGraph(parse(`import { Layer as L } from "awaitly"; L.empty.add({ a: ({ db }: { db: number }) => db });`));
    expect(renamed.services.map((s) => s.name)).toEqual(["a"]);
  });

  it("keeps two chains with the same service names apart", () => {
    const g = analyzeServiceGraph(parse(`import { Layer } from "awaitly";
      const a = Layer.empty.add({ db: () => 1 }).add({ users: ({ db }: { db: number }) => db });
      const b = Layer.empty.add({ users: ({ db }: { db: number }) => db });`));
    expect(g.services.map((s) => [s.name, s.chain, s.group])).toEqual([["db", 0, 0], ["users", 0, 1], ["users", 1, 0]]);
    expect(g.external).toEqual(["db"]); // only chain b needs db from build()
    const diagram = renderServiceGraphMermaid(g);
    expect(diagram).toContain('subgraph a0["chain 1 · group 1"]');
    expect(diagram).toContain("s0 --> s1"); // chain a: its own db
    expect(diagram).toContain("x0 --> s2"); // chain b: external db
  });

  it("renders mermaid", () => {
    expect(renderServiceGraphMermaid(analyzeServiceGraph(parse(SOURCE)))).toMatchInlineSnapshot(`
      "flowchart LR
        x0[("db")]
        x1[("cache")]
        x2[("stripe")]
        subgraph a0["group 1"]
          s0["tracks"]
          s1["clock"]
        end
        subgraph a1["group 2"]
          s2["users"]
        end
        subgraph a2["group 3"]
          s3["billing"]
        end
        x0 --> s0
        s0 --> s2
        x1 --> s2
        x2 --> s3
        s2 --> s3"
    `);
  });
});
