import { createClient } from "@libsql/client";
import { describe, it, expect, vi } from "vitest";
import { libsql } from "./index";

describe("libsql() SnapshotStore", () => {
  it("accepts an @libsql/client client and leaves it open", async () => {
    const client = createClient({ url: "file::memory:" });
    const store = libsql({ url: "file::memory:", client, lock: {} });

    expect(await store.load("missing")).toBeNull();
    const lease = await store.tryAcquire?.("wf-1");
    expect(lease?.ownerToken).toBeTruthy();
    expect(await store.tryAcquire?.("wf-1")).toBeNull();

    await store.close();
    expect(client.closed).toBe(false);
    client.close();
  });

  it("keeps a lease that was taken by a worker whose clock is behind", async () => {
    const store = libsql({ url: "file::memory:", lock: {} });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 3_600_000 });

    try {
      const held = await store.tryAcquire?.("job", { ttlMs: 30_000 });
      expect(await store.renew?.("job", held?.ownerToken ?? "", { ttlMs: 30_000 })).toBe(true);
      expect(await store.tryAcquire?.("job", { ttlMs: 30_000 })).toBeNull();
    } finally {
      vi.useRealTimers();
      await store.close();
    }
  });

  it("lists the newest first among rows saved in the same second", async () => {
    const store = libsql({ url: "file::memory:", lock: {} });
    const ids = ["1", "2", "3", "4", "5"];

    for (const id of [...ids, "2"]) {
      await store.save(id, { formatVersion: 1, steps: {}, execution: { status: "running", lastUpdated: "" } });
    }

    expect((await store.list()).map(({ id }) => id)).toEqual(["2", "5", "4", "3", "1"]);

    const lease = await store.tryAcquire?.("3");
    await store.writeUnderLease?.({ id: "3", ownerToken: lease?.ownerToken ?? "" }, "3", {
      formatVersion: 1, steps: {}, execution: { status: "running", lastUpdated: "" },
    });

    expect((await store.list({ limit: 1 })).map(({ id }) => id)).toEqual(["3"]);
    await store.close();
  });

  describe("table name validation (SQL injection prevention)", () => {
    it("should throw when table name contains SQL injection payload", () => {
      expect(() =>
        libsql({
          url: "file::memory:",
          table: "x); DROP TABLE users;--",
        })
      ).toThrow(/Invalid table name/);
    });

    it("should throw when table name contains semicolon", () => {
      expect(() =>
        libsql({
          url: "file::memory:",
          table: "awaitly_snapshots; DELETE FROM",
        })
      ).toThrow(/Invalid table name/);
    });

    it("should throw when table name contains spaces", () => {
      expect(() =>
        libsql({
          url: "file::memory:",
          table: "my snapshots",
        })
      ).toThrow(/Invalid table name/);
    });

    it("should throw when table name starts with number", () => {
      expect(() =>
        libsql({
          url: "file::memory:",
          table: "42_snapshots",
        })
      ).toThrow(/Invalid table name/);
    });

    it("should accept valid alphanumeric table name", () => {
      const store = libsql({
        url: "file::memory:",
        table: "my_workflow_snapshots",
      });
      expect(store).toBeDefined();
      expect(store.save).toBeDefined();
      expect(store.load).toBeDefined();
      expect(store.delete).toBeDefined();
      expect(store.list).toBeDefined();
      expect(store.close).toBeDefined();
    });

    it("should accept default table name (string shorthand)", () => {
      const store = libsql("file::memory:");
      expect(store).toBeDefined();
    });
  });
});
