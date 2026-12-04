import { chunk, emit, withTx } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { EVENT_BATCH, collapseEntries } from './domain';
import type { AttendanceStatus } from './domain';
import type { ScanDeps } from './deps';
import { reconcileFlags } from './sheetstate';
import type { SheetRow } from './sheetstate';

export interface AttendanceBatch {
  centreId: string;
  entries: Array<{ rollNo: string; status: AttendanceStatus; recordedAt: string }>;
}

export type EntryResult = {
  rollNo: string;
  /** APPLIED: effective status changed | UPDATED: newer timestamp, same status | STALE: older than what is stored | REJECTED: see reason */
  result: 'APPLIED' | 'UPDATED' | 'STALE' | 'REJECTED';
  reason?: string;
};

export interface AttendanceOutcome {
  centreId: string;
  received: number;
  applied: number;
  updated: number;
  stale: number;
  rejected: number;
  sheetsReconciled: number;
  results: EntryResult[];
}

interface UpsertRow {
  candidate_id: string;
  roll_no: string;
  status: AttendanceStatus;
  prev_status: AttendanceStatus | null;
  recorded_at: Date;
  inserted: boolean;
}

/**
 * Applies a centre's attendance batch. LAST WRITE WINS BY DEVICE TIME (`recordedAt`), ties by arrival:
 * the rule lives in the upsert predicate `(recorded_at, arrival_seq) < excluded`, so a batch that arrives
 * hours late, duplicated or out of order converges to exactly the state an in-order delivery produces.
 *
 * Then (same transaction) any READ sheet whose roll just became ABSENT is flagged - flagged, not scored -
 * and a flag whose roll flipped back to PRESENT clears itself. Order matters (see reconcileFlags): the
 * attendance row is written first, the sheets are locked afterwards.
 */
export async function applyAttendance(d: ScanDeps, examId: string, batch: AttendanceBatch): Promise<AttendanceOutcome> {
  const nowIso = d.clock.iso(examId);
  const parsed = batch.entries.map((e) => ({ ...e, recordedAtMs: Date.parse(e.recordedAt) }));
  const results: EntryResult[] = batch.entries.map((e) => ({ rollNo: e.rollNo, result: 'REJECTED' as const, reason: 'NOT_PROCESSED' }));
  parsed.forEach((e, i) => {
    if (Number.isNaN(e.recordedAtMs)) results[i] = { rollNo: e.rollNo, result: 'REJECTED', reason: 'INVALID_RECORDED_AT' };
  });
  const valid = parsed.map((e, index) => ({ ...e, index })).filter((e) => !Number.isNaN(e.recordedAtMs));
  const { winners, superseded } = collapseEntries(valid);
  for (const i of superseded) results[valid[i]!.index] = { rollNo: valid[i]!.rollNo, result: 'STALE', reason: 'SUPERSEDED_IN_BATCH' };

  let reconciled = 0;
  await withTx(d.pool, async (tx: Tx) => {
    const seats = (
      await tx.query<{ roll_no: string; candidate_id: string; centre_id: string; shift: number; active: boolean }>(
        `select roll_no, candidate_id, centre_id, shift, active from roll_map where exam_id = $1 and roll_no = any($2::text[])`,
        [examId, winners.map((w) => w.entry.rollNo)],
      )
    ).rows;
    const seatOf = new Map(seats.map((s) => [s.roll_no, s]));
    const accepted: Array<{ idx: number; rollNo: string; status: AttendanceStatus; recordedAt: string; candidateId: string; shift: number }> = [];
    for (const w of winners) {
      const seat = seatOf.get(w.entry.rollNo);
      const at = valid[w.index]!.index;
      if (!seat) results[at] = { rollNo: w.entry.rollNo, result: 'REJECTED', reason: 'UNKNOWN_ROLL' };
      else if (!seat.active) results[at] = { rollNo: w.entry.rollNo, result: 'REJECTED', reason: 'SEAT_RELEASED' };
      else if (seat.centre_id !== batch.centreId) results[at] = { rollNo: w.entry.rollNo, result: 'REJECTED', reason: 'NOT_SEATED_AT_THIS_CENTRE' };
      else accepted.push({ idx: at, rollNo: w.entry.rollNo, status: w.entry.status, recordedAt: new Date(w.entry.recordedAtMs).toISOString(), candidateId: seat.candidate_id, shift: seat.shift });
    }
    if (accepted.length === 0) return;
    accepted.sort((a, b) => (a.candidateId < b.candidateId ? -1 : 1)); // same lock order in every request: no deadlocks between overlapping batches

    // arrival order for the tie-break, taken in the order the entries appeared in the request
    const byArrival = [...accepted].sort((a, b) => a.idx - b.idx);
    const seqs = (await tx.query<{ v: number }>(`select nextval('attendance_arrival_seq') as v from generate_series(1, $1::int)`, [byArrival.length])).rows.map((r) => r.v);
    const seqOf = new Map(byArrival.map((a, i) => [a.rollNo, seqs[i]!]));

    const up = await tx.query<UpsertRow>(
      `insert into attendance (exam_id, candidate_id, roll_no, status, prev_status, recorded_at, arrival_seq, received_at, centre_id, shift, source)
       select $1, t.candidate_id, t.roll_no, t.status, null, t.recorded_at, t.seq, $2::timestamptz, $3, t.shift, 'DEVICE'
         from unnest($4::text[], $5::text[], $6::text[], $7::timestamptz[], $8::bigint[], $9::int[]) as t(candidate_id, roll_no, status, recorded_at, seq, shift)
       on conflict (exam_id, candidate_id) do update
          set status = excluded.status, prev_status = attendance.status, recorded_at = excluded.recorded_at, arrival_seq = excluded.arrival_seq,
              received_at = excluded.received_at, centre_id = excluded.centre_id, shift = excluded.shift, source = excluded.source
        where (attendance.recorded_at, attendance.arrival_seq) < (excluded.recorded_at, excluded.arrival_seq)
       returning candidate_id, roll_no, status, prev_status, recorded_at, (xmax = 0) as inserted`,
      [
        examId,
        nowIso,
        batch.centreId,
        accepted.map((a) => a.candidateId),
        accepted.map((a) => a.rollNo),
        accepted.map((a) => a.status),
        accepted.map((a) => a.recordedAt),
        accepted.map((a) => seqOf.get(a.rollNo)!),
        accepted.map((a) => a.shift),
      ],
    );
    const wrote = new Map(up.rows.map((r) => [r.roll_no, r]));
    const changed: UpsertRow[] = [];
    for (const a of accepted) {
      const w = wrote.get(a.rollNo);
      if (!w) results[a.idx] = { rollNo: a.rollNo, result: 'STALE', reason: 'OLDER_THAN_STORED' };
      else if (w.inserted || w.prev_status !== w.status) {
        results[a.idx] = { rollNo: a.rollNo, result: 'APPLIED' };
        changed.push(w);
      } else results[a.idx] = { rollNo: a.rollNo, result: 'UPDATED' };
    }

    if (changed.length > 0) {
      const shiftOf = new Map(accepted.map((a) => [a.rollNo, a.shift]));
      for (const part of chunk(changed, EVENT_BATCH)) {
        await emit(tx, {
          type: 'attendance.recorded',
          examId,
          key: batch.centreId,
          payload: {
            centreId: batch.centreId,
            items: part.map((c) => ({ candidateId: c.candidate_id, rollNo: c.roll_no, shift: shiftOf.get(c.roll_no)!, status: c.status, recordedAt: c.recorded_at.toISOString() })),
          },
        });
      }
      reconciled = await reconcileRolls(tx, examId, changed.map((c) => c.roll_no), nowIso);
    }
  });

  const count = (r: EntryResult['result']) => results.filter((x) => x.result === r).length;
  return { centreId: batch.centreId, received: batch.entries.length, applied: count('APPLIED'), updated: count('UPDATED'), stale: count('STALE'), rejected: count('REJECTED'), sheetsReconciled: reconciled, results };
}

/**
 * Locks (in roll order) and reconciles the sheets of rolls whose attendance just changed.
 * The lock query selects by KEY ONLY: a predicate such as status = 'READ' is evaluated on the statement's
 * snapshot, so a sheet a reader is just marking READ (uncommitted) would be skipped instead of waited for and the
 * ABSENT flag could be missed. Filtering happens after the lock, on the latest committed row.
 */
async function reconcileRolls(tx: Tx, examId: string, rolls: string[], nowIso: string): Promise<number> {
  const locked = (await tx.query<SheetRow>(`select * from sheets where exam_id = $1 and roll_no = any($2::text[]) order by roll_no for update`, [examId, rolls])).rows.filter((s) => !s.voided);
  if (locked.length === 0) return 0;
  const withOpenFlag = new Set(
    (
      await tx.query<{ sheet_id: string }>(`select sheet_id from review_items where exam_id = $1 and kind = 'ABSENT_CONFLICT' and state <> 'RESOLVED' and sheet_id = any($2::uuid[])`, [examId, locked.map((s) => s.sheet_id)])
    ).rows.map((r) => r.sheet_id),
  );
  const todo = locked.filter((s) => s.status === 'READ' || withOpenFlag.has(s.sheet_id));
  for (const s of todo) await reconcileFlags(tx, s, nowIso);
  return todo.length;
}

/**
 * A human decision about attendance (accepting a sheet of an "absent" candidate). Runs inside the caller's
 * transaction and ALWAYS wins: its timestamp is the exam clock, pushed past the stored record if the device
 * clock was ahead. Returns the new effective record (or null when there was nothing to correct).
 */
export async function correctAttendance(tx: Tx, d: ScanDeps, examId: string, rollNo: string, status: AttendanceStatus): Promise<{ changed: boolean } | null> {
  const nowIso = d.clock.iso(examId);
  const r = await tx.query<{ candidate_id: string; centre_id: string; shift: number; status: AttendanceStatus; prev_status: AttendanceStatus; recorded_at: Date }>(
    `update attendance set prev_status = status, status = $3, recorded_at = greatest($4::timestamptz, recorded_at + interval '1 millisecond'),
                           arrival_seq = nextval('attendance_arrival_seq'), received_at = $4::timestamptz, source = 'MANUAL'
      where exam_id = $1 and roll_no = $2 returning candidate_id, centre_id, shift, status, prev_status, recorded_at`,
    [examId, rollNo, status, nowIso],
  );
  const a = r.rows[0];
  if (!a) return null;
  if (a.prev_status !== a.status) {
    await emit(tx, {
      type: 'attendance.recorded',
      examId,
      key: a.centre_id,
      payload: { centreId: a.centre_id, items: [{ candidateId: a.candidate_id, rollNo, shift: a.shift, status: a.status, recordedAt: a.recorded_at.toISOString() }] },
    });
  }
  return { changed: a.prev_status !== a.status };
}
