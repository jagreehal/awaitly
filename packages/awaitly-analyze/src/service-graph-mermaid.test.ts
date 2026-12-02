/** @vitest-environment jsdom */
import { beforeAll, expect, it } from "vitest";
import mermaid from "mermaid";
import { renderServiceGraphMermaid } from "./service-graph";

beforeAll(() => {
  mermaid.initialize({ startOnLoad: false, securityLevel: "loose" });
});

it.each(["end", "cache (primary)"])("renders a parseable graph for service %s", async (name) => {
  const diagram = renderServiceGraphMermaid({
    services: [{ name, requires: [], providers: [], line: 1, chain: 0, group: 0, add: 0 }],
    external: [],
  });
  await expect(mermaid.parse(diagram)).resolves.toBeTruthy();
});

it("renders unresolved factories and edges between awkward names", async () => {
  const diagram = renderServiceGraphMermaid({
    services: [
      { name: "a-b", requires: undefined, providers: [], line: 1, chain: 0, group: 0, add: 0 },
      { name: "a_b", requires: ['say "hi" #1'], providers: [null], line: 2, chain: 0, group: 0, add: 0 },
      { name: "end", requires: ["cache (primary)", "a-b"], providers: [null, 0], line: 3, chain: 0, group: 1, add: 1 },
    ],
    external: ["cache (primary)", 'say "hi" #1'],
  });
  await expect(mermaid.parse(diagram)).resolves.toBeTruthy();
  expect(diagram.match(/\["a-b"\]|\["a_b"\]/g)).toHaveLength(2); // distinct nodes, no ID collision
});
