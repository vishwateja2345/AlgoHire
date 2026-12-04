import type { Queryable } from '@ph/kernel';

/*
 * Guards for statements that read a WHOLE exam (the planner's stale-card safety net, the invariants).
 *
 * Postgres plans from table statistics, and right after a bulk seed those do not know the new exam yet (autovacuum's ANALYZE only
 * comes a minute or more later): the exam is estimated at ONE row, and a correlated anti-join whose inner side is itself a join
 * becomes a nested loop that re-scans that inner join for every card - cubic in the size of the exam. 1,200 cards did not finish
 * in 25 s, and a single such statement stopped card planning for every exam (the plan queue is consumed one message at a time).
 * Two defences, neither of which depends on the statistics:
 *   - hashJoinsOnly: such a statement may only use hash / merge joins, whose cost is linear in the data whatever the estimates say;
 *   - guardStatements: a statement that still misbehaves is CANCELLED after a bound, so the message fails (and is retried, the
 *     sweeper resumes a silent planner) instead of wedging the consumer.
 * Both are transaction-local (set_config(..., true) / SET LOCAL): they cannot leak into the pooled connection.
 */

/** cancel any statement of the current transaction that runs longer than `ms` */
export async function guardStatements(db: Queryable, ms: number): Promise<void> {
  await db.query(`select set_config('statement_timeout', $1, true)`, [String(Math.max(1, Math.floor(ms)))]);
}

/** run `fn` with nested loops disabled (the planner keeps hash and merge joins), then restore the setting for the rest of the transaction */
export async function hashJoinsOnly<T>(db: Queryable, fn: () => Promise<T>): Promise<T> {
  await db.query(`set local enable_nestloop = off`);
  const out = await fn();
  await db.query(`set local enable_nestloop = default`);
  return out;
}
