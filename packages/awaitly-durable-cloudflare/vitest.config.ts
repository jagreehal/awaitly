import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "cloudflare:workers": fileURLToPath(new URL("./src/node-entrypoint.ts", import.meta.url)) },
  },
  test: {
    globals: true,
    environment: "node",
    // e2e/ runs against a real Cloudflare account via `pnpm test:cloudflare`, never by default.
    include: ["src/**/*.test.ts"],
  },
});
