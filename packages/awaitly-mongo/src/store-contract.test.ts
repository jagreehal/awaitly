/**
 * awaitly-mongo against the shared durable store contract.
 *
 * The suite lives in awaitly/testing so all three adapters assert the same
 * behaviour. It caught this adapter reporting a held lease as lost.
 */

import { Db, MongoClient } from "mongodb";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { durableStoreContract, supportsLock } from "awaitly/testing";
import { mongo } from "./index";

const URL =
  process.env.TEST_MONGODB_URI ??
  (process.env.CI ? "mongodb://localhost:27017/test_awaitly" : undefined);

describe.skipIf(!URL)("durable store contract", () => {
  const collection = `contract_${Date.now()}`;
  let store: ReturnType<typeof mongo> | undefined;

  beforeAll(async () => {
    store = mongo({ url: URL!, collection, lock: { lockCollectionName: `${collection}_lock` }, clientOptions: { serverSelectionTimeoutMS: 3000 } });
    // A configured database is required. Connection and setup failures must
    // fail the suite, including in CI, rather than turn its assertions into skips.
    await store.list({ limit: 1 });
  }, 10_000);

  afterAll(async () => {
    await store?.close();
  });

  it("returns no snapshots when the requested list limit is zero", async () => {
    const id = `zero_limit_${Date.now()}`;
    await store?.save(id, { steps: new Map() });

    expect(await store?.list({ prefix: id, limit: 0 })).toEqual([]);
  });

  it("grants a lease to one of the calls that share its first connection", async () => {
    const cold = mongo({ url: URL!, collection, lock: { lockCollectionName: `${collection}_lock` } });

    try {
      const id = `cold_${Date.now()}`;
      const leases = await Promise.all(["a", "b", "c"].map((name) => cold.tryAcquire?.(`${id}_${name}`, { ttlMs: 30_000 })));
      expect(leases).not.toContain(null);
    } finally {
      await cold.close();
    }
  });

  it("gives the owner a full lease after a slow collection lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });


    const listCollections = Db.prototype.listCollections;


    const lookup = vi.spyOn(Db.prototype, "listCollections").mockImplementationOnce(function (this: Db, ...args) {
      vi.setSystemTime(Date.now() + 20_000);

      return listCollections.apply(this, args);
    });

    try {
      const id = "slow-lookup";
      expect(await store?.tryAcquire?.(id, { ttlMs: 10_000 })).toBeTruthy();
      expect(await store?.tryAcquire?.(id, { ttlMs: 10_000 })).toBeNull();
    } finally {
      lookup.mockRestore();
      vi.useRealTimers();
    }
  });

  it("leaves the row alone when the server has no transactions", async () => {
    const row = `standalone_${Date.now()}`;
    await store?.save(row, { steps: new Map() });
    const hello = vi.spyOn(Db.prototype, "command").mockResolvedValue({ ok: 1 });
    const standalone = mongo({ url: URL!, collection, lock: { lockCollectionName: `${collection}_lock` } });

    try {
      const lease = await standalone.tryAcquire?.(row, { ttlMs: 30_000 });

      // Not false, which would say that the lease is lost.
      expect(await standalone.writeUnderLease?.({ id: row, ownerToken: lease?.ownerToken ?? "" }, row, null)).toBeUndefined();
      expect(await standalone.load(row)).not.toBeNull();
    } finally {
      hello.mockRestore();
      await standalone.close();
    }
  });

  it("writes under a lease only for its owner", async (ctx) => {
    const client = new MongoClient(URL ?? "", { directConnection: true });

    try {
      const { setName } = await client.db().command({ hello: 1 });
      ctx.skip(setName === undefined, "a standalone server has no transactions");
    } finally {
      await client.close();
    }

    const owned = store!;
    const row = `owned_${Date.now()}`;
    await owned.save(row, { steps: new Map() });
    const lease = await owned.tryAcquire?.(row, { ttlMs: 30_000 });

    expect(await owned.writeUnderLease?.({ id: row, ownerToken: "another worker" }, row, null)).toBe(false);
    expect(await owned.load(row)).not.toBeNull();
    expect(await owned.writeUnderLease?.({ id: row, ownerToken: lease?.ownerToken ?? "" }, row, null)).toBe(true);
    expect(await owned.load(row)).toBeNull();
  });

  it("keeps the leases of stores with different prefixes apart", async () => {
    const shared = { url: URL!, collection, lock: { lockCollectionName: `${collection}_lock` } };
    const [first, second] = [mongo({ ...shared, prefix: "a:" }), mongo({ ...shared, prefix: "b:" })];

    const key = "payment";

    try {
      const held = await first.tryAcquire?.(key, { ttlMs: 30_000 });
      expect(await second.tryAcquire?.(key, { ttlMs: 30_000 })).toMatchObject({ ownerToken: expect.any(String) });

      const ownerToken = held?.ownerToken ?? "";
      expect(await first.renew?.(key, ownerToken)).toBe(true);
      // False would say that the lease is lost. A standalone server, as in CI, has no transactions and gives undefined.
      expect(await first.writeUnderLease?.({ id: key, ownerToken }, "row", null)).not.toBe(false);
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
