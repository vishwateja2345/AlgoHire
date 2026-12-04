import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createHttpApp, createTestDb } from '@ph/kernel';
import type { ServiceContext, TestDb } from '@ph/kernel';
import { consumers as ledgerConsumers } from '../../services/ledger/handlers';
import { routes as ledgerRoutes } from '../../services/ledger/routes';
import { TUNING, httpRemotes } from '../../services/results/env';
import { dropMerit, rebuildMerit } from '../../services/results/rebuild';
import { Harness, setSmallPages } from './results-harness';

/**
 * Contract test: the rebuild talks to the REAL ledger replay API (the ledger service's own route code and consumer, on its own
 * throw-away database), over HTTP with the service token, paging with afterSeq / nextAfterSeq - not to a fake.
 */
let resultsDb: TestDb;
let ledgerDb: TestDb;
let server: Server;
let restorePages: () => void;
const previousUrl = process.env.SERVICE_URL_LEDGER;

beforeAll(async () => {
  resultsDb = await createTestDb('results');
  ledgerDb = await createTestDb('ledger');
  restorePages = setSmallPages(10, 3);
  const h = await Harness.create('x-contract-0', resultsDb);
  const app = createHttpApp({
    cfg: h.cfg,
    routes: ledgerRoutes({ pool: ledgerDb.pool, redis: undefined as never } as unknown as ServiceContext),
    pool: ledgerDb.pool,
    ready: async () => ({}),
    mountInfra: () => undefined,
    serveApi: true,
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  process.env.SERVICE_URL_LEDGER = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  restorePages();
  if (previousUrl === undefined) delete process.env.SERVICE_URL_LEDGER;
  else process.env.SERVICE_URL_LEDGER = previousUrl;
  await new Promise<void>((r) => server.close(() => r()));
  await resultsDb.drop();
  await ledgerDb.drop();
});

/** What the ledger consumer does with every event it sees (raw, exactly as it travelled). */
async function intoLedger(h: Harness): Promise<number> {
  const handler = ledgerConsumers[0]!.handler;
  let n = 0;
  for (const e of h.ledger) {
    await handler({ id: e.id, type: e.type, version: 1, examId: e.examId, occurredAt: e.occurredAt, producer: 'test', traceId: 't', payload: e.payload }, { pool: ledgerDb.pool } as never);
    n++;
  }
  return n;
}

describe('rebuild against the real ledger replay API', () => {
  it('pages through the history over HTTP and rebuilds both revisions exactly', async () => {
    const h = await Harness.create('x-contract-1', resultsDb);
    const { cs } = await h.seedExam({ candidates: 45 });
    await h.publishFirst();
    await h.publishCorrection(cs);
    const before = (await resultsDb.pool.query(`select revision, position, rank, roll_no from merit where exam_id = $1 order by revision, position`, [h.examId])).rows;
    expect(before).toHaveLength(90);
    const stored = await intoLedger(h);
    expect(stored).toBeGreaterThan(10);

    await dropMerit(h.env, h.examId, 'admin-1');
    const oldPage = TUNING.ledgerPageEvents;
    TUNING.ledgerPageEvents = 2; // force many small pages through the real route (6 relevant events => 3+ pages)
    try {
      const real = { ...h.env, remotes: httpRemotes('dev-only-service-token') };
      const report = await rebuildMerit(real, h.examId);
      expect(report.allMatch).toBe(true);
      expect(report.revisions.map((r) => [r.revision, r.match, r.restored])).toEqual([[1, true, true], [2, true, true]]);
      expect(report.ledgerPages).toBeGreaterThanOrEqual(3);
      expect(report.replayedEvents).toBeGreaterThanOrEqual(6);
    } finally {
      TUNING.ledgerPageEvents = oldPage;
    }
    expect((await resultsDb.pool.query(`select revision, position, rank, roll_no from merit where exam_id = $1 order by revision, position`, [h.examId])).rows).toEqual(before);
  });

  it('events of OTHER exams in the same ledger are not mixed in, and a ledger that rejects the service token fails the rebuild', async () => {
    const other = await Harness.create('x-contract-2', resultsDb);
    await other.seedExam({ candidates: 12, seed: 'other' });
    await other.publishFirst();
    await intoLedger(other);
    const h = await Harness.create('x-contract-3', resultsDb);
    await h.seedExam({ candidates: 20 });
    await h.publishFirst();
    await intoLedger(h);
    await dropMerit(h.env, h.examId, 'admin-1');
    const ok = await rebuildMerit({ ...h.env, remotes: httpRemotes('dev-only-service-token') }, h.examId);
    expect(ok.allMatch).toBe(true);
    expect(ok.revisions[0]!.rows).toBe(20);

    await dropMerit(h.env, h.examId, 'admin-1');
    await expect(rebuildMerit({ ...h.env, remotes: httpRemotes('wrong-token') }, h.examId)).rejects.toThrow(/401|403|HTTP/);
    expect((await resultsDb.pool.query(`select count(*)::int as n from merit where exam_id = $1`, [h.examId])).rows[0].n).toBe(0); // nothing half-written
  });
});
