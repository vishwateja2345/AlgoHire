import type { PayloadOf } from '@ph/contracts';
import { lockExam, normaliseDistrict } from './common';
import type { LockMode, OpDeps, Tx } from './common';
import { emitSeatReleased } from './emitters';
import { deleteAssignments } from './store';

/* ------------------------------------------------------------------------------------------ exam.created */

/**
 * exam.created tells us which shifts exist. It may arrive after other events of the exam, twice, or with a
 * longer shift list later: upsert, never assume. Shifts are only ever added (a slot with seats in it must not
 * disappear), and every existing centre immediately gets a slot for each new shift.
 */
export async function onExamCreated(tx: Tx, examId: string, p: PayloadOf<'exam.created'>, lock: LockMode = 'try'): Promise<void> {
  await lockExam(tx, examId, lock);
  const cur = (await tx.query(`select shifts from exams where exam_id = $1 for update`, [examId])).rows[0];
  const byId = new Map<number, unknown>();
  for (const s of (cur?.shifts as Array<{ id: number }> | undefined) ?? []) byId.set(s.id, s);
  for (const s of p.shifts) byId.set(s.id, s);
  const merged = [...byId.entries()].sort((a, b) => a[0] - b[0]);
  await tx.query(
    `insert into exams (exam_id, name, shifts, shift_ids) values ($1, $2, $3::jsonb, $4::smallint[])
     on conflict (exam_id) do update set name = excluded.name, shifts = excluded.shifts, shift_ids = excluded.shift_ids`,
    [examId, p.name, JSON.stringify(merged.map((m) => m[1])), merged.map((m) => m[0])],
  );
  await createMissingSlots(tx, examId, merged.map((m) => m[0]));
}

export async function createMissingSlots(tx: Tx, examId: string, shiftIds: readonly number[]): Promise<void> {
  await tx.query(
    `insert into slots (exam_id, centre_id, shift, capacity, ground_capacity, scribe_capacity, cancelled)
     select c.exam_id, c.centre_id, s.shift, c.seats_per_shift, c.ground_seats, c.scribe_slots, c.status = 'CANCELLED'
       from centres c cross join unnest($2::smallint[]) as s(shift)
      where c.exam_id = $1
     on conflict do nothing`,
    [examId, shiftIds],
  );
}

/* ------------------------------------------------------------------------------------------ application.completed */

type Completed = PayloadOf<'application.completed'>['items'][number];

/** An unparseable submission time falls back to when the event was produced (the order only has to be stable). */
const instant = (v: string, fallback: string): string => {
  let ms = Date.parse(v);
  if (Number.isNaN(ms)) ms = Date.parse(fallback);
  return new Date(Number.isNaN(ms) ? 0 : ms).toISOString();
};

/**
 * Upserts a batch of eligible applicants (set-based, jsonb_to_recordset). Replays and stale duplicates are
 * ignored: an existing row changes only while ACTIVE and only for a strictly newer submittedAt, and a candidate
 * who withdrew (even before this event arrived: the withdrawal leaves a tombstone) is never revived.
 * No exam lock: a concurrent run reads the applicants in one statement; late arrivals wait for the next TOPUP.
 */
export async function onApplicationCompleted(tx: Tx, examId: string, items: readonly Completed[], occurredAt: string): Promise<{ received: number; written: number }> {
  // a batch could carry the same candidate twice; ON CONFLICT cannot touch one row twice, so keep the newest
  const latest = new Map<string, { candidateId: string; rollNo: string; submittedAt: string; prefs: string[]; g: boolean; s: boolean }>();
  for (const i of items) {
    const row = { candidateId: i.candidateId, rollNo: i.rollNo, submittedAt: instant(i.submittedAt, occurredAt), prefs: i.districtPrefs.map(normaliseDistrict), g: i.needs.groundFloor, s: i.needs.scribe };
    const prev = latest.get(row.candidateId);
    if (!prev || row.submittedAt > prev.submittedAt) latest.set(row.candidateId, row);
  }
  const rows = [...latest.values()];
  let written = 0;
  for (let i = 0; i < rows.length; i += 2000) {
    const r = await tx.query(
      `insert into applicants (exam_id, candidate_id, roll_no, submitted_at, district_prefs, needs_ground, needs_scribe)
       select $1, x."candidateId", x."rollNo", x."submittedAt"::timestamptz, array(select jsonb_array_elements_text(x."prefs")), x.g, x.s
         from jsonb_to_recordset($2::jsonb) as x("candidateId" text, "rollNo" text, "submittedAt" text, prefs jsonb, g boolean, s boolean)
       on conflict (exam_id, candidate_id) do update
          set roll_no = excluded.roll_no, submitted_at = excluded.submitted_at, district_prefs = excluded.district_prefs,
              needs_ground = excluded.needs_ground, needs_scribe = excluded.needs_scribe
        where applicants.status = 'ACTIVE' and excluded.submitted_at > applicants.submitted_at`,
      [examId, JSON.stringify(rows.slice(i, i + 2000))],
    );
    written += r.rowCount ?? 0;
  }
  return { received: items.length, written };
}

/* ------------------------------------------------------------------------------------------ application.withdrawn */

export interface Withdrawal {
  examId: string;
  candidateId: string;
  rollNo: string;
  reason: string;
  /** when the withdrawal was announced (envelope occurredAt) */
  at: string;
}

/**
 * Withdrawal: free the seat (seat.released), mark the applicant WITHDRAWN for good. The tombstone is written
 * even for an unknown candidate, so an application.completed that arrives later (reordering) cannot revive
 * them. Serialised with every other allocation operation; replays change nothing and emit nothing.
 */
export async function withdrawApplicant(tx: Tx, _deps: OpDeps, w: Withdrawal, lock: LockMode = 'try'): Promise<{ released: boolean }> {
  await lockExam(tx, w.examId, lock);
  const gone = await deleteAssignments(tx, w.examId, [w.candidateId]); // before the status change: the database refuses to withdraw a seated applicant
  await tx.query(
    `insert into applicants (exam_id, candidate_id, roll_no, submitted_at, status, withdrawn_at, withdraw_reason)
     values ($1, $2, $3, $4, 'WITHDRAWN', $4, $5)
     on conflict (exam_id, candidate_id) do update set status = 'WITHDRAWN', withdrawn_at = excluded.withdrawn_at, withdraw_reason = excluded.withdraw_reason
      where applicants.status <> 'WITHDRAWN'`,
    [w.examId, w.candidateId, w.rollNo, instant(w.at, w.at), w.reason],
  );
  const seat = gone.get(w.candidateId);
  if (!seat) return { released: false };
  const roll = (await tx.query(`select roll_no from applicants where exam_id = $1 and candidate_id = $2`, [w.examId, w.candidateId])).rows[0]?.roll_no ?? w.rollNo;
  await emitSeatReleased(tx, w.examId, `withdrawal:${w.candidateId}`, [{ candidateId: w.candidateId, rollNo: roll, centreId: seat.centreId, shift: seat.shift, seatNo: seat.seatNo, reason: 'WITHDRAWN', assignmentVersion: seat.version }]);
  return { released: true };
}
