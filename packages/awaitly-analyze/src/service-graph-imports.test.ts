import { expect, it } from "vitest";
import { analyzeServiceGraph } from "./service-graph";
import { loadTsMorph } from "./ts-morph-loader";

it("recognizes Layer when its import resolves to the implementation", () => {
  const { Project } = loadTsMorph();
  const project = new Project({ useInMemoryFileSystem: true });
  project.createSourceFile("/node_modules/awaitly/index.ts", `
    export const Layer = { empty: { add(factories: unknown) { return factories; } } };
  `);
  const source = project.createSourceFile("/app.ts", `
    import { Layer } from "awaitly";
    Layer.empty.add({ clock: () => Date });
  `);
  expect(analyzeServiceGraph(source).services.map((s) => s.name)).toEqual(["clock"]);
});

it("includes factories declared with object method syntax", () => {
  const { Project } = loadTsMorph();
  const project = new Project({ useInMemoryFileSystem: true });
  const source = project.createSourceFile("/app.ts", `
    import { Layer } from "awaitly";
    Layer.empty.add({ users({ db }: { db: number }) { return db; } });
  `);
  expect(analyzeServiceGraph(source).services.map((s) => [s.name, s.requires]))
    .toEqual([["users", ["db"]]]);
});

it("does not treat a shadowed Layer parameter as the imported Layer", () => {
  const { Project } = loadTsMorph();
  const project = new Project({ useInMemoryFileSystem: true });
  const source = project.createSourceFile("/app.ts", `
    import { Layer } from "awaitly";
    function other(Layer: { empty: { add(value: unknown): unknown } }) {
      Layer.empty.add({ unrelated: () => 1 });
    }
  `);
  expect(analyzeServiceGraph(source).services).toEqual([]);
});

it("uses the actual service name for quoted property keys", () => {
  const { Project } = loadTsMorph();
  const project = new Project({ useInMemoryFileSystem: true });
  const source = project.createSourceFile("/app.ts", `
    import { Layer } from "awaitly";
    Layer.empty.add({ "db": () => 1 }).add({ users: ({ db }: { db: number }) => db });
  `);
  const graph = analyzeServiceGraph(source);
  expect(graph.services.map((s) => s.name)).toEqual(["db", "users"]);
  expect(graph.external).toEqual([]);
});
