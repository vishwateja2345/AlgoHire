import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES, GATEWAY_ROUTES } from '@ph/contracts';
import { createRedis } from '@ph/kernel';
import { LookupService } from '../../services/lookup/service';
import { lookupInvariants } from '../../services/lookup/invariants';
import { SECRET, T0, completed, dobOf, env, resultRow, roll, rowsEvent, staged, withdrawn } from '../unit/lookup-fixtures';
import { startHarness } from './lookup-harness';
import type { Harness } from './lookup-harness';

const R = QUEUES.lookupResults;
const HOUR = 3_600_000;
let h: Harness;
beforeAll(async () => void (h = await startHarness()), 60_000);
afterAll(async () => void (await h.close()));

/** Candidates 1..n with revision 1 sealed, complete (READY) and announced for T0 + 1 hour of the exam clock. */
async function seed(n = 5, publishAt = T0 + HOUR) {
  const x = h.exam();
  await h.deliver(R, completed(x, Array.from({ length: n }, (_, i) => i + 1)));
  await h.deliver(R, staged(x, 1, n, publishAt));
  await h.deliver(R, rowsEvent(x, 1, Array.from({ length: n }, (_, i) => i + 1)));
  return x;
}
const lookup = (x: string, n: number, over: { dob?: string; rollNo?: string; ip?: string } = {}) =>
  h.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: over.rollNo ?? roll(n), dob: over.dob ?? dobOf(n) }, ip: over.ip ?? `10.0.${n}.1` });
const cacheKeys = async (x: string) => (await h.redis.keys(`res:${x}:*`)).concat(await h.redis.keys(`resvk:${x}`));
const RESULT_FIELDS = ['marks', 'rank', 'name', 'revision', 'selection', 'explain', 'revisions', 'rollNo', 'keyVersion', 'kind', 'sheet', 'publishedAt'];

describe('result lookup: nothing is visible before the announced minute, and everything is at it', () => {
  it('before the minute: 425 with the minute and NO result data, no cache entry, no cacheable headers', async () => {
    const x = await seed();
    const r = await lookup(x, 1);
    expect(r.status).toBe(425);
    expect(r.body.code).toBe('NOT_YET_PUBLISHED');
    expect(r.body.publishAt).toBe(new Date(T0 + HOUR).toISOString());
    expect(r.body.error.code).toBe('NOT_YET_PUBLISHED');
    for (const f of RESULT_FIELDS) expect(r.body).not.toHaveProperty(f);
    expect(r.text).not.toContain('Candidate Number1');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('etag')).toBeNull();
    expect(await cacheKeys(x)).toEqual([]);
    // a wrong date of birth and an unknown roll number get the very same answer: the gate comes first, no identity oracle
    expect((await lookup(x, 1, { dob: '1980-01-01' })).status).toBe(425);
    expect((await lookup(x, 1, { rollNo: 'SG26999999' })).status).toBe(425);
    expect(await cacheKeys(x)).toEqual([]);
  });

  it('the same request starts returning the result when the exam clock reaches the minute, with no event arriving in between', async () => {
    const x = await seed();
    const inboxBefore = (await h.db.pool.query(`select count(*)::int as n from inbox`)).rows[0].n;
    const outboxBefore = (await h.db.pool.query(`select count(*)::int as n from outbox`)).rows[0].n;
    expect((await lookup(x, 2)).status).toBe(425);
    h.clock.advance(HOUR - 1, x); // one millisecond early
    expect((await lookup(x, 2)).status).toBe(425);
    h.clock.advance(1, x); // exactly the minute
    const r = await lookup(x, 2);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rollNo: roll(2), name: 'Candidate Number2', revision: 1, kind: 'INITIAL', rank: 2, publishedAt: new Date(T0 + HOUR).toISOString(), sheet: { available: true } });
    expect(r.body.marks).toEqual({ rawX100: 11_780, correct: 118, wrong: 2, blank: 28, normalisedX100: 11_980, shift: 1 });
    expect(r.body.revisions).toHaveLength(1);
    expect(r.text.length).toBeLessThan(2048);
    expect(r.text).not.toContain('sheets/'); // never the image
    expect(r.headers.get('cache-control')).toBe('no-store');
    // nothing but time moved: no message was handled, nothing was emitted
    expect((await h.db.pool.query(`select count(*)::int as n from inbox`)).rows[0].n).toBe(inboxBefore);
    expect((await h.db.pool.query(`select count(*)::int as n from outbox`)).rows[0].n).toBe(outboxBefore);
  });

  it('exams are independent: moving one exam clock opens only that exam', async () => {
    const a = await seed(2);
    const b = await seed(2);
    h.clock.advance(HOUR, a);
    expect((await lookup(a, 1)).status).toBe(200);
    expect((await lookup(b, 1)).status).toBe(425);
  });

  it('public status is NOT_ANNOUNCED -> ANNOUNCED (only the minute) -> LIVE, and cacheable for a second at most', async () => {
    const x = h.exam();
    let s = await h.call('GET', `/api/v1/exams/${x}/results/status`);
    expect(s.status).toBe(200);
    expect(s.body).toEqual({ state: 'NOT_ANNOUNCED' });
    await h.deliver(R, completed(x, [1]));
    await h.deliver(R, staged(x, 1, 1, T0 + HOUR));
    await h.deliver(R, rowsEvent(x, 1, [1]));
    s = await h.call('GET', `/api/v1/exams/${x}/results/status`);
    expect(s.body).toEqual({ state: 'ANNOUNCED', publishAt: new Date(T0 + HOUR).toISOString() });
    expect(s.headers.get('cache-control')).toContain('max-age=1');
    h.clock.advance(HOUR, x);
    s = await h.call('GET', `/api/v1/exams/${x}/results/status`);
    expect(s.body).toEqual({ state: 'LIVE', revision: 1, publishedAt: new Date(T0 + HOUR).toISOString() });
  });

  it('a revision that is not complete at its minute is never served partially', async () => {
    const x = h.exam();
    await h.deliver(R, completed(x, [1, 2]));
    await h.deliver(R, staged(x, 1, 3, T0 + HOUR)); // announces 3 rows
    await h.deliver(R, rowsEvent(x, 1, [1, 2])); // only 2 arrived
    h.clock.advance(2 * HOUR, x);
    expect((await lookup(x, 1)).status).toBe(425);
    expect((await h.call('GET', `/api/v1/exams/${x}/results/status`)).body.state).toBe('ANNOUNCED');
  });
});

describe('result lookup: identity proof', () => {
  it('unknown roll number and wrong date of birth are indistinguishable (same status, same body apart from the trace id)', async () => {
    const x = await seed();
    h.clock.advance(HOUR, x);
    const wrongDob = await lookup(x, 1, { dob: '1980-01-01', ip: '10.9.9.1' });
    const unknown = await lookup(x, 1, { rollNo: 'SG26888888', ip: '10.9.9.2' });
    expect(wrongDob.status).toBe(404);
    expect(unknown.status).toBe(404);
    const strip = (b: any) => ({ ...b, traceId: undefined });
    expect(strip(unknown.body)).toEqual(strip(wrongDob.body));
    expect(wrongDob.body.error.code).toBe('NOT_FOUND');
    expect(wrongDob.text).not.toContain('Candidate');
  });

  it('accepts a lower-case roll number, rejects impossible dates and malformed input with 400', async () => {
    const x = await seed();
    h.clock.advance(HOUR, x);
    expect((await lookup(x, 3, { rollNo: roll(3).toLowerCase() })).status).toBe(200);
    expect((await lookup(x, 3, { dob: '2001-02-30' })).status).toBe(400);
    expect((await lookup(x, 3, { dob: '03/04/1999' })).status).toBe(400);
    expect((await lookup(x, 3, { rollNo: "x'; drop table--" })).status).toBe(400);
    expect((await h.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: {} })).status).toBe(400);
  });

  it('a known candidate who is not in the published revision gets a distinct "no result", only after proving identity', async () => {
    const x = h.exam();
    await h.deliver(R, completed(x, [1, 2]));
    await h.deliver(R, staged(x, 1, 1, T0));
    await h.deliver(R, rowsEvent(x, 1, [1])); // candidate 2 has no row
    const r = await lookup(x, 2);
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('RESULT_NOT_FOUND');
    expect((await lookup(x, 2, { dob: '1980-01-01' })).body.error.code).toBe('NOT_FOUND'); // wrong proof: the generic answer
  });

  it('GET /results/me serves the signed-in candidate their own document and nobody else\'s', async () => {
    const x = await seed();
    const before = await h.call('GET', `/api/v1/exams/${x}/results/me`, { role: 'candidate', sub: '00000000-0000-4000-8000-000000000001' });
    expect(before.status).toBe(425);
    h.clock.advance(HOUR, x);
    const mine = await h.call('GET', `/api/v1/exams/${x}/results/me`, { role: 'candidate', sub: '00000000-0000-4000-8000-000000000001' });
    expect(mine.status).toBe(200);
    expect(mine.body.rollNo).toBe(roll(1));
    const other = await h.call('GET', `/api/v1/exams/${x}/results/me`, { role: 'candidate', sub: '00000000-0000-4000-8000-000000000002' });
    expect(other.body.rollNo).toBe(roll(2));
    expect((await h.call('GET', `/api/v1/exams/${x}/results/me`)).status).toBe(401);
    expect((await h.call('GET', `/api/v1/exams/${x}/results/me`, { role: 'candidate', sub: 'a-stranger' })).status).toBe(404);
  });
});

describe('result lookup: corrections, history and withdrawal', () => {
  it('a correction becomes visible at its own minute, immediately, with the history of the earlier revision and the per-candidate explanation', async () => {
    const x = await seed(3);
    h.clock.advance(HOUR, x);
    expect((await lookup(x, 1)).body.revision).toBe(1);
    // revision 2 staged and complete, announced 10 minutes later
    const explain = { prev: { keyVersion: 1, specVersion: 1, rawX100: 11_790, normalisedX100: 11_990 }, rawDeltaX100: 125, normalisedDeltaX100: 100, reasons: [{ q: 12, kind: 'ANSWER_CHANGED', before: 'B', after: 'C', yourAnswer: 'C', deltaX100: 125 }], normalisation: null };
    const change = { prevRevision: 1, prevRank: 1, prevNormalisedX100: 11_990, prevSelection: null };
    await h.deliver(R, staged(x, 2, 3, T0 + HOUR + 600_000));
    await h.deliver(R, env('result.rows', x, { revision: 2, page: 0, items: [1, 2, 3].map((n) => resultRow(n, { keyVersion: 2, normalisedX100: 12_090 - n * 10, rank: 4 - n, change, explain })) }));
    // not yet: still revision 1 and no sign of revision 2
    const early = await lookup(x, 1);
    expect(early.body.revision).toBe(1);
    expect(early.body.revisions).toHaveLength(1);
    expect(early.text).not.toContain('Answer key revised');
    h.clock.advance(600_000, x);
    const r = await lookup(x, 1);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ revision: 2, kind: 'CORRECTION', keyVersion: 2, rank: 3, publishedAt: new Date(T0 + HOUR + 600_000).toISOString() });
    expect(r.body.revisions.map((v: any) => [v.revision, v.reason])).toEqual([[1, 'Initial publication'], [2, 'Answer key revised']]);
    expect(r.body.revisions[1].change).toEqual(change);
    expect(r.body.explain.reasons[0]).toMatchObject({ q: 12, before: 'B', after: 'C' });
    expect((await h.call('GET', `/api/v1/exams/${x}/results/status`)).body).toMatchObject({ state: 'LIVE', revision: 2 });
  });

  it('a withdrawn revision is never served, before or after its minute, and the earlier revision keeps being served', async () => {
    const x = await seed(2);
    h.clock.advance(HOUR, x);
    await h.deliver(R, staged(x, 2, 2, T0 + HOUR + 60_000));
    await h.deliver(R, rowsEvent(x, 2, [1, 2], 0, { keyVersion: 2, normalisedX100: 1 }));
    await h.deliver(R, withdrawn(x, 2));
    h.clock.advance(2 * HOUR, x);
    const r = await lookup(x, 1);
    expect(r.body.revision).toBe(1);
    expect(r.body.marks.normalisedX100).not.toBe(1);
    expect((await h.call('GET', `/api/v1/exams/${x}/results/status`)).body).toMatchObject({ state: 'LIVE', revision: 1 });
    expect((await lookupInvariants(h.svc, x)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('a withdrawn only-revision keeps the gate closed forever', async () => {
    const x = await seed(1);
    await h.deliver(R, withdrawn(x, 1));
    h.clock.advance(10 * HOUR, x);
    expect((await lookup(x, 1)).status).toBe(425);
    expect((await h.call('GET', `/api/v1/exams/${x}/results/status`)).body.state).toBe('NOT_ANNOUNCED');
  });

  it('rows of a withdrawn revision that arrive late stay unservable', async () => {
    const x = h.exam();
    await h.deliver(R, completed(x, [1]));
    await h.deliver(R, withdrawn(x, 1));
    await h.deliver(R, staged(x, 1, 1, T0));
    await h.deliver(R, rowsEvent(x, 1, [1]));
    h.clock.advance(HOUR, x);
    expect((await lookup(x, 1)).status).toBe(425);
  });
});

describe('public notice board: GET /results/notifications', () => {
  it('is empty before the first minute and afterwards lists only the visible revisions, newest first; staging and withdrawn ones never appear', async () => {
    const MIN = 60_000;
    const x = h.exam();
    await h.deliver(R, completed(x, [1, 2]));
    // 1: initial, announced +1h | 2: correction, +2h | 3: correction withdrawn (+90 min) | 4: correction that never completes (+100 min)
    for (const [rev, at] of [[1, HOUR], [2, 2 * HOUR], [3, 90 * MIN], [4, 100 * MIN]] as const) await h.deliver(R, staged(x, rev, rev === 4 ? 5 : 2, T0 + at));
    for (const rev of [1, 2, 3, 4]) await h.deliver(R, rowsEvent(x, rev, [1, 2], 0, { keyVersion: rev }));
    await h.deliver(R, withdrawn(x, 3));
    const notices = () => h.call('GET', `/api/v1/exams/${x}/results/notifications`); // no credentials at all
    const secretMinutes = [HOUR, 2 * HOUR, 90 * MIN, 100 * MIN].map((ms) => new Date(T0 + ms).toISOString());

    const before = await notices();
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ items: [] });
    for (const t of secretMinutes) expect(before.text).not.toContain(t); // nothing about unpublished revisions, not even their minute
    expect(before.headers.get('cache-control')).toBe('public, max-age=2');

    h.clock.advance(HOUR, x); // revision 1 goes live; nothing was delivered, only time moved
    const first = await notices();
    expect(first.body.items).toEqual([
      { revision: 1, kind: 'INITIAL', publishedAt: new Date(T0 + HOUR).toISOString(), publishAt: new Date(T0 + HOUR).toISOString(), reason: 'Initial publication', changedCount: 0, keyVersion: 1, specVersion: 1, count: 2 },
    ]);
    for (const t of secretMinutes.slice(1)) expect(first.text).not.toContain(t);
    expect((await notices()).text).toBe(first.text); // served from the 2 s in-process cache

    h.clock.advance(HOUR, x); // +2h: the correction is live; the withdrawn and the incomplete revisions are past their minutes but never listed
    const second = await notices();
    expect(second.body.items.map((i: any) => [i.revision, i.kind])).toEqual([[2, 'CORRECTION'], [1, 'INITIAL']]);
    expect(second.body.items[0]).toMatchObject({ publishedAt: new Date(T0 + 2 * HOUR).toISOString(), reason: 'Answer key revised', changedCount: 3, keyVersion: 2, specVersion: 1, count: 2 });
    expect(second.text).not.toContain(new Date(T0 + 90 * MIN).toISOString());
    expect(second.text).not.toContain(new Date(T0 + 100 * MIN).toISOString());

    // the gateway sends this path to lookup (the generic /results prefix would send it to the results service)
    expect(GATEWAY_ROUTES.find((r) => r.match.test(`/api/v1/exams/${x}/results/notifications`))?.service).toBe('lookup');
  });
});

describe('result lookup: caching never holds anything while the gate is closed', () => {
  it('no Redis key exists before the minute (even after many lookups); after it, keys carry the visible revision and a TTL', async () => {
    const x = await seed(3);
    for (let i = 0; i < 5; i++) await lookup(x, 1, { ip: `10.1.1.${i}` });
    expect(await cacheKeys(x)).toEqual([]);
    h.clock.advance(HOUR, x);
    await lookup(x, 1);
    const keys = await h.redis.keys(`res:${x}:*`);
    expect(keys).toEqual([`res:${x}:${roll(1)}:1`]);
    const ttl = await h.redis.ttl(keys[0]!);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    expect((await lookupInvariants(h.svc, x)).checks.find((c) => c.id === 'LOOK-1')!.ok).toBe(true);
  });

  it('a correction uses a new cache key at once, so a stale 60-second entry of the old revision is never served', async () => {
    const x = await seed(2);
    h.clock.advance(HOUR, x);
    expect((await lookup(x, 1)).body.revision).toBe(1);
    expect(await h.redis.exists(`res:${x}:${roll(1)}:1`)).toBe(1);
    await h.deliver(R, staged(x, 2, 2, T0 + HOUR + 1000));
    await h.deliver(R, rowsEvent(x, 2, [1, 2], 0, { keyVersion: 2 }));
    h.clock.advance(1000, x);
    expect((await lookup(x, 1)).body.revision).toBe(2);
    expect(await h.redis.exists(`res:${x}:${roll(1)}:1-2`)).toBe(1);
  });

  it('unknown roll numbers are negatively cached for a short time, and the cache holds only proof material, never the DOB', async () => {
    const x = await seed(2);
    h.clock.advance(HOUR, x);
    await lookup(x, 1, { rollNo: 'SG26555555' });
    const k = `res:${x}:SG26555555:1`;
    expect(await h.redis.get(k)).toBe('-');
    expect(await h.redis.ttl(k)).toBeLessThanOrEqual(10);
    await lookup(x, 1);
    const cached = (await h.redis.get(`res:${x}:${roll(1)}:1`))!;
    expect(cached).not.toContain(dobOf(1));
    expect(cached.startsWith('R')).toBe(true);
  });
});

describe('result lookup: Redis is optional', () => {
  it('with Redis unreachable the lookup still answers correctly from Postgres (and does not stall)', async () => {
    const x = await seed(2);
    h.clock.advance(HOUR, x);
    const dead = createRedis('redis://127.0.0.1:1', 'dead');
    dead.on('error', () => undefined);
    const svc = new LookupService({ pool: h.db.pool, redis: dead, clock: h.clock, qrSecret: SECRET, log: h.svc.d.log });
    const t0 = Date.now();
    const out = await svc.lookupPublic(x, roll(1), dobOf(1), '10.7.7.7');
    expect(out.kind).toBe('ok');
    expect(Date.now() - t0).toBeLessThan(3000);
    const t1 = Date.now();
    const again = await svc.lookupPublic(x, roll(2), dobOf(2), '10.7.7.8');
    expect(again.kind).toBe('ok');
    expect(Date.now() - t1).toBeLessThan(500); // breaker open: no waiting on the dead Redis any more
    expect((await svc.lookupPublic(x, roll(1), '1980-01-01', '10.7.7.9')).kind).toBe('not_found');
    dead.disconnect();
  });

  it('a service with no Redis at all behaves the same', async () => {
    const x = await seed(2);
    h.clock.advance(HOUR, x);
    const svc = new LookupService({ pool: h.db.pool, redis: null, clock: h.clock, qrSecret: SECRET, log: h.svc.d.log });
    expect((await svc.lookupPublic(x, roll(1), dobOf(1), '10.7.7.7')).kind).toBe('ok');
    expect((await svc.status(x)).state).toBe('LIVE');
  });
});

describe('result lookup: abuse protection', () => {
  it('repeated wrong dates of birth lock the roll number (even for the right date), without touching others', async () => {
    const strict = await startHarness({ env: { LOOKUP_RATE_FAIL_LIMIT: '4', LOOKUP_RATE_FAIL_WINDOW_SEC: '300' } });
    try {
      const x = strict.exam();
      await strict.deliver(R, completed(x, [1, 2]));
      await strict.deliver(R, staged(x, 1, 2, T0 + 1000));
      await strict.deliver(R, rowsEvent(x, 1, [1, 2]));
      strict.clock.advance(HOUR, x);
      const guess = (n: number, dob: string) => strict.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(n), dob }, ip: '10.3.3.3' });
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) statuses.push((await guess(1, `1980-01-0${i + 1}`)).status);
      expect(statuses).toEqual([404, 404, 404, 404, 429, 429]);
      const locked = await guess(1, dobOf(1)); // the correct date is refused too: a lucky guess cannot slip through
      expect(locked.status).toBe(429);
      expect(locked.headers.get('retry-after')).toBe('60');
      expect(locked.text).not.toContain('Candidate');
      expect((await guess(2, dobOf(2))).status).toBe(200); // other roll numbers are unaffected
    } finally {
      await strict.close();
    }
  });

  it('a legitimate candidate who refreshes with the right date of birth is never throttled', async () => {
    const strict = await startHarness({ env: { LOOKUP_RATE_FAIL_LIMIT: '3' } });
    try {
      const x = strict.exam();
      await strict.deliver(R, completed(x, [1]));
      await strict.deliver(R, staged(x, 1, 1, T0 + 1000));
      await strict.deliver(R, rowsEvent(x, 1, [1]));
      strict.clock.advance(HOUR, x);
      for (let i = 0; i < 25; i++) expect((await strict.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(1), dob: dobOf(1) }, ip: '10.4.4.4' })).status).toBe(200);
    } finally {
      await strict.close();
    }
  });

  it('a single client address is limited per minute', async () => {
    const strict = await startHarness({ env: { LOOKUP_RATE_IP_PER_MIN: '5' } });
    try {
      const x = strict.exam();
      await strict.deliver(R, completed(x, [1]));
      await strict.deliver(R, staged(x, 1, 1, T0 + 1000));
      await strict.deliver(R, rowsEvent(x, 1, [1]));
      strict.clock.advance(HOUR, x);
      // the window counter lives in the shared Redis for a minute: use addresses no earlier run can have used
      const salt = `${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`;
      const busy = `10.${salt}.5`;
      const other = `10.${salt}.6`;
      const codes: number[] = [];
      for (let i = 0; i < 8; i++) codes.push((await strict.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(1), dob: dobOf(1) }, ip: busy })).status);
      expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
      expect(codes.slice(5)).toEqual([429, 429, 429]);
      expect((await strict.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(1), dob: dobOf(1) }, ip: other })).status).toBe(200);
    } finally {
      await strict.close();
    }
  });
});
