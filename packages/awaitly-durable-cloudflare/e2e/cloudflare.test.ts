import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { TypedInstanceStatus, WorkflowParams, WorkflowResult } from "awaitly-durable-cloudflare";
import type { Checkout } from "./worker";

const { url, token } = JSON.parse(readFileSync(new URL("./.deployed.json", import.meta.url), "utf8")) as {
  url: string;
  token: string;
};
const headers = { authorization: `Bearer ${token}` };

async function runCheckout(params: WorkflowParams<typeof Checkout> | Record<string, unknown>) {
  const created = await fetch(url, { method: "POST", headers, body: JSON.stringify(params) });
  expect(created.status).toBe(200);
  const { id } = (await created.json()) as { id: string };
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${url}?id=${id}`, { headers });
    if (res.status === 404) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    expect(res.status).toBe(200);
    const status = (await res.json()) as TypedInstanceStatus<WorkflowResult<typeof Checkout>>;
    if (!["queued", "running", "waiting"].includes(status.status)) return status;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`instance ${id} did not finish`);
}

describe("Cloudflare Workflows", { timeout: 180_000 }, () => {
  it("retries a throw, sleeps durably, and completes with ok", async () => {
    const status = await runCheckout({ userId: "u1", amount: 42 });
    expect(status).toMatchObject({
      status: "complete",
      output: { ok: true, value: { userId: "u1", amount: 42, flakyAttempts: 2, chargeAttempt: 1 } },
    });
  });

  it("checkpoints a returned err without retrying it", async () => {
    const status = await runCheckout({ userId: "u1", amount: 500 });
    console.log("DECLINED output:", JSON.stringify(status.output));
    expect(status).toMatchObject({ status: "complete", output: { ok: false, error: { type: "DECLINED", attempt: 1 } } });
  });

  it("returns an early err from a step", async () => {
    const status = await runCheckout({ userId: "missing", amount: 1 });
    expect(status).toMatchObject({ status: "complete", output: { ok: false, error: { type: "NOT_FOUND" } } });
  });

  it("completes with INVALID_PARAMS before any step", async () => {
    const status = await runCheckout({ userId: "", amount: -1 });
    expect(status).toMatchObject({ status: "complete", output: { ok: false, error: { type: "INVALID_PARAMS" } } });
    expect(status.output?.ok === false && status.output.error.type === "INVALID_PARAMS" && status.output.error.issues.map((i) => i.path)).toEqual(["userId", "amount"]);
  });
});
