/**
 * Deploy or destroy the end-to-end worker in your Cloudflare account (uses
 * your `wrangler login`):
 *
 *   pnpm cf:deploy    # deploys, writes e2e/.deployed.json
 *   pnpm test:cloudflare
 *   pnpm cf:destroy   # deletes the worker and its Workflow
 *
 * The worker answers only requests carrying the random token written to
 * .deployed.json, so the public workers.dev URL cannot start instances.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "awaitly-durable-cloudflare-e2e";
const here = dirname(fileURLToPath(import.meta.url));
const buildDir = join(here, ".build");
const configFile = join(buildDir, "wrangler.json");
const deployedFile = join(here, ".deployed.json");
const wrangler = (...args: string[]) =>
  execFileSync("wrangler", [...args, "--config", configFile], { cwd: here, encoding: "utf8" });

const command = process.argv[2];
if (command === "deploy") {
  const token = randomUUID();
  // Cloudflare takes a few minutes to release a deleted Workflow's name, so each deploy uses its own.
  const workflow = `${NAME}-checkout-${token.slice(0, 8)}`;
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(
    configFile,
    JSON.stringify({
      name: NAME,
      main: "../worker.ts",
      compatibility_date: "2026-12-01",
      workflows: [{ name: workflow, binding: "CHECKOUT", class_name: "Checkout" }],
    })
  );
  const out = wrangler("deploy", "--var", `E2E_TOKEN:${token}`);
  const url = out.match(/https:\/\/\S+\.workers\.dev/)?.[0];
  if (!url) throw new Error(`No workers.dev URL in wrangler output:\n${out}`);
  // A new workers.dev route serves a placeholder for a few seconds; wait for the worker itself.
  for (let i = 0; ; i++) {
    const res = await fetch(url).catch(() => undefined);
    if (res?.status === 403 && (await res.text()) === "forbidden") break;
    if (i === 30) throw new Error(`${url} did not start answering`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  writeFileSync(deployedFile, JSON.stringify({ url, token, workflow }, null, 2));
  console.log(`Deployed ${url} with Workflow ${workflow}`);
} else if (command === "destroy") {
  const { workflow } = JSON.parse(readFileSync(deployedFile, "utf8")) as { workflow: string };
  wrangler("delete", "--force");
  // Deleting the worker leaves its Workflow (and instance history) behind.
  wrangler("workflows", "delete", workflow);
  rmSync(deployedFile, { force: true });
  console.log(`Deleted ${NAME} and Workflow ${workflow}`);
} else {
  throw new Error("Usage: node e2e/deploy.ts deploy|destroy");
}
