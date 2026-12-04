import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Rng } from '@ph/kernel';
import { applyAttendance } from '../../services/scanning/attendance';
import { coverage, invariants } from '../../services/scanning/coverage';
import { handleReadJob } from '../../services/scanning/reader';
import { assignSeats, count, createHarness, makeSheet, newBatch, openItems, outboxEvents, outboxJobs, releaseSeats, rolls, runJobs, seatsFor, sheetRow, sleep, uniqueExam, uploadSheet } from './scanning-helpers';
import type { Harness } from './scanning-helpers';

type Status = 'PRESENT' | 'ABSENT';
const at = (hhmm: string) => `2026-12-05T${hhmm}:00.000Z`;

describe('scanning: attendance from centres (last write wins by device time)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  const att = (examId: string) => h.deps.pool.query<{ roll_no: string; status: string; recorded_at: Date }>(`select roll_no, status, recorded_at from attendance where exam_id = $1 order by roll_no`, [examId]).then((r) => r.rows.map((x) => `${x.roll_no}:${x.status}@${x.recorded_at.toISOString()}`));
  const send = (examId: string, entries: Array<[string, Status, string]>, centreId = 'C-001') =>
    applyAttendance(h.deps, examId, { centreId, entries: entries.map(([rollNo, status, recordedAt]) => ({ rollNo, status, recordedAt })) });

  it('batches delivered hours late, shuffled, split and replayed converge to exactly the state of in-order delivery', async () => {
    const rng = new Rng('lww-convergence');
    const rollNos = rolls(40);
    const entries: Array<[string, Status, string]> = [];
    const expected = new Map<string, { status: Status; t: number }>();
    for (const r of rollNos) {
      const times = new Set<number>();
      while (times.size < rng.int(1, 4)) times.add(rng.int(0, 3000));
      for (const t of times) {
        const status: Status = rng.chance(0.5) ? 'PRESENT' : 'ABSENT';
        entries.push([r, status, new Date(Date.parse('2026-12-05T03:00:00Z') + t * 60_000).toISOString()]);
        if (!expected.has(r) || expected.get(r)!.t < t) expected.set(r, { status, t });
      }
    }
    const inOrder = uniqueExam('att-a');
    const chaos = uniqueExam('att-b');
    await assignSeats(h, inOrder, seatsFor(rollNos));
    await assignSeats(h, chaos, seatsFor(rollNos));

    await send(inOrder, [...entries].sort((a, b) => Date.parse(a[2]) - Date.parse(b[2])));

    const shuffled = rng.shuffle([...entries]);
    const batches: Array<Array<[string, Status, string]>> = [];
    for (let i = 0; i < shuffled.length; ) {
      const n = rng.int(1, 15);
      batches.push(shuffled.slice(i, i + n));
      i += n;
    }
    const delivery = [...batches, ...Array.from({ length: 6 }, () => rng.pick(batches))]; // some batches are resent
    for (const b of rng.shuffle(delivery)) await send(chaos, b);

    const a = await att(inOrder);
    const b = await att(chaos);
    expect(b).toEqual(a);
    expect(a).toEqual(rollNos.map((r) => `${r}:${expected.get(r)!.status}@${new Date(Date.parse('2026-12-05T03:00:00Z') + expected.get(r)!.t * 60_000).toISOString()}`));
  });

  it('ties on device time go to the later arrival', async () => {
    const examId = uniqueExam('att-tie');
    const [r] = rolls(1);
    await assignSeats(h, examId, seatsFor([r!]));
    await send(examId, [[r!, 'PRESENT', at('09:00')]]);
    const out = await send(examId, [[r!, 'ABSENT', at('09:00')]]);
    expect(out.results[0]!.result).toBe('APPLIED');
    expect((await att(examId))[0]).toContain('ABSENT');
  });

  it('only EFFECTIVE changes are announced (batch-shaped, 500 per event); stale, replayed and same-status entries are not', async () => {
    const examId = uniqueExam('att-events');
    const rollNos = rolls(1200);
    await assignSeats(h, examId, seatsFor(rollNos));
    const first = await send(examId, rollNos.map((r) => [r, 'PRESENT', at('09:00')]));
    expect(first).toMatchObject({ received: 1200, applied: 1200, stale: 0, rejected: 0 });
    let events = await outboxEvents<{ items: unknown[]; centreId: string }>(h, 'attendance.recorded', examId);
    expect(events.map((e) => e.payload.items.length)).toEqual([500, 500, 200]);
    expect(events.every((e) => e.payload.centreId === 'C-001')).toBe(true);

    const replay = await send(examId, rollNos.map((r) => [r, 'PRESENT', at('09:00')])); // the same batch again
    expect(replay).toMatchObject({ applied: 0, updated: 1200 }); // tie -> later arrival, but same status
    const older = await send(examId, rollNos.slice(0, 10).map((r) => [r, 'ABSENT', at('08:00')]));
    expect(older).toMatchObject({ applied: 0, stale: 10 });
    const newer = await send(examId, rollNos.slice(0, 10).map((r) => [r, 'PRESENT', at('11:00')]));
    expect(newer).toMatchObject({ applied: 0, updated: 10 });
    events = await outboxEvents(h, 'attendance.recorded', examId);
    expect(events).toHaveLength(3); // nothing new announced

    const flip = await send(examId, [[rollNos[0]!, 'ABSENT', at('12:00')]]);
    expect(flip.applied).toBe(1);
    events = await outboxEvents(h, 'attendance.recorded', examId);
    expect(events).toHaveLength(4);
    expect(events[3]!.payload).toMatchObject({ items: [{ rollNo: rollNos[0], status: 'ABSENT', recordedAt: '2026-12-05T12:00:00.000Z' }] });
  });

  it('entries for rolls not seated at the centre are rejected per entry while the rest of the request succeeds', async () => {
    const examId = uniqueExam('att-reject');
    const [a, b, c, d] = rolls(4);
    await assignSeats(h, examId, seatsFor([a!, b!], 'C-001'));
    await assignSeats(h, examId, seatsFor([c!], 'C-002').map((s) => ({ ...s, seatNo: 1 })));
    await assignSeats(h, examId, seatsFor([d!], 'C-001'));
    const released = seatsFor([d!], 'C-001');
    await releaseSeats(h, examId, [{ ...released[0]!, candidateId: (await h.deps.pool.query(`select candidate_id from roll_map where exam_id = $1 and roll_no = $2`, [examId, d!])).rows[0].candidate_id, seatNo: 1 }]);
    const out = await send(examId, [
      [a!, 'PRESENT', at('09:00')],
      [c!, 'PRESENT', at('09:00')], // seated at C-002
      ['SG26999999', 'PRESENT', at('09:00')], // unknown
      [d!, 'PRESENT', at('09:00')], // seat released
      [b!, 'PRESENT', 'not-a-date'],
    ]);
    expect(out.results.map((r) => `${r.rollNo}:${r.result}:${r.reason ?? ''}`)).toEqual([
      `${a}:APPLIED:`,
      `${c}:REJECTED:NOT_SEATED_AT_THIS_CENTRE`,
      'SG26999999:REJECTED:UNKNOWN_ROLL',
      `${d}:REJECTED:SEAT_RELEASED`,
      `${b}:REJECTED:INVALID_RECORDED_AT`,
    ]);
    expect(await att(examId)).toHaveLength(1);
  });

  it('scenario 15: attendance arrives hours late and out of order after the sheets; ABSENT candidates are flagged (not scored), flips back clear, and in-order delivery gives the same picture', async () => {
    const run = async (arrival: Array<'late' | 'early' | 'mid'>) => {
      const examId = uniqueExam('s15');
      const rollNos = rolls(30);
      await assignSeats(h, examId, seatsFor(rollNos));
      await newBatch(h, examId, 'D01', 'B1', 30);
      for (const [i, r] of rollNos.entries()) await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: makeSheet(r, 1, i), chunk: 8192 });
      await runJobs(h, { examId });
      expect(await count(h, `select 1 from sheets where exam_id = $1 and status = 'READ'`, [examId])).toBe(30);
      expect(await openItems(h, examId)).toHaveLength(0);

      const absent = rollNos.slice(0, 10);
      const batches = {
        mid: rollNos.map((r): [string, Status, string] => [r, 'PRESENT', at('09:00')]), // everybody present at 09:00
        early: absent.map((r): [string, Status, string] => [r, 'ABSENT', at('09:05')]), // 10 candidates leave / were absent at 09:05
        late: absent.slice(0, 5).map((r): [string, Status, string] => [r, 'PRESENT', at('10:30')]), // 5 of them were actually back at 10:30
      };
      for (const k of arrival) await send(examId, batches[k]);
      return { examId, rollNos, absent };
    };

    // the centre was offline: the latest device times arrive FIRST
    const a = await run(['late', 'early', 'mid']);
    const flagged = await openItems(h, a.examId, 'ABSENT_CONFLICT');
    expect(flagged.map((i) => i.roll_no).sort()).toEqual(a.absent.slice(5).sort()); // only the 5 that stayed absent
    const events = await outboxEvents<{ reason: string; rollNo: string }>(h, 'sheet.flagged', a.examId);
    expect(events.map((e) => e.payload.rollNo).sort()).toEqual(a.absent.slice(5).sort());
    expect(events.every((e) => e.payload.reason === 'ABSENT_CONFLICT')).toBe(true);
    expect(await outboxEvents(h, 'sheet.cleared', a.examId)).toHaveLength(0);
    expect(await count(h, `select 1 from sheets where exam_id = $1 and flag_announced`, [a.examId])).toBe(5);
    let cov = await coverage(h.deps, a.examId);
    expect(cov).toMatchObject({ presentCount: 25, absentCount: 5, flaggedOpen: 5, complete: false });

    // in-order delivery of the same facts ends in the very same picture
    const b = await run(['mid', 'early', 'late']);
    expect((await openItems(h, b.examId, 'ABSENT_CONFLICT')).map((i) => i.roll_no).sort()).toEqual(flagged.map((i) => i.roll_no).sort());
    expect((await att(b.examId)).map((x) => x.replace(/@.*/, ''))).toEqual((await att(a.examId)).map((x) => x.replace(/@.*/, '')));
    // (in order, the 5 that came back were flagged for a while and cleared by the later PRESENT)
    expect(await outboxEvents(h, 'sheet.cleared', b.examId)).toHaveLength(5);

    // a newer PRESENT for two of the flagged candidates clears their flags automatically
    const back = flagged.slice(0, 2).map((i) => i.roll_no);
    await send(a.examId, back.map((r) => [r, 'PRESENT', at('13:00')]));
    expect(await openItems(h, a.examId, 'ABSENT_CONFLICT')).toHaveLength(3);
    const cleared = await outboxEvents<{ rollNo: string }>(h, 'sheet.cleared', a.examId);
    expect(cleared.map((e) => e.payload.rollNo).sort()).toEqual([...back].sort());
    const resolved = await h.deps.pool.query(`select resolution from review_items where exam_id = $1 and kind = 'ABSENT_CONFLICT' and state = 'RESOLVED'`, [a.examId]);
    expect(resolved.rows).toHaveLength(2);
    expect(resolved.rows[0].resolution).toMatchObject({ auto: true, reason: 'ATTENDANCE_PRESENT' });
    // ...and flipping one of them to ABSENT again flags it again
    await send(a.examId, [[back[0]!, 'ABSENT', at('14:00')]]);
    expect(await openItems(h, a.examId, 'ABSENT_CONFLICT')).toHaveLength(4);
    expect(await outboxEvents(h, 'sheet.flagged', a.examId)).toHaveLength(6);
    cov = await coverage(h.deps, a.examId);
    expect(cov.flaggedOpen).toBe(4);
    expect((await invariants(h.deps, a.examId)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('a sheet being read while the candidate is concurrently marked ABSENT is never left READ and unflagged, whichever commits first', async () => {
    const rng = new Rng('write-skew');
    for (let round = 0; round < 30; round++) {
      const examId = uniqueExam('skew');
      const [roll] = rolls(1);
      await assignSeats(h, examId, seatsFor([roll!]));
      await send(examId, [[roll!, 'PRESENT', at('08:00')]]);
      await newBatch(h, examId, 'D01', 'B1', 1);
      await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: makeSheet(roll!, 1, round) });
      const job = (await outboxJobs(h, examId))[0]!.payload;
      await Promise.all([
        (async () => {
          await sleep(rng.int(0, 6));
          await handleReadJob(h.deps, job);
        })(),
        (async () => {
          await sleep(rng.int(0, 6));
          await send(examId, [[roll!, 'ABSENT', at('09:00')]]);
        })(),
      ]);
      const sheet = await sheetRow(h, examId, roll!);
      expect(sheet.status).toBe('READ');
      expect((await openItems(h, examId, 'ABSENT_CONFLICT')).length, `round ${round}`).toBe(1);
      expect(sheet.flag_announced).toBe(true);
      expect((await invariants(h.deps, examId)).checks.filter((c) => !c.ok), `round ${round}`).toEqual([]);
    }
  });

  it('a sheet being read while the candidate is concurrently marked PRESENT again ends cleared, never stuck flagged', async () => {
    const rng = new Rng('write-skew-2');
    for (let round = 0; round < 20; round++) {
      const examId = uniqueExam('skew2');
      const [roll] = rolls(1);
      await assignSeats(h, examId, seatsFor([roll!]));
      await send(examId, [[roll!, 'ABSENT', at('08:00')]]);
      await newBatch(h, examId, 'D01', 'B1', 1);
      await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: makeSheet(roll!, 1, round) });
      const job = (await outboxJobs(h, examId))[0]!.payload;
      await Promise.all([
        (async () => {
          await sleep(rng.int(0, 6));
          await handleReadJob(h.deps, job);
        })(),
        (async () => {
          await sleep(rng.int(0, 6));
          await send(examId, [[roll!, 'PRESENT', at('09:00')]]);
        })(),
      ]);
      expect((await sheetRow(h, examId, roll!)).status).toBe('READ');
      expect(await openItems(h, examId), `round ${round}`).toHaveLength(0);
      expect((await sheetRow(h, examId, roll!)).flag_announced, `round ${round}`).toBe(false);
    }
  });
});
