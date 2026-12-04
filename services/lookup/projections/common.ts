import type { Envelope } from '@ph/contracts';
import { PermanentError } from '@ph/kernel';
import type { Logger, Redis, Tx } from '@ph/kernel';

export interface ProjectionDeps {
  /** HMAC key for dob_hash (and QR tokens) */
  qrSecret: string;
  /** only used to refresh the verify cache after an invalidation; null in tests and during rebuilds */
  redis: Redis | null;
  log: Logger | null;
}

export interface ApplyOpts {
  /**
   * true for events arriving from the broker, false while replaying history from the ledger: a replay re-creates state
   * but must not announce anything again (lookup.revision_ready) nor touch caches.
   */
  live: boolean;
}

export type Apply = (db: Tx, deps: ProjectionDeps, env: Envelope, opts: ApplyOpts) => Promise<void>;

/** Epoch ms of an ISO timestamp in a payload; a value that cannot be parsed can never succeed, so it is not retried. */
export function ms(value: string, what: string): number {
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new PermanentError(`${what}: "${value}" is not a timestamp`);
  return t;
}
export const iso = (epochMs: number | null): string | null => (epochMs === null ? null : new Date(epochMs).toISOString());

const lock = (db: Tx, key: string, exclusive: boolean): Promise<unknown> =>
  db.query(`select ${exclusive ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(hashtextextended($1, 0))`, [key]);

/**
 * Every live projection handler takes this SHARED lock first; a rebuild takes it EXCLUSIVE. So a rebuild (delete + replay in
 * one transaction) never interleaves with live updates of the same exam, while live handlers do not block each other.
 * During a replay (`live: false`) the rebuild already holds both locks, so the helpers do nothing.
 */
export async function lockRebuildShared(db: Tx, examId: string, opts: ApplyOpts): Promise<void> {
  if (opts.live) await lock(db, `lookup:rebuild:${examId}`, false);
}
export const lockRebuildExclusive = (db: Tx, examId: string): Promise<unknown> => lock(db, `lookup:rebuild:${examId}`, true);

/** The card projection is a read-modify-write per candidate, so its live handlers run one at a time per exam. */
export const lockCards = async (db: Tx, examId: string, opts: ApplyOpts): Promise<void> => {
  if (opts.live) await lock(db, `lookup:cards:${examId}`, true);
};

export const chunked = <T>(xs: readonly T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};
