/**
 * awaitly-mongo
 *
 * MongoDB persistence adapter for awaitly workflows.
 * Provides ready-to-use SnapshotStore backed by MongoDB.
 * Supports both WorkflowSnapshot and ResumeState (serialized via serializeResumeState).
 */

import type { ClientSession, Db, MongoClientOptions } from "mongodb";
import { MongoClient as MongoClientImpl } from "mongodb";
import type { WorkflowSnapshot } from "awaitly/durable";
import type { WorkflowLock } from "awaitly/durable";
import {
  type ResumeState,
  type StoreSaveInput,
  type StoreLoadResult,
  isWorkflowSnapshot,
  isResumeState,
  isSerializedResumeState,
  serializeResumeState,
  deserializeResumeState,
} from "awaitly/durable";
import { createMongoLock, type MongoLockOptions } from "./mongo-lock";

/** Document shape for the snapshots collection (string _id). */
interface SnapshotDoc {
  _id: string;
  snapshot: WorkflowSnapshot | import("awaitly/durable").SerializedResumeState;
  updatedAt: Date;
}

export type { SnapshotStore, WorkflowSnapshot } from "awaitly/durable";
export type { WorkflowLock } from "awaitly/durable";
export type { MongoLockOptions } from "./mongo-lock";
export type { StoreSaveInput, StoreLoadResult } from "awaitly/durable";

// =============================================================================
// MongoOptions
// =============================================================================

/**
 * Options for the mongo() shorthand function.
 */
export interface MongoOptions {
  /**
   * MongoDB connection URL. With one server in it, the store talks to that server alone. For a replica set, add
   * `replicaSet=<name>` so that the driver finds the primary, also after an election.
   */
  url: string;
  /** Database name. Needed for a name that a URL has to escape. @default the one in `url`, as it is written there, or 'awaitly' */
  database?: string;
  /** Collection name for snapshots. @default 'awaitly_snapshots' */
  collection?: string;
  /**
   * Key prefix for IDs. Give each store a prefix that none of the others starts with: `team:` also covers `team:west:`.
   * @default ''
   */
  prefix?: string;
  /** Bring your own client. */
  client?: MongoClientImpl;
  /** MongoDB client options. */
  clientOptions?: MongoClientOptions;
  /** Cross-process lock options. When set, the store implements WorkflowLock. */
  lock?: MongoLockOptions;
}

/** Mongo store with widened save/load for WorkflowSnapshot and ResumeState. Compatible with SnapshotStore for snapshot-only usage. */
export interface MongoStore extends Partial<WorkflowLock> {
  save(id: string, state: StoreSaveInput): Promise<void>;
  load(id: string): Promise<StoreLoadResult>;
  loadResumeState(id: string): Promise<ResumeState | null>;
  delete(id: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<Array<{ id: string; updatedAt: string }>>;
  close(): Promise<void>;
}

/**
 * Whether the driver should talk to the server in `url` and look for no others. A URL with several servers, or
 * that says how to connect, is left to the driver.
 */
const namesOneServer = (url: string): boolean =>
  !/^mongodb\+srv:|^mongodb:\/\/(?:[^/?]*@)?[^@/?]*,[^@/?]*(?:[/?]|$)|[?&](?:directConnection|replicaSet|loadBalanced)=/i.test(url);

// =============================================================================
// mongo() - One-liner Snapshot Store Setup
// =============================================================================

/**
 * Create a snapshot store backed by MongoDB.
 * Save accepts WorkflowSnapshot or ResumeState; load returns whichever was stored.
 * Use loadResumeState(id) for type-safe restore, or toResumeState(await store.load(id)).
 *
 * @example
 * ```typescript
 * import { mongo } from 'awaitly-mongo';
 * import { createWorkflow } from 'awaitly';
 *
 * const store = mongo('mongodb://localhost:27017/mydb');
 * const workflow = createWorkflow(deps);
 *
 * // Run and persist resume state
 * const { result, resumeState } = await workflow.runWithState(fn);
 * await store.save('wf-123', resumeState);
 *
 * // Restore
 * const resumeState = await store.loadResumeState('wf-123');
 * if (resumeState) await workflow.run(fn, { resumeState });
 * ```
 *
 * @example
 * ```typescript
 * // With options including cross-process locking
 * const store = mongo({
 *   url: 'mongodb://localhost:27017',
 *   database: 'myapp',
 *   collection: 'my_workflow_snapshots',
 *   prefix: 'orders:',
 *   lock: { lockCollectionName: 'my_workflow_locks' },
 * });
 * ```
 */
export function mongo(urlOrOptions: string | MongoOptions): MongoStore {
  const opts = typeof urlOrOptions === "string" ? { url: urlOrOptions } : urlOrOptions;
  const prefix = opts.prefix ?? "";

  // Parse database from URL if provided
  let databaseName = opts.database;
  const urlMatch = opts.url.match(/mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/);
  if (!databaseName && urlMatch && urlMatch[1]) {
    databaseName = urlMatch[1];
  }
  databaseName = databaseName ?? "awaitly";

  const collectionName = opts.collection ?? "awaitly_snapshots";

  const ownClient = !opts.client;
  let client: MongoClientImpl | undefined = opts.client;
  /** Shared by the first calls, so that none of them goes on before the lock is there. */
  let connecting: Promise<Db> | undefined;
  let lock: ReturnType<typeof createMongoLock> | null = null;
  let transactions: Promise<boolean> | undefined;

  // A field that is undefined is left out, as in JSON. The driver would save it as null.
  const snapshotsIn = (db: Db) => db.collection<SnapshotDoc>(collectionName, { ignoreUndefined: true });

  const connect = async (): Promise<Db> => {
    if (!client) {
      client = new MongoClientImpl(opts.url, {
        ...(namesOneServer(opts.url) && { directConnection: true }),
        ...opts.clientOptions,
      });
    }

    await client.connect();
    const db = client.db(databaseName);

    // Create index on updatedAt for list queries
    const collection = snapshotsIn(db);
    await collection.createIndex({ updatedAt: -1 }).catch(() => {
      // Index may already exist, ignore error
    });

    lock = opts.lock ? createMongoLock(db, opts.lock) : null;

    return db;
  };

  const ensureConnected = (): Promise<Db> => {
    connecting ??= connect().catch((error: unknown) => {
      connecting = undefined;
      throw error;
    });

    return connecting;
  };

  /** Whether the server has transactions: a replica set or a sharded cluster does, a standalone server does not. */
  const hasTransactions = (db: Db): Promise<boolean> => {
    transactions ??= db.command({ hello: 1 }).then(
      (hello) => hello.setName !== undefined || hello.msg === "isdbgrid",
      (error: unknown) => {
        transactions = undefined;
        throw error;
      }
    );

    return transactions;
  };

  const store: MongoStore = {
    async save(id: string, state: StoreSaveInput): Promise<void> {
      const db = await ensureConnected();
      const collection = snapshotsIn(db);
      const fullId = prefix + id;
      const toStore = isResumeState(state) ? serializeResumeState(state) : state;
      await collection.updateOne(
        { _id: fullId },
        {
          $set: {
            snapshot: toStore,
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      );
    },

    async load(id: string): Promise<StoreLoadResult> {
      const db = await ensureConnected();
      const collection = snapshotsIn(db);
      const fullId = prefix + id;
      const doc = await collection.findOne({ _id: fullId });
      if (!doc) return null;
      const raw = doc.snapshot;
      if (isSerializedResumeState(raw)) return deserializeResumeState(raw);
      if (isWorkflowSnapshot(raw)) return raw;
      return raw as WorkflowSnapshot;
    },

    async loadResumeState(id: string): Promise<ResumeState | null> {
      const loaded = await store.load(id);
      if (loaded === null) return null;
      if (isResumeState(loaded)) return loaded;
      return null;
    },

    async delete(id: string): Promise<void> {
      const db = await ensureConnected();
      const collection = snapshotsIn(db);
      const fullId = prefix + id;
      await collection.deleteOne({ _id: fullId });
    },

    async list(options?: { prefix?: string; limit?: number }): Promise<Array<{ id: string; updatedAt: string }>> {
      const db = await ensureConnected();
      const collection = snapshotsIn(db);
      const filterPrefix = prefix + (options?.prefix ?? "");
      const limit = options?.limit ?? 100;

      // To MongoDB, 0 is no limit.
      if (limit === 0) {
        return [];
      }

      const escaped = filterPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      const cursor = collection
        .find({ _id: { $regex: `^${escaped}` } })
        .sort({ updatedAt: -1 })
        .limit(limit);

      const docs = await cursor.toArray();
      return docs.map(doc => ({
        id: String(doc._id).slice(prefix.length),
        updatedAt: doc.updatedAt.toISOString(),
      }));
    },

    async close(): Promise<void> {
      if (ownClient && client) {
        await client.close();
        connecting = undefined;
      }
    },

    // Lock methods are added dynamically below after first connection
    async tryAcquire(id: string, options?: { ttlMs?: number }): Promise<{ ownerToken: string } | null> {
      await ensureConnected();
      if (!lock) return null;
      return lock.tryAcquire(prefix + id, options);
    },

    async release(id: string, ownerToken: string): Promise<void> {
      await ensureConnected();
      if (!lock) return;
      return lock.release(prefix + id, ownerToken);
    },

    async renew(id: string, ownerToken: string, opts?: { ttlMs?: number }): Promise<boolean> {
      await ensureConnected();
      if (!lock) return false;
      return lock.renew(prefix + id, ownerToken, opts);
    },

    async writeUnderLease(lease, rowId, snapshot): Promise<boolean | undefined> {
      const db = await ensureConnected();
      const held = lock;

      if (!held || !client) {
        return false;
      }

      const collection = snapshotsIn(db);

      const writeIfHeld = async (session: ClientSession): Promise<boolean> => {
        if (!(await held.hold(prefix + lease.id, lease.ownerToken, session))) {
          return false;
        }

        const row = { _id: prefix + rowId };
        await (snapshot
          ? collection.updateOne(row, { $set: { snapshot, updatedAt: new Date() } }, { upsert: true, session })
          : collection.deleteOne(row, { session }));

        return true;
      };

      // Without a transaction, another worker could take the lease between the check and the write.
      if (!(await hasTransactions(db))) {
        return undefined;
      }

      return client.withSession((session) => session.withTransaction(() => writeIfHeld(session)));
    },
  };

  // Only include lock methods if lock is configured
  if (!opts.lock) {
    delete store.tryAcquire;
    delete store.release;
    delete store.renew;
    delete store.writeUnderLease;
  }

  return store;
}
