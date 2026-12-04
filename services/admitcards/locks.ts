import type { Queryable } from '@ph/kernel';

/**
 * Per-candidate critical section. Every transaction that changes a candidate's seat, photo or cards takes the
 * transaction-scoped advisory lock of each candidate it touches, in sorted key order, BEFORE it modifies any row.
 * That makes "read the candidate's state, decide, write the cards" atomic against the planner, the render
 * workers and the event consumers, and (because all take them sorted and first) deadlock-free among themselves.
 *
 * Lock order across the whole service:
 *   centre facts (shared | exclusive)  ->  candidate advisory locks (sorted)  ->  card rows  ->  card_runs row.
 */
export async function lockCandidates(db: Queryable, examId: string, candidateIds: readonly string[]): Promise<void> {
  if (candidateIds.length === 0) return;
  await db.query(
    `select pg_advisory_xact_lock(k) from (select distinct hashtextextended($1 || ':' || id, 7) as k from unnest($2::text[]) as id order by 1) s`,
    [examId, candidateIds as string[]],
  );
}

/**
 * What is true of a CENTRE (cancelled? which address is printed?) decides the cards of every candidate seated there, yet the
 * candidate locks above cannot order a centre change against a card being created for a candidate at that centre: the two
 * transactions lock different things, each reads only what the other has not committed yet, and both commit - write skew, a live
 * card for a cancelled centre that nobody ever looks at again (found by the property tests: seat.assigned racing centre.upserted).
 *
 * So the transactions that DECIDE cards hold this lock SHARED (they never wait for each other) and a centre.upserted holds it
 * EXCLUSIVE for its whole transaction: either the card decision commits first (the centre handler then finds its cards) or the
 * centre change does (the decision then reads the new facts). Taken first, before any candidate lock, so it cannot deadlock.
 * Render workers do not decide cards (they only move a still-QUEUED card to ISSUED under the candidate lock) and do not take it.
 */
export async function lockCentreFacts(db: Queryable, examId: string, mode: 'shared' | 'exclusive'): Promise<void> {
  await db.query(`select ${mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock'}(hashtextextended('centre-facts|' || $1, 7))`, [examId]);
}

/** lock for a transaction that reads candidates' facts, decides their cards and writes them (every reconcile / planner batch). */
export async function lockForDecision(db: Queryable, examId: string, candidateIds: readonly string[]): Promise<void> {
  if (candidateIds.length === 0) return;
  await lockCentreFacts(db, examId, 'shared');
  await lockCandidates(db, examId, candidateIds);
}
