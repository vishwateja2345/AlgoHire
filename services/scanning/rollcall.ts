import type { AttendanceStatus } from './domain';
import type { ScanDeps } from './deps';

export interface RollCallRow {
  rollNo: string;
  seatNo: number;
  shift: number;
  /** null: nobody has marked this candidate yet */
  status: AttendanceStatus | null;
  recordedAt: string | null;
}

export interface RollCallShift {
  shift: number;
  /** candidates seated at this centre in this shift (active seats) */
  seats: number;
  present: number;
  absent: number;
  notMarked: number;
}

export interface RollCall {
  examId: string;
  centreId: string;
  shifts: RollCallShift[];
  rows: RollCallRow[];
}

/** One centre carries a few thousand seats over the shifts; the cap only guards against a malformed roster. */
const MAX_ROWS = 20_000;

/**
 * The roll of one centre for exam day: every active seat with the candidate's attendance, if any was recorded.
 * Only the roll number and the seat number leave this service (no name, no photo). An attendance record counts only while it
 * still describes the candidate's CURRENT seat: if the candidate was moved to another centre or shift after being marked, the
 * old record is ignored here, so the new centre sees "not marked yet" and nobody is counted present twice.
 */
export async function rollCall(d: ScanDeps, examId: string, centreId: string, shift?: number): Promise<RollCall> {
  const { rows } = await d.pool.query<{ roll_no: string; seat_no: number; shift: number; status: AttendanceStatus | null; recorded_at: Date | null }>(
    `select m.roll_no, m.seat_no, m.shift, a.status, a.recorded_at
       from roll_map m
       left join attendance a on a.exam_id = m.exam_id and a.candidate_id = m.candidate_id and a.centre_id = m.centre_id and a.shift = m.shift
      where m.exam_id = $1 and m.centre_id = $2 and m.active and ($3::int is null or m.shift = $3::int)
      order by m.shift, m.seat_no, m.roll_no
      limit ${MAX_ROWS}`,
    [examId, centreId, shift ?? null],
  );
  const out: RollCallRow[] = rows.map((r) => ({ rollNo: r.roll_no, seatNo: r.seat_no, shift: r.shift, status: r.status, recordedAt: r.recorded_at ? r.recorded_at.toISOString() : null }));
  const byShift = new Map<number, RollCallShift>();
  for (const r of out) {
    const s = byShift.get(r.shift) ?? { shift: r.shift, seats: 0, present: 0, absent: 0, notMarked: 0 };
    s.seats += 1;
    if (r.status === 'PRESENT') s.present += 1;
    else if (r.status === 'ABSENT') s.absent += 1;
    else s.notMarked += 1;
    byShift.set(r.shift, s);
  }
  return { examId, centreId, shifts: [...byShift.values()].sort((a, b) => a.shift - b.shift), rows: out };
}
