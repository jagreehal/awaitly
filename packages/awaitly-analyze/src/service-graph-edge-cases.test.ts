import { describe, expect, it } from "vitest";
import { loadTsMorph } from "./ts-morph-loader";
import { analyzeServiceGraph } from "./service-graph";

const src = (code: string, strict = false) =>
  new (loadTsMorph().Project)({ useInMemoryFileSystem: true, compilerOptions: strict ? { strict: true } : {} }).createSourceFile("app.ts", code);

describe("service graph edge cases", () => {
  it("reports requirements of an optional deps parameter under strict", () => {
    const g = analyzeServiceGraph(src(`
      import { Layer } from "awaitly";
      type Db = { q(): void };
      export const app = Layer.empty.add({ repo: (deps?: { db: Db }) => deps });
    `, true));
    expect(g.services[0].requires).toEqual(["db"]);
    expect(g.external).toEqual(["db"]);
  });

  it("does not let a sibling branch of a shared base provide a requirement", () => {
    const g = analyzeServiceGraph(src(`
      import { Layer } from "awaitly";
      const base = Layer.empty.add({ db: () => 1 });
      export const withUsers = base.add({ users: ({ db }: { db: number }) => db });
      export const audit = base.add({ cache: () => 2 }).add({ audit: ({ users }: { users: number }) => users });
    `));
    // audit.build() has no users service: it must be passed in, so it is external
    expect(g.external).toContain("users");
  });

  it("numbers groups added through reassignment of a let", () => {
    const g = analyzeServiceGraph(src(`
      import { Layer } from "awaitly";
      let app = Layer.empty.add({ a: () => 1 });
      app = app.add({ b: () => 2 });
      app = app.add({ c: ({ b }: { b: number }) => b });
    `));
    expect(g.external).toEqual([]); // b is provided by the previous .add()
    expect(g.services.map((s) => [s.name, s.group])).toEqual([["a", 0], ["b", 1], ["c", 2]]);
  });

  it("recognizes Layer through a namespace import", () => {
    const g = analyzeServiceGraph(src(`
      import * as L from "awaitly";
      export const app = L.Layer.empty.add({ a: () => 1 });
    `));
    expect(g.services.map((s) => s.name)).toEqual(["a"]);
  });

  it("follows a parenthesized or asserted layer in the chain", () => {
    const g = analyzeServiceGraph(src(`
      import { Layer } from "awaitly";
      export const app = (Layer.empty.add({ a: () => 1 })).add({ b: () => 2 });
    `));
    expect(g.services.map((s) => [s.name, s.group])).toEqual([["a", 0], ["b", 1]]);
  });
});
