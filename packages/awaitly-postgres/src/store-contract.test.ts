/**
 * awaitly-postgres against the shared durable store contract.
 *
 * The suite lives in awaitly/testing so all three adapters assert the same
 * behaviour rather than each adapter's own reading of it.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { durableStoreContract, supportsLock } from "awaitly/testing";
import { postgres } from "./index";

const URL =
  process.env.TEST_POSTGRES_CONNECTION_STRING ??
  (process.env.CI ? "postgresql://postgres:postgres@localhost:5432/test_awaitly" : undefined);

describe.skipIf(!URL)("durable store contract", () => {
  let store: ReturnType<typeof postgres> | undefined;

  beforeAll(async () => {
    const stamp = Date.now();
    store = postgres({ url: URL!, table: `contract_${stamp}`, lock: { lockTableName: `contract_lock_${stamp}` } });
    // A configured database is required. Connection and setup failures must
    // fail the suite, including in CI, rather than turn its assertions into skips.
    await store.list({ limit: 1 });
  }, 10_000);

  afterAll(async () => {
    await store?.close();
  });

  it("refuses a leased write and a renewal before any lease has been acquired", async () => {
    const stamp = Date.now();
    const fresh = postgres({ url: URL!, table: `fresh_${stamp}`, lock: { lockTableName: `fresh_lock_${stamp}` } });

    try {
      expect(await fresh.writeUnderLease?.({ id: "missing", ownerToken: "stale" }, "job", null)).toBe(false);
      expect(await fresh.renew?.("missing", "stale")).toBe(false);
    } finally {
      await fresh.close();
    }
  });

  it("keeps a lease that was taken by a worker whose clock is behind", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 3_600_000 });

    try {
      const held = await store?.tryAcquire?.("behind", { ttlMs: 30_000 });
      expect(await store?.renew?.("behind", held?.ownerToken ?? "", { ttlMs: 30_000 })).toBe(true);
      expect(await store?.tryAcquire?.("behind", { ttlMs: 30_000 })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the leases of stores with different prefixes apart", async () => {
    const stamp = Date.now();
    const shared = { url: URL!, table: `prefixed_${stamp}`, lock: { lockTableName: `prefixed_lock_${stamp}` } };
    const [first, second] = [postgres({ ...shared, prefix: "a:" }), postgres({ ...shared, prefix: "b:" })];

    const key = "payment";

    try {
      const held = await first.tryAcquire?.(key, { ttlMs: 30_000 });
      expect(await second.tryAcquire?.(key, { ttlMs: 30_000 })).toMatchObject({ ownerToken: expect.any(String) });

      const ownerToken = held?.ownerToken ?? "";
      expect(await first.renew?.(key, ownerToken)).toBe(true);
      expect(await first.writeUnderLease?.({ id: key, ownerToken }, "row", null)).toBe(true);
      await first.release?.(key, ownerToken);
      expect(await first.tryAcquire?.(key, { ttlMs: 30_000 })).not.toBeNull();
      expect(await second.tryAcquire?.(key, { ttlMs: 30_000 })).toBeNull();
    } finally {
      await first.close();
      await second.close();
    }
  });

  for (const contractCase of durableStoreContract) {
    it(contractCase.name, async () => {
      if (contractCase.requires === "lock") expect(supportsLock(store!)).toBe(true);
      expect(store?.writeUnderLease).toBeTypeOf("function");
      await contractCase.run(store!);
    });
  }
});
