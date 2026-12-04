import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES, registry } from '@ph/contracts';
import type { Envelope } from '@ph/contracts';
import { PermanentError, Rng, sleep } from '@ph/kernel';
import { computeChecksum } from '../../services/lookup/checksum';
import { REPLAY_TYPES } from '../../services/lookup/projections';
import { rebuildExam } from '../../services/lookup/replay';
import type { EventSource, LedgerEvent } from '../../services/lookup/replay';
import { T0, cardInvalidated, cardIssued, cardQueued, centre, cid, completed, dobOf, env, invalidatedItem, issuedItem, published, resultRow, roll, rowsEvent, runProgress, staged, tokenOf, withdrawn } from '../unit/lookup-fixtures';
import { startHarness } from './lookup-harness';
import type { Harness } from './lookup-harness';

const HOUR = 3_600_000;
const LIVE = [QUEUES.lookupCards, QUEUES.lookupResults, QUEUES.lookupTimeline];
let h: Harness;
beforeAll(async () => void (h = await startHarness()), 60_000);
afterAll(async () => void (await h.close()));

/** Everything that happened to one exam, in causal order, across every event type the lookup queues bind. */
function history(x: string): Envelope[] {
  const t = (ms: number) => new Date(T0 + ms).toISOString();
  const evs: Envelope[] = [
    env('exam.created', x, { name: 'Saptagiri Recruitment 2026', shortName: 'SRB26', year: 2026, shifts: [{ id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' }], applicationOpensAt: 'a', applicationClosesAt: 'b', feePaise: 50_000, objectionFeePaise: 10_000, questionsPerShift: 150, options: ['A', 'B', 'C', 'D'], marking: { correct: 100, wrong: -25, blank: 0 } }, t(0)),
    completed(x, [1, 2, 3, 4, 5, 6]),
    env('centre.upserted', x, { items: [{ centreId: 'C-001', name: 'Govt College 1', district: 'Tirupati', address: 'Main Rd', seatsPerShift: 500, groundSeats: 10, scribeSlots: 5, status: 'ACTIVE' }] }, t(10)),
    env('payment.captured', x, { intentId: 'pi1', purpose: 'EXAM_FEE', candidateId: cid(1), refId: null, amountPaise: 50_000, gatewayRef: 'g1', capturedAt: t(20) }, t(20)),
    env('seat.assigned', x, { runId: 'r1', kind: 'FULL', items: [{ candidateId: cid(1), rollNo: roll(1), centreId: 'C-001', shift: 1, seatNo: 12, ground: false, scribe: false, assignmentVersion: 1, fallback: false, previous: null }] }, t(30)),
    cardQueued(x, 'run-1', [1, 2, 3, 4].map((n) => ({ n, ordinal: n })), t(40)),
    runProgress(x, 'run-1', 4, 2),
    cardIssued(x, [1, 2, 3, 4].map((n) => issuedItem(n, 1))),
    cardInvalidated(x, [invalidatedItem(1, 1, 'SEAT_CHANGED'), invalidatedItem(2, 1, 'PHOTO_UPDATED')]),
    cardIssued(x, [issuedItem(1, 2), issuedItem(2, 2)]),
    cardInvalidated(x, [invalidatedItem(4, 1, 'WITHDRAWN')]),
    env('attendance.recorded', x, { centreId: 'C-001', items: [{ candidateId: cid(2), rollNo: roll(2), shift: 1, status: 'PRESENT', recordedAt: t(50) }] }, t(50)),
    env('sheet.read', x, { sheetId: 's1', candidateId: cid(2), rollNo: roll(2), shift: 1, responses: 'A'.repeat(150), imageKey: 'k', imageSha256: 'h', readBy: 'OMR', hubId: 'hub1', reviewId: null }, t(60)),
    staged(x, 1, 6, T0 + HOUR),
    rowsEvent(x, 1, [1, 2, 3], 0),
    rowsEvent(x, 1, [4, 5, 6], 1),
    published(x, 1, T0 + HOUR),
    staged(x, 2, 6, T0 + 2 * HOUR),
    env('result.rows', x, { revision: 2, page: 0, items: [1, 2, 3, 4, 5, 6].map((n) => resultRow(n, { keyVersion: 2, normalisedX100: 13_000 - n, change: { prevRevision: 1, prevRank: n, prevNormalisedX100: 12_000 - n * 10, prevSelection: null } })) }),
    staged(x, 3, 2, T0 + 3 * HOUR),
    withdrawn(x, 3),
  ];
  return evs;
}

/** Delivers an event the way the broker would: to every lookup queue that binds its type. */
async function liveDeliver(e: Envelope): Promise<void> {
  for (const q of LIVE) if ((q.bindings as string[]).includes(e.type)) await h.deliver(q, e);
}

const ledgerOf = (events: Envelope[], seed: string): LedgerEvent[] => {
  const unique = [...new Map(events.map((e) => [e.id, e])).values()];
  return new Rng(seed).shuffle([...unique]).map((e, i) => ({ seq: i + 1, id: e.id, type: e.type, version: registry.get(e.type).current, examId: e.examId, occurredAt: e.occurredAt, producer: e.producer, traceId: e.traceId, causationId: null, key: null, payload: e.payload }));
};

/** Like the real ledger endpoint: ordered by seq, filtered by type, paged by afterSeq / limit. */
function memorySource(events: LedgerEvent[], opts: { failAtPage?: number; gate?: Promise<void>; onPage?: (n: number) => void } = {}): EventSource & { pages: number } {
  const src = {
    pages: 0,
    async page(after: number, limit: number) {
      src.pages++;
      opts.onPage?.(src.pages);
      if (opts.failAtPage === src.pages) throw new Error('ledger went away');
      if (opts.gate && src.pages === 2) await opts.gate;
      const rows = events.filter((e) => e.seq > after && REPLAY_TYPES.includes(e.type)).slice(0, limit);
      return { events: rows, nextAfterSeq: rows.length ? rows[rows.length - 1]!.seq : after };
    },
  };
  return src;
}

describe('rebuild from history', () => {
  it('delete + replay reproduces EXACTLY the live checksum, although live delivery was shuffled and duplicated and the ledger has yet another order', async () => {
    const x = h.exam();
    const evs = history(x);
    const live = new Rng('live-order').shuffle([...evs, ...evs.slice(3, 9)]);
    for (const e of live) await liveDeliver(e);
    const before = await computeChecksum(h.db.pool, x);
    expect(before.parts.cardVersions.count).toBe(6);
    expect(before.parts.resultRows.map((r) => [r.revision, r.count])).toEqual([[1, 6], [2, 6]]);
    const readyBefore = (await h.db.pool.query(`select count(*)::int as n from outbox where body->>'type' = 'lookup.revision_ready' and body->>'examId' = $1`, [x])).rows[0].n;
    expect(readyBefore).toBe(2); // rev 1 and rev 2, once each

    const src = memorySource(ledgerOf(evs, 'ledger-order'));
    const r = await rebuildExam(h.db.pool, h.deps, x, src, { pageSize: 5 });
    expect(r.checksum).toBe(before.checksum);
    expect(r.parts).toEqual(before.parts);
    // the derived result statistics (outside the checksum) are rebuilt from the rows, identically
    expect(before.derived.resultStats.map((s) => [s.revision, s.candidates])).toEqual([[1, 6], [2, 6]]);
    expect(r.derived).toEqual(before.derived);
    expect(r.replayed).toBe(evs.length);
    expect(r.byType['card.issued']).toBe(2);
    expect(r.byType['result.rows']).toBe(3);
    expect(src.pages).toBeGreaterThan(3); // paginated by nextAfterSeq

    // running it again changes nothing, and replaying never announces anything
    const again = await rebuildExam(h.db.pool, h.deps, x, memorySource(ledgerOf(evs, 'yet-another-order')), { pageSize: 1000 });
    expect(again.checksum).toBe(before.checksum);
    expect((await h.db.pool.query(`select count(*)::int as n from outbox where body->>'type' = 'lookup.revision_ready' and body->>'examId' = $1`, [x])).rows[0].n).toBe(readyBefore);

    // the gate is intact after the rebuild: nothing before the minute, the correction at its own minute
    expect((await h.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(1), dob: dobOf(1) } })).status).toBe(425);
    h.clock.advance(HOUR, x);
    const one = await h.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(1), dob: dobOf(1) } });
    expect(one.body.revision).toBe(1);
    h.clock.advance(HOUR, x);
    const two = await h.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(1), dob: dobOf(1) } });
    expect(two.body.revision).toBe(2);
    expect(two.body.revisions.map((v: any) => v.revision)).toEqual([1, 2]);
    expect((await h.call('GET', `/api/v1/verify/${tokenOf(1, 2)}`)).body.valid).toBe(true);
    expect((await h.call('GET', `/api/v1/verify/${tokenOf(1, 1)}`)).body.status).toBe('SUPERSEDED');
    expect((await h.call('GET', `/api/v1/verify/${tokenOf(4, 1)}`)).body.status).toBe('WITHDRAWN');
  });

  it('repairs a read model that drifted (rows lost or damaged behind the application\'s back)', async () => {
    const x = h.exam();
    const evs = history(x);
    for (const e of evs) await liveDeliver(e);
    const good = (await computeChecksum(h.db.pool, x)).checksum;
    await h.db.pool.query(`delete from cards_current where exam_id = $1 and candidate_id = $2`, [x, cid(3)]);
    await h.db.pool.query(`delete from result_rows where exam_id = $1 and revision = 2 and roll_no = $2`, [x, roll(5)]).catch(() => undefined); // refused for READY: drift must come from elsewhere
    await h.db.pool.query(`update result_rows set doc = jsonb_set(doc, '{rank}', '999') where exam_id = $1 and revision = 1 and roll_no = $2`, [x, roll(2)]);
    expect((await computeChecksum(h.db.pool, x)).checksum).not.toBe(good);
    const r = await rebuildExam(h.db.pool, h.deps, x, memorySource(ledgerOf(evs, 's')));
    expect(r.checksum).toBe(good);
  });

  it('rebuilds the candidates and timeline projections too', async () => {
    const x = h.exam();
    const evs = history(x);
    for (const e of evs) await liveDeliver(e);
    const count = async (t: string) => (await h.db.pool.query(`select count(*)::int as n from ${t} where exam_id = $1`, [x])).rows[0].n;
    const live = { candidates: await count('candidates'), timeline: await count('timeline'), centres: await count('centres'), exams: await count('exams') };
    expect(live.candidates).toBe(6);
    await rebuildExam(h.db.pool, h.deps, x, memorySource(ledgerOf(evs, 'q')));
    expect({ candidates: await count('candidates'), timeline: await count('timeline'), centres: await count('centres'), exams: await count('exams') }).toEqual(live);
  });

  it('a ledger that fails half way rolls everything back: the old read model is untouched and still serving', async () => {
    const x = h.exam();
    const evs = history(x);
    for (const e of evs) await liveDeliver(e);
    const before = await computeChecksum(h.db.pool, x);
    await expect(rebuildExam(h.db.pool, h.deps, x, memorySource(ledgerOf(evs, 'z'), { failAtPage: 3 }), { pageSize: 4 })).rejects.toThrow('ledger went away');
    expect((await computeChecksum(h.db.pool, x)).checksum).toBe(before.checksum);
    h.clock.advance(HOUR, x);
    expect((await h.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(2), dob: dobOf(2) } })).status).toBe(200);
  });

  it('an unreachable ledger is detected before anything is deleted', async () => {
    const x = h.exam();
    for (const e of history(x)) await liveDeliver(e);
    const before = await computeChecksum(h.db.pool, x);
    await expect(rebuildExam(h.db.pool, h.deps, x, memorySource([], { failAtPage: 1 }))).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect((await computeChecksum(h.db.pool, x)).checksum).toBe(before.checksum);
  });

  it('a ledger event that no longer matches its schema aborts the rebuild without changing anything', async () => {
    const x = h.exam();
    const evs = history(x);
    for (const e of evs) await liveDeliver(e);
    const before = await computeChecksum(h.db.pool, x);
    const ledger = ledgerOf(evs, 'k');
    ledger.find((e) => e.type === 'card.issued')!.payload = { items: [{ nonsense: true }] };
    await expect(rebuildExam(h.db.pool, h.deps, x, memorySource(ledger))).rejects.toBeInstanceOf(PermanentError);
    expect((await computeChecksum(h.db.pool, x)).checksum).toBe(before.checksum);
  });

  it('keeps serving during a rebuild; a live event that arrives meanwhile waits for it and is not lost', async () => {
    const x = h.exam();
    const evs = history(x);
    for (const e of evs) await liveDeliver(e);
    h.clock.advance(HOUR, x);
    const lookup = () => h.call('POST', `/api/v1/exams/${x}/results/lookup`, { body: { rollNo: roll(3), dob: dobOf(3) } });
    const bodyBefore = (await lookup()).text;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let atSecondPage!: () => void;
    const started = new Promise<void>((r) => (atSecondPage = r));
    const src = memorySource(ledgerOf(evs, 'slow'), { gate, onPage: (n) => n === 2 && atSecondPage() });
    const rebuilding = rebuildExam(h.db.pool, h.deps, x, src, { pageSize: 5 });
    await started; // delete + first page are done inside the still-open transaction

    // readers see the complete OLD state, never a half-built one
    for (let i = 0; i < 5; i++) {
      const r = await lookup();
      expect(r.status).toBe(200);
      expect(r.text).toBe(bodyBefore);
    }
    expect((await h.call('GET', `/api/v1/verify/${tokenOf(2, 2)}`)).body.valid).toBe(true);

    // a brand new live event for this exam (it is not in the ledger snapshot) must wait for the rebuild, then apply
    let applied = false;
    const lateCard = liveDeliver(cardIssued(x, [issuedItem(3, 2, { seatNo: 321 })])).then(() => (applied = true));
    await sleep(300);
    expect(applied).toBe(false);
    release();
    await rebuilding;
    await lateCard;
    expect(applied).toBe(true);
    expect((await h.call('GET', `/api/v1/exams/${x}/cards/me/status`, { role: 'candidate', sub: cid(3) })).body).toMatchObject({ state: 'READY', version: 2, seatNo: 321 });
    expect((await lookup()).text).toBe(bodyBefore);
    expect((await h.call('GET', `/internal/exams/${x}/invariants`, { service: true })).body.checks.filter((c: any) => !c.ok)).toEqual([]);
  });

  it('two rebuilds of the same exam never run at once', async () => {
    const x = h.exam();
    const evs = history(x);
    for (const e of evs) await liveDeliver(e);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let atSecondPage!: () => void;
    const started = new Promise<void>((r) => (atSecondPage = r));
    const first = rebuildExam(h.db.pool, h.deps, x, memorySource(ledgerOf(evs, 'a'), { gate, onPage: (n) => n === 2 && atSecondPage() }), { pageSize: 5 });
    await started;
    await expect(rebuildExam(h.db.pool, h.deps, x, memorySource(ledgerOf(evs, 'b')))).rejects.toMatchObject({ code: 'REBUILD_IN_PROGRESS' });
    release();
    await first;
  });
});

describe('rebuild through the HTTP route against a ledger endpoint', () => {
  it('POST /readmodel/rebuild pages through GET /api/v1/history/events with the service token and returns {replayed, byType, checksum}', async () => {
    const x = h.exam();
    const evs = history(x);
    for (const e of evs) await liveDeliver(e);
    const before = (await h.call('GET', `/api/v1/exams/${x}/readmodel/checksum`, { role: 'admin' })).body.checksum;

    const ledger = ledgerOf(evs, 'http');
    const seen: Array<{ url: string; token: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url!, token: req.headers['x-service-token'] as string | undefined });
      const u = new URL(req.url!, 'http://x');
      const after = Number(u.searchParams.get('afterSeq'));
      const types = (u.searchParams.get('types') ?? '').split(',');
      const rows = ledger.filter((e) => e.seq > after && types.includes(e.type)).slice(0, 7); // the ledger may return less than asked
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ events: rows, nextAfterSeq: rows.length ? rows[rows.length - 1]!.seq : after }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const saved = process.env.SERVICE_URL_LEDGER;
    process.env.SERVICE_URL_LEDGER = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r = await h.call('POST', `/api/v1/exams/${x}/readmodel/rebuild`, { role: 'admin' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ examId: x, replayed: evs.length, checksum: before, checksumBefore: before, unchanged: true });
      expect(r.body.byType['card.issued']).toBe(2);
      expect(seen.length).toBeGreaterThan(3);
      expect(seen.every((s) => s.token === h.serviceToken)).toBe(true);
      expect(seen.every((s) => s.url!.startsWith('/api/v1/history/events?') && s.url!.includes(`examId=${x}`) && s.url!.includes('types='))).toBe(true);
      expect((await h.call('GET', `/api/v1/exams/${x}/readmodel/checksum`, { role: 'results_officer' })).body.checksum).toBe(before);
    } finally {
      if (saved === undefined) delete process.env.SERVICE_URL_LEDGER;
      else process.env.SERVICE_URL_LEDGER = saved;
      server.close();
    }
  });
});

void centre;
