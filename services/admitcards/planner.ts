import { z } from 'zod';
import { QUEUES } from '@ph/contracts';
import { chunk, emit, enqueue, uuid, withTx } from '@ph/kernel';
import type { Envelope } from '@ph/contracts';
import type { Tx } from '@ph/kernel';
import { objectKeyOf } from './config';
import type { Deps } from './config';
import { guardStatements, hashJoinsOnly } from './guard';
import { lockForDecision } from './locks';
import { STALE_LIVE_CARDS, assertAllInserted, reconcile } from './reissue';
import { settleRun } from './runs';
import { signCardToken } from './token';

/**
 * The planner turns "release" into QUEUED card rows + chunked render jobs. It is IDEMPOTENT and RESUMABLE:
 *  - it only plans candidates who are entitled to a card and have no live card, so re-running it (a second
 *    release, a redelivered message, a crashed worker's retry) plans only what is still missing;
 *  - progress lives in card_runs (cursor = last (roll no, candidate id) scanned, next ordinal), advanced in the
 *    same transaction that inserts the cards, so a crash at any point leaves a consistent prefix;
 *  - the unique index "one live card per candidate" is the final arbiter: a race with an event consumer or
 *    another planner can never produce two live cards (INSERT ... ON CONFLICT DO NOTHING, counted by RETURNING).
 * Ordinals follow the roll number order, which is also the order the chunk jobs are queued, so "where is my
 * card" is simply ordinal - done.
 */

export const PlanJob = z.object({ runId: z.string().min(1) });

const UUID_RE = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;
const FROM = `from candidates c
  join seats s on s.exam_id = c.exam_id and s.candidate_id = c.candidate_id
  left join centres ce on ce.exam_id = s.exam_id and ce.centre_id = s.centre_id`;
// entitled to a card now, and has none. (A candidate id that is not a lower-case UUID cannot be put in a QR token: skipped.)
const WANTS_CARD = `c.status = 'ACTIVE' and c.completed and c.photo_key is not null and not s.released
  and coalesce(ce.status, 'ACTIVE') <> 'CANCELLED' and c.candidate_id ~ ${UUID_RE}
  and not exists (select 1 from cards k where k.exam_id = c.exam_id and k.candidate_id = c.candidate_id and k.status in ('QUEUED','ISSUED'))`;

class PlanRace extends Error {}

const SEP = '|';
const parseCursor = (s: string | null): [string, string] => {
  if (!s) return ['', ''];
  const i = s.indexOf(SEP);
  return [s.slice(0, i), s.slice(i + 1)];
};

export type BatchResult = 'more' | 'drift' | 'finished' | 'gone';

/** One planner transaction: scan a batch, lock it, re-read it, insert its cards, queue its jobs, advance the cursor. */
async function planBatchTx(tx: Tx, deps: Deps, runId: string, allowDrift: boolean): Promise<BatchResult> {
  await guardStatements(tx, deps.tuning.heavyStatementMs);
  const run = (await tx.query(`select exam_id, state, plan_cursor, next_ordinal from card_runs where run_id = $1`, [runId])).rows[0];
  if (!run || run.state !== 'PLANNING') return 'gone';
  const examId = run.exam_id as string;
  const [cursorRoll, cursorId] = parseCursor(run.plan_cursor);

  const scan = await tx.query(
    `select c.candidate_id, c.roll_no ${FROM}
      where c.exam_id = $1 and c.roll_no >= $2 and (c.roll_no, c.candidate_id) > ($2, $3) and ${WANTS_CARD}
      order by c.roll_no, c.candidate_id limit $4`,
    [examId, cursorRoll, cursorId, deps.tuning.planBatch],
  );

  if (scan.rows.length === 0) {
    // Nothing left to create. Before closing the plan, heal any live card that no longer matches its candidate's
    // seat/photo (cannot happen through the event path, but this is the safety net that makes CARD-2 hold after a release).
    if (allowDrift) {
      // hash joins only: see guard.ts (this statement once took minutes on a freshly seeded exam)
      const drift = await hashJoinsOnly(tx, () => tx.query(`select k.candidate_id from cards k where ${STALE_LIVE_CARDS} limit 500`, [examId]));
      if (drift.rows.length) {
        const ids = drift.rows.map((r) => r.candidate_id as string);
        await lockForDecision(tx, examId, ids);
        await reconcile(tx, deps, examId, ids);
        await tx.query(`update card_runs set plan_heartbeat_at = now() where run_id = $1`, [runId]);
        return 'drift';
      }
    }
    await tx.query(`update card_runs set state = 'RUNNING', plan_heartbeat_at = now() where run_id = $1 and state = 'PLANNING'`, [runId]);
    await settleRun(tx, deps, examId, runId);
    return 'finished';
  }

  const scanned = scan.rows.map((r) => r.candidate_id as string);
  const last = scan.rows[scan.rows.length - 1]!;
  const newCursor = `${last.roll_no}${SEP}${last.candidate_id}`;

  // Lock the batch, then read the facts again: nobody can change these candidates until we commit, and anything that
  // changed since the scan (a withdrawal, a seat move, a card created by a concurrent consumer) is seen here.
  await lockForDecision(tx, examId, scanned);
  const fresh = (
    await tx.query(
      `select c.candidate_id, c.roll_no, c.photo_key, c.photo_sha256, c.photo_version,
              s.centre_id, s.shift, s.seat_no, s.ground, s.scribe, s.assignment_version,
              coalesce((select max(h.version) from cards h where h.exam_id = c.exam_id and h.candidate_id = c.candidate_id), 0) as last_version
         ${FROM}
        where c.exam_id = $1 and c.candidate_id = any($2::text[]) and ${WANTS_CARD}
        order by c.roll_no, c.candidate_id`,
      [examId, scanned],
    )
  ).rows;

  const base = run.next_ordinal as number;
  const rows = fresh.map((r, i) => {
    const version = (r.last_version as number) + 1;
    return { ...r, version, ordinal: base + i, token: signCardToken(deps.qrSecret, r.candidate_id, version), key: objectKeyOf(examId, r.candidate_id, version) };
  });

  let inserted: Array<{ candidate_id: string; version: number; roll_no: string; ordinal: number }> = [];
  if (rows.length) {
    inserted = (
      await tx.query(
        `insert into cards (exam_id, candidate_id, version, token, status, object_key, run_id, ordinal, roll_no, centre_id, shift, seat_no,
                            ground, scribe, assignment_version, photo_key, photo_sha256, photo_version, urgent)
         select $1, v.candidate_id, v.version, v.token, 'QUEUED', v.object_key, $2, v.ordinal, v.roll_no, v.centre_id, v.shift, v.seat_no,
                v.ground, v.scribe, v.av, v.photo_key, v.photo_sha, v.photo_version, false
           from unnest($3::text[], $4::int[], $5::text[], $6::text[], $7::int[], $8::text[], $9::text[], $10::int[], $11::int[], $12::bool[], $13::bool[], $14::int[], $15::text[], $16::text[], $17::int[])
                as v(candidate_id, version, token, object_key, ordinal, roll_no, centre_id, shift, seat_no, ground, scribe, av, photo_key, photo_sha, photo_version)
         on conflict do nothing
         returning candidate_id, version, roll_no, ordinal`,
        [
          examId,
          runId,
          rows.map((r) => r.candidate_id),
          rows.map((r) => r.version),
          rows.map((r) => r.token),
          rows.map((r) => r.key),
          rows.map((r) => r.ordinal),
          rows.map((r) => r.roll_no),
          rows.map((r) => r.centre_id),
          rows.map((r) => r.shift),
          rows.map((r) => r.seat_no),
          rows.map((r) => r.ground),
          rows.map((r) => r.scribe),
          rows.map((r) => r.assignment_version),
          rows.map((r) => r.photo_key),
          rows.map((r) => r.photo_sha256),
          rows.map((r) => r.photo_version),
        ],
      )
    ).rows;
    inserted.sort((a, b) => a.ordinal - b.ordinal);
    assertAllInserted('planner', rows.map((r) => ({ candidateId: r.candidate_id as string, version: r.version })), inserted);
  }

  // The cursor moves with the cards. If another planner of this run advanced it meanwhile, this whole batch rolls back and re-reads.
  const adv = await tx.query(
    `update card_runs set plan_cursor = $2, next_ordinal = $3, total = total + $4, plan_heartbeat_at = now()
      where run_id = $1 and state = 'PLANNING' and plan_cursor is not distinct from $5`,
    [runId, newCursor, base + rows.length, inserted.length, run.plan_cursor],
  );
  if (!adv.rowCount) throw new PlanRace();

  for (const part of chunk(inserted, 500)) {
    await emit(tx, { type: 'card.queued', examId, payload: { runId, items: part.map((r) => ({ candidateId: r.candidate_id, rollNo: r.roll_no, ordinal: r.ordinal })) } });
  }
  for (const part of chunk(inserted, deps.tuning.chunkSize)) {
    await enqueue(tx, {
      queue: QUEUES.jobsCardsRender,
      examId,
      payload: { runId, urgent: false, items: part.map((r) => ({ candidateId: r.candidate_id, version: r.version })) },
      priority: 1,
      key: runId,
    });
  }
  await settleRun(tx, deps, examId, runId);
  return 'more';
}

export async function planBatch(deps: Deps, runId: string, allowDrift = true): Promise<BatchResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTx(deps.pool, (tx) => planBatchTx(tx, deps, runId, allowDrift));
    } catch (e) {
      if (e instanceof PlanRace && attempt < 5) continue;
      throw e;
    }
  }
}

/** Plan until the run is fully planned, or the time budget is used up (the caller then queues a continuation). */
export async function planRun(deps: Deps, runId: string, budgetMs = deps.tuning.planBudgetMs): Promise<'finished' | 'gone' | 'budget'> {
  const t0 = Date.now();
  let driftPasses = 0;
  for (;;) {
    const r = await planBatch(deps, runId, driftPasses < 40);
    if (r === 'finished' || r === 'gone') return r;
    if (r === 'drift') driftPasses++;
    if (Date.now() - t0 > budgetMs) return 'budget';
  }
}

export async function handlePlan(deps: Deps, env: Envelope<unknown>): Promise<void> {
  const { runId } = PlanJob.parse(env.payload);
  const r = await planRun(deps, runId);
  if (r === 'budget') await enqueue(deps.pool, { queue: QUEUES.jobsCardsPlan, examId: env.examId, payload: { runId }, key: runId });
}

export const newRunId = (): string => `run-${uuid().slice(0, 8)}`;

/**
 * Open a run (release or heal) and queue its planner. At most one planner may be active per exam (partial unique
 * index): a second release while one is planning simply returns the running run - double-clicks are harmless.
 */
export async function startRun(
  deps: Deps,
  examId: string,
  kind: 'RELEASE' | 'HEAL',
  requestedBy: string | null,
  healedRunId: string | null = null,
): Promise<{ runId: string; created: boolean }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const out = await withTx(deps.pool, async (tx) => {
      const runId = newRunId();
      const ins = await tx.query(
        `insert into card_runs (run_id, exam_id, kind, healed_run_id, requested_by) values ($1, $2, $3, $4, $5) on conflict do nothing returning run_id`,
        [runId, examId, kind, healedRunId, requestedBy],
      );
      if (ins.rowCount) {
        await enqueue(tx, { queue: QUEUES.jobsCardsPlan, examId, payload: { runId }, key: runId });
        return { runId, created: true };
      }
      const cur = await tx.query(`select run_id from card_runs where exam_id = $1 and state = 'PLANNING'`, [examId]);
      return cur.rows[0] ? { runId: cur.rows[0].run_id as string, created: false } : null;
    });
    if (out) return out;
  }
  throw new Error('could not open a card run');
}
