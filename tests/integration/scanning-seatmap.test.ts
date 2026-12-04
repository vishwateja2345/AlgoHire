import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { applyAttendance } from '../../services/scanning/attendance';
import { assignSeats, createHarness, makeSheet, newBatch, openItems, outboxEvents, releaseSeats, rolls, runJobs, uniqueExam, uploadSheet } from './scanning-helpers';
import type { Harness, Seat } from './scanning-helpers';

describe('scanning: roll number -> seat map from seat.assigned / seat.released', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  const seat = (examId: string, roll: string) => h.deps.pool.query(`select * from roll_map where exam_id = $1 and roll_no = $2`, [examId, roll]).then((r) => r.rows[0]);
  const mk = (rollNo: string, centreId: string, seatNo: number, v: number, candidateId = 'cand-1', shift = 1): Seat => ({ rollNo, candidateId, centreId, shift, seatNo, assignmentVersion: v });

  it('assignments apply only when newer: replays, duplicates and late older moves change nothing', async () => {
    const examId = uniqueExam('seat-ver');
    const [r] = rolls(1);
    await assignSeats(h, examId, [mk(r!, 'C-002', 9, 2)]); // the move arrives first
    await assignSeats(h, examId, [mk(r!, 'C-001', 5, 1)]); // the original assignment arrives late
    await assignSeats(h, examId, [mk(r!, 'C-002', 9, 2)]); // and the move again
    expect(await seat(examId, r!)).toMatchObject({ centre_id: 'C-002', seat_no: 9, assignment_version: 2, active: true });
    await assignSeats(h, examId, [mk(r!, 'C-003', 1, 3)]);
    expect(await seat(examId, r!)).toMatchObject({ centre_id: 'C-003', assignment_version: 3 });
  });

  it('a version-0 first assignment is applied (versions are not assumed to start at 1)', async () => {
    const examId = uniqueExam('seat-v0');
    const [r] = rolls(1);
    await assignSeats(h, examId, [mk(r!, 'C-001', 1, 0)]);
    expect(await seat(examId, r!)).toMatchObject({ active: true, assignment_version: 0 });
  });

  it('a release deactivates only the seat it names; a release for a seat the candidate already left is stale', async () => {
    const examId = uniqueExam('seat-rel');
    const [a, b] = rolls(2);
    await assignSeats(h, examId, [mk(a!, 'C-001', 5, 1, 'ca'), mk(b!, 'C-001', 6, 1, 'cb')]);
    await assignSeats(h, examId, [mk(a!, 'C-002', 9, 2, 'ca')]); // a moved
    await releaseSeats(h, examId, [mk(a!, 'C-001', 5, 1, 'ca')]); // late release of the OLD seat
    expect(await seat(examId, a!)).toMatchObject({ active: true, centre_id: 'C-002' });
    await releaseSeats(h, examId, [mk(b!, 'C-001', 6, 1, 'cb')]);
    expect(await seat(examId, b!)).toMatchObject({ active: false });
    await releaseSeats(h, examId, [mk(b!, 'C-001', 6, 1, 'cb')]); // duplicate
    expect(await seat(examId, b!)).toMatchObject({ active: false });
  });

  it('a release that overtakes its own assignment leaves a tombstone that swallows exactly that assignment; a later real assignment still applies', async () => {
    const examId = uniqueExam('seat-tomb');
    const [r] = rolls(1);
    await releaseSeats(h, examId, [mk(r!, 'C-001', 5, 1)]); // withdrawn...
    expect(await seat(examId, r!)).toMatchObject({ active: false, assignment_version: -1, release_seat: 'C-001/1/5' });
    await assignSeats(h, examId, [mk(r!, 'C-001', 5, 1)]); // ...and the assignment it releases arrives afterwards
    expect(await seat(examId, r!)).toMatchObject({ active: false, release_seat: null });
    await assignSeats(h, examId, [mk(r!, 'C-001', 5, 1)]); // a redelivery of the same assignment: version not newer, still nothing
    expect(await seat(examId, r!)).toMatchObject({ active: false });
    await assignSeats(h, examId, [mk(r!, 'C-001', 5, 2)]); // the candidate is reinstated and gets the very same seat back (new version)
    expect(await seat(examId, r!)).toMatchObject({ active: true, assignment_version: 2 });
  });

  it('a tombstone for another seat does not swallow an unrelated assignment', async () => {
    const examId = uniqueExam('seat-tomb2');
    const [r] = rolls(1);
    await releaseSeats(h, examId, [mk(r!, 'C-001', 5, 1)]);
    await assignSeats(h, examId, [mk(r!, 'C-009', 3, 4)]); // a different seat: a genuine new assignment
    expect(await seat(examId, r!)).toMatchObject({ active: true, centre_id: 'C-009', release_seat: null });
  });

  it('a seat released after the sheet was read flags the sheet NOT_ALLOCATED; re-allocating clears it', async () => {
    const examId = uniqueExam('seat-flag');
    const [r] = rolls(1);
    const s = mk(r!, 'C-001', 1, 1, randomUUID());
    await assignSeats(h, examId, [s]);
    await newBatch(h, examId, 'D01', 'B1', 1);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: makeSheet(r!, 1, 1) });
    await runJobs(h, { examId });
    expect(await openItems(h, examId)).toHaveLength(0);
    await releaseSeats(h, examId, [s]);
    expect((await openItems(h, examId)).map((i) => i.kind)).toEqual(['NOT_ALLOCATED']);
    expect(await outboxEvents(h, 'sheet.flagged', examId)).toHaveLength(1);
    await assignSeats(h, examId, [{ ...s, assignmentVersion: 2 }]);
    expect(await openItems(h, examId)).toHaveLength(0);
    expect(await outboxEvents(h, 'sheet.cleared', examId)).toHaveLength(1);
  });

  it('attendance entries use the current seat: after a move the new centre may report the candidate, the old one may not', async () => {
    const examId = uniqueExam('seat-att');
    const [r] = rolls(1);
    await assignSeats(h, examId, [mk(r!, 'C-001', 1, 1)]);
    await assignSeats(h, examId, [mk(r!, 'C-002', 1, 2)]);
    const old = await applyAttendance(h.deps, examId, { centreId: 'C-001', entries: [{ rollNo: r!, status: 'PRESENT', recordedAt: '2026-12-05T09:00:00.000Z' }] });
    expect(old.results[0]).toMatchObject({ result: 'REJECTED', reason: 'NOT_SEATED_AT_THIS_CENTRE' });
    const now = await applyAttendance(h.deps, examId, { centreId: 'C-002', entries: [{ rollNo: r!, status: 'PRESENT', recordedAt: '2026-12-05T09:00:00.000Z' }] });
    expect(now.results[0]!.result).toBe('APPLIED');
  });
});
