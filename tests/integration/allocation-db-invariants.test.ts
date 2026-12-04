import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';

/**
 * Raw SQL against the real migrations: these tests bypass every line of allocation application code and try to
 * break the invariants directly. The database itself must refuse.
 */
let db: TestDb;
let n = 0;

beforeAll(async () => {
  db = await createTestDb('allocation');
});
afterAll(async () => {
  await db.drop();
});

const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);

async function expectDbError(p: Promise<unknown>, code: string, message?: RegExp): Promise<void> {
  try {
    await p;
  } catch (e) {
    expect((e as { code?: string }).code).toBe(code);
    if (message) expect((e as Error).message).toMatch(message);
    return;
  }
  throw new Error(`expected a database error ${code}, but the statement succeeded`);
}

/** A fresh exam with centre C-001 (5 seats/shift: seats 1-2 ground, 1 scribe unit), shifts 1 and 2, and 12 active applicants a1..a12. */
async function world(opts: { seats?: number; ground?: number; scribe?: number } = {}) {
  const exam = `x${++n}-${Math.random().toString(36).slice(2, 7)}`;
  const seats = opts.seats ?? 5;
  await q(`insert into exams (exam_id, shifts, shift_ids) values ($1, '[]'::jsonb, '{1,2}')`, [exam]);
  await q(`insert into centres (exam_id, centre_id, name, district, address, seats_per_shift, ground_seats, scribe_slots) values ($1, 'C-001', 'One', 'D01', 'addr', $2, $3, $4)`, [exam, seats, opts.ground ?? 2, opts.scribe ?? 1]);
  for (const shift of [1, 2]) await q(`insert into slots (exam_id, centre_id, shift, capacity, ground_capacity, scribe_capacity) values ($1, 'C-001', $2, $3, $4, $5)`, [exam, shift, seats, opts.ground ?? 2, opts.scribe ?? 1]);
  await q(
    `insert into applicants (exam_id, candidate_id, roll_no, submitted_at) select $1, 'a' || g, 'SG26' || lpad(g::text, 6, '0'), now() from generate_series(1, 12) g`,
    [exam],
  );
  return exam;
}

const seat = (exam: string, cand: string, shift: number, seatNo: number, o: { ground?: boolean; scribe?: boolean; needsGround?: boolean; version?: number } = {}) =>
  q(
    `insert into assignments (exam_id, candidate_id, centre_id, shift, seat_no, ground, scribe, needs_ground, assignment_version, run_id)
     values ($1, $2, 'C-001', $3, $4, $5, $6, $7, $8, 'r')`,
    [exam, cand, shift, seatNo, o.ground ?? seatNo <= 2, o.scribe ?? false, o.needsGround ?? false, o.version ?? 1],
  );

const slotRow = async (exam: string, shift = 1) => (await q(`select assigned, ground_assigned, scribe_assigned, capacity from slots where exam_id = $1 and shift = $2`, [exam, shift])).rows[0] as { assigned: number; ground_assigned: number; scribe_assigned: number; capacity: number };

describe('allocation database invariants (raw SQL)', () => {
  it('counters follow inserts, deletes and moves; they always equal the real counts', async () => {
    const x = await world();
    await seat(x, 'a1', 1, 1);
    await seat(x, 'a2', 1, 3, { scribe: true });
    await seat(x, 'a3', 2, 2);
    expect(await slotRow(x, 1)).toMatchObject({ assigned: 2, ground_assigned: 1, scribe_assigned: 1 });
    expect(await slotRow(x, 2)).toMatchObject({ assigned: 1, ground_assigned: 1, scribe_assigned: 0 });
    // move a2 from shift 1 seat 3 to shift 2 seat 4 (version must go up)
    await q(`update assignments set shift = 2, seat_no = 4, assignment_version = 2 where exam_id = $1 and candidate_id = 'a2'`, [x]);
    expect(await slotRow(x, 1)).toMatchObject({ assigned: 1, ground_assigned: 1, scribe_assigned: 0 });
    expect(await slotRow(x, 2)).toMatchObject({ assigned: 2, ground_assigned: 1, scribe_assigned: 1 });
    await q(`delete from assignments where exam_id = $1`, [x]);
    expect(await slotRow(x, 1)).toMatchObject({ assigned: 0, ground_assigned: 0, scribe_assigned: 0 });
    expect(await slotRow(x, 2)).toMatchObject({ assigned: 0, ground_assigned: 0, scribe_assigned: 0 });
  });

  it('a statement that would overfill a slot fails as a whole and leaves nothing behind', async () => {
    const x = await world();
    await expectDbError(
      q(
        `insert into assignments (exam_id, candidate_id, centre_id, shift, seat_no, ground, scribe, assignment_version, run_id)
         select $1, 'a' || g, 'C-001', 1, g, g <= 2, false, 1, 'r' from generate_series(1, 6) g`,
        [x],
      ),
      '23514',
    );
    expect((await q(`select count(*)::int n from assignments where exam_id = $1`, [x])).rows[0].n).toBe(0);
    expect((await slotRow(x)).assigned).toBe(0);
  });

  /** Runs `second` while `first` holds uncommitted rows, commits `first`, and returns what `second` ended with. */
  async function race(first: { sql: string; params: unknown[] }, second: { sql: string; params: unknown[] }): Promise<string> {
    const c1 = await db.pool.connect();
    const c2 = await db.pool.connect();
    try {
      await c1.query('BEGIN');
      await c2.query('BEGIN');
      await c1.query(first.sql, first.params);
      const pending = c2.query(second.sql, second.params).then(
        () => 'ok',
        (e: { code?: string }) => e.code ?? 'error',
      );
      const early = await Promise.race([pending, new Promise<string>((r) => setTimeout(() => r('still-waiting'), 300))]);
      expect(early).toBe('still-waiting'); // the second writer is blocked behind the first one
      await c1.query('COMMIT');
      const outcome = await pending;
      await c2.query('ROLLBACK');
      return outcome;
    } finally {
      c1.release();
      c2.release();
    }
  }
  const insertMany = `insert into assignments (exam_id, candidate_id, centre_id, shift, seat_no, ground, scribe, assignment_version, run_id)
                      select $1, c, 'C-001', 1, s, s <= 2, sc, 1, 'r' from unnest($2::text[], $3::int[], $4::bool[]) as t(c, s, sc)`;

  it('two transactions racing for the same seat: the loser blocks, then fails once the winner commits', async () => {
    const x = await world();
    const outcome = await race({ sql: insertMany, params: [x, ['a1', 'a2', 'a3'], [1, 2, 3], [false, false, false]] }, { sql: insertMany, params: [x, ['a4', 'a5', 'a6'], [3, 4, 5], [false, false, false]] });
    expect(outcome).toBe('23505');
    expect((await slotRow(x)).assigned).toBe(3);
    expect((await q(`select count(*)::int n from assignments where exam_id = $1`, [x])).rows[0].n).toBe(3);
  });

  it('two transactions racing for the last scribe unit: the counter CHECK refuses the second (even with different seats)', async () => {
    const x = await world({ scribe: 1 });
    const outcome = await race({ sql: insertMany, params: [x, ['a1'], [3], [true]] }, { sql: insertMany, params: [x, ['a2'], [4], [true]] });
    expect(outcome).toBe('23514');
    const s = await slotRow(x);
    expect(s).toMatchObject({ assigned: 1, scribe_assigned: 1 });
  });

  it('many concurrent single inserts into one slot: exactly `capacity` succeed', async () => {
    const x = await world({ seats: 4, ground: 1 });
    const attempts = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        q(
          `insert into assignments (exam_id, candidate_id, centre_id, shift, seat_no, ground, scribe, assignment_version, run_id)
           values ($1, $2, 'C-001', 1, $3, $3 <= 1, false, 1, 'r')`,
          [x, `a${i + 1}`, (i % 4) + 1], // 12 candidates fight for 4 seat numbers
        ),
      ),
    );
    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(4);
    expect((await slotRow(x)).assigned).toBe(4);
  });

  it('a seat cannot be given twice and a candidate cannot hold two seats', async () => {
    const x = await world();
    await seat(x, 'a1', 1, 3);
    await expectDbError(seat(x, 'a2', 1, 3), '23505', /assignments_seat_uq/);
    await expectDbError(seat(x, 'a1', 2, 4, { version: 2 }), '23505', /assignments_exam_id_candidate_id_pk/);
    expect((await slotRow(x, 1)).assigned).toBe(1);
    expect((await slotRow(x, 2)).assigned).toBe(0);
  });

  it('seat numbers must lie inside 1..capacity and the ground flag must match the seat number', async () => {
    const x = await world();
    await expectDbError(seat(x, 'a1', 1, 6, { ground: false }), '23514', /seat outside the slot/);
    await expectDbError(seat(x, 'a1', 1, 0, { ground: true }), '23514');
    await expectDbError(seat(x, 'a1', 1, 1, { ground: false }), '23514', /wrong ground flag/);
    await expectDbError(seat(x, 'a1', 1, 4, { ground: true }), '23514', /wrong ground flag/);
    await expectDbError(seat(x, 'a1', 3, 1), '23514', /missing slot/);
    expect((await q(`select count(*)::int n from assignments where exam_id = $1`, [x])).rows[0].n).toBe(0);
  });

  it('a ground-floor need can never be given an upstairs seat', async () => {
    const x = await world();
    await expectDbError(seat(x, 'a1', 1, 4, { needsGround: true }), '23514', /assignments_need_ground_ck/);
    await seat(x, 'a1', 1, 2, { needsGround: true });
  });

  it('scribe units are limited too', async () => {
    const x = await world({ scribe: 1 });
    await seat(x, 'a1', 1, 3, { scribe: true });
    await expectDbError(seat(x, 'a2', 1, 4, { scribe: true }), '23514', /slots_scribe_assigned_ck/);
    expect((await slotRow(x)).scribe_assigned).toBe(1);
  });

  it('only active, known applicants are seated and versions only go up', async () => {
    const x = await world();
    await expectDbError(seat(x, 'ghost', 1, 3), '23514', /unknown or withdrawn/);
    await q(`update applicants set status = 'WITHDRAWN' where exam_id = $1 and candidate_id = 'a9'`, [x]);
    await expectDbError(seat(x, 'a9', 1, 3), '23514', /unknown or withdrawn/);

    await seat(x, 'a1', 1, 3, { version: 1 });
    await q(`delete from assignments where exam_id = $1 and candidate_id = 'a1'`, [x]);
    expect((await q(`select seat_version from applicants where exam_id = $1 and candidate_id = 'a1'`, [x])).rows[0].seat_version).toBe(1);
    await expectDbError(seat(x, 'a1', 1, 3, { version: 1 }), '23514', /newer assignment_version/); // replaying the old version is refused
    await seat(x, 'a1', 1, 4, { version: 2 });
    // an in-place move must carry a newer version as well
    await expectDbError(q(`update assignments set seat_no = 5 where exam_id = $1 and candidate_id = 'a1'`, [x]), '23514', /must increase/);
    await q(`update assignments set seat_no = 5, assignment_version = 3 where exam_id = $1 and candidate_id = 'a1'`, [x]);
  });

  it('capacity cannot shrink below what is in use, nor change the floor of a seat in use', async () => {
    const x = await world();
    await seat(x, 'a1', 1, 4);
    await expectDbError(q(`update centres set seats_per_shift = 3 where exam_id = $1`, [x]), '23514', /cannot shrink/);
    await expectDbError(q(`update slots set capacity = 3 where exam_id = $1 and shift = 1`, [x]), '23514');
    await q(`update centres set seats_per_shift = 4 where exam_id = $1`, [x]); // seat 4 still fits
    expect((await slotRow(x)).capacity).toBe(4);
    // the ground floor may not grow over a seat in use (seat 4 would silently become a ground seat)
    await expectDbError(q(`update centres set ground_seats = 4 where exam_id = $1`, [x]), '23514', /change floor/);
    await q(`update centres set ground_seats = 3, scribe_slots = 3 where exam_id = $1`, [x]);
    const s = (await q(`select ground_capacity, scribe_capacity from slots where exam_id = $1 and shift = 1`, [x])).rows[0];
    expect(s).toMatchObject({ ground_capacity: 3, scribe_capacity: 3 });
  });

  it('a centre can only be cancelled when empty, and then its capacity is 0 forever', async () => {
    const x = await world();
    await seat(x, 'a1', 1, 3);
    await expectDbError(q(`update centres set status = 'CANCELLED' where exam_id = $1`, [x]), '23514');
    await q(`delete from assignments where exam_id = $1`, [x]);
    await q(`update centres set status = 'CANCELLED', cancel_reason = 'flood' where exam_id = $1`, [x]);
    const c = (await q(`select seats_per_shift, ground_seats, scribe_slots from centres where exam_id = $1`, [x])).rows[0];
    expect(c).toMatchObject({ seats_per_shift: 0, ground_seats: 0, scribe_slots: 0 });
    const s = (await q(`select capacity, cancelled from slots where exam_id = $1`, [x])).rows;
    expect(s.every((r) => r.capacity === 0 && r.cancelled === true)).toBe(true);
    await expectDbError(seat(x, 'a2', 1, 1), '23514'); // nobody can be seated in it
    await expectDbError(q(`update centres set seats_per_shift = 10 where exam_id = $1`, [x]), '23514', /cancelled/);
    await expectDbError(q(`update centres set status = 'ACTIVE' where exam_id = $1`, [x]), '23514', /cancelled/);
    await expectDbError(q(`update slots set capacity = 5 where exam_id = $1 and shift = 1`, [x]), '23514');
    await expectDbError(q(`update slots set cancelled = false where exam_id = $1 and shift = 1`, [x]), '23514');
  });

  it('a candidate is never both seated and unallocated; seating removes the unallocated row', async () => {
    const x = await world();
    await seat(x, 'a1', 1, 3);
    await expectDbError(q(`insert into unallocated (exam_id, candidate_id, reason, run_id) values ($1, 'a1', 'CAPACITY', 'r')`, [x]), '23514', /holds a seat/);
    await q(`insert into unallocated (exam_id, candidate_id, reason, run_id) values ($1, 'a2', 'CAPACITY', 'r')`, [x]);
    await seat(x, 'a2', 1, 4);
    expect((await q(`select count(*)::int n from unallocated where exam_id = $1`, [x])).rows[0].n).toBe(0);
    await expectDbError(q(`insert into unallocated (exam_id, candidate_id, reason, run_id) values ($1, 'nobody', 'CAPACITY', 'r')`, [x]), '23514', /not an active applicant/);
  });

  it('a withdrawn applicant never comes back and cannot withdraw while seated', async () => {
    const x = await world();
    await seat(x, 'a1', 1, 3);
    await expectDbError(q(`update applicants set status = 'WITHDRAWN' where exam_id = $1 and candidate_id = 'a1'`, [x]), '23514', /release the seat/);
    await q(`delete from assignments where exam_id = $1 and candidate_id = 'a1'`, [x]);
    await q(`update applicants set status = 'WITHDRAWN' where exam_id = $1 and candidate_id = 'a1'`, [x]);
    await expectDbError(q(`update applicants set status = 'ACTIVE' where exam_id = $1 and candidate_id = 'a1'`, [x]), '23514', /cannot come back/);
  });

  it('TRUNCATE is refused because it would bypass the counters', async () => {
    await world();
    await expectDbError(q(`truncate assignments`), '0A000');
  });
});
