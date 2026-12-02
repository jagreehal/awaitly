import { describe, expect, it } from "vitest";
import { err, ok } from "../core";
import { Layer, type LayerScope } from ".";

describe("layer edge cases", () => {
  it("runs an onClose callback a service registers after its factory returned", async () => {
    let closed = false;
    const createPool = (_: unknown, scope: LayerScope) => ({
      // lazy resource: opened on first use, cleanup registered then
      connect: () => { scope.onClose(() => { closed = true; }); },
    });
    const r = await Layer.empty.add({ pool: createPool }).build();
    if (!r.ok) throw new Error("build failed");
    r.value.pool.connect();
    expect((await r.value.close()).ok).toBe(true);
    expect(closed).toBe(true);
  });

  it("passes build() deps exposed as prototype getters (class instance) to factories", async () => {
    class Infra { get db() { return { name: "db" }; } }
    const r = await Layer.empty
      .add({ repo: ({ db }: { db: { name: string } }) => ({ dbName: db?.name }) })
      .build(new Infra());
    if (!r.ok) throw new Error("build failed");
    expect(r.value.repo.dbName).toBe("db");
  });

  it("treats a Result-shaped return as a Result, and keeps it when wrapped in ok()", async () => {
    // Same rule as deps: { ok: true, value } is unwrapped. The type admits both (see layer.edge-cases.test-d.ts).
    const createHealth = (): { ok: boolean; value: number } => ({ ok: true, value: 42 });
    const unwrapped = await Layer.empty.add({ health: createHealth }).build();
    expect(unwrapped.ok && unwrapped.value.health).toBe(42);
    // To keep the object itself as the service, wrap it: ok() is unwrapped exactly once.
    const kept = await Layer.empty.add({ health: () => ok(createHealth()) }).build();
    expect(kept.ok && kept.value.health).toEqual({ ok: true, value: 42 });
  });

  it("runs a callback registered after close() started instead of leaking it", async () => {
    let ran = false;
    let late!: () => void;
    const r = await Layer.empty.add({ s: (_: unknown, scope: LayerScope) => { late = () => scope.onClose(() => { ran = true; }); return 1; } }).build();
    if (!r.ok) throw new Error("build failed");
    await r.value.close();
    late();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ran).toBe(true);
  });
});

it("preserves reverse registration order when a service registers cleanup while its group is still starting", async () => {
  const closed: string[] = [];
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const result = await Layer.empty.add({
    pool: (_: unknown, scope: LayerScope) => {
      scope.onClose(() => { closed.push("early"); });
      setTimeout(() => {
        scope.onClose(() => { closed.push("late"); });
        release();
      }, 0);
      return {};
    },
    slow: async () => { await ready; return {}; },
  }).build();
  expect(result.ok).toBe(true);
  if (result.ok) await result.value.close();
  expect(closed).toEqual(["late", "early"]);
});

it("returns a failure for an error-shaped object with a boolean discriminant", async () => {
  const layer = Layer.empty.add({
    status: (): { ok: boolean; error: { type: "STATUS_FAILED" } } => ({ ok: false, error: { type: "STATUS_FAILED" } }),
  });
  expect(await layer.build()).toEqual({ ok: false, error: { type: "STATUS_FAILED" } });
});

it.each([false, true])("closes resources opened by earlier services during later startup (failure=%s)", async (fail) => {
  let open = 0;
  const layer = Layer.empty
    .add({
      pool: (_: unknown, scope: LayerScope) => ({
        connect() {
          open++;
          scope.onClose(() => { open--; });
        },
      }),
    })
    .add({
      worker: ({ pool }: { pool: { connect(): void } }) => {
        pool.connect();
        return fail ? err({ type: "STARTUP_FAILED" }) : ok(1);
      },
    });
  const result = await layer.build();
  expect(result.ok).toBe(!fail);
  if (result.ok) await result.value.close();
  expect(open).toBe(0);
});
