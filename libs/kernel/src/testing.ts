import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { createPool, runMigrations } from './db';
import type { Pool } from './db';

export interface TestDb {
  pool: Pool;
  url: string;
  drop: () => Promise<void>;
}

/**
 * Creates a throw-away database for one test file and applies the service's real migrations to it,
 * so tests exercise the same schema (constraints included) as production.
 */
export async function createTestDb(service: string): Promise<TestDb> {
  const adminUrl = process.env.ADMIN_DATABASE_URL ?? 'postgres://ph:ph@localhost:5432/postgres';
  const name = `t_${service}_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = adminUrl.replace(/\/[^/]*$/, `/${name}`);
  const pool = createPool(url, 8);
  await runMigrations(pool, service);
  return {
    pool,
    url,
    drop: async () => {
      await pool.end();
      const a = new pg.Client({ connectionString: adminUrl });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}
