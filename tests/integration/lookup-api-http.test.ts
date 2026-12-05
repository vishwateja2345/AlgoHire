import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '@ph/contracts';
import { PUT_IF_NEWER } from '../../services/lookup/cache';
import { T0, cardInvalidated, cardIssued, cardQueued, cid, completed, dobOf, env, invalidatedItem, issuedItem, resultRow, roll, rowsEvent, runProgress, staged, tokenOf } from '../unit/lookup-fixtures';
import { startHarness } from './lookup-harness';
import type { Harness } from './lookup-harness';

const C = QUEUES.lookupCards;
const R = QUEUES.lookupResults;
const TL = QUEUES.lookupTimeline;
const HOUR = 3_600_000;
let h: Harness;
beforeAll(async () => void (h = await startHarness()), 60_000);
afterAll(async () => void (await h.close()));

const me = (x: string, n: number) => h.call('GET', `/api/v1/exams/${x}/cards/me/status`, { role: 'candidate', sub: cid(n) });
const publicStatus = (x: string, n: number, dob?: string, ip = '10.0.0.1') => h.call('GET', `/api/v1/exams/${x}/cards/status?rollNo=${roll(n)}${dob ? `&dob=${dob}` : ''}`, { ip });
const verify = (token: string) => h.call('GET', `/api/v1/verify/${token}`);

describe('admit card status (from the read model only)', () => {
  it('walks NOT_RELEASED -> QUEUED (position, ahead, eta) -> GENERATING -> READY (seat) -> REPLACED -> READY v2', async () => {
    const x = h.exam();
    await h.deliver(R, completed(x, [1, 2]));
    expect((await me(x, 1)).body.state).toBe('NOT_RELEASED');

    await h.deliver(C, cardQueued(x, 'run-1', [{ n: 1, ordinal: 1000 }, { n: 2, ordinal: 1001 }]));
    await h.deliver(C, runProgress(x, 'run-1', 1500, 200, 'RUNNING', 20));
    const q = await me(x, 1);
    expect(q.body).toMatchObject({ state: 'QUEUED', position: { ordinal: 1000, aheadOfYou: 800, runDone: 200, runTotal: 1500, etaSeconds: 40 } });

    await h.deliver(C, runProgress(x, 'run-1', 1500, 1000, 'RUNNING', 20));
    expect((await me(x, 1)).body).toMatchObject({ state: 'GENERATING', position: { aheadOfYou: 0 } });

    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    const ready = await me(x, 1);
    expect(ready.body).toMatchObject({ state: 'READY', version: 1, token: tokenOf(1, 1), seatNo: 101, centre: { name: 'Govt College 1' }, shift: { label: 'Shift 1' }, downloadUrl: `/api/v1/exams/${x}/cards/me/download` });
    expect((await me(x, 2)).body.state).toBe('QUEUED'); // somebody else's state is not mine

    await h.deliver(C, cardInvalidated(x, [invalidatedItem(1, 1, 'SEAT_CHANGED')]));
    const replaced = await me(x, 1);
    expect(replaced.body).toMatchObject({ state: 'REPLACED', version: 1, reason: 'SEAT_CHANGED' });
    expect(replaced.body).not.toHaveProperty('seatNo');
    expect(replaced.body).not.toHaveProperty('downloadUrl');

    await h.deliver(C, cardIssued(x, [issuedItem(1, 2)]));
    expect((await me(x, 1)).body).toMatchObject({ state: 'READY', version: 2, token: tokenOf(1, 2), seatNo: 102, centre: { name: 'Govt College 2' } });
  });

  it('a late card.queued or a stale run snapshot never moves a candidate backwards', async () => {
    const x = h.exam();
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    await h.deliver(C, cardQueued(x, 'run-1', [{ n: 1, ordinal: 5 }]));
    expect((await me(x, 1)).body.state).toBe('READY');
  });

  it('is private: only a candidate token works, and each candidate sees only their own card', async () => {
    const x = h.exam();
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1), issuedItem(2, 1, { seatNo: 777 })]));
    expect((await h.call('GET', `/api/v1/exams/${x}/cards/me/status`)).status).toBe(401);
    expect((await me(x, 2)).body.seatNo).toBe(777);
    expect((await me(x, 1)).body.seatNo).toBe(101);
  });

  it('by roll number alone it shows the state but never the seat; with the right date of birth it shows the candidate\'s own centre, shift and seat', async () => {
    const x = h.exam();
    await h.deliver(R, completed(x, [1]));
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    const bare = await publicStatus(x, 1);
    expect(bare.status).toBe(200);
    expect(bare.body).toMatchObject({ state: 'READY', version: 1 });
    for (const f of ['centre', 'shift', 'seatNo', 'downloadUrl', 'token']) expect(bare.body).not.toHaveProperty(f);
    const full = await publicStatus(x, 1, dobOf(1));
    expect(full.body).toMatchObject({ state: 'READY', seatNo: 101, centre: { name: 'Govt College 1' } });
    expect(full.body).not.toHaveProperty('token');
    const viaPost = await h.call('POST', `/api/v1/exams/${x}/cards/lookup`, { body: { rollNo: roll(1), dob: dobOf(1) }, ip: '10.0.0.2' });
    expect(viaPost.body).toEqual(full.body);
  });

  it('wrong date of birth and unknown roll number give the identical 404; unknown roll without a date looks "not released"', async () => {
    const x = h.exam();
    await h.deliver(R, completed(x, [1]));
    const wrong = await publicStatus(x, 1, '1980-01-01', '10.0.1.1');
    const unknown = await h.call('GET', `/api/v1/exams/${x}/cards/status?rollNo=SG26444444&dob=${dobOf(1)}`, { ip: '10.0.1.2' });
    expect(wrong.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect({ ...wrong.body, traceId: 0 }).toEqual({ ...unknown.body, traceId: 0 });
    const noDob = await h.call('GET', `/api/v1/exams/${x}/cards/status?rollNo=SG26444444`, { ip: '10.0.1.3' });
    expect(noDob.body.state).toBe('NOT_RELEASED');
  });

  it('a withdrawn candidate is shown as not released, with the reason', async () => {
    const x = h.exam();
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    await h.deliver(C, cardInvalidated(x, [invalidatedItem(1, 1, 'WITHDRAWN')]));
    expect((await me(x, 1)).body).toMatchObject({ state: 'NOT_RELEASED', reason: 'APPLICATION_WITHDRAWN' });
  });
});

describe('QR verification (public, no personal data)', () => {
  it('a valid card shows centre, shift and exam, and nothing about the person', async () => {
    const x = h.exam();
    await h.deliver(R, env('exam.created', x, { name: 'Saptagiri Recruitment 2026', shortName: 'SRB26', year: 2026, shifts: [{ id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' }], applicationOpensAt: 'a', applicationClosesAt: 'b', feePaise: 50_000, objectionFeePaise: 10_000, questionsPerShift: 150, options: ['A', 'B', 'C', 'D'], marking: { correct: 100, wrong: -25, blank: 0 } }));
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    const r = await verify(tokenOf(1, 1));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ valid: true, status: 'VALID', cardVersion: 1, examName: 'Saptagiri Recruitment 2026', centre: { name: 'Govt College 1', district: 'Tirupati' }, shift: { label: 'Shift 1', date: '2026-12-12', startTime: '09:00' }, issuedAt: new Date(T0 + 60_000).toISOString() });
    for (const f of [roll(1), cid(1), 'Candidate', 'photo']) expect(r.text).not.toContain(f);
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('a bad signature, a tampered version and a token nobody has projected all answer the same UNKNOWN', async () => {
    const x = h.exam();
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    const good = tokenOf(1, 1);
    const forged = good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA');
    const notYet = tokenOf(1, 5); // genuine signature, but no card.issued for it yet
    const bodies = await Promise.all([forged, notYet, 'garbage', 'A'.repeat(40) + '.' + 'B'.repeat(14)].map(async (t) => (await verify(t)).body));
    for (const b of bodies) expect(b).toEqual({ valid: false, status: 'UNKNOWN' });
  });

  it('shows a replaced card as SUPERSEDED the moment the invalidation is projected, even though the valid answer was cached a second ago', async () => {
    const x = h.exam();
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    expect((await verify(tokenOf(1, 1))).body.valid).toBe(true);
    expect((await verify(tokenOf(1, 1))).body.valid).toBe(true); // second call is served from the 5 s Redis cache
    await h.deliver(C, cardInvalidated(x, [invalidatedItem(1, 1, 'SEAT_CHANGED')]));
    const r = await verify(tokenOf(1, 1));
    expect(r.body).toMatchObject({ valid: false, status: 'SUPERSEDED', reason: 'SEAT_CHANGED', cardVersion: 1 });
    await h.deliver(C, cardIssued(x, [issuedItem(1, 2)]));
    expect((await verify(tokenOf(1, 2))).body).toMatchObject({ valid: true, cardVersion: 2 });
    expect((await verify(tokenOf(1, 1))).body.valid).toBe(false);
  });

  it('a slow reader that fetched the old VALID row cannot overwrite the invalidation in the cache (stale write after update)', async () => {
    const x = h.exam();
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    const token = tokenOf(1, 1);
    const oldRev = (await h.db.pool.query(`select rev from card_versions where exam_id = $1 and token = $2`, [x, token])).rows[0].rev as number;
    const validBody = JSON.stringify({ valid: true, status: 'VALID', cardVersion: 1 });
    await h.deliver(C, cardInvalidated(x, [invalidatedItem(1, 1)])); // writes the invalid body with a higher rev
    // the straggler now finishes its (old) read and tries to cache what it saw
    expect(await h.redis.eval(PUT_IF_NEWER, 1, `verify:${token}`, String(oldRev), validBody, '5000')).toBe(0);
    expect((await verify(token)).body.valid).toBe(false);
  });

  it('invalidated BEFORE issued: the token is already invalid and the late card.issued cannot make it valid', async () => {
    const x = h.exam();
    await h.deliver(C, cardInvalidated(x, [invalidatedItem(1, 1, 'WITHDRAWN')]));
    expect((await verify(tokenOf(1, 1))).body).toMatchObject({ valid: false, status: 'WITHDRAWN' });
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    expect((await verify(tokenOf(1, 1))).body).toMatchObject({ valid: false, status: 'WITHDRAWN', centre: { name: 'Govt College 1' } });
  });

  it('works when Redis is not used at all (Postgres only)', async () => {
    const noRedis = await startHarness({ redis: false });
    try {
      const x = noRedis.exam();
      await noRedis.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
      expect((await noRedis.call('GET', `/api/v1/verify/${tokenOf(1, 1)}`)).body.valid).toBe(true);
      await noRedis.deliver(C, cardInvalidated(x, [invalidatedItem(1, 1)]));
      expect((await noRedis.call('GET', `/api/v1/verify/${tokenOf(1, 1)}`)).body.valid).toBe(false);
    } finally {
      await noRedis.close();
    }
  });
});

describe('timeline and the helpdesk view', () => {
  async function story() {
    const x = h.exam();
    await h.deliver(R, completed(x, [1]));
    const T = (e: ReturnType<typeof env>) => h.deliver(TL, e);
    await T(env('application.submitted', x, { candidateId: cid(1), rollNo: roll(1), name: 'Candidate Number1', submittedAt: new Date(T0 - 86_400_000).toISOString(), waiverClaim: null }));
    await T(env('payment.captured', x, { intentId: 'pi1', purpose: 'EXAM_FEE', candidateId: cid(1), refId: null, amountPaise: 50_000, gatewayRef: 'gw1', capturedAt: new Date(T0 - 80_000_000).toISOString() }));
    await T(env('seat.assigned', x, { runId: 'r1', kind: 'FULL', items: [{ candidateId: cid(1), rollNo: roll(1), centreId: 'C-001', shift: 1, seatNo: 12, ground: false, scribe: false, assignmentVersion: 1, fallback: false, previous: null }] }));
    for (const e of [cardIssued(x, [issuedItem(1, 1)]), cardInvalidated(x, [invalidatedItem(1, 1, 'SEAT_CHANGED')]), cardIssued(x, [issuedItem(1, 2)])]) {
      await T(e);
      await h.deliver(C, e);
    }
    return x;
  }

  it('the candidate sees their own story in order; the helpdesk sees it with a masked name and plain-language answers', async () => {
    const x = await story();
    const mine = await h.call('GET', `/api/v1/exams/${x}/timeline/me`, { role: 'candidate', sub: cid(1) });
    expect(mine.status).toBe(200);
    expect(mine.body.entries.map((e: any) => e.kind)).toEqual(['APPLICATION_SUBMITTED', 'PAYMENT_CAPTURED', 'SEAT_ASSIGNED', 'CARD_ISSUED', 'CARD_INVALIDATED', 'CARD_ISSUED']);
    const issuedTitles = mine.body.entries.filter((e: any) => e.kind === 'CARD_ISSUED').map((e: any) => e.title);
    expect(issuedTitles[1]).toMatch(/^Admit card v2 issued – seat moved from Govt College 1.*to Govt College 2/);
    const other = await h.call('GET', `/api/v1/exams/${x}/timeline/me`, { role: 'candidate', sub: cid(2) });
    expect(other.body.entries).toEqual([]);

    const desk = await h.call('GET', `/api/v1/exams/${x}/timeline/${roll(1).toLowerCase()}`, { role: 'helpdesk' });
    expect(desk.status).toBe(200);
    expect(desk.body.candidate).toEqual({ candidateId: cid(1), name: 'C*** N***' });
    expect(desk.text).not.toContain('Candidate Number1');
    for (const secret of [dobOf(1), '9999999999', 'example.org']) expect(desk.text).not.toContain(secret);
    expect(desk.body.answers.whereIsMyAdmitCard).toContain('v2 is ready and valid');
    expect(desk.body.answers.whereIsMyAdmitCard).toContain('v1 was replaced');
    expect(desk.body.answers.whyDidMyMarksChange).toBe('Results are not published yet.');
    expect(desk.body.card).toMatchObject({ state: 'READY', version: 2 });
  });

  it('only helpdesk (and admin) may read someone else\'s timeline; unknown roll numbers are 404', async () => {
    const x = await story();
    expect((await h.call('GET', `/api/v1/exams/${x}/timeline/${roll(1)}`, { role: 'candidate', sub: cid(1) })).status).toBe(403);
    expect((await h.call('GET', `/api/v1/exams/${x}/timeline/${roll(1)}`)).status).toBe(401);
    expect((await h.call('GET', `/api/v1/exams/${x}/timeline/${roll(1)}`, { role: 'finance' })).status).toBe(403);
    expect((await h.call('GET', `/api/v1/exams/${x}/timeline/${roll(1)}`, { role: 'admin' })).status).toBe(200);
    expect((await h.call('GET', `/api/v1/exams/${x}/timeline/SG26999999`, { role: 'helpdesk' })).status).toBe(404);
    expect((await h.call('GET', `/api/v1/exams/${x}/timeline/me`, { role: 'helpdesk' })).status).toBe(403); // "me" is the candidate's own route, not a roll number
  });

  it('result entries and the marks-change explanation appear only once the result is visible', async () => {
    const x = await story();
    const publishAt = T0 + HOUR;
    const change = { prevRevision: 1, prevRank: 1, prevNormalisedX100: 11_990, prevSelection: null };
    const explain = { prev: { keyVersion: 1, specVersion: 1, rawX100: 11_790, normalisedX100: 11_990 }, rawDeltaX100: 125, normalisedDeltaX100: 100, reasons: [{ q: 12, kind: 'ANSWER_CHANGED', before: 'B', after: 'C', yourAnswer: 'C', deltaX100: 125 }], normalisation: null };
    await h.deliver(R, staged(x, 1, 1, publishAt));
    await h.deliver(R, rowsEvent(x, 1, [1]));
    await h.deliver(R, staged(x, 2, 1, publishAt + 600_000));
    await h.deliver(R, env('result.rows', x, { revision: 2, page: 0, items: [resultRow(1, { keyVersion: 2, normalisedX100: 12_090, change, explain })] }));
    const pub = (revision: number, at: number) => env('result.published', x, { revision, kind: revision === 1 ? 'INITIAL' : 'CORRECTION', publishAt: new Date(at).toISOString(), publishedAt: new Date(at).toISOString(), count: 1, digest: 'd', reason: revision === 1 ? 'first publication' : 'answer key revised', changedCount: 1 });
    await h.deliver(TL, pub(1, publishAt)); // an early (wrong) announcement must still not show anything
    const early = await h.call('GET', `/api/v1/exams/${x}/timeline/${roll(1)}`, { role: 'helpdesk' });
    expect(early.body.entries.some((e: any) => e.kind === 'RESULT_PUBLISHED')).toBe(false);
    expect(early.body.answers.whyDidMyMarksChange).toBe('Results are not published yet.');
    expect(early.body.result.state).toBe('ANNOUNCED');

    h.clock.advance(HOUR + 600_000, x);
    await h.deliver(TL, pub(2, publishAt + 600_000));
    const late = await h.call('GET', `/api/v1/exams/${x}/timeline/${roll(1)}`, { role: 'helpdesk' });
    expect(late.body.entries.filter((e: any) => e.kind === 'RESULT_PUBLISHED').map((e: any) => e.detail.revision)).toEqual([1, 2]);
    expect(late.body.answers.whyDidMyMarksChange).toContain('Q12');
    expect(late.body.answers.whyDidMyMarksChange).toContain('120.90');
    expect(late.body.result).toMatchObject({ state: 'LIVE', revision: 2 });
  });
});

describe('operations endpoints', () => {
  it('status, checksum and invariants answer with the right roles and shapes', async () => {
    const x = h.exam();
    await h.deliver(R, completed(x, [1, 2]));
    await h.deliver(R, staged(x, 1, 2, T0 + HOUR));
    await h.deliver(R, rowsEvent(x, 1, [1, 2]));
    await h.deliver(C, cardIssued(x, [issuedItem(1, 1)]));
    await h.deliver(C, runProgress(x, 'run-1', 10, 4));

    const st = await h.call('GET', `/api/v1/exams/${x}/readmodel/status`, { role: 'results_officer' });
    expect(st.status).toBe(200);
    expect(st.body.projections.candidates.count).toBe(2);
    expect(st.body.projections.cardsCurrent.byState).toEqual({ ISSUED: 1 });
    expect(st.body.projections.resultRevisions[0]).toMatchObject({ revision: 1, status: 'READY', count: 2, received: 2, complete: true, visible: false });
    expect(st.body.projections.cardRuns[0]).toMatchObject({ runId: 'run-1', total: 10, done: 4, state: 'RUNNING' });
    expect(st.body.gate).toEqual({ state: 'ANNOUNCED', publishAt: new Date(T0 + HOUR).toISOString() });

    const sum = await h.call('GET', `/api/v1/exams/${x}/readmodel/checksum`, { role: 'results_officer' });
    expect(sum.body.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(sum.body.parts.resultRows).toEqual([{ revision: 1, count: 2, digest: expect.any(String) }]);

    const inv = await h.call('GET', `/internal/exams/${x}/invariants`, { service: true });
    expect(inv.body.service).toBe('lookup');
    expect(inv.body.checks.map((c: any) => c.id)).toEqual(['LOOK-1', 'LOOK-2', 'LOOK-3', 'LOOK-4', 'LOOK-5', 'LOOK-6', 'LOOK-7', 'LOOK-8']);
    expect(inv.body.checks.filter((c: any) => !c.ok)).toEqual([]);

    for (const path of [`/api/v1/exams/${x}/readmodel/status`, `/api/v1/exams/${x}/readmodel/checksum`]) {
      expect((await h.call('GET', path, { role: 'candidate', sub: cid(1) })).status).toBe(403);
      expect((await h.call('GET', path)).status).toBe(401);
    }
    expect((await h.call('GET', `/internal/exams/${x}/invariants`, { role: 'admin' })).status).toBe(403); // service token only
    expect((await h.call('POST', `/api/v1/exams/${x}/readmodel/rebuild`, { role: 'results_officer' })).status).toBe(403); // admin only
  });

  it('rebuild without a reachable ledger fails cleanly and leaves the read model untouched', async () => {
    const x = h.exam();
    await h.deliver(R, completed(x, [1]));
    await h.deliver(R, staged(x, 1, 1, T0));
    await h.deliver(R, rowsEvent(x, 1, [1]));
    const before = (await h.call('GET', `/api/v1/exams/${x}/readmodel/checksum`, { role: 'admin' })).body.checksum;
    // nothing listens on the discard port, whatever else runs on this machine or inside this container network (a running ledger would answer)
    const saved = process.env.SERVICE_URL_LEDGER;
    process.env.SERVICE_URL_LEDGER = 'http://127.0.0.1:9';
    const r = await h.call('POST', `/api/v1/exams/${x}/readmodel/rebuild`, { role: 'admin' }).finally(() => {
      if (saved === undefined) delete process.env.SERVICE_URL_LEDGER;
      else process.env.SERVICE_URL_LEDGER = saved;
    });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('LEDGER_UNAVAILABLE');
    expect((await h.call('GET', `/api/v1/exams/${x}/readmodel/checksum`, { role: 'admin' })).body.checksum).toBe(before);
    h.clock.advance(HOUR, x);
    expect((await h.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(1), dob: dobOf(1) } })).status).toBe(200);
  });
});
