import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GATEWAY_ROUTES } from '@ph/contracts';
import { applyAttendance } from '../../services/scanning/attendance';
import { assignSeats, createHarness, releaseSeats, rolls, seatsFor, startApi, tokenFor, uniqueExam } from './scanning-helpers';
import type { Api, Harness } from './scanning-helpers';

type Status = 'PRESENT' | 'ABSENT';
const at = (hhmm: string) => `2026-12-05T${hhmm}:00.000Z`;

describe('scanning: the roll of a centre on exam day', () => {
  let h: Harness;
  let api: Api;
  beforeAll(async () => {
    h = await createHarness();
    api = await startApi(h);
  });
  afterAll(async () => {
    await api.close();
    await h.close();
  });

  const centre = (centreId: string) => tokenFor({ sub: `centre-${centreId}`, role: 'centre', centreId });
  const ops = tokenFor({ sub: 'ops-1', role: 'scanning_ops' });
  const reviewer = tokenFor({ sub: 'rev-1', role: 'reviewer' });
  const get = (examId: string, centreId: string, token: string, extra = '') => api.call('GET', `/api/v1/exams/${examId}/attendance/roll-call?centreId=${centreId}${extra}`, { token });
  const mark = (examId: string, entries: Array<[string, Status, string]>, centreId = 'C-001') =>
    applyAttendance(h.deps, examId, { centreId, entries: entries.map(([rollNo, status, recordedAt]) => ({ rollNo, status, recordedAt })) });

  it('lists every active seat of the centre with its attendance, and totals per shift', async () => {
    const x = uniqueExam('roll');
    const rs = rolls(6);
    await assignSeats(h, x, seatsFor(rs, 'C-001', (i) => (i < 4 ? 1 : 2)));
    await assignSeats(h, x, seatsFor(rolls(2, 100), 'C-002'));
    await mark(x, [[rs[0]!, 'PRESENT', at('09:01')], [rs[1]!, 'PRESENT', at('09:02')], [rs[2]!, 'ABSENT', at('09:30')], [rs[4]!, 'PRESENT', at('14:05')]]);

    const r = await get(x, 'C-001', centre('C-001'));
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.body.shifts).toEqual([
      { shift: 1, seats: 4, present: 2, absent: 1, notMarked: 1 },
      { shift: 2, seats: 2, present: 1, absent: 0, notMarked: 1 },
    ]);
    expect(r.body.rows.map((row: { rollNo: string; status: string | null }) => [row.rollNo, row.status])).toEqual([
      [rs[0], 'PRESENT'], [rs[1], 'PRESENT'], [rs[2], 'ABSENT'], [rs[3], null], [rs[4], 'PRESENT'], [rs[5], null],
    ]);
    expect(r.body.rows[0]).toEqual({ rollNo: rs[0], seatNo: 1, shift: 1, status: 'PRESENT', recordedAt: at('09:01') });
    expect(r.body.rows[3]).toMatchObject({ status: null, recordedAt: null });
    // only roll numbers and seats leave the service
    for (const row of r.body.rows) expect(Object.keys(row).sort()).toEqual(['recordedAt', 'rollNo', 'seatNo', 'shift', 'status']);
  });

  it('a seat that was released is not listed, and the shift filter narrows the roll', async () => {
    const x = uniqueExam('roll-rel');
    const seats = seatsFor(rolls(4), 'C-001', (i) => (i % 2) + 1);
    await assignSeats(h, x, seats);
    await releaseSeats(h, x, [seats[0]!]);
    const all = await get(x, 'C-001', ops);
    expect(all.body.rows.map((row: { rollNo: string }) => row.rollNo)).toEqual([seats[2]!.rollNo, seats[1]!.rollNo, seats[3]!.rollNo]);
    const two = await get(x, 'C-001', ops, '&shift=2');
    expect(two.body.shifts).toEqual([{ shift: 2, seats: 2, present: 0, absent: 0, notMarked: 2 }]);
    expect(two.body.rows.every((row: { shift: number }) => row.shift === 2)).toBe(true);
  });

  it('an attendance record counts only while it describes the current seat: a candidate moved to another centre is "not marked" there', async () => {
    const x = uniqueExam('roll-move');
    const [r1, r2] = rolls(2);
    const first = seatsFor([r1!, r2!], 'C-001');
    await assignSeats(h, x, first);
    await mark(x, [[r1!, 'PRESENT', at('09:00')]]);
    expect((await get(x, 'C-001', ops)).body.shifts[0]).toMatchObject({ present: 1, notMarked: 1 });
    // the candidate is reseated at C-002 (a newer assignment) after having been marked at C-001
    await assignSeats(h, x, [{ ...first[0]!, centreId: 'C-002', seatNo: 7, assignmentVersion: 2 }]);
    expect((await get(x, 'C-001', ops)).body.rows.map((row: { rollNo: string }) => row.rollNo)).toEqual([r2]);
    const there = await get(x, 'C-002', ops);
    expect(there.body.rows).toEqual([{ rollNo: r1, seatNo: 7, shift: 1, status: null, recordedAt: null }]);
  });

  it('a centre may read its own roll only; scanning operations and reviewers may read any; others may not read at all', async () => {
    const x = uniqueExam('roll-auth');
    await assignSeats(h, x, seatsFor(rolls(2)));
    const path = `/api/v1/exams/${x}/attendance/roll-call?centreId=C-001`;
    expect((await api.call('GET', path)).status).toBe(401);
    expect((await get(x, 'C-001', centre('C-001'))).status).toBe(200);
    expect((await get(x, 'C-001', centre('C-002'))).status).toBe(403);
    expect((await get(x, 'C-001', ops)).status).toBe(200);
    expect((await get(x, 'C-001', reviewer)).status).toBe(200);
    expect((await get(x, 'C-001', tokenFor({ sub: 'c1', role: 'candidate' }))).status).toBe(403);
    expect((await get(x, 'C-001', tokenFor({ sub: 'h1', role: 'hub', hubId: 'D01' }))).status).toBe(403);
    expect((await api.call('GET', `/api/v1/exams/${x}/attendance/roll-call`, { token: ops })).status).toBe(400); // the centre is required
    expect((await api.call('GET', `/api/v1/exams/${x}/attendance/roll-call?centreId=C-001&shift=0`, { token: ops })).status).toBe(400);
  });

  it('an unknown centre has an empty roll, and the gateway sends the roll call to scanning and the check-in decision to lookup', async () => {
    const x = uniqueExam('roll-none');
    const r = await get(x, 'C-404', ops);
    expect(r.body).toEqual({ examId: x, centreId: 'C-404', shifts: [], rows: [] });
    const service = (path: string) => GATEWAY_ROUTES.find((g) => g.match.test(path))?.service;
    expect(service(`/api/v1/exams/${x}/attendance/roll-call?centreId=C-001`)).toBe('scanning');
    expect(service(`/api/v1/exams/${x}/attendance`)).toBe('scanning');
    expect(service(`/api/v1/exams/${x}/checkin/verify`)).toBe('lookup');
    expect(service(`/api/v1/exams/${x}/checkin/centre/C-001`)).toBe('lookup');
  });
});
