import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '@ph/contracts';
import type { Envelope } from '@ph/contracts';
import { mintToken } from '../../services/lookup/tokens';
import { cardInvalidated, cardIssued, centre, cid, env, invalidatedItem, issuedItem, roll, shiftInfo, tokenOf } from '../unit/lookup-fixtures';
import { startHarness } from './lookup-harness';
import type { Harness } from './lookup-harness';

const LIVE = [QUEUES.lookupCards, QUEUES.lookupResults, QUEUES.lookupTimeline];
let h: Harness;
beforeAll(async () => void (h = await startHarness()), 60_000);
afterAll(async () => void (await h.close()));

/** Delivers an event the way the broker would: to every lookup queue that binds its type. */
async function live(e: Envelope): Promise<void> {
  for (const q of LIVE) if ((q.bindings as string[]).includes(e.type)) await h.deliver(q, e);
}

const at = (centreId: string) => ({ role: 'centre' as const, sub: `desk-${centreId}`, centreId });
const verify = (x: string, body: unknown, who: Parameters<Harness['call']>[2] = at('C-001')) => h.call('POST', `/api/v1/exams/${x}/checkin/verify`, { ...who, body });

/** An exam with two centres, two shifts and these cards: 1 at C-001 shift 1; 2 at C-001 shift 2; 3 at C-002 shift 1; 4 at C-001 shift 1. */
async function world(): Promise<string> {
  const x = h.exam();
  await live(env('exam.created', x, { name: 'Combined Recruitment Examination', shortName: 'CRE', year: 2027, shifts: [shiftInfo(1), shiftInfo(2)], applicationOpensAt: 'a', applicationClosesAt: 'b', feePaise: 50_000, objectionFeePaise: 10_000, questionsPerShift: 150, options: ['A', 'B', 'C', 'D'], marking: { correct: 100, wrong: -25, blank: 0 } }));
  await live(env('centre.upserted', x, { items: [1, 2].map((k) => ({ centreId: `C-00${k}`, name: `Govt College ${k}`, district: 'Tirupati', address: `${k} Main Rd`, seatsPerShift: 500, groundSeats: 10, scribeSlots: 5, status: 'ACTIVE' })) }));
  await live(cardIssued(x, [issuedItem(1, 1, { centre: centre(1), shift: shiftInfo(1), seatNo: 11 }), issuedItem(2, 1, { centre: centre(1), shift: shiftInfo(2), seatNo: 12 }), issuedItem(3, 1, { centre: centre(2), shift: shiftInfo(1), seatNo: 31 }), issuedItem(4, 1, { centre: centre(1), shift: shiftInfo(1), seatNo: 14 })]));
  return x;
}

describe('exam-day check-in: the decision at the door over HTTP', () => {
  it('admits a valid card by its QR token and by a typed roll number, and shows only what the printed card shows', async () => {
    const x = await world();
    const byToken = await verify(x, { centreId: 'C-001', shift: 1, token: tokenOf(1, 1) });
    expect(byToken.status).toBe(200);
    expect(byToken.headers.get('cache-control')).toBe('no-store');
    expect(byToken.body).toMatchObject({ examId: x, decision: 'ADMIT', admit: true, rollNo: roll(1), seatNo: 11, cardVersion: 1, centre: { id: 'C-001', name: 'Govt College 1' }, shift: { id: 1, label: 'Shift 1' } });
    const typed = await verify(x, { centreId: 'C-001', shift: 1, rollNo: `  ${roll(1).toLowerCase()} ` });
    expect(typed.body).toEqual(byToken.body);
    // no personal data, no accommodations, no internal ids in an answer
    const json = JSON.stringify(byToken.body);
    for (const leak of [cid(1), 'accommodations', 'groundFloor', 'objectKey', 'token']) expect(json).not.toContain(leak);
    expect((await h.call('POST', `/api/v1/exams/${x}/checkin/verify`, { role: 'scanning_ops', body: { centreId: 'C-001', token: tokenOf(1, 1) } })).body.decision).toBe('ADMIT');
  });

  it('refuses the wrong shift and the wrong centre, and the wrong centre learns nothing about the holder', async () => {
    const x = await world();
    const shift = await verify(x, { centreId: 'C-001', shift: 2, token: tokenOf(1, 1) });
    expect(shift.body).toMatchObject({ decision: 'WRONG_SHIFT', admit: false, rollNo: roll(1), shift: { id: 1 } });
    const wrong = await verify(x, { centreId: 'C-001', token: tokenOf(3, 1) });
    expect(wrong.body).toMatchObject({ decision: 'WRONG_CENTRE', admit: false, centre: { name: 'Govt College 2', district: 'Tirupati' } });
    for (const field of ['rollNo', 'seatNo', 'cardVersion']) expect(wrong.body).not.toHaveProperty(field);
    expect(wrong.body.centre).not.toHaveProperty('id');
    // the same card is fine at its own centre
    expect((await verify(x, { centreId: 'C-002', token: tokenOf(3, 1) }, at('C-002'))).body.decision).toBe('ADMIT');
  });

  it('INVARIANT 8: the very next scan after a card is replaced says so, the new card admits, and a withdrawn application is told apart', async () => {
    const x = await world();
    expect((await verify(x, { centreId: 'C-001', token: tokenOf(2, 1) })).body.decision).toBe('ADMIT');
    await live(cardInvalidated(x, [invalidatedItem(2, 1, 'SEAT_CHANGED', Date.parse('2026-12-05T04:40:00Z'))]));
    const old = await verify(x, { centreId: 'C-001', token: tokenOf(2, 1) });
    expect(old.body).toMatchObject({ decision: 'REPLACED', admit: false, reason: 'SEAT_CHANGED', invalidatedAt: '2026-12-05T04:40:00.000Z', rollNo: roll(2) });
    // by roll number there is no valid card any more: the generic answer, never a stale admit
    expect((await verify(x, { centreId: 'C-001', rollNo: roll(2) })).body.decision).toBe('NOT_RECOGNISED');
    // the new card is for the other centre: admitted there, refused here
    await live(cardIssued(x, [issuedItem(2, 2, { centre: centre(2), shift: shiftInfo(2), seatNo: 52 })]));
    expect((await verify(x, { centreId: 'C-002', shift: 2, token: tokenOf(2, 2) }, at('C-002'))).body).toMatchObject({ decision: 'ADMIT', rollNo: roll(2), seatNo: 52 });
    expect((await verify(x, { centreId: 'C-001', token: tokenOf(2, 2) })).body.decision).toBe('WRONG_CENTRE');
    // the old card shown at the new centre: replaced, and its roll number is shown there only because the old card's centre was the caller's
    const elsewhere = await verify(x, { centreId: 'C-002', token: tokenOf(2, 1) }, at('C-002'));
    expect(elsewhere.body.decision).toBe('REPLACED');
    expect(elsewhere.body).not.toHaveProperty('rollNo');

    await live(cardInvalidated(x, [invalidatedItem(4, 1, 'WITHDRAWN')]));
    expect((await verify(x, { centreId: 'C-001', token: tokenOf(4, 1) })).body).toMatchObject({ decision: 'WITHDRAWN', admit: false, reason: 'WITHDRAWN' });
  });

  it('a forged, tampered, malformed or never-issued token, and every kind of roll number that is not seated here, get the same two generic answers', async () => {
    const x = await world();
    const genuine = tokenOf(1, 1);
    const tampered = `${genuine.slice(0, 5)}${genuine[5] === 'A' ? 'B' : 'A'}${genuine.slice(6)}`;
    const answers = [
      await verify(x, { centreId: 'C-001', token: mintToken('some-other-secret', cid(1), 1) }),
      await verify(x, { centreId: 'C-001', token: tampered }),
      await verify(x, { centreId: 'C-001', token: 'not-a-token' }),
      await verify(x, { centreId: 'C-001', token: tokenOf(9, 1) }), // genuine signature, but no such card in the read model
      await verify(x, { centreId: 'C-001', token: tokenOf(1, 7) }), // genuine signature, a version that was never issued
    ];
    for (const a of answers) {
      expect(a.status).toBe(200);
      expect(a.body).toEqual({ examId: x, decision: 'NOT_RECOGNISED', admit: false, message: answers[0]!.body.message });
    }
    const rolls = [
      await verify(x, { centreId: 'C-001', rollNo: roll(99) }), // nobody has it
      await verify(x, { centreId: 'C-001', rollNo: roll(3) }), // seated at the other centre
      await verify(x, { centreId: 'C-001', rollNo: '???' }), // not even a roll number
    ];
    for (const a of rolls) expect(a.body).toEqual({ examId: x, decision: 'NOT_RECOGNISED', admit: false, message: rolls[0]!.body.message });
  });

  it('is for a centre\u2019s own desk only: other roles, other centres and malformed requests are refused', async () => {
    const x = await world();
    const path = `/api/v1/exams/${x}/checkin/verify`;
    const body = { centreId: 'C-001', token: tokenOf(1, 1) };
    expect((await h.call('POST', path, { body })).status).toBe(401);
    for (const role of ['candidate', 'hub', 'department', 'finance', 'reviewer', 'helpdesk'] as const) expect((await h.call('POST', path, { role, body })).status, role).toBe(403);
    expect((await verify(x, body, at('C-002'))).status).toBe(403); // C-002's desk may not check in for C-001
    expect((await h.call('POST', path, { role: 'scanning_ops', body })).status).toBe(200);
    expect((await h.call('POST', path, { role: 'admin', body })).status).toBe(200);
    for (const bad of [{ centreId: 'C-001' }, { centreId: 'C-001', token: tokenOf(1, 1), rollNo: roll(1) }, { centreId: 'C-001', rollNo: roll(1), extra: 1 }, { centreId: 'C-001', rollNo: roll(1), shift: 0 }, { rollNo: roll(1) }]) {
      expect((await verify(x, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('a desk is limited per account, not per address, and a flood from one desk does not slow another', async () => {
    const limited = await startHarness({ env: { LOOKUP_RATE_CHECKIN_PER_MIN: '3' } });
    try {
      const x = limited.exam();
      const who = (sub: string) => ({ role: 'centre' as const, sub: `${sub}-${Math.random().toString(36).slice(2)}`, centreId: 'C-001' });
      const busy = who('busy');
      const ask = (w: ReturnType<typeof who>) => limited.call('POST', `/api/v1/exams/${x}/checkin/verify`, { ...w, body: { centreId: 'C-001', rollNo: roll(1) } });
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await ask(busy)).status);
      expect(statuses).toEqual([200, 200, 200, 429, 429]);
      expect((await ask(busy)).headers.get('retry-after')).toBe('60');
      expect((await ask(who('quiet'))).status).toBe(200);
    } finally {
      await limited.close();
    }
  });
});

describe('exam-day check-in: the centre and shifts a desk works with', () => {
  it('names the centre, its address and the exam with its shifts', async () => {
    const x = await world();
    const r = await h.call('GET', `/api/v1/exams/${x}/checkin/centre/C-001`, at('C-001'));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      examId: x,
      centre: { id: 'C-001', name: 'Govt College 1', district: 'Tirupati', address: '1 Main Rd' },
      exam: { name: 'Combined Recruitment Examination', shifts: [shiftInfo(1), shiftInfo(2)] },
    });
  });

  it('is private to the centre: another centre is refused, an unknown centre is not found, operators may ask for any', async () => {
    const x = await world();
    expect((await h.call('GET', `/api/v1/exams/${x}/checkin/centre/C-001`)).status).toBe(401);
    expect((await h.call('GET', `/api/v1/exams/${x}/checkin/centre/C-001`, at('C-002'))).status).toBe(403);
    expect((await h.call('GET', `/api/v1/exams/${x}/checkin/centre/C-001`, { role: 'candidate', sub: cid(1) })).status).toBe(403);
    const none = await h.call('GET', `/api/v1/exams/${x}/checkin/centre/C-404`, { role: 'scanning_ops' });
    expect(none.status).toBe(404);
    expect(none.body.error.code).toBe('CENTRE_NOT_FOUND');
    expect((await h.call('GET', `/api/v1/exams/${x}/checkin/centre/C-002`, { role: 'scanning_ops' })).body.centre.name).toBe('Govt College 2');
  });
});
