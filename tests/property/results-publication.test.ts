import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { resultsInvariants } from '../../services/results/invariants';
import { withdrawRevision } from '../../services/results/revisions';
import { runStageJob } from '../../services/results/stage';
import { Harness, corrected, explainFor, killedAtConnect, setSmallPages } from '../integration/results-harness';

/**
 * Random sequences of everything that can happen around a publication: requests (valid and invalid), staging jobs
 * (complete, killed mid-way, repeated), lookup acknowledgements, publisher ticks, clock jumps, withdrawals, duplicate
 * deliveries, new normalisation runs and late answer keys. Whatever the order, the safety properties must hold.
 */
let db: TestDb;
let restorePages: () => void;
let runNo = 0;

beforeAll(async () => {
  db = await createTestDb('results');
  restorePages = setSmallPages(8, 2);
});
afterAll(async () => {
  restorePages();
  await db.drop();
});

type Action =
  | { t: 'ask'; lead: number }
  | { t: 'job' }
  | { t: 'killedJob'; at: number }
  | { t: 'ack' }
  | { t: 'tick' }
  | { t: 'advance'; minutes: number }
  | { t: 'withdraw' }
  | { t: 'newRun' }
  | { t: 'dupEvent' }
  | { t: 'lateKey' };

const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 90 }).map((lead): Action => ({ t: 'ask', lead })) },
  { weight: 4, arbitrary: fc.constant<Action>({ t: 'job' }) },
  { weight: 2, arbitrary: fc.integer({ min: 1, max: 7 }).map((at): Action => ({ t: 'killedJob', at })) },
  { weight: 4, arbitrary: fc.constant<Action>({ t: 'ack' }) },
  { weight: 5, arbitrary: fc.constant<Action>({ t: 'tick' }) },
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 120 }).map((minutes): Action => ({ t: 'advance', minutes })) },
  { weight: 1, arbitrary: fc.constant<Action>({ t: 'withdraw' }) },
  { weight: 2, arbitrary: fc.constant<Action>({ t: 'newRun' }) },
  { weight: 2, arbitrary: fc.constant<Action>({ t: 'dupEvent' }) },
  { weight: 1, arbitrary: fc.constant<Action>({ t: 'lateKey' }) },
);

const ALLOWED = new Set(['REVISION_IN_PROGRESS', 'REASON_REQUIRED', 'PUBLISH_AT_IN_PAST']);
/** proves the generator is not vacuous: across all runs these situations really happened */
const seen = { published: 0, corrections: 0, withdrawn: 0, stagedOnly: 0, killedJobs: 0, overdueAlerts: 0 };

/**
 * Histories that always run first, so the coverage assertions below do not depend on what the random generator happened to draw
 * (it once drew no withdrawal in 40 runs): a publication followed by a published correction, a revision staged and waiting for its
 * minute, and one withdrawn by the officer.
 */
const EXAMPLES: Action[][] = [
  [{ t: 'ask', lead: 5 }, { t: 'job' }, { t: 'ack' }, { t: 'advance', minutes: 6 }, { t: 'tick' }, { t: 'newRun' }, { t: 'ask', lead: 0 }, { t: 'job' }, { t: 'ack' }, { t: 'tick' }],
  [{ t: 'ask', lead: 60 }, { t: 'job' }],
  [{ t: 'ask', lead: 30 }, { t: 'job' }, { t: 'withdraw' }],
];

describe('publication safety under random event sequences', () => {
  it('whatever happens, a revision is published at most once, never early, only when acknowledged and intact, and the invariants hold', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 4, maxLength: 28 }), async (actions) => {
        const h = await Harness.create(`x-prop-${++runNo}`, db);
        const { cs } = await h.seedExam({ candidates: 24, seed: `s${runNo}` });
        let runs = 1;
        let lastEventId: string | null = null;

        for (const a of actions) {
          try {
            switch (a.t) {
              case 'ask':
                await h.ask({ publishAt: new Date(h.now().getTime() + a.lead * 60_000).toISOString(), reason: 'because the numbers changed' });
                break;
              case 'job':
                await h.runJobs();
                break;
              case 'killedJob': {
                await h.relay();
                const j = h.jobs.shift();
                if (j) await runStageJob({ ...h.env, pool: killedAtConnect(db.pool, a.at).pool }, j.examId, j.revision).catch(() => undefined);
                // the broker redelivers the job it never got an ack for
                if (j) h.jobs.push(j);
                break;
              }
              case 'ack': {
                const r = (await db.pool.query(`select revision from revisions where exam_id = $1 and status = 'STAGED' and pages_emitted = pages_total`, [h.examId])).rows[0];
                if (r) await h.lookupAcknowledges(r.revision).catch(() => undefined);
                break;
              }
              case 'tick':
                await h.publishTick();
                await h.relay();
                break;
              case 'advance':
                h.advance(a.minutes * 60_000);
                break;
              case 'withdraw': {
                const r = (await db.pool.query(`select revision from revisions where exam_id = $1 and status in ('STAGING','STAGED')`, [h.examId])).rows[0];
                if (r) await withdrawRevision(h.env, h.examId, r.revision, 'withdrawn by the officer');
                break;
              }
              case 'newRun': {
                runs++;
                const cs2 = runs % 2 === 0 ? corrected(cs) : cs;
                h.advance(1_000);
                await h.deliverNormRun(`run-${runs}`, cs2, { specVersion: runs, explain: explainFor });
                h.scoringSays(`run-${runs}`, cs2.length, { specVersion: runs });
                break;
              }
              case 'dupEvent': {
                const e = h.ledger[h.ledger.length - 1];
                if (e && e.type !== 'result.rows') lastEventId = e.id;
                if (lastEventId) await h.deliver('lookup.revision_ready', { revision: 1, count: 1, digest: 'x' }, { id: lastEventId, record: false });
                break;
              }
              case 'lateKey':
                await h.deliver('key.version_published', { version: 3, status: 'REVISED', basedOn: 2, shifts: {}, changes: [], reason: 'late', publishedAt: h.nowIso() });
                break;
            }
          } catch (e) {
            const code = (e as { code?: string }).code;
            const transient = (e as Error).name === 'TransientError';
            if (!(code && ALLOWED.has(code)) && !transient) throw e;
          }
        }
        // let everything in flight settle: finish jobs, then one more publisher pass at the current time
        await h.runJobs().catch(() => undefined);
        await h.publishTick();
        await h.relay();

        /* ---- safety properties */
        const revs = (await db.pool.query(`select revision, status, kind, publish_at, published_at, lookup_ready, count, pages_emitted, pages_total from revisions where exam_id = $1 order by revision`, [h.examId])).rows;
        const live = revs.filter((r) => r.status === 'PUBLISHED');
        expect(live.length, 'at most one live revision').toBeLessThanOrEqual(1);
        seen.published += revs.filter((r) => r.status === 'PUBLISHED' || r.status === 'SUPERSEDED').length;
        seen.corrections += revs.filter((r) => r.kind === 'CORRECTION' && (r.status === 'PUBLISHED' || r.status === 'SUPERSEDED')).length;
        seen.withdrawn += revs.filter((r) => r.status === 'WITHDRAWN').length;
        seen.stagedOnly += revs.filter((r) => r.status === 'STAGED').length;
        seen.overdueAlerts += h.eventsOf('ops.alert', (p) => p.kind === 'RESULTS_PUBLISH_OVERDUE').length;

        const publishedEvents = h.eventsOf('result.published');
        const byRevision = new Map<number, number>();
        for (const e of publishedEvents) byRevision.set(e.payload.revision, (byRevision.get(e.payload.revision) ?? 0) + 1);
        for (const r of revs) {
          const wasPublished = r.status === 'PUBLISHED' || r.status === 'SUPERSEDED';
          expect(byRevision.get(r.revision) ?? 0, `result.published for revision ${r.revision} (${r.status})`).toBe(wasPublished ? 1 : 0);
          if (wasPublished) {
            expect(r.lookup_ready, 'published implies lookup acknowledged').toBe(true);
            expect(r.published_at.getTime(), 'never before its minute').toBeGreaterThanOrEqual(r.publish_at.getTime());
            expect(h.eventsOf('selection.revised', (p) => p.revision === r.revision).length, 'one notice per department').toBe(3);
            const ev = publishedEvents.find((e) => e.payload.revision === r.revision)!;
            expect(Date.parse(ev.payload.publishedAt)).toBeGreaterThanOrEqual(Date.parse(ev.payload.publishAt));
          }
          if (r.status === 'STAGED' || wasPublished) {
            expect(await h.count('merit', `and revision = ${r.revision}`), 'a sealed revision has all its rows').toBe(r.count);
          }
          if (r.status === 'STAGED') {
            expect(h.eventsOf('result.rows', (p) => p.revision === r.revision).length, 'pages announced == pages counted').toBe(r.pages_emitted);
          }
          if (r.status === 'STAGING') expect(await h.count('merit', `and revision = ${r.revision}`), 'nothing is stored before sealing').toBe(0);
        }
        // every announced page is announced once
        const pageKeys = h.eventsOf('result.rows').map((e) => `${e.payload.revision}:${e.payload.page}`);
        expect(new Set(pageKeys).size, 'each result.rows page exactly once').toBe(pageKeys.length);
        // the withdrawn never reach departments
        for (const r of revs.filter((x) => x.status === 'WITHDRAWN')) expect(h.eventsOf('selection.revised', (p) => p.revision === r.revision)).toHaveLength(0);

        for (const c of (await resultsInvariants(h.env, h.examId)).checks) expect(c.ok, `${c.id} ${JSON.stringify(c.detail)}`).toBe(true);
      }),
      { numRuns: 40 + EXAMPLES.length, interruptAfterTimeLimit: 100_000, examples: EXAMPLES.map((e) => [e] as [Action[]]) },
    );
    // the generated histories must really have exercised the interesting paths
    expect(seen.published, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.corrections, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.withdrawn, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.stagedOnly, JSON.stringify(seen)).toBeGreaterThan(0);
  }, 120_000);
});
