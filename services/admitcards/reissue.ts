import { QUEUES } from '@ph/contracts';
import { chunk, emit, enqueue } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { objectKeyOf } from './config';
import type { Deps } from './config';
import { decide } from './domain';
import type { CandidateState, DecideOptions, Decision, InvalidReason, LiveCard, SeatState } from './domain';
import { addDelta, settleRuns } from './runs';
import type { RunDelta } from './runs';
import { signCardToken } from './token';

/**
 * Applies the card state machine to candidates, set-based, inside the caller's transaction.
 *
 * PRECONDITION: the caller already holds lockForDecision() for every id it passes in (that is what makes the
 * read-decide-write below atomic against the planner, render workers and other consumers).
 *
 * What an invalidation does, all in one transaction with the state change that caused it:
 *   - the live card becomes SUPERSEDED/WITHDRAWN with invalidated_at + reason           (CHECK-enforced)
 *   - card.invalidated (with the OLD token) goes to the outbox -> the old QR is invalid everywhere at once,
 *     even before the replacement exists
 *   - a replacement QUEUED card (version = last + 1, urgent) is created and ONE render job with priority 9
 *     (single candidate) is enqueued, so it overtakes the bulk backlog
 *   - the run the old card belonged to (if it was never issued) counts it as cancelled
 */

export interface Loaded {
  candidateId: string;
  rollNo: string;
  cand: CandidateState & { photoSha256: string | null };
  seat: (SeatState & { assignmentVersion: number }) | null;
  live: (LiveCard & { token: string; runId: string | null; ordinal: number | null; issued: boolean; failed: boolean }) | null;
  lastVersion: number;
}

export async function loadStates(db: Pick<Tx, 'query'>, examId: string, ids: string[]): Promise<Loaded[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.query(
    `select c.candidate_id, c.roll_no, c.status, c.completed, c.photo_key, c.photo_sha256, c.photo_version,
            s.centre_id as s_centre, s.shift as s_shift, s.seat_no as s_seat_no, s.ground as s_ground, s.scribe as s_scribe,
            s.assignment_version as s_version, s.released as s_released, (ce.status = 'CANCELLED') as centre_cancelled,
            k.version as k_version, k.status as k_status, k.token as k_token, k.run_id as k_run, k.ordinal as k_ordinal,
            (k.issued_at is not null) as k_issued, (k.failed_at is not null) as k_failed,
            k.centre_id as k_centre, k.shift as k_shift, k.seat_no as k_seat_no, k.ground as k_ground, k.scribe as k_scribe,
            k.photo_version as k_photo_version,
            coalesce((select max(h.version) from cards h where h.exam_id = c.exam_id and h.candidate_id = c.candidate_id), 0) as last_version
       from candidates c
       left join seats s on s.exam_id = c.exam_id and s.candidate_id = c.candidate_id
       left join centres ce on ce.exam_id = s.exam_id and ce.centre_id = s.centre_id
       left join cards k on k.exam_id = c.exam_id and k.candidate_id = c.candidate_id and k.status in ('QUEUED','ISSUED')
      where c.exam_id = $1 and c.candidate_id = any($2::text[])
      order by c.candidate_id`,
    [examId, ids],
  );
  return rows.map((r) => ({
    candidateId: r.candidate_id as string,
    rollNo: r.roll_no as string,
    cand: { status: r.status, completed: r.completed, photoKey: r.photo_key, photoSha256: r.photo_sha256, photoVersion: r.photo_version },
    seat:
      r.s_centre === null
        ? null
        : {
            centreId: r.s_centre,
            shift: r.s_shift,
            seatNo: r.s_seat_no,
            ground: r.s_ground,
            scribe: r.s_scribe,
            assignmentVersion: r.s_version,
            released: r.s_released,
            centreCancelled: r.centre_cancelled === true,
          },
    live:
      r.k_version === null
        ? null
        : {
            version: r.k_version,
            status: r.k_status,
            seat: { centreId: r.k_centre, shift: r.k_shift, seatNo: r.k_seat_no, ground: r.k_ground, scribe: r.k_scribe },
            photoVersion: r.k_photo_version,
            token: r.k_token,
            runId: r.k_run,
            ordinal: r.k_ordinal,
            issued: r.k_issued,
            failed: r.k_failed,
          },
    lastVersion: r.last_version as number,
  }));
}

export interface ReconcileOptions {
  /** per-candidate decision options (force, how a lost seat is recorded...) */
  optsFor?: (l: Loaded) => Partial<DecideOptions>;
}

export interface ApplyResult {
  invalidated: number;
  created: number;
  kept: number;
  /** candidate id -> what happened (for tests and logs) */
  decisions: Map<string, Decision['kind']>;
}

const empty = (): ApplyResult => ({ invalidated: 0, created: 0, kept: 0, decisions: new Map() });

/**
 * Every writer of cards holds the candidate's advisory lock, so nothing can legitimately conflict with an INSERT of a new
 * card version. A shortfall therefore means a constraint REFUSED a card - that must be loud (the transaction rolls back
 * and the message is retried / dead-lettered), never a silent skip that leaves a candidate without a card.
 */
export function assertAllInserted(what: string, wanted: Array<{ candidateId: string; version: number }>, got: Array<{ candidate_id: string; version: number }>): void {
  if (got.length === wanted.length) return;
  const have = new Set(got.map((g) => `${g.candidate_id}:${g.version}`));
  const missing = wanted.filter((w) => !have.has(`${w.candidateId}:${w.version}`));
  throw new Error(`${what}: ${missing.length} card insert(s) were refused by a database constraint although the candidate was locked (e.g. ${missing[0]!.candidateId} v${missing[0]!.version}); refusing to skip them silently`);
}

/**
 * SQL tail (alias k = cards, bind $1 = exam id) selecting LIVE cards that no longer match their candidate's facts: the
 * candidate is not active, has no (or a released) seat, the centre is cancelled, or the card's seat/photo snapshot differs.
 * It is the SQL twin of decide(): the planner heals with it and CARD-2 asserts its absence. Written as an anti-join (a live
 * card with NO matching current-facts row) because Postgres runs that as a parallel hash anti join (9 lakh cards in a few
 * seconds) where the equivalent OR-of-differences predicate degenerates into per-row index lookups (40 s).
 */
export const STALE_LIVE_CARDS = `k.exam_id = $1 and k.status in ('QUEUED','ISSUED') and not exists (
    select 1 from candidates c
      join seats s on s.exam_id = c.exam_id and s.candidate_id = c.candidate_id
      left join centres ce on ce.exam_id = s.exam_id and ce.centre_id = s.centre_id
     where c.exam_id = k.exam_id and c.candidate_id = k.candidate_id
       and c.status = 'ACTIVE' and not s.released and coalesce(ce.status, 'ACTIVE') <> 'CANCELLED'
       and k.photo_version = c.photo_version and k.centre_id = s.centre_id and k.shift = s.shift
       and k.seat_no = s.seat_no and k.ground = s.ground and k.scribe = s.scribe)`;

/** load -> decide -> apply for a set of candidates (locks must be held). */
export async function reconcile(tx: Tx, deps: Deps, examId: string, candidateIds: string[], ro: ReconcileOptions = {}): Promise<ApplyResult> {
  const out = empty();
  for (const ids of chunk([...new Set(candidateIds)], 500)) {
    const loaded = await loadStates(tx, examId, ids);
    const items = loaded.map((l) => ({
      l,
      // (first cards are created by the planner's own set-based insert; events only re-create for candidates who had a card)
      d: decide(l.cand, l.seat, l.live, { hasHistory: l.lastVersion > 0, planning: false, ...(ro.optsFor?.(l) ?? {}) }),
    }));
    const r = await applyDecisions(tx, deps, examId, items);
    out.invalidated += r.invalidated;
    out.created += r.created;
    out.kept += r.kept;
    for (const [k, v] of r.decisions) out.decisions.set(k, v);
  }
  return out;
}

export async function applyDecisions(tx: Tx, deps: Deps, examId: string, items: Array<{ l: Loaded; d: Decision }>): Promise<ApplyResult> {
  const out = empty();
  for (const { l, d } of items) out.decisions.set(l.candidateId, d.kind);
  out.kept = items.filter((i) => i.d.kind === 'KEEP').length;

  const invalidations = items.filter((i) => (i.d.kind === 'INVALIDATE' || i.d.kind === 'REPLACE') && i.l.live);
  const creations = items.filter((i) => i.d.kind === 'CREATE' || i.d.kind === 'REPLACE');
  const deltas = new Map<string, RunDelta>();

  if (invalidations.length) {
    const now = deps.clock.iso(examId);
    const status = (d: Decision): string => (d.kind === 'INVALIDATE' ? d.status : 'SUPERSEDED');
    const reason = (d: Decision): InvalidReason => (d.kind === 'INVALIDATE' || d.kind === 'REPLACE' ? d.reason : 'REISSUED');
    const res = await tx.query(
      `update cards k set status = v.status, invalidated_at = $2::timestamptz, reason = v.reason
         from unnest($3::text[], $4::int[], $5::text[], $6::text[]) as v(candidate_id, version, status, reason)
        where k.exam_id = $1 and k.candidate_id = v.candidate_id and k.version = v.version and k.status in ('QUEUED','ISSUED')
        returning k.candidate_id, k.version, k.token, k.run_id, k.roll_no, k.reason, (k.issued_at is not null) as was_issued, (k.failed_at is not null) as was_failed`,
      [
        examId,
        now,
        invalidations.map((i) => i.l.candidateId),
        invalidations.map((i) => i.l.live!.version),
        invalidations.map((i) => status(i.d)),
        invalidations.map((i) => reason(i.d)),
      ],
    );
    out.invalidated = res.rowCount ?? 0;
    for (const r of res.rows) {
      // a run card that never got issued leaves the run's plan; a parked (failed) one stops counting as failed
      if (r.run_id && !r.was_issued) addDelta(deltas, r.run_id, { cancelled: 1, failed: r.was_failed ? -1 : 0 });
    }
    for (const part of chunk(res.rows, 500)) {
      await emit(tx, {
        type: 'card.invalidated',
        examId,
        payload: {
          items: part.map((r) => ({ candidateId: r.candidate_id, rollNo: r.roll_no, version: r.version, token: r.token, reason: r.reason, invalidatedAt: now })),
        },
      });
    }
  }

  if (creations.length) {
    const rows = creations.map(({ l }) => {
      const version = l.lastVersion + 1;
      const s = l.seat!;
      return {
        candidateId: l.candidateId,
        version,
        token: signCardToken(deps.qrSecret, l.candidateId, version),
        key: objectKeyOf(examId, l.candidateId, version),
        rollNo: l.rollNo,
        centreId: s.centreId,
        shift: s.shift,
        seatNo: s.seatNo,
        ground: s.ground,
        scribe: s.scribe,
        av: s.assignmentVersion,
        photoKey: l.cand.photoKey!,
        photoSha: l.cand.photoSha256,
        photoVersion: l.cand.photoVersion,
      };
    });
    const ins = await tx.query(
      `insert into cards (exam_id, candidate_id, version, token, status, object_key, run_id, ordinal, roll_no, centre_id, shift, seat_no,
                          ground, scribe, assignment_version, photo_key, photo_sha256, photo_version, urgent)
       select $1, v.candidate_id, v.version, v.token, 'QUEUED', v.object_key, null, null, v.roll_no, v.centre_id, v.shift, v.seat_no,
              v.ground, v.scribe, v.av, v.photo_key, v.photo_sha, v.photo_version, true
         from unnest($2::text[], $3::int[], $4::text[], $5::text[], $6::text[], $7::text[], $8::int[], $9::int[], $10::bool[], $11::bool[], $12::int[], $13::text[], $14::text[], $15::int[])
              as v(candidate_id, version, token, object_key, roll_no, centre_id, shift, seat_no, ground, scribe, av, photo_key, photo_sha, photo_version)
       on conflict do nothing
       returning candidate_id, version`,
      [
        examId,
        rows.map((r) => r.candidateId),
        rows.map((r) => r.version),
        rows.map((r) => r.token),
        rows.map((r) => r.key),
        rows.map((r) => r.rollNo),
        rows.map((r) => r.centreId),
        rows.map((r) => r.shift),
        rows.map((r) => r.seatNo),
        rows.map((r) => r.ground),
        rows.map((r) => r.scribe),
        rows.map((r) => r.av),
        rows.map((r) => r.photoKey),
        rows.map((r) => r.photoSha),
        rows.map((r) => r.photoVersion),
      ],
    );
    out.created = ins.rowCount ?? 0;
    assertAllInserted('reissue', rows, ins.rows);
    // ONE single-candidate job at the top priority per replacement: it overtakes the bulk backlog
    for (const r of ins.rows) {
      await enqueue(tx, {
        queue: QUEUES.jobsCardsRender,
        examId,
        payload: { runId: null, urgent: true, items: [{ candidateId: r.candidate_id, version: r.version }] },
        priority: 9,
        key: r.candidate_id,
      });
    }
  }

  if (deltas.size) await settleRuns(tx, deps, examId, deltas);
  return out;
}
