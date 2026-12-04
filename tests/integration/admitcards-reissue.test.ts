import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '@ph/contracts';
import { sleep } from '@ph/kernel';
import { planRun, startRun } from '../../services/admitcards/planner';
import { buildCardPdf, loadRenderContext, renderChunk } from '../../services/admitcards/render';
import type { RenderableCard } from '../../services/admitcards/render';
import { parseCardToken } from '../../services/admitcards/token';
import {
  BUCKETS,
  allJobs,
  assignSeats,
  candidateRecord,
  cardsOf,
  cid,
  deliver,
  events,
  expectInvariants,
  inFlight,
  liveCard,
  makeHarness,
  numberOf,
  one,
  photoBytes,
  photoKey,
  q,
  range,
  roll,
  runJobs,
  seatItem,
  seedCandidates,
  seedCentres,
  seedExam,
  seedWorld,
  sha256,
} from './admitcards-helpers';
import type { Harness } from './admitcards-helpers';

async function release(h: Harness): Promise<string> {
  const { runId } = await startRun(h.deps, h.examId, 'RELEASE', 'controller-1');
  await runJobs(h, { queue: 'plan' });
  return runId;
}

/** exam + n candidates with seats, released, every card rendered and issued */
async function issuedWorld(n: number, tuning = {}): Promise<{ h: Harness; runId: string }> {
  const h = await makeHarness(tuning);
  await seedWorld(h, n);
  const runId = await release(h);
  await runJobs(h);
  expect(await one(h, `select state from card_runs where run_id = $1`, [runId])).toEqual({ state: 'COMPLETED' });
  return { h, runId };
}

const photoUpdate = (h: Harness, n: number, version: number, o: { putObject?: boolean } = {}) => {
  const bytes = photoBytes(n, version);
  return (async () => {
    if (o.putObject !== false) await h.store.put(BUCKETS.photos, photoKey(h.examId, n, version), bytes);
    return deliver(h, 'application.photo_updated', {
      candidateId: cid(n),
      rollNo: roll(n),
      photo: { key: photoKey(h.examId, n, version), version, sha256: sha256(bytes) },
      updatedAt: h.clock.iso(h.examId),
    });
  })();
};

describe('photo update after the card was generated (last year: thousands of cards carried an old photo)', () => {
  let h: Harness;
  let oldToken: string;
  beforeAll(async () => {
    ({ h } = await issuedWorld(20));
    oldToken = (await liveCard(h, 3))!.token;
  });
  afterAll(async () => h.close());

  it('supersedes ONLY that candidate\'s card, invalidates its old token at once, and queues a priority-9 job for just that candidate', async () => {
    const jobsBefore = (await allJobs(h)).length;
    const eventsBefore = (await events(h)).length;
    h.clock.advance(60_000, h.examId);
    await photoUpdate(h, 3, 2);

    const versions = await cardsOf(h, 3);
    expect(versions.map((c) => [c.version, c.status])).toEqual([[1, 'SUPERSEDED'], [2, 'QUEUED']]);
    expect(versions[0]).toMatchObject({ reason: 'PHOTO_UPDATED', token: oldToken });
    expect(versions[0]!.invalidated_at.toISOString()).toBe(h.clock.iso(h.examId)); // exam clock, not wall clock
    expect(versions[1]).toMatchObject({ urgent: true, run_id: null, ordinal: null, photo_version: 2, photo_key: photoKey(h.examId, 3, 2) });
    expect(versions[1]!.token).not.toBe(oldToken);
    expect(parseCardToken(h.deps.qrSecret, versions[1]!.token)).toEqual({ candidateId: cid(3), version: 2 });

    // the OLD QR is invalid already - before the new card exists
    expect(await one(h, `select status, reason from cards where token = $1`, [oldToken])).toEqual({ status: 'SUPERSEDED', reason: 'PHOTO_UPDATED' });
    expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and candidate_id = $2 and status = 'ISSUED'`, [h.examId, cid(3)])).toEqual({ n: 0 });

    const invalidated = (await events<{ items: any[] }>(h, 'card.invalidated')).flatMap((e) => e.payload.items);
    expect(invalidated).toEqual([{ candidateId: cid(3), rollNo: roll(3), version: 1, token: oldToken, reason: 'PHOTO_UPDATED', invalidatedAt: h.clock.iso(h.examId) }]);

    const newJobs = (await allJobs(h)).slice(jobsBefore);
    expect(newJobs).toHaveLength(1);
    expect(newJobs[0]).toMatchObject({ routingKey: QUEUES.jobsCardsRender.name, priority: 9 });
    expect(newJobs[0]!.env.payload).toEqual({ runId: null, urgent: true, items: [{ candidateId: cid(3), version: 2 }] });

    // nobody else was touched: 19 cards still ISSUED v1, and the only new events are the invalidation
    expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED' and version = 1`, [h.examId])).toEqual({ n: 19 });
    const newEvents = (await events(h)).slice(eventsBefore);
    expect(newEvents.map((e) => e.type)).toEqual(['card.invalidated']);
  });

  it('the new card is rendered from the NEW photo (byte-for-byte the card built from photo v2, not v1)', async () => {
    await runJobs(h);
    const v2 = (await cardsOf(h, 3))[1]! as unknown as RenderableCard & { object_key: string; status: string };
    expect(v2.status).toBe('ISSUED');
    const stored = await h.store.get(BUCKETS.cards, v2.object_key);

    const ctx = await loadRenderContext(h.deps.pool, h.examId, [v2]);
    const expectedNew = await buildCardPdf(h.deps, ctx, v2);
    expect(stored.equals(expectedNew)).toBe(true);
    const asIfOldPhoto = await buildCardPdf(h.deps, ctx, { ...v2, photo_key: photoKey(h.examId, 3, 1), photo_sha256: sha256(photoBytes(3, 1)) });
    expect(stored.equals(asIfOldPhoto)).toBe(false);

    const issued = (await events<{ items: any[] }>(h, 'card.issued')).flatMap((e) => e.payload.items).filter((i) => i.candidateId === cid(3));
    expect(issued.map((i) => [i.version, i.photoVersion, i.urgent, i.runId])).toEqual([[1, 1, false, expect.any(String)], [2, 2, true, null]]);
    await expectInvariants(h);
  });

  it('a repeated, re-sent or older photo update changes nothing', async () => {
    const before = (await events(h)).length;
    const jobs = (await allJobs(h)).length;
    await photoUpdate(h, 3, 2, { putObject: false }); // re-sent (new message id, same photo version)
    await photoUpdate(h, 3, 1, { putObject: false }); // late older version
    expect((await events(h)).length).toBe(before);
    expect((await allJobs(h)).length).toBe(jobs);
    expect((await cardsOf(h, 3)).map((c) => c.status)).toEqual(['SUPERSEDED', 'ISSUED']);
    expect(await one(h, `select photo_version from candidates where exam_id = $1 and candidate_id = $2`, [h.examId, cid(3)])).toEqual({ photo_version: 2 });
  });

  it('the very same message delivered twice is applied once (inbox)', async () => {
    const bytes = photoBytes(4, 2);
    await h.store.put(BUCKETS.photos, photoKey(h.examId, 4, 2), bytes);
    const payload = { candidateId: cid(4), rollNo: roll(4), photo: { key: photoKey(h.examId, 4, 2), version: 2, sha256: sha256(bytes) }, updatedAt: h.clock.iso(h.examId) };
    const id = await deliver(h, 'application.photo_updated', payload);
    await deliver(h, 'application.photo_updated', payload, { id });
    expect(await cardsOf(h, 4).then((c) => c.map((x) => x.status))).toEqual(['SUPERSEDED', 'QUEUED']);
    expect((await events<{ items: any[] }>(h, 'card.invalidated')).flatMap((e) => e.payload.items).filter((i) => i.candidateId === cid(4))).toHaveLength(1);
  });

  it('a photo update for a candidate who never had a card just updates the candidate row', async () => {
    const h2 = await makeHarness();
    try {
      await seedWorld(h2, 5); // seats + photos, but NOT released
      await photoUpdate(h2, 2, 2);
      expect(await q(h2, `select * from cards where exam_id = $1`, [h2.examId])).toHaveLength(0);
      expect(await allJobs(h2)).toHaveLength(0);
      expect(await events(h2, 'card.invalidated')).toHaveLength(0);
      expect(await one(h2, `select photo_version, photo_key from candidates where exam_id = $1 and candidate_id = $2`, [h2.examId, cid(2)])).toEqual({ photo_version: 2, photo_key: photoKey(h2.examId, 2, 2) });
      // the release then plans it with the latest photo
      await release(h2);
      expect((await liveCard(h2, 2))!.photo_version).toBe(2);
    } finally {
      await h2.close();
    }
  });
});

describe('a QUEUED card (mid-run) is invalidated before it was ever issued', () => {
  it('leaves the run plan, the replacement jumps the queue, and the run still completes exactly once', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 20);
      const runId = await release(h);
      const bulk = (await allJobs(h, QUEUES.jobsCardsRender.name)).filter((j) => j.env.payload.runId === runId);
      expect(bulk).toHaveLength(2);

      // chunk 1 (candidates 1..10) is rendered; then candidate 15 (still QUEUED in chunk 2) gets a new photo
      await renderChunk(h.deps, h.examId, bulk[0]!.env.payload);
      await photoUpdate(h, 15, 2);
      expect(await one(h, `select done, cancelled, total from card_runs where run_id = $1`, [runId])).toEqual({ done: 10, cancelled: 1, total: 20 });

      // workers pick the urgent job first even though the bulk chunk was queued earlier
      const taken = await runJobs(h);
      expect(taken.order[0]!.priority).toBe(9);
      expect(taken.order[0]!.env.payload.items).toEqual([{ candidateId: cid(15), version: 2 }]);

      expect(await one(h, `select state, done, cancelled, total, failed from card_runs where run_id = $1`, [runId])).toEqual({ state: 'COMPLETED', done: 19, cancelled: 1, total: 20, failed: 0 });
      const completed = await events<any>(h, 'cards.run_completed');
      expect(completed).toHaveLength(1);
      expect(completed[0]!.payload).toMatchObject({ runId, total: 19, done: 19, failed: 0 }); // total = what the run still owed
      expect((await cardsOf(h, 15)).map((c) => [c.version, c.status])).toEqual([[1, 'SUPERSEDED'], [2, 'ISSUED']]);
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('the last pending card of a run being withdrawn completes the run (nothing is left to wait for)', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 6);
      const runId = await release(h);
      const job = (await allJobs(h, QUEUES.jobsCardsRender.name)).find((j) => j.env.payload.runId === runId)!;
      // render every card except candidate 4
      await renderChunk(h.deps, h.examId, { ...job.env.payload, items: job.env.payload.items.filter((i: any) => i.candidateId !== cid(4)) });
      expect(await one(h, `select state from card_runs where run_id = $1`, [runId])).toEqual({ state: 'RUNNING' });
      await deliver(h, 'application.withdrawn', { candidateId: cid(4), rollNo: roll(4), reason: 'candidate request' });
      expect(await one(h, `select state, done, cancelled, total from card_runs where run_id = $1`, [runId])).toEqual({ state: 'COMPLETED', done: 5, cancelled: 1, total: 6 });
      expect(await events(h, 'cards.run_completed')).toHaveLength(1);
      expect((await cardsOf(h, 4)).map((c) => [c.status, c.reason])).toEqual([['WITHDRAWN', 'WITHDRAWN']]);
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });
});

describe('seat changes: out-of-order and duplicate safe', () => {
  let h: Harness;
  beforeAll(async () => {
    ({ h } = await issuedWorld(12));
  });
  afterAll(async () => h.close());

  it('a higher assignmentVersion with a different seat reissues; the old token is invalidated (SEAT_CHANGED)', async () => {
    const old = (await liveCard(h, 5))!;
    await assignSeats(h, [{ n: 5, centreId: 'C-002', shift: 2, seatNo: 400, version: 2, previous: { centreId: old.centre_id, shift: old.shift, seatNo: old.seat_no } }], 'MANUAL');
    const v = await cardsOf(h, 5);
    expect(v.map((c) => [c.version, c.status])).toEqual([[1, 'SUPERSEDED'], [2, 'QUEUED']]);
    expect(v[0]).toMatchObject({ reason: 'SEAT_CHANGED', token: old.token });
    expect(v[1]).toMatchObject({ centre_id: 'C-002', shift: 2, seat_no: 400, assignment_version: 2, urgent: true });
    const inv = (await events<{ items: any[] }>(h, 'card.invalidated')).flatMap((e) => e.payload.items).find((i) => i.candidateId === cid(5));
    expect(inv).toMatchObject({ token: old.token, version: 1, reason: 'SEAT_CHANGED' });
    await runJobs(h);
    expect((await liveCard(h, 5))!.status).toBe('ISSUED');
  });

  it('events that arrive late or twice are ignored: older version, same version, duplicate message', async () => {
    const jobs = (await allJobs(h)).length;
    const evs = (await events(h)).length;
    await assignSeats(h, [{ n: 5, centreId: 'C-001', shift: 1, seatNo: 5, version: 1 }]); // the original assignment, arriving late
    await assignSeats(h, [{ n: 5, centreId: 'C-002', shift: 2, seatNo: 400, version: 2 }]); // v2 again (new message id)
    await assignSeats(h, [{ n: 5, centreId: 'C-003', shift: 3, seatNo: 1, version: 2 }]); // same version, different seat: not strictly higher
    expect((await allJobs(h)).length).toBe(jobs);
    expect((await events(h)).length).toBe(evs);
    expect(await one(h, `select centre_id, seat_no, assignment_version from seats where exam_id = $1 and candidate_id = $2`, [h.examId, cid(5)])).toEqual({ centre_id: 'C-002', seat_no: 400, assignment_version: 2 });
    expect((await cardsOf(h, 5)).map((c) => c.status)).toEqual(['SUPERSEDED', 'ISSUED']);
  });

  it('reordered events: v3 then v2 -> the card reflects v3 and exactly one replacement was made for the pair', async () => {
    await assignSeats(h, [{ n: 6, centreId: 'C-003', shift: 3, seatNo: 777, version: 3 }]);
    await assignSeats(h, [{ n: 6, centreId: 'C-002', shift: 2, seatNo: 555, version: 2 }]);
    expect(await one(h, `select seat_no, assignment_version from seats where exam_id = $1 and candidate_id = $2`, [h.examId, cid(6)])).toEqual({ seat_no: 777, assignment_version: 3 });
    const v = await cardsOf(h, 6);
    expect(v.map((c) => [c.version, c.status, c.seat_no])).toEqual([[1, 'SUPERSEDED', 6], [2, 'QUEUED', 777]]);
    await runJobs(h);
    await expectInvariants(h);
  });

  it('a higher version with the SAME seat content does not reissue (nothing changed for the candidate)', async () => {
    const before = (await events(h)).length;
    const cur = (await liveCard(h, 7))!;
    await assignSeats(h, [{ n: 7, centreId: cur.centre_id, shift: cur.shift, seatNo: cur.seat_no, version: 2 }]);
    expect((await events(h)).length).toBe(before);
    expect((await cardsOf(h, 7)).map((c) => c.status)).toEqual(['ISSUED']);
  });

  it('accommodation changes (ground floor / scribe) reissue too: the card prints them', async () => {
    const cur = (await liveCard(h, 8))!;
    await assignSeats(h, [{ n: 8, centreId: cur.centre_id, shift: cur.shift, seatNo: cur.seat_no, ground: true, scribe: true, version: 2 }]);
    const v = await cardsOf(h, 8);
    expect(v.map((c) => [c.version, c.status])).toEqual([[1, 'SUPERSEDED'], [2, 'QUEUED']]);
    expect(v[1]).toMatchObject({ ground: true, scribe: true });
    await runJobs(h);
    const issued = (await events<{ items: any[] }>(h, 'card.issued')).flatMap((e) => e.payload.items).find((i) => i.candidateId === cid(8) && i.version === 2);
    expect(issued.accommodations).toEqual({ groundFloor: true, scribe: true });
  });

  it('a big seat.assigned batch only reissues the candidates whose seat actually changed', async () => {
    const jobsBefore = (await allJobs(h)).length;
    // candidates 9 and 10 move; everyone else is re-sent with a higher version and the seat they already hold
    const items = [];
    for (const n of range(1, 12)) {
      if (n === 9 || n === 10) items.push({ n, centreId: 'C-003', shift: 3, seatNo: 900 + n, version: 5 });
      else {
        const cur = (await liveCard(h, n))!;
        items.push({ n, centreId: cur.centre_id, shift: cur.shift, seatNo: cur.seat_no, ground: cur.ground, scribe: cur.scribe, version: 9 });
      }
    }
    await assignSeats(h, items, 'CANCEL_MOVE');
    const newJobs = (await allJobs(h)).slice(jobsBefore);
    expect(newJobs).toHaveLength(2);
    expect(newJobs.every((j) => j.priority === 9 && j.env.payload.items.length === 1)).toBe(true);
    expect(newJobs.map((j) => j.env.payload.items[0].candidateId).sort()).toEqual([cid(9), cid(10)].sort());
    await runJobs(h);
    await expectInvariants(h);
  });
});

describe('withdrawal', () => {
  it('invalidates the live card as WITHDRAWN with no replacement, and nothing can bring it back', async () => {
    const { h } = await issuedWorld(8);
    try {
      const card = (await liveCard(h, 2))!;
      const jobs = (await allJobs(h)).length;
      await deliver(h, 'application.withdrawn', { candidateId: cid(2), rollNo: roll(2), reason: 'withdrew' });
      expect((await cardsOf(h, 2)).map((c) => [c.version, c.status, c.reason])).toEqual([[1, 'WITHDRAWN', 'WITHDRAWN']]);
      expect((await events<{ items: any[] }>(h, 'card.invalidated')).flatMap((e) => e.payload.items)).toEqual([
        { candidateId: cid(2), rollNo: roll(2), version: 1, token: card.token, reason: 'WITHDRAWN', invalidatedAt: h.clock.iso(h.examId) },
      ]);
      expect((await allJobs(h)).length).toBe(jobs); // no replacement job

      // late / duplicate events for the withdrawn candidate: still nothing
      await deliver(h, 'application.completed', { items: [candidateRecord(h, 2)] }); // re-sent completion must not revive
      await assignSeats(h, [{ n: 2, centreId: 'C-003', shift: 3, seatNo: 321, version: 9 }]);
      await photoUpdate(h, 2, 3);
      expect(await q(h, `select status from cards where exam_id = $1 and candidate_id = $2`, [h.examId, cid(2)])).toEqual([{ status: 'WITHDRAWN' }]);
      await release(h); // and a new release never plans it
      expect(await q(h, `select status from cards where exam_id = $1 and candidate_id = $2`, [h.examId, cid(2)])).toEqual([{ status: 'WITHDRAWN' }]);
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('a withdrawal that arrives BEFORE the application.completed of that candidate is remembered', async () => {
    const h = await makeHarness();
    try {
      await seedExam(h);
      await seedCentres(h);
      await deliver(h, 'application.withdrawn', { candidateId: cid(1), rollNo: roll(1), reason: 'duplicate application' }); // out of order: first
      await seedCandidates(h, 1, 3);
      await assignSeats(h, range(1, 3).map((n) => ({ n })));
      await release(h);
      expect((await q(h, `select candidate_id from cards where exam_id = $1 order by roll_no`, [h.examId])).map((r) => r.candidate_id)).toEqual([cid(2), cid(3)]);
      expect(await one(h, `select status, completed, name from candidates where exam_id = $1 and candidate_id = $2`, [h.examId, cid(1)])).toMatchObject({ status: 'WITHDRAWN', completed: true, name: 'Candidate Number 1' });
    } finally {
      await h.close();
    }
  });

  it('a candidate known only from an out-of-order photo event is not carded until their application completes', async () => {
    const h = await makeHarness();
    try {
      await seedExam(h);
      await seedCentres(h);
      await assignSeats(h, [{ n: 1 }]); // seat arrives first
      await photoUpdate(h, 1, 2); // then a photo update, still no application.completed
      await release(h);
      expect(await q(h, `select * from cards where exam_id = $1`, [h.examId])).toHaveLength(0);
      await seedCandidates(h, 1, 1, { photoVersion: 1 }); // completed arrives with photo v1 (older than the v2 we hold)
      expect(await one(h, `select photo_version, completed from candidates where exam_id = $1 and candidate_id = $2`, [h.examId, cid(1)])).toEqual({ photo_version: 2, completed: true });
      await release(h);
      expect((await liveCard(h, 1))!.photo_version).toBe(2); // never the old photo
    } finally {
      await h.close();
    }
  });
});

describe('seat.released', () => {
  it('invalidates the card of the seat that was released; a late release of an OLD seat does not touch the new one', async () => {
    const { h } = await issuedWorld(6);
    try {
      const cur = (await liveCard(h, 3))!;
      // a late release of a seat the candidate no longer holds
      await deliver(h, 'seat.released', { items: [{ candidateId: cid(3), rollNo: roll(3), centreId: 'C-003', shift: 3, seatNo: 999, reason: 'moved' }] });
      expect((await liveCard(h, 3))!.token).toBe(cur.token);

      await deliver(h, 'seat.released', { items: [{ candidateId: cid(3), rollNo: roll(3), centreId: cur.centre_id, shift: cur.shift, seatNo: cur.seat_no, reason: 'centre closed' }] });
      expect((await cardsOf(h, 3)).map((c) => [c.status, c.reason])).toEqual([['SUPERSEDED', 'SEAT_CHANGED']]);
      expect(await allJobs(h).then((j) => j.filter((x) => x.priority === 9))).toHaveLength(0); // no seat -> nothing to render

      // when the candidate gets a new seat later, they (having had a card) get a new card without another release
      await assignSeats(h, [{ n: 3, centreId: 'C-002', shift: 2, seatNo: 42, version: 2 }], 'TOPUP');
      expect((await cardsOf(h, 3)).map((c) => [c.version, c.status])).toEqual([[1, 'SUPERSEDED'], [2, 'QUEUED']]);
      await runJobs(h);
      expect((await liveCard(h, 3))!).toMatchObject({ status: 'ISSUED', centre_id: 'C-002', seat_no: 42 });
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('a seat released because the candidate withdrew is recorded as WITHDRAWN', async () => {
    const { h } = await issuedWorld(4);
    try {
      const cur = (await liveCard(h, 1))!;
      await deliver(h, 'seat.released', { items: [{ candidateId: cid(1), rollNo: roll(1), centreId: cur.centre_id, shift: cur.shift, seatNo: cur.seat_no, reason: 'WITHDRAWN' }] });
      expect((await cardsOf(h, 1)).map((c) => [c.status, c.reason])).toEqual([['WITHDRAWN', 'WITHDRAWN']]);
    } finally {
      await h.close();
    }
  });

  it('a release names the assignment version it freed: a late one for version 1 leaves the same seat, re-assigned as version 2, alone', async () => {
    const { h } = await issuedWorld(6);
    try {
      const cur = (await liveCard(h, 4))!;
      const seat = { candidateId: cid(4), rollNo: roll(4), centreId: cur.centre_id, shift: cur.shift, seatNo: cur.seat_no, reason: 'REALLOCATION_NO_SEAT' };
      await deliver(h, 'seat.released', { items: [{ ...seat, assignmentVersion: 1 }] });
      expect((await cardsOf(h, 4)).map((c) => [c.status, c.reason])).toEqual([['SUPERSEDED', 'SEAT_CHANGED']]);

      // re-seated in the very same seat as version 2; then the release of version 1 arrives AGAIN, late (another message)
      await assignSeats(h, [{ n: 4, centreId: cur.centre_id, shift: cur.shift, seatNo: cur.seat_no, version: 2 }], 'TOPUP');
      await deliver(h, 'seat.released', { items: [{ ...seat, assignmentVersion: 1 }] });
      expect(await one(h, `select released, assignment_version from seats where exam_id = $1 and candidate_id = $2`, [h.examId, cid(4)])).toEqual({ released: false, assignment_version: 2 });
      expect((await cardsOf(h, 4)).map((c) => [c.version, c.status])).toEqual([[1, 'SUPERSEDED'], [2, 'QUEUED']]);
      await runJobs(h);
      expect(await liveCard(h, 4)).toMatchObject({ version: 2, status: 'ISSUED' });
      await expectInvariants(h);

      // the release of the CURRENT version does free it
      await deliver(h, 'seat.released', { items: [{ ...seat, reason: 'WITHDRAWN', assignmentVersion: 2 }] });
      expect((await cardsOf(h, 4)).map((c) => [c.version, c.status])).toEqual([[1, 'SUPERSEDED'], [2, 'WITHDRAWN']]);
    } finally {
      await h.close();
    }
  });
});

describe('scenario 3: a centre cancels', () => {
  it('old cards are invalid at once, the moved candidates get new cards, each announced exactly once; a late "ACTIVE" cannot revive the centre', async () => {
    const { h } = await issuedWorld(30);
    try {
      const atC1 = (await q(h, `select candidate_id, token, seat_no from cards where exam_id = $1 and centre_id = 'C-001' and status = 'ISSUED' order by roll_no`, [h.examId])) as Array<{ candidate_id: string; token: string; seat_no: number }>;
      expect(atC1.length).toBe(10);
      const issuedBefore = (await events<{ items: any[] }>(h, 'card.issued')).flatMap((e) => e.payload.items).length;

      // 1. the centre cancels
      h.clock.advance(5_000, h.examId);
      await deliver(h, 'centre.upserted', {
        items: [{ centreId: 'C-001', name: 'Government College 1', district: 'D01', address: '1, College Road, Town 1', seatsPerShift: 500, groundSeats: 20, scribeSlots: 5, status: 'CANCELLED' }],
      });
      for (const c of atC1) expect(await one(h, `select status, reason from cards where token = $1`, [c.token])).toEqual({ status: 'SUPERSEDED', reason: 'SEAT_CHANGED' });
      expect(await liveCard(h, 1)).toBeUndefined(); // candidate 1 sat at C-001: no valid card while their centre is cancelled

      // 2. a delayed, older "ACTIVE" upsert arrives: sticky cancellation
      await deliver(h, 'centre.upserted', {
        items: [{ centreId: 'C-001', name: 'Government College 1', district: 'D01', address: '1, College Road, Town 1', seatsPerShift: 500, groundSeats: 20, scribeSlots: 5, status: 'ACTIVE' }],
      }, { occurredAt: '2026-12-01T00:00:00.000Z' });
      expect(await one(h, `select status from centres where exam_id = $1 and centre_id = 'C-001'`, [h.examId])).toEqual({ status: 'CANCELLED' });

      // 3. CANCEL_MOVE re-seats everyone elsewhere (higher assignmentVersion)
      await assignSeats(
        h,
        atC1.map((c, i) => ({ n: numberOf(c.candidate_id), centreId: 'C-002', shift: (i % 3) + 1, seatNo: 600 + i, version: 2, previous: { centreId: 'C-001', shift: 1, seatNo: c.seat_no } })),
        'CANCEL_MOVE',
      );
      await runJobs(h);

      const issuedAfter = (await events<{ items: any[] }>(h, 'card.issued')).flatMap((e) => e.payload.items);
      const fresh = issuedAfter.slice(issuedBefore);
      expect(fresh).toHaveLength(10); // each moved candidate: exactly ONE new card.issued (=> notified once)
      expect(new Set(fresh.map((i) => i.candidateId)).size).toBe(10);
      expect(fresh.every((i) => i.version === 2 && i.urgent === true && i.runId === null && i.centre.id === 'C-002')).toBe(true);
      for (const c of atC1) expect(await one(h, `select status from cards where token = $1`, [c.token])).toMatchObject({ status: 'SUPERSEDED' });
      expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED' and centre_id = 'C-001'`, [h.examId])).toEqual({ n: 0 });
      await expectInvariants(h);

      // a release afterwards plans nothing for them (they already have live cards) and never targets the cancelled centre
      await release(h);
      expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status in ('QUEUED','ISSUED')`, [h.examId])).toEqual({ n: 30 });
    } finally {
      await h.close();
    }
  });

  it('moves that arrive BEFORE the cancellation reach the same end state', async () => {
    const { h } = await issuedWorld(9);
    try {
      const atC1 = (await q(h, `select candidate_id, seat_no from cards where exam_id = $1 and centre_id = 'C-001' and status = 'ISSUED' order by roll_no`, [h.examId])) as Array<{ candidate_id: string; seat_no: number }>;
      await assignSeats(h, atC1.map((c, i) => ({ n: numberOf(c.candidate_id), centreId: 'C-003', shift: 3, seatNo: 700 + i, version: 2 })), 'CANCEL_MOVE');
      await deliver(h, 'centre.upserted', { items: [{ centreId: 'C-001', name: 'Government College 1', district: 'D01', address: '1, College Road, Town 1', seatsPerShift: 500, groundSeats: 20, scribeSlots: 5, status: 'CANCELLED' }] });
      await runJobs(h);
      expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED' and centre_id = 'C-003' and version = 2`, [h.examId])).toEqual({ n: 3 });
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('a corrected centre address reissues the cards printed with the old one; an older edit arriving late is ignored', async () => {
    const { h } = await issuedWorld(9);
    try {
      const upsert = (address: string, at?: string) =>
        deliver(h, 'centre.upserted', { items: [{ centreId: 'C-002', name: 'Government College 2', district: 'D02', address, seatsPerShift: 500, groundSeats: 20, scribeSlots: 5, status: 'ACTIVE' as const }] }, at ? { occurredAt: at } : {});
      h.clock.advance(10_000, h.examId);
      await upsert('2, College Road, Town 2'); // identical to what we hold: no reissue
      expect(await events(h, 'card.invalidated')).toHaveLength(0);
      await upsert('NEW ADDRESS: 99 Station Road');
      const inv = (await events<{ items: any[] }>(h, 'card.invalidated')).flatMap((e) => e.payload.items);
      expect(inv).toHaveLength(3);
      expect(inv.every((i) => i.reason === 'REISSUED')).toBe(true);
      await runJobs(h);
      await upsert('OLD ADDRESS', '2026-01-01T00:00:00.000Z'); // late, older edit
      expect(await one(h, `select address from centres where exam_id = $1 and centre_id = 'C-002'`, [h.examId])).toEqual({ address: 'NEW ADDRESS: 99 Station Road' });
      expect(await events(h, 'card.invalidated').then((e) => e.length)).toBe(1); // still only the one batch
      const newest = (await events<{ items: any[] }>(h, 'card.issued')).flatMap((e) => e.payload.items).filter((i) => i.version === 2);
      expect(newest.every((i) => i.centre.address === 'NEW ADDRESS: 99 Station Road')).toBe(true);
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });
});

/*
 * Write skew: a centre change and a card being decided for a candidate AT that centre are two transactions that lock different
 * things (the centre handler finds its cards by what is COMMITTED, the card creator reads the centre by what is COMMITTED), so
 * with interleaved commits each misses the other and a live card for a cancelled centre survives. These tests hold one of the two
 * transactions "in flight" (everything written, nothing committed) and start the other: the second must wait for the first.
 */
describe('a centre change racing with a card being decided', () => {
  const centreEvent = (k: number, o: { status: 'ACTIVE' | 'CANCELLED'; address?: string }) => ({
    items: [{ centreId: `C-00${k}`, name: `Government College ${k}`, district: `D0${k}`, address: o.address ?? `${k}, College Road, Town ${k}`, seatsPerShift: 500, groundSeats: 20, scribeSlots: 5, status: o.status }],
  });
  const moveTo = (n: number, k: number) => ({ runId: 'alloc-race', kind: 'MANUAL' as const, items: [seatItem({ n, centreId: `C-00${k}`, shift: 1, seatNo: 900 + n, version: 2 })] });

  it('a seat assigned to a centre while its cancellation is in flight: no live card is left at the cancelled centre', async () => {
    const { h } = await issuedWorld(6);
    try {
      const cancel = inFlight(h);
      const cancelling = deliver(h, 'centre.upserted', centreEvent(2, { status: 'CANCELLED' }), { beforeCommit: cancel.hold });
      await cancel.held;
      let moved = false;
      const moving = deliver(h, 'seat.assigned', moveTo(1, 2)).then(() => (moved = true));
      await sleep(300);
      expect(moved, 'the seat handler must wait for the centre change instead of deciding on facts that are about to change').toBe(false);
      cancel.commit();
      await Promise.all([cancelling, moving]);
      expect(await liveCard(h, 1)).toBeUndefined();
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('a centre cancelled while a seat assignment to it is in flight: the card that assignment created is invalidated', async () => {
    const { h } = await issuedWorld(6);
    try {
      const move = inFlight(h);
      const moving = deliver(h, 'seat.assigned', moveTo(1, 2), { beforeCommit: move.hold });
      await move.held;
      let cancelled = false;
      const cancelling = deliver(h, 'centre.upserted', centreEvent(2, { status: 'CANCELLED' })).then(() => (cancelled = true));
      await sleep(300);
      expect(cancelled, 'the centre handler must wait for the in-flight card decision, or it would not see its card').toBe(false);
      move.commit();
      await Promise.all([moving, cancelling]);
      expect(await liveCard(h, 1)).toBeUndefined();
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('a corrected address while a seat assignment to that centre is in flight: the new card is reissued with the corrected address', async () => {
    const { h } = await issuedWorld(6);
    try {
      const move = inFlight(h);
      const moving = deliver(h, 'seat.assigned', moveTo(1, 2), { beforeCommit: move.hold });
      await move.held;
      h.clock.advance(5_000, h.examId);
      const editing = deliver(h, 'centre.upserted', centreEvent(2, { status: 'ACTIVE', address: 'NEW ADDRESS: 99 Station Road' }));
      await sleep(300);
      move.commit();
      await Promise.all([moving, editing]);
      await runJobs(h);
      const card = (await liveCard(h, 1))!;
      expect(card).toMatchObject({ status: 'ISSUED', centre_id: 'C-002' });
      expect(card.version).toBe(3); // v2 (made by the move) was superseded by v3 because the printed address changed
      const issued = (await events<{ items: any[] }>(h, 'card.issued')).flatMap((e) => e.payload.items).filter((i) => i.candidateId === cid(1) && i.version === 3);
      expect(issued[0].centre.address).toBe('NEW ADDRESS: 99 Station Road');
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('a planner batch waits for an in-flight cancellation and plans nothing for that centre', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 6);
      const cancel = inFlight(h);
      const cancelling = deliver(h, 'centre.upserted', centreEvent(2, { status: 'CANCELLED' }), { beforeCommit: cancel.hold });
      await cancel.held;
      const { runId } = await startRun(h.deps, h.examId, 'RELEASE', 'controller-1');
      let planned = false;
      const planning = planRun(h.deps, runId).then(() => (planned = true));
      await sleep(300);
      expect(planned, 'the planner must not read centre facts that are about to change').toBe(false);
      cancel.commit();
      await Promise.all([cancelling, planning]);
      expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and centre_id = 'C-002'`, [h.examId])).toEqual({ n: 0 });
      expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'QUEUED'`, [h.examId])).toEqual({ n: 4 });
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('seat assignments never wait for each other (the centre lock is shared), only for a centre change', async () => {
    const { h } = await issuedWorld(6);
    try {
      const first = inFlight(h);
      const one_ = deliver(h, 'seat.assigned', moveTo(1, 3), { beforeCommit: first.hold });
      await first.held;
      await deliver(h, 'seat.assigned', moveTo(2, 3)); // a different candidate: completes while the first is still open
      first.commit();
      await one_;
      expect((await liveCard(h, 1))!.centre_id).toBe('C-003');
      expect((await liveCard(h, 2))!.centre_id).toBe('C-003');
    } finally {
      await h.close();
    }
  });
});
