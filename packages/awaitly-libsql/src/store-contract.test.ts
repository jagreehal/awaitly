/**
 * awaitly-libsql against the shared durable store contract.
 *
 * Runs in-memory, so this adapter gets contract coverage on every CI run with
 * no service to stand up. It previously had no integration test at all.
 */

import { createClient } from "@libsql/client";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { durableStoreContract, supportsLock } from "awaitly/testing";
import { libsql } from "./index";

let store: ReturnType<typeof libsql>;

beforeAll(() => {
  store = libsql({ url: "file::memory:", lock: {} });
});

afterAll(async () => {
  await store.close();
});

describe("durable store contract", () => {
  it("writes under a lease", () => {
    expect(store.writeUnderLease).toBeTypeOf("function");
  });

  it("refuses a leased write before any lease has been acquired", async () => {
    const fresh = libsql({ url: "file::memory:", lock: {} });

    try {
      await expect(fresh.writeUnderLease?.({ id: "missing", ownerToken: "stale" }, "job", null)).resolves.toBe(false);
    } finally {
      await fresh.close();
    }
  });

  it("keeps the leases of stores with different prefixes apart", async () => {
    const url = "file::memory:";
    const shared = { url, client: createClient({ url }), lock: {} };
    const [first, second] = [libsql({ ...shared, prefix: "a:" }), libsql({ ...shared, prefix: "b:" })];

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
    it(contractCase.name, async (context) => {
      if (contractCase.requires === "lock" && !supportsLock(store)) return context.skip();
      await contractCase.run(store);
    });
  }
});
