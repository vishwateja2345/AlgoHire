import type { Pool } from '@ph/kernel';
import type { CardFacts, CardRow, CentreRow } from './checkin';
import { cardFactsOf } from './checkin';
import type { CardRowView, RunView } from './cardstatus';
import type { TimelineRow, VersionView } from './explain';

const CARD_COLS = `cc.state, cc.version, cc.token, cc.ordinal, cc.run_id, cc.queued_at, cc.centre, cc.shift, cc.seat_no, cc.accommodations, cc.issued_at, cc.invalidated_at, cc.reason,
       cr.total as run_total, cr.done as run_done, cr.failed as run_failed, cr.rate_per_sec as run_rate, cr.state as run_state`;

const ms = (d: Date | null): number | null => (d ? d.getTime() : null);

function toViews(r: any): { view: CardRowView | null; run: RunView | null } {
  if (!r || r.state === null || r.state === undefined) return { view: null, run: null };
  const view: CardRowView = {
    state: r.state,
    version: r.version,
    token: r.token,
    ordinal: r.ordinal,
    runId: r.run_id,
    queuedAtMs: ms(r.queued_at),
    centre: r.centre,
    shift: r.shift,
    seatNo: r.seat_no,
    accommodations: r.accommodations,
    issuedAtMs: ms(r.issued_at),
    invalidatedAtMs: ms(r.invalidated_at),
    reason: r.reason,
  };
  const run: RunView | null = r.run_state ? { total: r.run_total, done: r.run_done, failed: r.run_failed, ratePerSec: r.run_rate, state: r.run_state } : null;
  return { view, run };
}

export interface CandidateRef {
  candidateId: string;
  rollNo: string;
  name: string;
  dobHash: string;
}

export async function candidateByRoll(pool: Pool, examId: string, rollNo: string): Promise<CandidateRef | null> {
  const r = (await pool.query({ name: 'lk_candidate_by_roll', text: `select candidate_id, roll_no, name, dob_hash from candidates where exam_id = $1 and roll_no = $2`, values: [examId, rollNo] })).rows[0];
  return r ? { candidateId: r.candidate_id, rollNo: r.roll_no, name: r.name, dobHash: r.dob_hash } : null;
}

export async function candidateById(pool: Pool, examId: string, candidateId: string): Promise<CandidateRef | null> {
  const r = (await pool.query({ name: 'lk_candidate_by_id', text: `select candidate_id, roll_no, name, dob_hash from candidates where exam_id = $1 and candidate_id = $2`, values: [examId, candidateId] })).rows[0];
  return r ? { candidateId: r.candidate_id, rollNo: r.roll_no, name: r.name, dobHash: r.dob_hash } : null;
}

/** Current card of a candidate (+ the run they are queued in): two primary-key probes, no scan. */
export async function cardOfCandidate(pool: Pool, examId: string, candidateId: string): Promise<{ view: CardRowView | null; run: RunView | null }> {
  const r = (
    await pool.query({
      name: 'lk_card_of_candidate',
      text: `select ${CARD_COLS} from cards_current cc left join card_runs cr on cr.exam_id = cc.exam_id and cr.run_id = cc.run_id where cc.exam_id = $1 and cc.candidate_id = $2`,
      values: [examId, candidateId],
    })
  ).rows[0];
  return toViews(r);
}

export async function cardVersionsOf(pool: Pool, examId: string, candidateId: string): Promise<VersionView[]> {
  const { rows } = await pool.query(
    `select version, status, reason, invalidated_at, superseded_at, centre_name, detail->>'seatNo' as seat_no from card_versions where exam_id = $1 and candidate_id = $2 order by version`,
    [examId, candidateId],
  );
  return rows.map((r) => ({
    version: r.version,
    status: r.status,
    reason: r.reason,
    invalidatedAtMs: ms(r.invalidated_at) ?? ms(r.superseded_at),
    centreName: r.centre_name,
    seatNo: r.seat_no === null ? null : Number(r.seat_no),
  }));
}

/* ------------------------------------------------------------------ exam-day check-in: one indexed read each, nothing cached */

// only what a decision needs: the rest of `detail` (accommodations, address, run) never leaves the database
const CHECKIN_COLS = `candidate_id, roll_no, version, status, reason, invalidated_at, superseded_at, detail->'centre' as centre, detail->'shift' as shift, detail->'seatNo' as seat_no`;

export async function checkinCardByToken(pool: Pool, examId: string, token: string): Promise<CardFacts | null> {
  const r = (await pool.query<CardRow>({ name: 'lk_checkin_token', text: `select ${CHECKIN_COLS} from card_versions where exam_id = $1 and token = $2`, values: [examId, token] })).rows[0];
  return r ? cardFactsOf(r) : null;
}

/** The VALID card of a roll number: there is at most one per candidate (partial unique index). */
export async function checkinCardByRoll(pool: Pool, examId: string, rollNo: string): Promise<CardFacts | null> {
  const r = (
    await pool.query<CardRow>({
      name: 'lk_checkin_roll',
      text: `select ${CHECKIN_COLS} from card_versions where exam_id = $1 and roll_no = $2 and status = 'VALID' order by version desc limit 1`,
      values: [examId, rollNo],
    })
  ).rows[0];
  return r ? cardFactsOf(r) : null;
}

export async function checkinCentre(pool: Pool, examId: string, centreId: string): Promise<CentreRow | null> {
  const r = (
    await pool.query<CentreRow>({
      name: 'lk_checkin_centre',
      text: `select c.centre_id, c.name, c.district, c.address, e.name as exam_name, e.shifts from centres c left join exams e on e.exam_id = c.exam_id where c.exam_id = $1 and c.centre_id = $2`,
      values: [examId, centreId],
    })
  ).rows[0];
  return r ?? null;
}

/** keys: the candidate uuid, 'roll:<rollNo>' (events that only carry a roll number) and '*' (exam-wide entries). */
export async function timelineRows(pool: Pool, examId: string, keys: string[], limit: number): Promise<TimelineRow[]> {
  const { rows } = await pool.query(
    `select at, kind, title, detail, trace_id from timeline where exam_id = $1 and candidate_id = any($2::text[]) order by at, seq limit $3`,
    [examId, keys, limit],
  );
  return rows.map((r) => ({ at: (r.at as Date).toISOString(), kind: r.kind, title: r.title, detail: r.detail, traceId: r.trace_id }));
}
