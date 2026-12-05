import { describe, expect, it } from 'vitest';
import {
  addRecent,
  applyPatch,
  emptyLog,
  enqueue,
  isUnavailable,
  markWords,
  measureOffset,
  notMarkedRows,
  parseEntry,
  parseLog,
  pickShift,
  searchRows,
  shiftPhase,
  syncPending,
  totalsFor,
  verdictOf,
} from '../../web/src/lib/checkin';
import type { AttendanceAnswer, AttendanceEntry, Pending, RollCall, ShiftFacts, SyncDeps, VerifyBody } from '../../web/src/lib/checkin';

const token = 'AbCdEfGhIjKlMnOpQrStUvwx.Yz0123456789-A';
const shifts: ShiftFacts[] = [
  { id: 1, label: 'Shift 1', date: '2027-02-02', startTime: '09:30', endTime: '12:30' },
  { id: 2, label: 'Shift 2', date: '2027-02-02', startTime: '14:30', endTime: '17:30' },
  { id: 3, label: 'Shift 3', date: '2027-02-03', startTime: '09:30', endTime: '12:30' },
];
const ist = (date: string, hhmm: string): number => Date.parse(`${date}T${hhmm}:00+05:30`);

describe('reading an entry', () => {
  it('takes a card link or code as a card and anything else as a roll number', () => {
    expect(parseEntry(`https://example.test/v/${token}?x=1`)).toEqual({ ok: true, entry: { kind: 'card', token } });
    expect(parseEntry(`  ${token.slice(0, 24)} ${token.slice(24)} `)).toEqual({ ok: true, entry: { kind: 'card', token } });
    expect(parseEntry(' sg26 000001 ')).toEqual({ ok: true, entry: { kind: 'roll', rollNo: 'SG26000001' } });
  });

  it('refuses what is neither, and accepts fixture codes only when asked', () => {
    expect(parseEntry('   ')).toMatchObject({ ok: false, empty: true });
    expect(parseEntry('https://example.test/somewhere')).toMatchObject({ ok: false, empty: false });
    expect(parseEntry('not a roll!')).toMatchObject({ ok: false, empty: false });
    expect(parseEntry('replaced-demo-token').ok && (parseEntry('replaced-demo-token') as { entry: { kind: string } }).entry.kind).toBe('roll');
    expect(parseEntry('replaced-demo-token', true)).toEqual({ ok: true, entry: { kind: 'card', token: 'replaced-demo-token' } });
  });
});

describe('the exam clock and the shift', () => {
  it('measures the offset at the middle of the request, and ignores an answer without a time', () => {
    const offset = measureOffset('2027-02-02T09:00:10.000Z', Date.parse('2027-02-02T09:00:00.000Z'), Date.parse('2027-02-02T09:00:02.000Z'));
    expect(offset).toBe(9_000);
    expect(measureOffset(undefined, 0, 0)).toBeNull();
    expect(measureOffset('not a time', 0, 0)).toBeNull();
  });

  it('opens on the shift that is running, else the next one, else the last', () => {
    expect(pickShift(shifts, ist('2027-02-02', '10:00'))).toBe(1);
    expect(pickShift(shifts, ist('2027-02-02', '13:00'))).toBe(2);
    expect(pickShift(shifts, ist('2027-01-01', '08:00'))).toBe(1);
    expect(pickShift(shifts, ist('2027-02-05', '08:00'))).toBe(3);
    expect(pickShift(shifts, ist('2027-02-02', '10:00'), [2, 3])).toBe(2);
    expect(pickShift([], 0)).toBeNull();
    expect(shiftPhase(shifts[1]!, ist('2027-02-02', '17:30'))).toBe('ended');
  });
});

describe('the roll of the centre', () => {
  const call: RollCall = {
    centreId: 'C-001',
    shifts: [{ shift: 2, seats: 3, present: 1, absent: 0, notMarked: 2 }],
    rows: [
      { rollNo: 'SG26000001', seatNo: 1, shift: 2, status: 'PRESENT', recordedAt: '2027-02-02T09:11:00.000Z' },
      { rollNo: 'SG26000451', seatNo: 2, shift: 2, status: null, recordedAt: null },
      { rollNo: 'SG26000901', seatNo: 12, shift: 2, status: null, recordedAt: null },
      { rollNo: 'SG26001351', seatNo: 1, shift: 1, status: null, recordedAt: null },
    ],
  };
  it('lists who is not checked in for the chosen shift and finds them by roll or seat', () => {
    expect(notMarkedRows(call, 2).map((r) => r.rollNo)).toEqual(['SG26000451', 'SG26000901']);
    expect(searchRows(notMarkedRows(call, 2), 'sg26 0009').map((r) => r.rollNo)).toEqual(['SG26000901']);
    expect(searchRows(notMarkedRows(call, 2), '12').map((r) => r.rollNo)).toEqual(['SG26000901']);
    expect(totalsFor(call, 2)).toMatchObject({ seats: 3, present: 1, notMarked: 2 });
    expect(totalsFor(call, 1)).toMatchObject({ seats: 1, present: 0, notMarked: 1 });
  });
});

describe('what a decision says', () => {
  const here = { id: 'C-001', name: 'Tirupati Engineering College 1', district: 'D01' };
  const s2 = shifts[1]!;
  const bodies: VerifyBody[] = [
    { decision: 'ADMIT', admit: true, rollNo: 'SG26000001', seatNo: 1, centre: here, shift: s2 },
    { decision: 'WRONG_CENTRE', admit: false, centre: { name: 'Government Polytechnic 2', district: 'D02' }, shift: s2 },
    { decision: 'WRONG_SHIFT', admit: false, rollNo: 'SG26000001', seatNo: 1, centre: here, shift: s2 },
    { decision: 'REPLACED', admit: false, rollNo: 'SG26000001', seatNo: 1, reason: 'SEAT_CHANGED', centre: here },
    { decision: 'WITHDRAWN', admit: false, reason: 'WITHDRAWN' },
    { decision: 'NOT_RECOGNISED', admit: false },
    { decision: 'SOMETHING_NEW' as never, admit: false },
  ];

  it('writes every decision in plain words, never a raw code', () => {
    for (const b of bodies) {
      const v = verdictOf(b, { kind: 'card', token });
      const text = [v.headline, v.reason, v.next, v.short, ...v.where].join(' ');
      expect(text, b.decision).not.toMatch(/[A-Z]+_[A-Z]+|\bD0\d\b/);
      expect(text).not.toContain(token);
      expect(v.admit).toBe(b.decision === 'ADMIT');
      expect(v.headline).toBe(b.decision === 'ADMIT' ? 'Admit' : 'Do not admit');
    }
  });

  it('names the other centre only for a card of another centre, with its district in words', () => {
    const wrong = verdictOf(bodies[1]!, { kind: 'card', token });
    expect(wrong.reason).toBe('This admit card is for Government Polytechnic 2, Chittoor, not for this centre.');
    expect(wrong.rollNo).toBeUndefined();
    expect(verdictOf({ ...bodies[1]!, centre: { name: 'Chittoor Degree College 2', district: 'D02' } }, { kind: 'card', token }).reason).toBe('This admit card is for Chittoor Degree College 2, not for this centre.');
    expect(verdictOf(bodies[2]!, { kind: 'card', token }, { shiftLabel: 'Shift 1' }).reason).toContain('not for Shift 1');
    expect(verdictOf(bodies[3]!, { kind: 'card', token }).reason).toContain('because the seat or centre changed');
  });

  it('tells a roll number that is not seated here apart from a code nobody knows', () => {
    expect(verdictOf(bodies[5]!, { kind: 'roll', rollNo: 'SG26999999' }).reason).toBe('This roll number is not seated at this centre.');
    expect(verdictOf(bodies[5]!, { kind: 'card', token }).reason).toContain('not a recognised admit card');
  });

  it('says what happened to the attendance of one candidate', () => {
    const at = ist('2027-02-02', '14:41');
    expect(markWords('APPLIED', 'PRESENT', at)).toEqual({ text: 'Marked present at 14:41.', done: true });
    expect(markWords('UPDATED', 'PRESENT', at).text).toBe('Already marked present.');
    expect(markWords('STALE', 'PRESENT', at).done).toBe(false);
    expect(markWords('REJECTED', 'PRESENT', at, 'SEAT_RELEASED').text).toBe('Not recorded. The seat of this roll number was released.');
  });
});

describe('a connection that is gone', () => {
  it('is told from a request the service refused', () => {
    expect(isUnavailable(new TypeError('Failed to fetch'))).toBe(true);
    expect(isUnavailable({ status: 0 })).toBe(true);
    expect(isUnavailable({ status: 503 })).toBe(true);
    expect(isUnavailable({ status: 403 })).toBe(false);
    expect(isUnavailable({ status: 400 })).toBe(false);
    expect(isUnavailable({ status: 400 }, false)).toBe(true);
  });
});

describe('check-ins kept on the device', () => {
  const card = (id: string, at: number, t = token): Pending => ({ id, kind: 'card', token: t, at, shift: 2 });
  const roll = (id: string, rollNo: string, at: number): Pending => ({ id, kind: 'roll', rollNo, at, shift: 2 });

  it('keeps one entry for the same card or roll number, with the later time', () => {
    let log = emptyLog();
    log = enqueue(log, roll('a', 'SG26000001', 1_000)).log;
    const again = enqueue(log, roll('b', 'SG26000001', 5_000));
    const earlier = enqueue(again.log, roll('c', 'SG26000001', 2_000));
    expect(again.id).toBe('a');
    expect(earlier.log.pending).toEqual([{ id: 'a', kind: 'roll', rollNo: 'SG26000001', at: 5_000, shift: 2 }]);
    expect(enqueue(earlier.log, card('d', 6_000)).log.pending).toHaveLength(2);
  });

  it('survives a reload and reads a damaged copy as far as it can', () => {
    let log = enqueue(emptyLog(), card('a', 1_000)).log;
    log = addRecent(log, { id: 'r1', at: 1_000, text: 'Saved on this device', entryId: 'a' });
    expect(parseLog(JSON.stringify(log))).toEqual(log);
    expect(parseLog('{broken')).toEqual(emptyLog());
    expect(parseLog(JSON.stringify({ pending: [{ id: 'x' }, { id: 'y', kind: 'roll', rollNo: 'SG26000001', at: 7 }], recent: 'no' }))).toEqual({ ...emptyLog(), pending: [{ id: 'y', kind: 'roll', rollNo: 'SG26000001', at: 7 }] });
  });

  function deps(over: Partial<SyncDeps> & { decisions?: Record<string, VerifyBody>; refused?: Record<string, string> } = {}) {
    const posted: AttendanceEntry[][] = [];
    const base: SyncDeps = {
      verify: async (p) => over.decisions?.[p.token ?? p.rollNo ?? ''] ?? { decision: 'ADMIT', admit: true, rollNo: p.rollNo ?? 'SG26000001', seatNo: 1 },
      post: async (entries): Promise<AttendanceAnswer> => {
        posted.push(entries);
        return { results: entries.map((e) => ({ rollNo: e.rollNo, result: over.refused?.[e.rollNo] ? 'REJECTED' : 'APPLIED', reason: over.refused?.[e.rollNo] })) };
      },
      unavailable: (e) => isUnavailable(e),
    };
    return { posted, deps: { ...base, ...over, verify: over.verify ?? base.verify, post: over.post ?? base.post } as SyncDeps };
  }

  it('sends a card only once it is admitted, with the time it was made, and a duplicate once', async () => {
    let log = emptyLog();
    log = enqueue(log, card('a', ist('2027-02-02', '14:41'))).log;
    log = enqueue(log, roll('b', 'SG26000001', ist('2027-02-02', '14:44'))).log;
    log = addRecent(log, { id: 'r1', at: 1, text: 'Saved on this device', entryId: 'a' });
    const { posted, deps: d } = deps({ decisions: { [token]: { decision: 'ADMIT', admit: true, rollNo: 'SG26000001', seatNo: 1 } } });
    const patch = await syncPending(log.pending, d);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual([{ rollNo: 'SG26000001', status: 'PRESENT', recordedAt: new Date(ist('2027-02-02', '14:44')).toISOString() }]);
    expect(patch).toMatchObject({ sent: 1, stopped: false });
    const next = applyPatch(log, patch);
    expect(next.pending).toEqual([]);
    expect(next.attention).toEqual([]);
    expect(next.recent[0]).toMatchObject({ text: 'Marked present', rollNo: 'SG26000001' });
  });

  it('turns a card that is not admitted, and a record attendance refuses, into rows that need attention', async () => {
    let log = emptyLog();
    log = enqueue(log, card('a', 1_000)).log;
    log = enqueue(log, roll('b', 'SG26000451', 2_000)).log;
    const { posted, deps: d } = deps({ decisions: { [token]: { decision: 'REPLACED', admit: false, reason: 'REISSUED' } }, refused: { SG26000451: 'SEAT_RELEASED' } });
    const next = applyPatch(log, await syncPending(log.pending, d));
    expect(posted).toHaveLength(1);
    expect(next.pending).toEqual([]);
    expect(next.attention.map((a) => a.reason)).toEqual(
      expect.arrayContaining(['This admit card was replaced because a new card was issued and is no longer valid. Not marked present.', 'The seat of this roll number was released. Not marked present.']),
    );
    expect(next.attention.some((a) => /[A-Z]+_[A-Z]+/.test(a.reason))).toBe(false);
  });

  it('keeps everything saved when the connection is still gone, and records nothing', async () => {
    const log = enqueue(enqueue(emptyLog(), roll('a', 'SG26000001', 1_000)).log, roll('b', 'SG26000451', 2_000)).log;
    const { posted, deps: d } = deps({ verify: async () => Promise.reject(Object.assign(new Error('x'), { status: 0 })) });
    const patch = await syncPending(log.pending, d);
    expect(patch).toMatchObject({ done: [], stopped: true, sent: 0 });
    expect(posted).toEqual([]);
    expect(applyPatch(log, patch).pending).toHaveLength(2);
  });

  it('leaves a check-in saved when only the sending failed, so a retry sends it again', async () => {
    const log = enqueue(emptyLog(), roll('a', 'SG26000001', 1_000)).log;
    const { deps: d } = deps({ post: async () => Promise.reject({ status: 503 }) });
    const patch = await syncPending(log.pending, d);
    expect(patch).toMatchObject({ done: [], stopped: true });
    const retry = deps();
    const second = await syncPending(applyPatch(log, patch).pending, retry.deps);
    expect(retry.posted[0]).toEqual([{ rollNo: 'SG26000001', status: 'PRESENT', recordedAt: new Date(1_000).toISOString() }]);
    expect(applyPatch(log, second).pending).toEqual([]);
  });

  it('does not touch check-ins made while it was sending', async () => {
    const log = enqueue(emptyLog(), roll('a', 'SG26000001', 1_000)).log;
    const { deps: d } = deps();
    const patch = await syncPending(log.pending, d);
    const during = enqueue(log, roll('b', 'SG26000451', 9_000)).log;
    expect(applyPatch(during, patch).pending.map((p) => p.id)).toEqual(['b']);
  });
});
