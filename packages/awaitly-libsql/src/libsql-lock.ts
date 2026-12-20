/**
 * libSQL workflow lock (lease) for cross-process concurrency control.
 * Uses a lease (TTL) + owner token; release verifies the token.
 */

import { randomUUID } from "node:crypto";

/**
 * The part of `@libsql/client`'s `Client` used here; any `Client` fits.
 * Declared here so CommonJS projects on `module: node16` can compile it.
 */
export interface LibSqlClient {
  execute(
    statement: string | { sql: string; args: Array<string | number> }
  ): Promise<{ rows: Array<Record<string, unknown>>; rowsAffected: number }>;
  /** Only called on a client awaitly created, never on one you pass in. */
  close(): void;
}

export interface LibSqlLockOptions {
  /**
   * Table name for workflow locks.
   * @default 'awaitly_workflow_lock'
   */
  lockTableName?: string;
}

/** As toISOString() writes it, which sorts as text. Earlier versions saved that, and `datetime` has another format. */
const ISO_TIME = "'%Y-%m-%dT%H:%M:%fZ'";

/** When a lease ends, by the database's clock, as the clocks of workers differ. Takes `secondsIn` the lease. */
const ENDS_AFTER = `strftime(${ISO_TIME}, 'now', ?)`;

const secondsIn = (ms: number): string => `${(ms / 1000).toFixed(3)} seconds`;

/** For each save, so that `list` can tell rows saved in the same second apart. */
export const nextRowId = (table: string): string => `(SELECT MAX(rowid) + 1 FROM ${table})`;

/** A row to save, or to delete when `json` is null. */
export interface LeasedRow {
  table: string;
  id: string;
  json: string | null;
}

/**
 * Create tryAcquire and release functions that use a libSQL lock table.
 * Caller must pass the same client used for state (so one connection).
 */
export function createLibSqlLock(
  client: LibSqlClient,
  options: LibSqlLockOptions = {}
): {
  tryAcquire(
    id: string,
    opts?: { ttlMs?: number }
  ): Promise<{ ownerToken: string } | null>;
  release(id: string, ownerToken: string): Promise<void>;
  renew(id: string, ownerToken: string, opts?: { ttlMs?: number }): Promise<boolean>;
  /** Write a row only while the owner still has the lease. False when it does not. */
  writeRow(lease: { id: string; ownerToken: string }, row: LeasedRow): Promise<boolean>;
  ensureLockTable(): Promise<void>;
} {
  const lockTableName = options.lockTableName ?? "awaitly_workflow_lock";

  const safeTableName = lockTableName.replace(/[^a-zA-Z0-9_]/g, "_");

  let tableReady: Promise<void> | undefined;

  /** Create the table once. A failure is not kept, so the next call tries again. */
  function ensureLockTable(): Promise<void> {
    tableReady ??= createLockTable().catch((error: unknown) => {
      tableReady = undefined;
      throw error;
    });

    return tableReady;
  }

  async function createLockTable(): Promise<void> {
    await client.execute({
      sql: `
        CREATE TABLE IF NOT EXISTS ${lockTableName} (
          workflow_id TEXT PRIMARY KEY,
          owner_token TEXT NOT NULL,
          expires_at TEXT NOT NULL
        )
      `,
      args: [],
    });
    await client.execute({
      sql: `
        CREATE INDEX IF NOT EXISTS idx_${safeTableName}_expires_at
        ON ${lockTableName}(expires_at)
      `,
      args: [],
    });
  }

  async function tryAcquire(
    id: string,
    opts?: { ttlMs?: number }
  ): Promise<{ ownerToken: string } | null> {
    const ttlMs = opts?.ttlMs ?? 60_000;
    const ownerToken = randomUUID();

    await ensureLockTable();

    // Insert new row or update only if current row is expired (or missing).
    // SQLite 3.35+ / libSQL support RETURNING.
    const result = await client.execute({
      sql: `
        INSERT INTO ${lockTableName} (workflow_id, owner_token, expires_at)
        VALUES (?, ?, ${ENDS_AFTER})
        ON CONFLICT(workflow_id) DO UPDATE SET
          owner_token = excluded.owner_token,
          expires_at = excluded.expires_at
        WHERE ${lockTableName}.expires_at < strftime(${ISO_TIME}, 'now')
        RETURNING owner_token
      `,
      args: [id, ownerToken, secondsIn(ttlMs)],
    });

    if (result.rows.length === 1 && result.rows[0].owner_token === ownerToken) {
      return { ownerToken };
    }
    return null;
  }

  async function release(id: string, ownerToken: string): Promise<void> {
    await ensureLockTable();
    await client.execute({
      sql: `DELETE FROM ${lockTableName} WHERE workflow_id = ? AND owner_token = ?`,
      args: [id, ownerToken],
    });
  }

  async function renew(
    id: string,
    ownerToken: string,
    opts?: { ttlMs?: number }
  ): Promise<boolean> {
    const ttlMs = opts?.ttlMs ?? 60_000;

    await ensureLockTable();

    const result = await client.execute({
      sql: `
        UPDATE ${lockTableName}
        SET expires_at = ${ENDS_AFTER}
        WHERE workflow_id = ? AND owner_token = ?
      `,
      args: [secondsIn(ttlMs), id, ownerToken],
    });

    return (result.rowsAffected ?? 0) > 0;
  }

  async function writeRow(lease: { id: string; ownerToken: string }, { table, id, json }: LeasedRow): Promise<boolean> {
    const held = `SELECT 1 FROM ${lockTableName} WHERE workflow_id = ? AND owner_token = ?`;
    const leaseArgs = [lease.id, lease.ownerToken];

    await ensureLockTable();

    // Each is one statement, so no other worker can take the lease between the check and the write.
    if (json !== null) {
      const saved = await client.execute({
        sql: `INSERT INTO ${table} (id, snapshot, updated_at)
              SELECT ?, ?, datetime('now') WHERE EXISTS (${held})
              ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot, updated_at = excluded.updated_at, rowid = ${nextRowId(table)}`,
        args: [id, json, ...leaseArgs],
      });

      return saved.rowsAffected > 0;
    }

    const deleted = await client.execute({
      sql: `DELETE FROM ${table} WHERE id = ? AND EXISTS (${held})`,
      args: [id, ...leaseArgs],
    });

    // Nothing to delete looks the same as a lost lease. A token is never reused, so one still held was held then.
    return deleted.rowsAffected > 0 || (await client.execute({ sql: held, args: leaseArgs })).rows.length > 0;
  }

  return { tryAcquire, release, renew, writeRow, ensureLockTable };
}
