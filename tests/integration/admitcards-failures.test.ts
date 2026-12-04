import { describe, expect, it } from 'vitest';
import { QUEUES } from '@ph/contracts';
import { healRun } from '../../services/admitcards/heal';
import { computeInvariants } from '../../services/admitcards/invariants';
import { startRun } from '../../services/admitcards/planner';
import { renderChunk } from '../../services/admitcards/render';
import { sweepOnce } from '../../services/admitcards/sweeper';
import { signCardToken } from '../../services/admitcards/token';
import {
  BUCKETS,
  allJobs,
  assignSeats,
  cardsOf,
  cid,
  deliver,
  events,
  expectInvariants,
  liveCard,
  makeHarness,
  one,
  photoBytes,
  photoKey,
  q,
  range,
  roll,
  runJobs,
  seedCandidates,
  seedCentres,
  seedExam,
  seedWorld,
  takeJobs,
} from './admitcards-helpers';
import type { Harness } from './admitcards-helpers';

async function release(h: Harness): Promise<string> {
  const { runId } = await startRun(h.deps, h.examId, 'RELEASE', 'controller-1');
  await runJobs(h, { queue: 'plan' });
  return runId;
}
const run = (h: Harness, runId: string) => one(h, `select * from card_runs where run_id = $1`, [runId]);
const cardKey = (h: Harness, n: number, v = 1) => `${BUCKETS.cards}/cards/${h.examId}/${cid(n)}/v${v}.pdf`;

describe('render failures never block the run and never print a wrong card', () => {
  it('a missing photo is retried, then parked; the run completes with failed=1 + an alert; heal replaces the card once the photo is back', async () => {
    const h = await makeHarness({ maxFails: 3 });
    try {
      await seedWorld(h, 5);
      const lost = h.store.objects.get(`${BUCKETS.photos}/${photoKey(h.examId, 3, 1)}`)!;
      h.store.objects.delete(`${BUCKETS.photos}/${photoKey(h.examId, 3, 1)}`);
      const runId = await release(h);
      const { processed } = await runJobs(h); // the kernel would retry the transient failure with back-off; emulated
      expect(processed).toBe(1);

      const [c3] = await cardsOf(h, 3);
      expect(c3).toMatchObject({ status: 'QUEUED', fail_count: 3 });
      expect(c3!.failed_at).not.toBeNull();
      expect(c3!.last_error).toContain('PHOTO_MISSING');
      expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED'`, [h.examId])).toEqual({ n: 4 }); // neighbours were not blocked
      expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', total: 5, done: 4, failed: 1, cancelled: 0 });
      expect((await events<any>(h, 'cards.run_completed'))[0]!.payload).toMatchObject({ total: 5, done: 4, failed: 1 });
      const alerts = await events<any>(h, 'ops.alert');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.payload).toMatchObject({ kind: 'CARD_RENDER_FAILED', service: 'admitcards', ref: { parkedNow: 1, parkedTotal: 1, rollNos: [roll(3)] } });

      // the invariants say so, and only about this
      const inv = (await computeInvariants(h.deps, h.examId)).checks;
      expect(inv.filter((c) => !c.ok).map((c) => c.id)).toEqual(['CARD-8']);

      // operator: the photo is restored; heal
      h.store.objects.set(`${BUCKETS.photos}/${photoKey(h.examId, 3, 1)}`, lost);
      const healed = await healRun(h.deps, h.examId, runId, 'controller-1');
      expect(healed).toMatchObject({ replacedFailed: 1, alreadyPlanning: false });
      expect((await cardsOf(h, 3)).map((c) => [c.version, c.status, c.reason])).toEqual([[1, 'SUPERSEDED', 'REISSUED'], [2, 'QUEUED', null]]);
      expect(await run(h, runId)).toMatchObject({ failed: 0, cancelled: 1, total: 5, done: 4 }); // never reset in place: the history stays truthful
      await runJobs(h);
      expect((await liveCard(h, 3))!.status).toBe('ISSUED');
      expect(await one(h, `select state, total from card_runs where run_id = (select run_id from card_runs where kind = 'HEAL')`)).toEqual({ state: 'COMPLETED', total: 0 });
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('a storage outage shorter than the park window never parks a healthy card: everything issues once storage is back, no operator needed', async () => {
    const h = await makeHarness({ maxFails: 2, parkAfterMs: 600_000 });
    try {
      await seedWorld(h, 8);
      const runId = await release(h);
      const job = (await allJobs(h, QUEUES.jobsCardsRender.name)).find((j) => j.env.payload.runId === runId)!;
      h.store.getFault = () => new Error('S3 unreachable'); // photos cannot be fetched
      for (let attempt = 0; attempt < 6; attempt++) await expect(renderChunk(h.deps, h.examId, job.env.payload)).rejects.toThrow(/could not be rendered yet/); // way past maxFails
      expect(await q(h, `select candidate_id from cards where exam_id = $1 and failed_at is not null`, [h.examId])).toHaveLength(0);
      expect(await one(h, `select min(fail_count)::int as n from cards where exam_id = $1`, [h.examId])).toEqual({ n: 6 });
      h.store.getFault = null; // storage is back
      expect(await renderChunk(h.deps, h.examId, job.env.payload)).toMatchObject({ issued: 8, retryable: 0 });
      expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', done: 8, failed: 0 });
      expect(await events(h, 'ops.alert')).toHaveLength(0);
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('operator alerts are rate limited: parking cards in many chunks raises one alert, not one per chunk', async () => {
    const h = await makeHarness({ chunkSize: 5 });
    try {
      await seedExam(h);
      await seedCentres(h);
      await seedCandidates(h, 1, 10, { fakeSha: true });
      for (const n of [1, 6]) await h.store.put(BUCKETS.photos, photoKey(h.examId, n, 1), Buffer.from('not an image')); // one broken photo in each chunk
      await assignSeats(h, range(1, 10).map((n) => ({ n })));
      await release(h);
      await runJobs(h);
      expect(await q(h, `select candidate_id from cards where exam_id = $1 and failed_at is not null`, [h.examId])).toHaveLength(2);
      const alerts = await events<any>(h, 'ops.alert');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.payload.ref).toMatchObject({ parkedNow: 1 });
    } finally {
      await h.close();
    }
  });

  it('an undecodable photo is a permanent failure at once: no retries, no PDF', async () => {
    const h = await makeHarness({ maxFails: 5 });
    try {
      await seedExam(h);
      await seedCentres(h);
      await seedCandidates(h, 1, 3, { fakeSha: true }); // announced sha is not a digest: size/format are the only checks
      await h.store.put(BUCKETS.photos, photoKey(h.examId, 2, 1), Buffer.from('this is not an image at all'));
      await assignSeats(h, range(1, 3).map((n) => ({ n })));
      const runId = await release(h);
      const { processed } = await runJobs(h);
      expect(processed).toBe(1); // no TransientError => no redelivery
      const [c2] = await cardsOf(h, 2);
      expect(c2).toMatchObject({ status: 'QUEUED', fail_count: 1 });
      expect(c2!.failed_at).not.toBeNull();
      expect(c2!.last_error).toContain('PHOTO_UNREADABLE');
      expect(h.store.objects.has(cardKey(h, 2))).toBe(false);
      expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', done: 2, failed: 1 });
    } finally {
      await h.close();
    }
  });

  it('a photo whose bytes do not match the sha256 applications announced is NEVER printed on a card', async () => {
    const h = await makeHarness({ maxFails: 2 });
    try {
      await seedWorld(h, 4);
      // storage now holds a different (valid) image under candidate 2's photo key: an old/overwritten photo
      await h.store.put(BUCKETS.photos, photoKey(h.examId, 2, 1), photoBytes(2, 99));
      const runId = await release(h);
      await runJobs(h);
      expect(h.store.objects.has(cardKey(h, 2))).toBe(false); // no PDF with the wrong photo exists anywhere
      const [c2] = await cardsOf(h, 2);
      expect(c2!.status).toBe('QUEUED');
      expect(c2!.last_error).toContain('PHOTO_MISMATCH');
      expect(await run(h, runId)).toMatchObject({ done: 3, failed: 1 });
      for (const n of [1, 3, 4]) expect(h.store.objects.has(cardKey(h, n))).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('transient storage errors are retried and nobody is parked', async () => {
    const h = await makeHarness({ maxFails: 3 });
    try {
      await seedWorld(h, 8);
      let failures = 2;
      h.store.putFault = (bucket) => (bucket === BUCKETS.cards && failures-- > 0 ? new Error('S3 503 slow down') : null);
      const runId = await release(h);
      await runJobs(h);
      expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', done: 8, failed: 0 });
      expect(await q(h, `select candidate_id from cards where exam_id = $1 and fail_count > 0`, [h.examId])).toHaveLength(2);
      expect(await q(h, `select candidate_id from cards where exam_id = $1 and failed_at is not null`, [h.examId])).toHaveLength(0);
      expect(await events(h, 'ops.alert')).toHaveLength(0);
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('reference data that arrives late (a centre) is waited for, not treated as a failure', async () => {
    const h = await makeHarness({ maxFails: 3 });
    try {
      await seedExam(h);
      await seedCentres(h, 2); // C-003 unknown yet
      await seedCandidates(h, 1, 6);
      await assignSeats(h, range(1, 6).map((n) => ({ n })));
      const runId = await release(h);
      const job = (await allJobs(h, QUEUES.jobsCardsRender.name)).find((j) => j.env.payload.runId === runId)!;
      await expect(renderChunk(h.deps, h.examId, job.env.payload)).rejects.toThrow(/could not be rendered yet/);
      expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED'`, [h.examId])).toEqual({ n: 4 });
      await deliver(h, 'centre.upserted', { items: [{ centreId: 'C-003', name: 'Late Centre', district: 'D03', address: 'Somewhere', seatsPerShift: 100, groundSeats: 1, scribeSlots: 1, status: 'ACTIVE' }] });
      expect(await renderChunk(h.deps, h.examId, job.env.payload)).toMatchObject({ issued: 2, retryable: 0, parked: 0 });
      expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', done: 6, failed: 0 });
    } finally {
      await h.close();
    }
  });
});

describe('the sweeper (safety net behind the broker)', () => {
  const idle = { messages: 0, consumers: 1 };
  const age = (h: Harness, where = 'true') => h.db.pool.query(`update cards set enqueued_at = now() - interval '5 minutes', attempted_at = null where exam_id = $1 and ${where}`, [h.examId]);

  async function lostJobsWorld(n: number, tuning = {}) {
    const h = await makeHarness({ chunkSize: 10, ...tuning });
    await seedWorld(h, n);
    const runId = await release(h);
    const lost = await takeJobs(h, QUEUES.jobsCardsRender.name); // the broker lost them (purged queue / restored backup)
    expect(lost.length).toBe(Math.ceil(n / 10));
    return { h, runId };
  }

  it('re-enqueues cards whose job is lost; the run then completes with no gap and no duplicate', async () => {
    const { h, runId } = await lostJobsWorld(30);
    try {
      h.deps.signals = { renderQueue: async () => idle };
      expect(await sweepOnce(h.deps)).toMatchObject({ cardsRequeued: 0 }); // too young: their job may still be on its way
      await age(h);
      const first = await sweepOnce(h.deps);
      expect(first).toMatchObject({ cardsRequeued: 30, jobs: 3 });
      expect(await sweepOnce(h.deps)).toMatchObject({ cardsRequeued: 0, jobs: 0 }); // re-stamped: no storm of duplicates

      const jobs = await allJobs(h, QUEUES.jobsCardsRender.name);
      const re = jobs.slice(-3);
      expect(re.every((j) => j.priority === 1)).toBe(true);
      expect(re.flatMap((j) => j.env.payload.items.map((i: any) => i.candidateId)).sort()).toEqual(range(1, 30).map(cid).sort());

      await runJobs(h);
      expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', done: 30 });
      const issued = (await events<any>(h, 'card.issued')).flatMap((e) => e.payload.items);
      expect(issued).toHaveLength(30);
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('does NOT turn a healthy backlog into duplicates: waiting cards in a busy queue are left alone', async () => {
    const { h } = await lostJobsWorld(30);
    try {
      await age(h);
      h.deps.signals = { renderQueue: async () => ({ messages: 3, consumers: 2 }) }; // jobs are waiting their turn
      expect(await sweepOnce(h.deps)).toMatchObject({ cardsRequeued: 0, jobs: 0 });
      h.deps.signals = { renderQueue: async () => null }; // broker unknown: be conservative
      expect(await sweepOnce(h.deps)).toMatchObject({ cardsRequeued: 0 });
    } finally {
      await h.close();
    }
  });

  it('cards left behind the run\'s frontier lost their job even in a busy queue', async () => {
    const { h, runId } = await lostJobsWorld(30, { frontierSlack: 5 });
    try {
      await age(h);
      h.deps.signals = { renderQueue: async () => ({ messages: 9, consumers: 2 }) };
      // the run has already issued up to ordinal 20; ordinals 1..14 are > slack behind it
      await h.db.pool.query(`update card_runs set max_issued_ordinal = 20 where run_id = $1`, [runId]);
      const r = await sweepOnce(h.deps);
      expect(r.cardsRequeued).toBe(14);
      const requeued = (await allJobs(h, QUEUES.jobsCardsRender.name)).slice(-2).flatMap((j) => j.env.payload.items.length);
      expect(requeued.reduce((a: number, b: number) => a + b, 0)).toBe(14);
    } finally {
      await h.close();
    }
  });

  it('an urgent replacement that did not render quickly is re-sent at priority 9', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 6);
      await release(h);
      await runJobs(h);
      await deliver(h, 'application.photo_updated', { candidateId: cid(2), rollNo: roll(2), photo: { key: photoKey(h.examId, 2, 2), version: 2, sha256: 'x' }, updatedAt: h.clock.iso(h.examId) });
      await h.store.put(BUCKETS.photos, photoKey(h.examId, 2, 2), photoBytes(2, 2));
      await takeJobs(h); // its job is lost
      await age(h, `status = 'QUEUED'`);
      h.deps.signals = { renderQueue: async () => ({ messages: 500, consumers: 3 }) }; // even with a long bulk backlog
      const r = await sweepOnce(h.deps);
      expect(r).toMatchObject({ cardsRequeued: 1, jobs: 1 });
      const last = (await allJobs(h)).at(-1)!;
      expect(last.priority).toBe(9);
      expect(last.env.payload).toEqual({ runId: null, urgent: true, items: [{ candidateId: cid(2), version: 2 }] });
      await runJobs(h);
      expect((await liveCard(h, 2))!.status).toBe('ISSUED');
    } finally {
      await h.close();
    }
  });

  it('waits while this service\'s own outbox still holds unpublished render jobs (the relay is just behind), and respects a recent attempt', async () => {
    const { h } = await makeHarness().then(async (h) => {
      await seedWorld(h, 10);
      await release(h); // jobs sit unpublished in the outbox
      return { h };
    });
    try {
      h.deps.signals = { renderQueue: async () => idle };
      await age(h);
      expect(await sweepOnce(h.deps)).toMatchObject({ cardsRequeued: 0, skipped: 'outbox-backlog' });
      await takeJobs(h, QUEUES.jobsCardsRender.name);
      await h.db.pool.query(`update cards set attempted_at = now() where exam_id = $1`, [h.examId]); // a worker is on it right now
      expect(await sweepOnce(h.deps)).toMatchObject({ cardsRequeued: 0 });
      await h.db.pool.query(`update cards set attempted_at = now() - interval '5 minutes' where exam_id = $1`, [h.examId]);
      expect(await sweepOnce(h.deps)).toMatchObject({ cardsRequeued: 10 });
    } finally {
      await h.close();
    }
  });

  it('a card enqueued longer ago than the orphan bound is swept whatever the queue looks like', async () => {
    const { h } = await lostJobsWorld(10, { orphanAfterMs: 60_000 });
    try {
      h.deps.signals = { renderQueue: async () => ({ messages: 10, consumers: 1 }) };
      await age(h);
      expect(await sweepOnce(h.deps)).toMatchObject({ cardsRequeued: 10 });
    } finally {
      await h.close();
    }
  });

  it('resumes a planner whose message was lost, exactly once', async () => {
    const h = await makeHarness({ planBatch: 5 });
    try {
      await seedWorld(h, 12);
      const { runId } = await startRun(h.deps, h.examId, 'RELEASE', 'c');
      await takeJobs(h, QUEUES.jobsCardsPlan.name); // lost
      expect(await sweepOnce(h.deps)).toMatchObject({ plannersResumed: 0 }); // heartbeat is fresh
      await h.db.pool.query(`update card_runs set plan_heartbeat_at = now() - interval '5 minutes' where run_id = $1`, [runId]);
      expect(await sweepOnce(h.deps)).toMatchObject({ plannersResumed: 1 });
      expect(await sweepOnce(h.deps)).toMatchObject({ plannersResumed: 0 }); // heartbeat bumped: not re-sent every 5 seconds
      await runJobs(h);
      expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', total: 12, done: 12 });
    } finally {
      await h.close();
    }
  });

  it('completes a run whose counters say nothing is pending (belt and braces), announcing it once', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 4);
      const runId = await release(h);
      await runJobs(h);
      // simulate a lost completion: counters are final but the state never flipped
      await h.db.pool.query(`update card_runs set state = 'RUNNING', completed_at = null where run_id = $1`, [runId]);
      const before = (await events(h, 'cards.run_completed')).length;
      expect(await sweepOnce(h.deps)).toMatchObject({ runsSettled: 1 });
      expect(await sweepOnce(h.deps)).toMatchObject({ runsSettled: 0 });
      expect((await events(h, 'cards.run_completed')).length).toBe(before + 1);
    } finally {
      await h.close();
    }
  });
});

describe('invariants are enforced by the database, not by application code', () => {
  async function world() {
    const h = await makeHarness();
    await seedWorld(h, 4);
    await release(h);
    await runJobs(h);
    return h;
  }
  const insertCard = (h: Harness, n: number, version: number, status: string, extra: Record<string, unknown> = {}) =>
    h.db.pool.query(
      `insert into cards (exam_id, candidate_id, version, token, status, object_key, roll_no, centre_id, shift, seat_no, assignment_version, photo_key, photo_version, issued_at, invalidated_at, reason)
       values ($1, $2, $3, $4, $5, 'k', 'r', 'C-001', 1, 1, 1, 'p', 1, $6, $7, $8)`,
      [h.examId, cid(n), version, (extra.token as string) ?? `test-token-${n}-${version}-${Math.random()}`, status, extra.issued ?? null, extra.invalidated ?? null, extra.reason ?? null],
    );

  it('CARD-1: a second live card for a candidate is rejected (partial unique index), QUEUED or ISSUED', async () => {
    const h = await world();
    try {
      await expect(insertCard(h, 1, 9, 'QUEUED')).rejects.toMatchObject({ code: '23505', constraint: 'cards_one_live_per_candidate' });
      await expect(insertCard(h, 1, 9, 'ISSUED', { issued: new Date() })).rejects.toMatchObject({ code: '23505', constraint: 'cards_one_live_per_candidate' });
      // an invalid (superseded) version may coexist
      await insertCard(h, 1, 9, 'SUPERSEDED', { invalidated: new Date(), reason: 'REISSUED' });
      // and the live one cannot be "revived" next to another live one
      await expect(h.db.pool.query(`update cards set status = 'ISSUED', issued_at = now() where exam_id = $1 and candidate_id = $2 and version = 9`, [h.examId, cid(1)])).rejects.toMatchObject({ code: '23505' });
    } finally {
      await h.close();
    }
  });

  it('CARD-5: a token belongs to exactly one card', async () => {
    const h = await world();
    try {
      const t = (await one(h, `select token from cards where exam_id = $1 and candidate_id = $2`, [h.examId, cid(1)])).token as string;
      await expect(insertCard(h, 2, 9, 'SUPERSEDED', { token: t, invalidated: new Date(), reason: 'REISSUED' })).rejects.toMatchObject({ code: '23505', constraint: 'cards_exam_token_uq' });
    } finally {
      await h.close();
    }
  });

  it('CARD-3 & status rules: ISSUED needs issued_at; invalid needs invalidated_at and a reason; QUEUED was never issued; versions are 1..65535', async () => {
    const h = await world();
    try {
      await expect(insertCard(h, 1, 7, 'ISSUED')).rejects.toMatchObject({ code: '23514', constraint: 'cards_issued_has_time_chk' });
      await expect(insertCard(h, 1, 7, 'SUPERSEDED', { reason: 'X' })).rejects.toMatchObject({ code: '23514', constraint: 'cards_invalid_has_time_chk' });
      await expect(insertCard(h, 1, 7, 'WITHDRAWN', { invalidated: new Date() })).rejects.toMatchObject({ code: '23514', constraint: 'cards_invalid_has_time_chk' });
      await expect(insertCard(h, 1, 7, 'QUEUED', { issued: new Date() })).rejects.toMatchObject({ code: '23514' });
      await expect(insertCard(h, 1, 7, 'DELETED')).rejects.toMatchObject({ code: '23514', constraint: 'cards_status_chk' });
      await expect(insertCard(h, 1, 0, 'SUPERSEDED', { invalidated: new Date(), reason: 'R' })).rejects.toMatchObject({ code: '23514', constraint: 'cards_version_chk' });
      await expect(insertCard(h, 1, 70000, 'SUPERSEDED', { invalidated: new Date(), reason: 'R' })).rejects.toMatchObject({ code: '23514' });
      await expect(h.db.pool.query(`update cards set status = 'SUPERSEDED' where exam_id = $1 and candidate_id = $2`, [h.examId, cid(1)])).rejects.toMatchObject({ code: '23514' });
    } finally {
      await h.close();
    }
  });

  it('only one planner per exam, and run counters can never exceed the plan', async () => {
    const h = await world();
    try {
      await h.db.pool.query(`insert into card_runs (run_id, exam_id, state) values ('p1', $1, 'PLANNING')`, [h.examId]);
      await expect(h.db.pool.query(`insert into card_runs (run_id, exam_id, state) values ('p2', $1, 'PLANNING')`, [h.examId])).rejects.toMatchObject({ code: '23505', constraint: 'card_runs_one_planning_per_exam' });
      await expect(h.db.pool.query(`update card_runs set done = total + 1 where run_id = 'p1'`)).rejects.toMatchObject({ code: '23514', constraint: 'card_runs_counters_chk' });
      await expect(h.db.pool.query(`update card_runs set failed = -1 where run_id = 'p1'`)).rejects.toMatchObject({ code: '23514' });
      await expect(h.db.pool.query(`update card_runs set state = 'PAUSED' where run_id = 'p1'`)).rejects.toMatchObject({ code: '23514' });
    } finally {
      await h.close();
    }
  });

  it('the invariant checks notice real corruption: stale seat/photo, a lost PDF, a forged token, drifting counters', async () => {
    const h = await world();
    try {
      await expectInvariants(h);
      const bad = async () => (await computeInvariants(h.deps, h.examId)).checks.filter((c) => !c.ok).map((c) => c.id);

      // CARD-2: a candidate's photo moved but the card was never replaced (the bug that cost the board last year)
      await h.db.pool.query(`update candidates set photo_version = 2 where exam_id = $1 and candidate_id = $2`, [h.examId, cid(2)]);
      expect(await bad()).toEqual(['CARD-2']);
      // ... and the planner heals it: a release replaces the stale card
      await release(h);
      await runJobs(h);
      expect(await bad()).toEqual([]);
      expect((await cardsOf(h, 2)).map((c) => [c.version, c.status, c.photo_version])).toEqual([[1, 'SUPERSEDED', 1], [2, 'ISSUED', 2]]);

      // CARD-4: the PDF is gone
      h.store.remove(BUCKETS.cards, (await liveCard(h, 3))!.object_key);
      expect(await bad()).toEqual(['CARD-4']);
      await h.store.put(BUCKETS.cards, (await liveCard(h, 3))!.object_key, Buffer.from('%PDF-restored'));
      expect(await bad()).toEqual([]);

      // CARD-7: a token that was not minted by the board
      await h.db.pool.query(`update cards set token = $3 where exam_id = $1 and candidate_id = $2 and status = 'ISSUED'`, [h.examId, cid(4), signCardToken('someone-elses-secret', cid(4), 1)]);
      expect(await bad()).toEqual(['CARD-7']);
      await h.db.pool.query(`update cards set token = $3 where exam_id = $1 and candidate_id = $2 and status = 'ISSUED'`, [h.examId, cid(4), signCardToken(h.deps.qrSecret, cid(4), 1)]);

      // CARD-6: a counter that drifted from the rows
      await h.db.pool.query(`update card_runs set done = done - 1 where exam_id = $1 and kind = 'RELEASE' and state = 'COMPLETED' and total > 0`, [h.examId]);
      expect(await bad()).toEqual(['CARD-6']);
    } finally {
      await h.close();
    }
  });

  it('CARD-2 only demands coverage for candidates seated BEFORE the latest completed run began (later ones wait for the next release)', async () => {
    const h = await world();
    try {
      await seedCandidates(h, 5, 5);
      await assignSeats(h, [{ n: 5 }], 'TOPUP');
      const c2 = (await computeInvariants(h.deps, h.examId)).checks.find((c) => c.id === 'CARD-2')!;
      expect(c2.ok).toBe(true);
      expect(c2.detail).toMatchObject({ awaitingNextRelease: 1, missingAfterCompletedRun: 0 });
      await release(h);
      await runJobs(h);
      expect((await computeInvariants(h.deps, h.examId)).checks.find((c) => c.id === 'CARD-2')!.detail).toMatchObject({ awaitingNextRelease: 0, withLiveCard: 5 });
    } finally {
      await h.close();
    }
  });
});

describe('run progress events', () => {
  it('are throttled per run (database-decided) and end with exactly one COMPLETED; the rate is a smoothed number', async () => {
    const h = await makeHarness({ chunkSize: 5, planBatch: 50, progressEveryMs: 60_000 });
    try {
      await seedWorld(h, 40);
      const runId = await release(h);
      await runJobs(h);
      const progress = (await events<any>(h, 'cards.run_progress')).filter((e) => e.payload.runId === runId);
      const running = progress.filter((e) => e.payload.state === 'RUNNING');
      const completed = progress.filter((e) => e.payload.state === 'COMPLETED');
      expect(running).toHaveLength(1); // 8 chunk commits within the 60 s window: one event
      expect(completed).toHaveLength(1);
      expect(completed[0]!.payload).toMatchObject({ total: 40, done: 40, failed: 0 });
      expect(typeof completed[0]!.payload.ratePerSec).toBe('number');
      expect(await events(h, 'cards.run_completed')).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('without throttling, every commit reports monotonic progress with a constant total', async () => {
    const h = await makeHarness({ chunkSize: 5, planBatch: 50, progressEveryMs: 0 });
    try {
      await seedWorld(h, 20);
      const runId = await release(h);
      await runJobs(h);
      const p = (await events<any>(h, 'cards.run_progress')).filter((e) => e.payload.runId === runId).map((e) => e.payload);
      expect(p.length).toBeGreaterThanOrEqual(5);
      expect(p.every((x) => x.total === 20)).toBe(true);
      expect(p.map((x) => x.done)).toEqual([...p.map((x) => x.done)].sort((a, b) => a - b));
      expect(p.at(-1)).toMatchObject({ state: 'COMPLETED', done: 20 });
      expect(p.every((x) => x.ratePerSec >= 0)).toBe(true);
    } finally {
      await h.close();
    }
  });
});
