import type { AllocApplicant, AllocSlot } from '@ph/domain';
import { chunked, fault, slotKey, tuning } from './common';
import type { Queryable, Tx } from './common';

/* ------------------------------------------------------------------------------------------ reads */

/** Real database time (not business time): when an operation read its inputs, for the ALLOC-2 "considered" check. */
export async function dbNow(db: Queryable): Promise<string> {
  const { rows } = await db.query(`select clock_timestamp() as t`);
  return (rows[0].t as Date).toISOString();
}

/**
 * Active centres' slots as the algorithm sees them. With `usage` the seats already taken and the scribe
 * units already used are included (TOPUP / CANCEL_MOVE); without it the board is empty (FULL).
 */
export async function loadSlots(db: Queryable, examId: string, opts: { usage?: boolean; excludeCentre?: string } = {}): Promise<AllocSlot[]> {
  const { rows } = await db.query(
    `select s.centre_id, s.shift, c.district, s.capacity, s.ground_capacity, s.scribe_capacity, s.scribe_assigned
       from slots s join centres c on c.exam_id = s.exam_id and c.centre_id = s.centre_id
      where s.exam_id = $1 and c.status = 'ACTIVE' and s.capacity > 0 and ($2::text is null or s.centre_id <> $2)
      order by s.centre_id, s.shift`,
    [examId, opts.excludeCentre ?? null],
  );
  const used = new Map<string, number[]>();
  if (opts.usage) {
    const u = await db.query(`select centre_id, shift, array_agg(seat_no order by seat_no) as seats from assignments where exam_id = $1 group by centre_id, shift`, [examId]);
    for (const r of u.rows) used.set(slotKey(r.centre_id, r.shift), r.seats as number[]);
  }
  return rows.map((r) => ({
    centreId: r.centre_id as string,
    shift: r.shift as number,
    district: r.district as string,
    capacity: r.capacity as number,
    groundCapacity: r.ground_capacity as number,
    scribeCapacity: r.scribe_capacity as number,
    ...(opts.usage ? { usedSeats: used.get(slotKey(r.centre_id, r.shift)) ?? [], scribeUsed: r.scribe_assigned as number } : {}),
  }));
}

export interface ApplicantInfo extends AllocApplicant {
  rollNo: string;
  /** highest assignment version ever released/replaced for this applicant (the next seat is seatVersion + 1) */
  seatVersion: number;
}

/** ACTIVE applicants: all of them (FULL) or only those without a seat (TOPUP). */
export async function loadApplicants(db: Queryable, examId: string, mode: 'active' | 'unseated'): Promise<ApplicantInfo[]> {
  const { rows } = await db.query(
    `select a.candidate_id, a.roll_no, a.submitted_at, a.district_prefs, a.needs_ground, a.needs_scribe, a.seat_version
       from applicants a
      where a.exam_id = $1 and a.status = 'ACTIVE'
        ${mode === 'unseated' ? 'and not exists (select 1 from assignments s where s.exam_id = a.exam_id and s.candidate_id = a.candidate_id)' : ''}`,
    [examId],
  );
  return rows.map((r) => ({
    candidateId: r.candidate_id as string,
    rollNo: r.roll_no as string,
    submittedAt: (r.submitted_at as Date).toISOString(),
    prefs: r.district_prefs as string[],
    groundFloor: r.needs_ground as boolean,
    scribe: r.needs_scribe as boolean,
    seatVersion: r.seat_version as number,
  }));
}

export interface SeatRow {
  candidateId: string;
  centreId: string;
  shift: number;
  seatNo: number;
  version: number;
}

export async function loadAssignments(db: Queryable, examId: string): Promise<Map<string, SeatRow>> {
  const { rows } = await db.query(`select candidate_id, centre_id, shift, seat_no, assignment_version from assignments where exam_id = $1`, [examId]);
  const m = new Map<string, SeatRow>();
  for (const r of rows) m.set(r.candidate_id, { candidateId: r.candidate_id, centreId: r.centre_id, shift: r.shift, seatNo: r.seat_no, version: r.assignment_version });
  return m;
}

export async function loadUnallocated(db: Queryable, examId: string): Promise<Map<string, string>> {
  const { rows } = await db.query(`select candidate_id, reason from unallocated where exam_id = $1`, [examId]);
  return new Map(rows.map((r) => [r.candidate_id as string, r.reason as string]));
}

/* ------------------------------------------------------------------------------------------ writes */

export interface NewSeat {
  candidateId: string;
  centreId: string;
  shift: number;
  seatNo: number;
  ground: boolean;
  scribe: boolean;
  needsGround: boolean;
  fallback: boolean;
  /** the applicant's previous assignment_version + 1 (1 for a first seat); the trigger refuses anything not newer than seat_version */
  version: number;
}

/**
 * Bulk insert in chunks (unnest, one statement per chunk). The caller knows each version (it has just read the
 * applicant's high-water mark or the seat being replaced), so the statement needs no join; the triggers still
 * re-check capacity, seat range, ground flag, applicant status and version monotonicity set-based.
 */
export async function insertAssignments(tx: Tx, examId: string, runId: string, seats: readonly NewSeat[]): Promise<Map<string, number>> {
  const versions = new Map<string, number>();
  let n = 0;
  for (const c of chunked(seats, tuning.writeChunk)) {
    await tx.query(
      `insert into assignments (exam_id, candidate_id, centre_id, shift, seat_no, ground, scribe, needs_ground, fallback, assignment_version, run_id)
       select $1, u.candidate_id, u.centre_id, u.shift, u.seat_no, u.ground, u.scribe, u.needs_ground, u.fallback, u.version, $2
         from unnest($3::text[], $4::text[], $5::smallint[], $6::int[], $7::bool[], $8::bool[], $9::bool[], $10::bool[], $11::int[])
              as u(candidate_id, centre_id, shift, seat_no, ground, scribe, needs_ground, fallback, version)`,
      [examId, runId, c.map((s) => s.candidateId), c.map((s) => s.centreId), c.map((s) => s.shift), c.map((s) => s.seatNo), c.map((s) => s.ground), c.map((s) => s.scribe), c.map((s) => s.needsGround), c.map((s) => s.fallback), c.map((s) => s.version)],
    );
    for (const s of c) versions.set(s.candidateId, s.version);
    await fault('insert-chunk', ++n);
  }
  return versions;
}

export interface DeletedSeat extends SeatRow {
  ground: boolean;
  scribe: boolean;
}

export async function deleteAssignments(tx: Tx, examId: string, candidateIds: readonly string[]): Promise<Map<string, DeletedSeat>> {
  const out = new Map<string, DeletedSeat>();
  let n = 0;
  for (const c of chunked(candidateIds, tuning.writeChunk)) {
    const r = await tx.query(
      `delete from assignments where exam_id = $1 and candidate_id = any($2::text[])
       returning candidate_id, centre_id, shift, seat_no, assignment_version, ground, scribe`,
      [examId, c],
    );
    for (const x of r.rows) out.set(x.candidate_id, { candidateId: x.candidate_id, centreId: x.centre_id, shift: x.shift, seatNo: x.seat_no, version: x.assignment_version, ground: x.ground, scribe: x.scribe });
    await fault('delete-chunk', ++n);
  }
  return out;
}

/**
 * Brings the `unallocated` table in line with `desired` (candidate -> reason). `replaceAll` removes everybody
 * not in `desired` (FULL); otherwise rows are only added or updated (TOPUP / CANCEL_MOVE; seating a candidate
 * removes the row by trigger). Returns how many candidates are newly unallocated.
 */
export async function syncUnallocated(tx: Tx, examId: string, runId: string, desired: ReadonlyMap<string, string>, replaceAll: boolean): Promise<{ added: number; removed: number }> {
  const current = await loadUnallocated(tx, examId);
  const stale = replaceAll ? [...current.keys()].filter((k) => !desired.has(k)) : [];
  const upserts = [...desired].filter(([k, reason]) => current.get(k) !== reason);
  for (const c of chunked(stale, tuning.writeChunk)) await tx.query(`delete from unallocated where exam_id = $1 and candidate_id = any($2::text[])`, [examId, c]);
  for (const c of chunked(upserts, tuning.writeChunk)) {
    await tx.query(
      `insert into unallocated (exam_id, candidate_id, reason, run_id)
       select $1, t.c, t.r, $2 from unnest($3::text[], $4::text[]) as t(c, r)
       on conflict (exam_id, candidate_id) do update set reason = excluded.reason, run_id = excluded.run_id`,
      [examId, runId, c.map((x) => x[0]), c.map((x) => x[1])],
    );
  }
  return { added: upserts.filter(([k]) => !current.has(k)).length, removed: stale.length };
}

/* ------------------------------------------------------------------------------------------ digests */

export interface DigestFilter {
  centreId?: string;
  shift?: number;
  excludeCentreId?: string;
  excludeRunId?: string;
}

/**
 * Digest of the current assignments computed inside Postgres, in the exact format of the kernel's
 * digestOf(sorted [candidateId, centreId, shift, seatNo] tuples) - so a client holding the list can recompute it,
 * and it can be compared with a run's outputDigest. Cheap enough to call at 9-lakh scale (one aggregate).
 */
export async function assignmentsDigest(db: Queryable, examId: string, f: DigestFilter = {}): Promise<{ count: number; digest: string }> {
  const { rows } = await db.query(
    `select count(*)::int as count,
            encode(sha256(convert_to('[' || coalesce(string_agg('[' || to_json(candidate_id)::text || ',' || to_json(centre_id)::text || ',' || shift::text || ',' || seat_no::text || ']', ',' order by candidate_id collate "C"), '') || ']', 'UTF8')), 'hex') as digest
       from assignments
      where exam_id = $1
        and ($2::text is null or centre_id = $2) and ($3::int is null or shift = $3)
        and ($4::text is null or centre_id <> $4) and ($5::text is null or run_id <> $5)`,
    [examId, f.centreId ?? null, f.shift ?? null, f.excludeCentreId ?? null, f.excludeRunId ?? null],
  );
  return { count: rows[0].count as number, digest: rows[0].digest as string };
}
