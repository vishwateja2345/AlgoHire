import { withTx } from '@ph/kernel';
import type { Deps } from './config';
import { guardStatements, hashJoinsOnly } from './guard';
import { STALE_LIVE_CARDS } from './reissue';
import { parseCardToken } from './token';

export interface InvariantCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: Record<string, unknown>;
}

const UUID_RE = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;
const SAMPLE = 200;

/**
 * Invariants computed from this service's own database (ids are asserted by the scenario runner).
 *   CARD-1  at most one live (QUEUED/ISSUED) card per candidate
 *   CARD-2  no live card is stale (seat/photo/centre/withdrawal) and, once a run COMPLETED, every entitled candidate has one
 *   CARD-3  every SUPERSEDED/WITHDRAWN card has invalidated_at and a reason
 *   CARD-4  every ISSUED card's PDF exists in the object store (sample)
 *   CARD-5  no two ISSUED cards share a token
 *   CARD-6  run counters equal what the card rows say (no drift)
 *   CARD-7  every sampled token verifies and names its own candidate and version
 *   CARD-8  no card is parked as permanently failed (needs an operator)
 */
export async function computeInvariants(deps: Deps, examId: string): Promise<{ service: 'admitcards'; checks: InvariantCheck[] }> {
  const q = (sql: string, params: unknown[] = [examId]) => deps.pool.query(sql, params);
  const checks: InvariantCheck[] = [];

  // CARD-1
  const multi = await q(`select candidate_id from cards where exam_id = $1 and status in ('QUEUED','ISSUED') group by candidate_id having count(*) > 1 limit 10`);
  checks.push({ id: 'CARD-1', name: 'at most one live (QUEUED/ISSUED) card per candidate', ok: multi.rowCount === 0, detail: { violations: multi.rows.map((r) => r.candidate_id) } });

  // CARD-2: the whole-exam statements (guarded: see guard.ts)
  const { staleN, lastRun, cover } = await withTx(deps.pool, async (tx) => {
    await guardStatements(tx, deps.tuning.heavyStatementMs);
    return hashJoinsOnly(tx, async () => {
      const stale = await tx.query(`select count(*)::int as n from cards k where ${STALE_LIVE_CARDS}`, [examId]);
      const lastRun = (await tx.query(`select max(created_at) as at from card_runs where exam_id = $1 and state = 'COMPLETED'`, [examId])).rows[0]?.at as Date | null;
      const cover = (
        await tx.query(
          `select count(*)::int as entitled, count(k.version)::int as with_live,
                  count(*) filter (where k.version is null and ($2::timestamptz is not null and greatest(s.updated_at, c.updated_at) < $2::timestamptz))::int as missing,
                  count(*) filter (where k.version is null and ($2::timestamptz is null or greatest(s.updated_at, c.updated_at) >= $2::timestamptz))::int as not_yet_covered
             from candidates c
             join seats s on s.exam_id = c.exam_id and s.candidate_id = c.candidate_id
             left join centres ce on ce.exam_id = s.exam_id and ce.centre_id = s.centre_id
             left join cards k on k.exam_id = c.exam_id and k.candidate_id = c.candidate_id and k.status in ('QUEUED','ISSUED')
            where c.exam_id = $1 and c.status = 'ACTIVE' and c.completed and c.photo_key is not null and not s.released
              and coalesce(ce.status, 'ACTIVE') <> 'CANCELLED' and c.candidate_id ~ ${UUID_RE}`,
          [examId, lastRun],
        )
      ).rows[0]!;
      return { staleN: stale.rows[0]!.n as number, lastRun, cover };
    });
  });
  checks.push({
    id: 'CARD-2',
    name: 'no live card is stale; after a completed run every candidate with a seat has a live card matching seat and photo',
    ok: staleN === 0 && (lastRun === null || cover.missing === 0),
    detail: {
      staleLiveCards: staleN,
      candidatesWithSeat: cover.entitled,
      withLiveCard: cover.with_live,
      completedRun: lastRun !== null,
      // only meaningful once a run completed: seated before that run started, still without a card
      missingAfterCompletedRun: lastRun === null ? null : cover.missing,
      // seated/changed after the latest run began: the next release (or heal) covers them
      awaitingNextRelease: cover.not_yet_covered,
    },
  });

  // CARD-3
  const noTime = await q(`select count(*)::int as n from cards where exam_id = $1 and status in ('SUPERSEDED','WITHDRAWN') and (invalidated_at is null or reason is null)`);
  checks.push({ id: 'CARD-3', name: 'every SUPERSEDED/WITHDRAWN card has invalidated_at and a reason', ok: noTime.rows[0]!.n === 0, detail: { violations: noTime.rows[0]!.n } });

  // sample of ISSUED cards for CARD-4 / CARD-7
  const issuedN = (await q(`select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED'`)).rows[0]!.n as number;
  const pct = Math.min(100, (SAMPLE * 2 * 100) / Math.max(issuedN, 1));
  const sample = (
    await q(
      `select candidate_id, version, token, object_key from cards tablesample bernoulli ($2) where exam_id = $1 and status = 'ISSUED' limit ${SAMPLE}`,
      [examId, pct],
    )
  ).rows as Array<{ candidate_id: string; version: number; token: string; object_key: string }>;

  // CARD-4
  const missing: string[] = [];
  for (let i = 0; i < sample.length; i += 10) {
    const part = sample.slice(i, i + 10);
    const found = await Promise.all(part.map((s) => deps.store.exists(deps.buckets.cards, s.object_key).catch(() => false)));
    part.forEach((s, j) => {
      if (!found[j]) missing.push(s.object_key);
    });
  }
  checks.push({ id: 'CARD-4', name: 'every ISSUED card has its PDF in object storage (sampled)', ok: missing.length === 0, detail: { issued: issuedN, sampled: sample.length, missing: missing.slice(0, 10) } });

  // CARD-5
  const dupTok = await q(`select token from cards where exam_id = $1 and status = 'ISSUED' group by token having count(*) > 1 limit 10`);
  checks.push({ id: 'CARD-5', name: 'no two ISSUED cards share a token', ok: dupTok.rowCount === 0, detail: { violations: dupTok.rows.map((r) => r.token) } });

  // CARD-6
  const runs = await q(
    `select r.run_id, r.state, r.total, r.done, r.failed, r.cancelled,
            count(k.version)::int as c_total,
            count(k.version) filter (where k.issued_at is not null)::int as c_done,
            count(k.version) filter (where k.status = 'QUEUED' and k.failed_at is not null)::int as c_failed,
            count(k.version) filter (where k.issued_at is null and k.status in ('SUPERSEDED','WITHDRAWN'))::int as c_cancelled
       from card_runs r left join cards k on k.run_id = r.run_id
      where r.exam_id = $1 group by r.run_id`,
  );
  const drifted = runs.rows.filter((r) => r.total !== r.c_total || r.done !== r.c_done || r.failed !== r.c_failed || r.cancelled !== r.c_cancelled);
  checks.push({
    id: 'CARD-6',
    name: 'run counters equal the card rows they count',
    ok: drifted.length === 0,
    detail: { runs: runs.rowCount, drifted: drifted.map((r) => ({ runId: r.run_id, counters: { total: r.total, done: r.done, failed: r.failed, cancelled: r.cancelled }, rows: { total: r.c_total, done: r.c_done, failed: r.c_failed, cancelled: r.c_cancelled } })) },
  });

  // CARD-7
  const badTokens = sample.filter((s) => {
    const p = parseCardToken(deps.qrSecret, s.token);
    return !p || p.candidateId !== s.candidate_id || p.version !== s.version;
  });
  checks.push({ id: 'CARD-7', name: 'every sampled token verifies and names its own candidate and version', ok: badTokens.length === 0, detail: { sampled: sample.length, bad: badTokens.slice(0, 10).map((s) => s.token) } });

  // CARD-8
  const failed = await q(`select roll_no, last_error from cards where exam_id = $1 and status = 'QUEUED' and failed_at is not null order by roll_no limit 20`);
  const failedN = (await q(`select count(*)::int as n from cards where exam_id = $1 and status = 'QUEUED' and failed_at is not null`)).rows[0]!.n as number;
  checks.push({ id: 'CARD-8', name: 'no admit card is parked as permanently failed', ok: failedN === 0, detail: { failed: failedN, examples: failed.rows } });

  return { service: 'admitcards', checks };
}
