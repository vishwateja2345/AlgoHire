import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES, registry } from '@ph/contracts';
import { sleep } from '@ph/kernel';
import { startRun, planRun, planBatch } from '../../services/admitcards/planner';
import { renderChunk, SimulatedCrash } from '../../services/admitcards/render';
import { parseCardToken } from '../../services/admitcards/token';
import {
  BUCKETS,
  allJobs,
  assignSeats,
  cardsOf,
  cid,
  events,
  expectInvariants,
  makeHarness,
  one,
  q,
  range,
  runJobs,
  seedWorld,
} from './admitcards-helpers';
import type { Harness } from './admitcards-helpers';

/** plan a release synchronously: open the run, run the planner job */
async function release(h: Harness): Promise<string> {
  const { runId } = await startRun(h.deps, h.examId, 'RELEASE', 'controller-1');
  await runJobs(h, { queue: 'plan' });
  return runId;
}
const run = (h: Harness, runId: string) => one(h, `select * from card_runs where run_id = $1`, [runId]);

describe('planner: release is idempotent and resumable', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness();
  });
  afterAll(async () => h.close());

  it('plans exactly one QUEUED card per candidate with a seat, ordered by roll number, with batch-shaped events and chunked priority-1 jobs', async () => {
    await seedWorld(h, 25);
    const runId = await release(h);

    const cards = await q(h, `select * from cards where exam_id = $1 order by ordinal`, [h.examId]);
    expect(cards).toHaveLength(25);
    expect(cards.map((c) => c.status)).toEqual(Array(25).fill('QUEUED'));
    expect(cards.map((c) => c.ordinal)).toEqual(range(1, 25)); // stable position in the run
    expect(cards.map((c) => c.roll_no)).toEqual([...cards.map((c) => c.roll_no)].sort()); // roll-number order
    expect(cards.every((c) => c.run_id === runId && c.version === 1 && !c.urgent)).toBe(true);
    for (const c of cards) expect(parseCardToken(h.deps.qrSecret, c.token)).toEqual({ candidateId: c.candidate_id, version: 1 });

    const queued = await events<{ runId: string; items: Array<{ candidateId: string; ordinal: number }> }>(h, 'card.queued');
    const items = queued.flatMap((e) => e.payload.items);
    expect(items.map((i) => i.candidateId).sort()).toEqual(range(1, 25).map(cid).sort()); // each candidate exactly once
    expect(queued.every((e) => e.payload.items.length <= 500 && e.payload.runId === runId)).toBe(true);

    const jobs = await allJobs(h, QUEUES.jobsCardsRender.name);
    expect(jobs).toHaveLength(Math.ceil(25 / h.deps.tuning.chunkSize));
    expect(jobs.every((j) => j.priority === 1)).toBe(true);
    expect(jobs.flatMap((j) => j.env.payload.items)).toHaveLength(25);

    const r = await run(h, runId);
    expect(r).toMatchObject({ state: 'RUNNING', total: 25, done: 0, failed: 0, cancelled: 0 });
    await expectInvariants(h);
  });

  it('releasing again while nothing was rendered plans nothing new: every candidate still has exactly one live card', async () => {
    const before = await q(h, `select candidate_id, version from cards where exam_id = $1 order by candidate_id`, [h.examId]);
    const runId = await release(h);
    const r = await run(h, runId);
    expect(r).toMatchObject({ state: 'COMPLETED', total: 0, done: 0 }); // empty run completes at once
    const after = await q(h, `select candidate_id, version from cards where exam_id = $1 order by candidate_id`, [h.examId]);
    expect(after).toEqual(before);
    expect(await events(h, 'cards.run_completed')).toHaveLength(1); // for the empty run; the first run is still rendering
    await expectInvariants(h);
  });
});

describe('planner: concurrency and crashes', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness({ planBatch: 7 });
    await seedWorld(h, 30);
  });
  afterAll(async () => h.close());

  it('two simultaneous releases open ONE run (partial unique index): double-clicks are harmless', async () => {
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => startRun(h.deps, h.examId, 'RELEASE', 'controller-1')));
    expect(new Set([a.runId, b.runId, c.runId]).size).toBe(1);
    expect([a, b, c].filter((x) => x.created)).toHaveLength(1);
    expect((await q(h, `select run_id from card_runs where exam_id = $1`, [h.examId])).length).toBe(1);
  });

  it('a planner that dies between batches resumes from its cursor: no gap, no duplicate; planners racing on one run never double-plan', async () => {
    const runId = (await one(h, `select run_id from card_runs where exam_id = $1`, [h.examId])).run_id as string;
    // "worker 1" plans two batches (14 candidates) and is killed
    expect(await planBatch(h.deps, runId)).toBe('more');
    expect(await planBatch(h.deps, runId)).toBe('more');
    const mid = await run(h, runId);
    expect(mid).toMatchObject({ state: 'PLANNING', total: 14, next_ordinal: 15 });

    // two replacement planners (e.g. the redelivered message AND the sweeper's duplicate) run concurrently
    const results = await Promise.all([planRun(h.deps, runId), planRun(h.deps, runId)]);
    expect(results.some((r) => r === 'finished')).toBe(true);

    const cards = await q(h, `select candidate_id, ordinal from cards where exam_id = $1 order by ordinal`, [h.examId]);
    expect(cards).toHaveLength(30);
    expect(new Set(cards.map((c) => c.candidate_id)).size).toBe(30);
    expect(cards.map((c) => c.ordinal)).toEqual(range(1, 30)); // ordinals contiguous and unique
    expect(await run(h, runId)).toMatchObject({ state: 'RUNNING', total: 30 });
    const queued = (await events<{ items: Array<{ candidateId: string }> }>(h, 'card.queued')).flatMap((e) => e.payload.items.map((i) => i.candidateId));
    expect(queued.sort()).toEqual(range(1, 30).map(cid).sort()); // card.queued announced each candidate once
    await expectInvariants(h);
  });

  it('a stale planner message for a finished run is a no-op', async () => {
    const runId = (await one(h, `select run_id from card_runs where exam_id = $1`, [h.examId])).run_id as string;
    expect(await planRun(h.deps, runId)).toBe('gone');
    expect(await planBatch(h.deps, 'run-does-not-exist')).toBe('gone');
  });
});

describe('render: exactly-once issue, replays, crashes, duplicates', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness();
    await seedWorld(h, 20);
  });
  afterAll(async () => h.close());

  it('a chunk replayed twice (redelivery) leaves one ISSUED card per candidate and one card.issued item per candidate', async () => {
    const runId = await release(h);
    const jobs = (await allJobs(h, QUEUES.jobsCardsRender.name)).filter((j) => j.env.payload.runId === runId);
    expect(jobs).toHaveLength(2);

    const first = await renderChunk(h.deps, h.examId, jobs[0]!.env.payload);
    expect(first).toMatchObject({ claimed: 10, issued: 10, skipped: 0 });
    const replay = await renderChunk(h.deps, h.examId, jobs[0]!.env.payload); // the broker delivers it again
    expect(replay).toMatchObject({ claimed: 0, issued: 0, skipped: 10 });

    const issued = (await events<{ items: Array<{ candidateId: string; version: number }> }>(h, 'card.issued')).flatMap((e) => e.payload.items);
    expect(issued).toHaveLength(10);
    expect(new Set(issued.map((i) => i.candidateId)).size).toBe(10);
    expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED'`, [h.examId])).toEqual({ n: 10 });
    expect(await run(h, runId)).toMatchObject({ state: 'RUNNING', done: 10, total: 20 });
  });

  it('three workers get the same chunk at once: still exactly one ISSUED card and one event item per candidate', async () => {
    const runId = (await one(h, `select run_id from card_runs where exam_id = $1 order by created_at desc limit 1`, [h.examId])).run_id as string;
    const job = (await allJobs(h, QUEUES.jobsCardsRender.name)).filter((j) => j.env.payload.runId === runId)[1]!;
    const outcomes = await Promise.all([1, 2, 3].map(() => renderChunk(h.deps, h.examId, job.env.payload)));
    expect(outcomes.reduce((n, o) => n + o.issued, 0)).toBe(10); // whoever claimed it, the 10 cards transitioned once in total

    const issued = (await events<{ items: Array<{ candidateId: string }> }>(h, 'card.issued')).flatMap((e) => e.payload.items);
    expect(issued).toHaveLength(20);
    expect(new Set(issued.map((i) => i.candidateId)).size).toBe(20);
    const r = await run(h, runId);
    expect(r).toMatchObject({ state: 'COMPLETED', done: 20, failed: 0, cancelled: 0, total: 20 });
    // the last card of the run announced completion exactly once
    expect(await events(h, 'cards.run_completed')).toHaveLength(1);
    expect(await events(h, 'cards.run_progress').then((e) => e.filter((x) => x.payload.state === 'COMPLETED'))).toHaveLength(1);
    await expectInvariants(h);
  });

  it('a slow duplicate worker that finishes AFTER another worker already issued the chunk changes nothing (the conditional UPDATE, not luck)', async () => {
    const h2 = await makeHarness();
    try {
      await seedWorld(h2, 10);
      const runId = await release(h2);
      const job = (await allJobs(h2, QUEUES.jobsCardsRender.name)).find((j) => j.env.payload.runId === runId)!;

      // worker A claims and renders everything, then stalls right before its issue transaction
      let letAGo!: () => void;
      const gate = new Promise<void>((r) => (letAGo = r));
      let aReachedIssue!: () => void;
      const aReady = new Promise<void>((r) => (aReachedIssue = r));
      const workerA = renderChunk(h2.deps, h2.examId, job.env.payload, { beforeIssue: async () => { aReachedIssue(); await gate; } });
      await aReady;

      // worker B (a duplicate delivery) runs the whole chunk and commits
      const b = await renderChunk(h2.deps, h2.examId, job.env.payload);
      expect(b.issued).toBe(10);

      letAGo();
      const a = await workerA;
      expect(a.issued).toBe(0); // its UPDATE ... WHERE status = 'QUEUED' matched nothing
      const issued = (await events<{ items: Array<{ candidateId: string }> }>(h2, 'card.issued')).flatMap((e) => e.payload.items);
      expect(issued).toHaveLength(10);
      expect(new Set(issued.map((i) => i.candidateId)).size).toBe(10);
      expect(await run(h2, runId)).toMatchObject({ state: 'COMPLETED', done: 10, total: 10 });
      expect(await events(h2, 'cards.run_completed')).toHaveLength(1);
    } finally {
      await h2.close();
    }
  });

  it('every ISSUED card has its PDF at the documented key and a v2-shaped card.issued', async () => {
    const issued = (await events<{ items: any[] }>(h, 'card.issued')).flatMap((e) => e.payload.items);
    for (const it of issued) {
      expect(it.objectKey).toBe(`cards/${h.examId}/${it.candidateId}/v1.pdf`);
      const pdf = await h.store.get(BUCKETS.cards, it.objectKey);
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      expect(it).toMatchObject({ version: 1, runId: expect.any(String), urgent: false, photoVersion: 1 });
      expect(it.centre).toMatchObject({ id: expect.stringMatching(/^C-00\d$/), name: expect.stringContaining('Government College'), district: expect.any(String), address: expect.any(String) });
      expect(it.shift).toMatchObject({ id: expect.any(Number), label: expect.stringContaining('Shift'), date: expect.any(String), startTime: expect.any(String), endTime: expect.any(String) });
      expect(it.accommodations).toEqual({ groundFloor: false, scribe: false });
      expect(parseCardToken(h.deps.qrSecret, it.token)).toEqual({ candidateId: it.candidateId, version: 1 });
    }
  });

  it('scenario 17: the v2 payloads it emitted down-cast (the relay\'s dual-publish copy) to valid v1 events with exactly the v1 fields, token and key intact', async () => {
    const batches = await events<{ items: any[] }>(h, 'card.issued');
    expect(batches.length).toBeGreaterThan(0);
    for (const e of batches) {
      expect(e.version).toBe(2);
      const v1 = registry.get('card.issued').schemas[1]!.parse(registry.toVersion('card.issued', 1, e.payload)) as { items: any[] };
      expect(v1.items).toHaveLength(e.payload.items.length);
      v1.items.forEach((old, i) => {
        const cur = e.payload.items[i];
        expect(old).toEqual({ candidateId: cur.candidateId, rollNo: cur.rollNo, version: cur.version, token: cur.token, objectKey: cur.objectKey, centre: cur.centre.name, shift: cur.shift.id, seatNo: cur.seatNo, issuedAt: cur.issuedAt });
      });
    }
  });
});

describe('render: a card locked by another transaction is never forgotten', () => {
  it('re-claims it once the lock is gone; if the lock outlasts the pauses, the message is retried instead of being acked with a QUEUED card left behind', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 4);
      const runId = await release(h);
      const job = (await allJobs(h, QUEUES.jobsCardsRender.name)).find((j) => j.env.payload.runId === runId)!;
      const hold = async (ms: number) => {
        // e.g. a consumer that is superseding the cards, or the sweeper's pick: row locks for a moment
        const c = await h.db.pool.connect();
        await c.query('begin');
        await c.query(`select 1 from cards where exam_id = $1 for update`, [h.examId]);
        setTimeout(() => void c.query('commit').finally(() => c.release()), ms);
      };

      await hold(100); // shorter than the worker's pauses (40 + 80 + 160 ms)
      expect(await renderChunk(h.deps, h.examId, job.env.payload)).toMatchObject({ claimed: 4, issued: 4 });

      // a second chunk of fresh cards, locked for far longer than the pauses
      await assignSeats(h, [{ n: 1, centreId: 'C-002', shift: 2, seatNo: 77, version: 2 }], 'MANUAL'); // card 1 replaced: a QUEUED urgent card exists
      const urgent = (await allJobs(h)).at(-1)!;
      await hold(900);
      await expect(renderChunk(h.deps, h.examId, urgent.env.payload)).rejects.toThrow(/locked by another transaction/);
      await sleep(1000);
      expect(await renderChunk(h.deps, h.examId, urgent.env.payload)).toMatchObject({ claimed: 1, issued: 1 }); // the retry finds it free
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });
});

describe('render: a worker killed halfway', () => {
  it('half the PDFs are stored, the transaction never commits (SIGKILL) -> redelivery issues every card exactly once, no gap, no duplicate', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 10);
      const runId = await release(h);
      const job = (await allJobs(h, QUEUES.jobsCardsRender.name)).find((j) => j.env.payload.runId === runId)!;

      // process half the chunk, then die before the issue transaction
      await expect(
        renderChunk(h.deps, h.examId, job.env.payload, {
          afterStored: (_c, i) => {
            if (i >= 4) throw new SimulatedCrash('SIGKILL');
          },
        }),
      ).rejects.toBeInstanceOf(SimulatedCrash);
      expect(h.store.puts.filter((p) => p.startsWith(BUCKETS.cards)).length).toBeGreaterThanOrEqual(5); // some PDFs reached storage
      expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED'`, [h.examId])).toEqual({ n: 0 }); // nothing committed
      expect(await events(h, 'card.issued')).toHaveLength(0);
      expect(await run(h, runId)).toMatchObject({ done: 0, state: 'RUNNING' });

      // the broker redelivers the same message: same chunk, processed again
      const again = await renderChunk(h.deps, h.examId, job.env.payload);
      expect(again).toMatchObject({ claimed: 10, issued: 10 });
      const issued = (await events<{ items: Array<{ candidateId: string }> }>(h, 'card.issued')).flatMap((e) => e.payload.items);
      expect(issued.map((i) => i.candidateId).sort()).toEqual(range(1, 10).map(cid).sort());
      expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', done: 10 });
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('killed AFTER the commit but before the ack: the redelivered chunk finds nothing to do (no duplicate events)', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 10);
      const runId = await release(h);
      const job = (await allJobs(h, QUEUES.jobsCardsRender.name)).find((j) => j.env.payload.runId === runId)!;
      await renderChunk(h.deps, h.examId, job.env.payload); // committed; the ack is lost
      const before = (await events(h, 'card.issued')).length;
      const redo = await renderChunk(h.deps, h.examId, job.env.payload);
      expect(redo).toMatchObject({ claimed: 0, issued: 0 });
      expect((await events(h, 'card.issued')).length).toBe(before);
      expect(await events(h, 'cards.run_completed')).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('the issued PDF is byte-identical however many times the chunk was rendered (deterministic: the retry overwrote it with itself)', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 3);
      const runId = await release(h);
      const job = (await allJobs(h, QUEUES.jobsCardsRender.name)).find((j) => j.env.payload.runId === runId)!;
      // every PDF is stored, then the worker dies before the issue transaction
      await expect(renderChunk(h.deps, h.examId, job.env.payload, { beforeIssue: () => Promise.reject(new SimulatedCrash('kill -9')) })).rejects.toBeInstanceOf(SimulatedCrash);
      const stored = new Map([...h.store.objects].filter(([k]) => k.startsWith(`${BUCKETS.cards}/`)));
      expect(stored.size).toBe(3);
      expect(await events(h, 'card.issued')).toHaveLength(0);
      await renderChunk(h.deps, h.examId, job.env.payload); // redelivery overwrites each object under the same key
      for (const [k, v] of stored) expect(h.store.objects.get(k)!.equals(v)).toBe(true);
    } finally {
      await h.close();
    }
  });
});

describe('several exams in one database (seed data reuses candidate ids)', () => {
  it('the same candidate in two exams gets a card in each: tokens may coincide (the format carries no exam) but nothing is silently dropped or mixed up', async () => {
    const a = await makeHarness();
    try {
      const b: Harness = { ...a, examId: `${a.examId}-second` };
      for (const h of [a, b]) await seedWorld(h, 6);
      const runA = await release(a);
      const runB = await release(b);
      await runJobs(a); // takes both exams' jobs: workers are exam-agnostic
      for (const [h, runId] of [[a, runA], [b, runB]] as const) {
        expect(await run(h, runId)).toMatchObject({ state: 'COMPLETED', total: 6, done: 6 });
        expect(await one(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED'`, [h.examId])).toEqual({ n: 6 });
        await expectInvariants(h);
      }
      const t = await q(a, `select token from cards where candidate_id = $1 order by exam_id`, [cid(1)]);
      expect(t[0]!.token).toBe(t[1]!.token); // same candidate + version => same token, by the documented format
      // each exam's PDFs live under their own keys and name their own exam's data
      expect(a.store.objects.has(`${BUCKETS.cards}/cards/${a.examId}/${cid(1)}/v1.pdf`)).toBe(true);
      expect(a.store.objects.has(`${BUCKETS.cards}/cards/${b.examId}/${cid(1)}/v1.pdf`)).toBe(true);
      // a change in one exam touches only that exam
      await assignSeats(b, [{ n: 1, centreId: 'C-003', shift: 3, seatNo: 99, version: 2 }], 'MANUAL');
      expect((await cardsOf(b, 1)).map((c) => c.status)).toEqual(['SUPERSEDED', 'QUEUED']);
      expect((await cardsOf(a, 1)).map((c) => c.status)).toEqual(['ISSUED']);
    } finally {
      await a.close();
    }
  });
});
