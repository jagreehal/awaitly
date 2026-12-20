/**
 * PostgreSQL workflow lock (lease) for cross-process concurrency control.
 * Uses a lease (TTL) + owner token; release verifies the token.
 */

import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { createSchemaInitializer } from "./postgres-schema";

export interface PostgresLockOptions {
  /**
   * Table name for workflow locks.
   * @default 'awaitly_workflow_lock'
   */
  lockTableName?: string;
}

/** When a lease of so many milliseconds ends */
const endsAfter = (ttlMs: string): string => `NOW() + ${ttlMs}::double precision * INTERVAL '1 millisecond'`;

/** A row to save, or to delete when `json` is null. */
export interface LeasedRow {
  table: string;
  id: string;
  json: string | null;
}

/**
 * Create tryAcquire and release functions that use a PostgreSQL lock table.
 * Caller must pass the same pool used for state (so one connection pool).
 */
export function createPostgresLock(
  pool: Pool,
  options: PostgresLockOptions = {}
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

  const safeIndexName = `idx_${lockTableName.replace(/[^a-zA-Z0-9_]/g, "_")}_expires_at`;

  const ensureLockTable = createSchemaInitializer(pool, lockTableName, `
      CREATE TABLE IF NOT EXISTS ${lockTableName} (
        workflow_id TEXT PRIMARY KEY,
        owner_token TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${safeIndexName} ON ${lockTableName}(expires_at);
  `);

  async function tryAcquire(
    id: string,
    opts?: { ttlMs?: number }
  ): Promise<{ ownerToken: string } | null> {
    const ttlMs = opts?.ttlMs ?? 60_000;
    const ownerToken = randomUUID();

    await ensureLockTable();

    // Insert new row or update only if current row is expired (or missing).
    // Times are the server's own, as the clocks of workers differ.
    const result = await pool.query(
      `
      INSERT INTO ${lockTableName} (workflow_id, owner_token, expires_at)
      VALUES ($1, $2, ${endsAfter("$3")})
      ON CONFLICT (workflow_id) DO UPDATE SET
        owner_token = EXCLUDED.owner_token,
        expires_at = EXCLUDED.expires_at
      WHERE ${lockTableName}.expires_at < NOW()
      RETURNING owner_token
    `,
      [id, ownerToken, ttlMs]
    );

    if (result.rowCount === 1 && result.rows[0].owner_token === ownerToken) {
      return { ownerToken };
    }
    return null;
  }

  async function release(id: string, ownerToken: string): Promise<void> {
    await ensureLockTable();
    await pool.query(
      `DELETE FROM ${lockTableName} WHERE workflow_id = $1 AND owner_token = $2`,
      [id, ownerToken]
    );
  }

  async function renew(
    id: string,
    ownerToken: string,
    opts?: { ttlMs?: number }
  ): Promise<boolean> {
    const ttlMs = opts?.ttlMs ?? 60_000;

    await ensureLockTable();

    const result = await pool.query(
      `UPDATE ${lockTableName} SET expires_at = ${endsAfter("$1")} WHERE workflow_id = $2 AND owner_token = $3`,
      [ttlMs, id, ownerToken]
    );

    return (result.rowCount ?? 0) > 0;
  }

  async function writeRow(lease: { id: string; ownerToken: string }, { table, id, json }: LeasedRow): Promise<boolean> {
    // FOR UPDATE holds the lease row until the statement commits, so no other worker can take it in between.
    const held = `WITH held AS (SELECT 1 FROM ${lockTableName} WHERE workflow_id = $1 AND owner_token = $2 FOR UPDATE)`;

    await ensureLockTable();

    const result = json === null
      ? await pool.query(
          `${held}, gone AS (DELETE FROM ${table} WHERE id = $3 AND EXISTS (SELECT 1 FROM held))
           SELECT 1 FROM held`,
          [lease.id, lease.ownerToken, id]
        )
      : await pool.query(
          `${held}
           INSERT INTO ${table} (id, snapshot, updated_at)
           SELECT $3, $4::jsonb, NOW() FROM held
           ON CONFLICT (id) DO UPDATE SET snapshot = EXCLUDED.snapshot, updated_at = NOW()`,
          [lease.id, lease.ownerToken, id, json]
        );

    return result.rowCount === 1;
  }

  return { tryAcquire, release, renew, writeRow, ensureLockTable };
}
