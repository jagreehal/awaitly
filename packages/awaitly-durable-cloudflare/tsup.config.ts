import path from "path";
import { fileURLToPath } from "url";
import { defineConfig } from "tsup";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(__dirname, "src", "index.ts");

export default defineConfig([
  {
    // Workers build: the runtime provides "cloudflare:workers".
    entry: { index: entry },
    format: ["esm"],
    dts: true,
    clean: true,
    splitting: false,
    sourcemap: true,
    minify: true,
    external: ["cloudflare:workers"],
  },
  {
    // Node build: same API over a minimal WorkflowEntrypoint, for tests and tooling.
    entry: { node: entry },
    format: ["esm", "cjs"],
    dts: true,
    splitting: false,
    sourcemap: true,
    minify: true,
    esbuildOptions(options) {
      options.alias = { "cloudflare:workers": path.resolve(__dirname, "src", "node-entrypoint.ts") };
    },
  },
]);
