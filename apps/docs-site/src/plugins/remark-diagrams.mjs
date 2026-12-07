// Turns ```ondine and ```autovisualizer fences into steppable diagrams.
// ondine: any Mermaid diagram, compiled to SVG at build time by ondine-player.
// autovisualizer: a Mermaid stateDiagram-v2, drawn as a machine readers can step through.
import { compile } from "ondine-player/compiler";

const ONDINE_SRC = "https://cdn.jsdelivr.net/npm/ondine-player@0.1.1/dist/ondine-player.element.js";
const AUTOVIZ_SRC = "https://cdn.jsdelivr.net/npm/autovisualizer@0.10.0/public/embed/embed.js";

// Script text is raw, so only a closing tag needs breaking up.
const rawScript = (s) => s.replaceAll("</script", "<\\/script");

function render(node) {
  const meta = node.meta ?? "";
  if (node.lang === "ondine") {
    // Module scripts with one URL run once, so every diagram can carry its own tag.
    return `<script type="module" src="${ONDINE_SRC}"></script><ondine-player class="not-content" ${meta}>${compile(node.value).html}</ondine-player>`;
  }
  if (node.lang === "autovisualizer") {
    return `<script type="module" src="${AUTOVIZ_SRC}"></script><auto-visualizer class="not-content" ${meta}><script type="text/mermaid">${rawScript(node.value)}</script></auto-visualizer>`;
  }
}

export default function remarkDiagrams() {
  return (tree) => {
    const walk = (parent) => {
      parent.children?.forEach((node, i) => {
        if (node.type === "code") {
          const html = render(node);
          if (html) parent.children[i] = { type: "html", value: html };
        } else walk(node);
      });
    };
    walk(tree);
  };
}
