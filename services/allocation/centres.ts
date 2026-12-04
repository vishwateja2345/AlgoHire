import { badRequest, conflict, tooEarly } from '@ph/kernel';
import { lockExam, normaliseDistrict } from './common';
import type { LockMode, OpDeps, Tx } from './common';
import { emitCentresUpserted } from './emitters';
import { createMissingSlots } from './ingest';

export interface CentreInput {
  centreId: string;
  name: string;
  district: string;
  address: string;
  seatsPerShift: number;
  groundSeats: number;
  scribeSlots: number;
}

export interface UpsertResult {
  total: number;
  created: number;
  updated: number;
  unchanged: number;
  totalSeatsPerShift: number;
  shifts: number[];
}

/**
 * Bulk upsert of centres (`PUT /centres`). Capacity is declared per shift and mirrored into one slot per exam
 * shift (new centres get their slots here; the centre -> slots mirroring of later changes is a trigger).
 * Business rules are checked up front for a clear 409; the database repeats them (triggers + CHECKs) so even a
 * racing writer cannot cut capacity below what is in use:
 *   - a cancelled centre cannot be changed (its capacity is 0 forever);
 *   - capacity, ground-floor seats and scribe units may not drop below what is assigned, nor may seats in use
 *     fall outside the new range or switch floors;
 *   - a centre that seats candidates cannot move to another district.
 * Unchanged centres emit nothing, so replays are free.
 */
export async function upsertCentres(tx: Tx, deps: OpDeps, examId: string, input: readonly CentreInput[], lock: LockMode = { timeoutMs: 15_000 }): Promise<UpsertResult> {
  await lockExam(tx, examId, lock);
  const exam = (await tx.query(`select shift_ids from exams where exam_id = $1`, [examId])).rows[0];
  if (!exam) throw tooEarly(`exam ${examId} is not known yet: exam.created has not been received; retry in a moment`, 'EXAM_NOT_READY');
  const shiftIds = (exam.shift_ids as number[]).map(Number);

  const seen = new Set<string>();
  const centres = input.map((c) => ({ ...c, district: normaliseDistrict(c.district), name: c.name.trim(), address: c.address.trim() }));
  for (const c of centres) {
    if (seen.has(c.centreId)) throw badRequest(`centre ${c.centreId} appears twice in the request`, { centreId: c.centreId }, 'DUPLICATE_CENTRE');
    seen.add(c.centreId);
    if (c.groundSeats > c.seatsPerShift || c.scribeSlots > c.seatsPerShift) throw badRequest(`centre ${c.centreId}: groundSeats and scribeSlots cannot exceed seatsPerShift`, { centreId: c.centreId }, 'INVALID_CAPACITY');
  }

  const existing = new Map<string, any>();
  for (const r of (await tx.query(`select * from centres where exam_id = $1 and centre_id = any($2::text[]) for update`, [examId, centres.map((c) => c.centreId)])).rows) existing.set(r.centre_id, r);

  const fresh: typeof centres = [];
  const changed: typeof centres = [];
  const problems: Array<{ centreId: string; code: string; detail?: unknown }> = [];
  let unchanged = 0;
  for (const c of centres) {
    const e = existing.get(c.centreId);
    if (!e) {
      fresh.push(c);
      continue;
    }
    if (e.status === 'CANCELLED') {
      problems.push({ centreId: c.centreId, code: 'CENTRE_CANCELLED' });
      continue;
    }
    const same = e.name === c.name && e.district === c.district && e.address === c.address && e.seats_per_shift === c.seatsPerShift && e.ground_seats === c.groundSeats && e.scribe_slots === c.scribeSlots;
    if (same) unchanged++;
    else changed.push(c);
  }
  if (problems.length) throw conflict(`${problems.length} centre(s) cannot be changed: they are cancelled`, 'CENTRE_CANCELLED', { problems: problems.slice(0, 20) });

  if (changed.length > 0) {
    const moved = changed.filter((c) => existing.get(c.centreId).district !== c.district).map((c) => c.centreId);
    if (moved.length > 0) {
      const seated = await tx.query(`select distinct centre_id from assignments where exam_id = $1 and centre_id = any($2::text[])`, [examId, moved]);
      if (seated.rowCount) throw conflict('a centre that seats candidates cannot move to another district', 'DISTRICT_CHANGE_WITH_SEATED_CANDIDATES', { centres: seated.rows.map((r) => r.centre_id).slice(0, 20) });
    }
    const bad = await tx.query(
      `select s.centre_id, s.shift, s.assigned, s.scribe_assigned, u.seats, u.ground, u.scribe,
              (select coalesce(max(a.seat_no), 0) from assignments a where a.exam_id = s.exam_id and a.centre_id = s.centre_id and a.shift = s.shift) as max_seat
         from unnest($2::text[], $3::int[], $4::int[], $5::int[]) as u(centre_id, seats, ground, scribe)
         join slots s on s.exam_id = $1 and s.centre_id = u.centre_id
        where s.scribe_assigned > u.scribe
           or exists (select 1 from assignments a where a.exam_id = s.exam_id and a.centre_id = s.centre_id and a.shift = s.shift
                         and (a.seat_no > u.seats or a.ground <> (a.seat_no <= u.ground)))
        order by s.centre_id, s.shift limit 20`,
      [examId, changed.map((c) => c.centreId), changed.map((c) => c.seatsPerShift), changed.map((c) => c.groundSeats), changed.map((c) => c.scribeSlots)],
    );
    if (bad.rowCount) {
      throw conflict('capacity cannot go below what is assigned (seat numbers in use must stay inside the new capacity and keep their floor, scribe units in use must fit)', 'CAPACITY_BELOW_ASSIGNED', {
        slots: bad.rows.map((r) => ({ centreId: r.centre_id, shift: r.shift, assigned: r.assigned, highestSeatInUse: r.max_seat, scribeAssigned: r.scribe_assigned, requested: { seatsPerShift: r.seats, groundSeats: r.ground, scribeSlots: r.scribe } })),
      });
    }
  }

  const write = [...fresh, ...changed];
  if (write.length > 0) {
    const at = deps.clock.iso(examId);
    await tx.query(
      `insert into centres (exam_id, centre_id, name, district, address, seats_per_shift, ground_seats, scribe_slots, created_at, updated_at)
       select $1, u.centre_id, u.name, u.district, u.address, u.seats, u.ground, u.scribe, $8::timestamptz, $8::timestamptz
         from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[], $9::int[]) as u(centre_id, name, district, address, seats, ground, scribe)
       on conflict (exam_id, centre_id) do update
          set name = excluded.name, district = excluded.district, address = excluded.address, seats_per_shift = excluded.seats_per_shift,
              ground_seats = excluded.ground_seats, scribe_slots = excluded.scribe_slots, updated_at = excluded.updated_at`,
      [examId, write.map((c) => c.centreId), write.map((c) => c.name), write.map((c) => c.district), write.map((c) => c.address), write.map((c) => c.seatsPerShift), write.map((c) => c.groundSeats), at, write.map((c) => c.scribeSlots)],
    );
    await createMissingSlots(tx, examId, shiftIds);
    await emitCentresUpserted(
      tx,
      examId,
      write.map((c) => ({ centreId: c.centreId, name: c.name, district: c.district, address: c.address, seatsPerShift: c.seatsPerShift, groundSeats: c.groundSeats, scribeSlots: c.scribeSlots, status: 'ACTIVE' as const })),
    );
  }
  return { total: centres.length, created: fresh.length, updated: changed.length, unchanged, totalSeatsPerShift: centres.reduce((n, c) => n + c.seatsPerShift, 0), shifts: shiftIds };
}
