import { expect, it } from "vitest";
import { err } from "../core";
import { createMemorySnapshotStore, durable } from ".";

it("checkpoints a typed failure with a circular Error cause", async () => {
  const store = createMemorySnapshotStore();
  const cause = new Error("provider declined");
  cause.cause = cause;

  const deps = {
    charge: () => Promise.resolve(err("DECLINED", { cause })),
  };

  const id = "wf-circular-cause";

  const result = await durable.run(
    deps,
    ({ step, deps: d }) => step("charge", () => d.charge()),
    { id, store }
  );

  expect(result.ok).toBe(false);
  expect((await store.load(id))?.steps.charge).toMatchObject({ ok: false, error: "DECLINED" });
});
