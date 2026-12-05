/* Exam-day check-in in mock mode: the centre's facts, the check of a card at the door, and the roll call of the centre.
   It reads and writes the attendance record the scanning desk uses (`w.attendance`), so a candidate checked in here is present there.
   Every centre seats 150 candidates, 50 to a shift: roll number SG26 + (centre number + 450 x k), as the attendance mock expects. */
import { W } from './state';
import { bad, err, iso, reg } from './core';
import type { Ctx } from './core';
import { worldOf } from './console-b-world';
import { cardToken } from './results';
import { SHIFT_DEFS, centreById, centres, examById } from './world';

const EX = '/api/v1/exams/:examId';
const CENTRES = 450;
const SEATED = 150;

const shiftOf = (k: number): number => ((k + 1) % 3) + 1;
const seatOf = (k: number): number => Math.floor(k / 3) + 1;
const rollOf = (centreN: number, k: number): string => `SG26${String(centreN + CENTRES * k).padStart(6, '0')}`;
const numberOfCentre = (id: string): number => Number(/^C-(\d+)$/.exec(id)?.[1] ?? 0);

function seatOfRoll(rollNo: string): { centreN: number; k: number } | null {
  const n = Number(/^SG26(\d{6})$/.exec(rollNo.trim().toUpperCase())?.[1] ?? 0);
  if (!n) return null;
  const k = Math.floor((n - 1) / CENTRES);
  return k < SEATED ? { centreN: ((n - 1) % CENTRES) + 1, k } : null;
}

const shiftFacts = (id: number) => {
  const s = SHIFT_DEFS.find((x) => x.id === id) ?? SHIFT_DEFS[1]!;
  return { id: s.id, label: s.label, date: s.date, startTime: s.startTime, endTime: s.endTime };
};

function own(c: Ctx, centreId: string): void {
  if (c.session?.role === 'centre' && c.session.centreId !== centreId) throw err(403, 'FORBIDDEN', 'this account may only act for its own centre', undefined, c.traceId);
}

const centreCard = (id: string) => {
  const ce = centreById(id);
  return ce ? { id: ce.centreId, name: ce.name, district: ce.district } : { name: 'Another centre', district: '' };
};

type Decision = 'ADMIT' | 'WRONG_CENTRE' | 'WRONG_SHIFT' | 'REPLACED' | 'WITHDRAWN' | 'NOT_RECOGNISED';
const SAYS: Record<Decision, string> = {
  ADMIT: 'This admit card is genuine and current for this centre and shift.',
  WRONG_CENTRE: 'This admit card is for another centre.',
  WRONG_SHIFT: 'This admit card is for another shift.',
  REPLACED: 'This admit card was replaced by a newer one.',
  WITHDRAWN: 'This admit card was cancelled.',
  NOT_RECOGNISED: 'This code is not a recognised admit card for this examination.',
};
const answer = (examId: string, decision: Decision, more: Record<string, unknown> = {}) => ({ examId, decision, admit: decision === 'ADMIT', message: SAYS[decision], ...more });

/** the demo candidate's card at centre C-001 (roll SG26000001, seat 1, Shift 2): the one the candidate portal shows */
const MINE = { centreN: 1, k: 0 };

reg('GET', `${EX}/checkin/centre/:centreId`, ['centre', 'scanning_ops'], (c) => {
  const id = c.params.centreId!;
  own(c, id);
  const ce = centreById(id);
  const exam = examById(c.examId);
  if (!ce || !exam) throw err(404, 'CENTRE_NOT_FOUND', 'No such exam centre.', undefined, c.traceId);
  return { examId: c.examId, centre: { id: ce.centreId, name: ce.name, district: ce.district, address: ce.address }, exam: { name: exam.name, shifts: exam.shifts.map((s) => shiftFacts(s.id)) } };
});

reg('POST', `${EX}/checkin/verify`, ['centre', 'scanning_ops'], (c) => {
  const b = c.body as { centreId?: string; shift?: number; token?: string; rollNo?: string };
  if (!b.centreId || !!b.token === !!b.rollNo) throw bad('Send the centre and either a card or a roll number.');
  own(c, b.centreId);
  const here = numberOfCentre(b.centreId);
  const centre = centreCard(b.centreId);
  const seated = (rollNo: string, k: number, cardShift: number) => ({ rollNo, seatNo: seatOf(k), cardVersion: W.cardVersion, centre, shift: shiftFacts(cardShift) });

  if (b.rollNo) {
    const at = seatOfRoll(b.rollNo);
    if (!at || at.centreN !== here) return answer(c.examId, 'NOT_RECOGNISED', { message: 'This roll number is not seated at this centre.' });
    const rollNo = rollOf(at.centreN, at.k);
    return b.shift && b.shift !== shiftOf(at.k) ? answer(c.examId, 'WRONG_SHIFT', seated(rollNo, at.k, shiftOf(at.k))) : answer(c.examId, 'ADMIT', seated(rollNo, at.k, shiftOf(at.k)));
  }

  const code = (b.token ?? '').toLowerCase();
  const issued = Array.from({ length: W.cardVersion }, (_, i) => i + 1).find((v) => code === cardToken(v) || code === cardToken(v).slice(0, 22) + cardToken(v).slice(24));
  const mine = here === MINE.centreN;
  if (code.startsWith('valid') || issued === W.cardVersion) {
    if (!mine) return answer(c.examId, 'WRONG_CENTRE', { centre: centreCard('C-001'), shift: shiftFacts(shiftOf(MINE.k)) });
    const sh = shiftOf(MINE.k);
    return b.shift && b.shift !== sh ? answer(c.examId, 'WRONG_SHIFT', seated(rollOf(1, 0), 0, sh)) : answer(c.examId, 'ADMIT', seated(rollOf(1, 0), 0, sh));
  }
  if (code.startsWith('replaced') || (issued !== undefined && issued < W.cardVersion)) {
    return answer(c.examId, 'REPLACED', { reason: 'SEAT_CHANGED', invalidatedAt: iso(), ...(mine ? { rollNo: rollOf(1, 0), seatNo: seatOf(0) } : {}), centre: centreCard('C-001') });
  }
  if (code.startsWith('withdrawn')) return answer(c.examId, 'WITHDRAWN', { reason: 'WITHDRAWN', invalidatedAt: iso(), ...(mine ? { rollNo: rollOf(1, 2), seatNo: seatOf(2) } : {}) });
  if (code.startsWith('wrongcentre')) return answer(c.examId, 'WRONG_CENTRE', { centre: centreCard(here === 2 ? 'C-003' : 'C-002'), shift: shiftFacts(1) });
  if (code.startsWith('wrongshift')) {
    const other = b.shift === 3 ? 1 : 3; // a card for another shift than the one being checked in
    return answer(c.examId, 'WRONG_SHIFT', seated(rollOf(here, 2), 2, other));
  }
  return answer(c.examId, 'NOT_RECOGNISED');
});

reg('GET', `${EX}/attendance/roll-call`, ['centre', 'scanning_ops', 'reviewer'], (c) => {
  const centreId = c.query.get('centreId') ?? '';
  if (!centreId) throw bad('centreId is required');
  own(c, centreId);
  const ce = centres().find((x) => x.centreId === centreId);
  if (!ce) throw err(404, 'CENTRE_NOT_FOUND', 'No such exam centre.', undefined, c.traceId);
  const w = worldOf(c.examId);
  const n = numberOfCentre(centreId);
  const only = Number(c.query.get('shift')) || null;
  const rows = Array.from({ length: SEATED }, (_, k) => {
    const rollNo = rollOf(n, k);
    const rec = w.attendance.get(rollNo);
    return { rollNo, seatNo: seatOf(k), shift: shiftOf(k), status: rec?.status ?? null, recordedAt: rec ? iso(rec.at) : null };
  })
    .filter((r) => !only || r.shift === only)
    .sort((a, b) => a.shift - b.shift || Number(a.seatNo) - Number(b.seatNo));
  const shifts = [1, 2, 3]
    .filter((s) => !only || s === only)
    .map((shift) => {
      const mine = rows.filter((r) => r.shift === shift);
      const present = mine.filter((r) => r.status === 'PRESENT').length;
      const absent = mine.filter((r) => r.status === 'ABSENT').length;
      return { shift, seats: mine.length, present, absent, notMarked: mine.length - present - absent };
    });
  return { examId: c.examId, centreId, shifts, rows };
});
