import pg from 'pg';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { sleep } from './ids';
import type { Logger } from './log';

// bigint (int8) -> number: all our counters/sequences are far below 2^53.
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10));

export type Pool = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

export function createPool(url: string, max = 10): Pool {
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
  pool.on('error', () => undefined); // idle client errors must not crash the process
  return pool;
}

export async function waitForPg(pool: Pool, log?: Logger, maxWaitMs = 90_000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    try {
      await pool.query('select 1');
      return;
    } catch (e) {
      if (Date.now() - t0 > maxWaitMs) throw e;
      log?.warn({ err: (e as Error).message }, 'waiting for postgres');
      await sleep(1_000);
    }
  }
}

const RETRYABLE = new Set(['40001', '40P01']); // serialization failure, deadlock

export interface TxOptions {
  isolation?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
  retries?: number;
}

/** Runs fn in a transaction; retries serialization failures and deadlocks. */
export async function withTx<T>(pool: Pool, fn: (c: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query(`BEGIN${opts.isolation ? ` ISOLATION LEVEL ${opts.isolation}` : ''}`);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      const code = (e as { code?: string }).code;
      if (code && RETRYABLE.has(code) && attempt < retries) {
        await sleep(20 * (attempt + 1) + Math.random() * 30);
        continue;
      }
      throw e;
    } finally {
      c.release();
    }
  }
}

const MIGRATION_LOCK = 727_274;

/** Applies the service's drizzle migrations; the advisory lock lets several replicas start at once. */
export async function runMigrations(pool: Pool, service: string, log?: Logger): Promise<void> {
  const folder = process.env.MIGRATIONS_DIR ?? path.resolve(process.cwd(), 'services', service, 'drizzle');
  const lock = await pool.connect();
  try {
    await lock.query('select pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await migrate(drizzle(pool), { migrationsFolder: folder });
    log?.info({ folder }, 'migrations applied');
  } finally {
    await lock.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => undefined);
    lock.release();
  }
}

/** Multi-row insert helper: INSERT ... SELECT FROM unnest(arrays) keeps 9-lakh row loads to a few round trips. */
export function pgArray<T>(rows: T[], pick: (r: T) => unknown): unknown[] {
  return rows.map(pick);
}
