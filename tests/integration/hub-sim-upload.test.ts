import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { chaos, createHttpApp, loadConfig } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { applyAttendance } from '../../services/scanning/attendance';
import { coverage, invariants } from '../../services/scanning/coverage';
import { resolveItem } from '../../services/scanning/review';
import { primaryImageKey } from '../../services/scanning/domain';
import { buildSheetBatch, rescanOf, renderSheet } from '../../simulators/scan-hub/generate';
import { newReport, runHubJob } from '../../simulators/scan-hub/hub';
import type { HubJobSpec } from '../../simulators/scan-hub/hub';
import { JobManager } from '../../simulators/scan-hub/jobs';
import { simRoutes } from '../../simulators/scan-hub/routes';
import { assignSeats, count, createHarness, openItems, outboxEvents, outboxJobs, rolls, runJobs, seatsFor, sleep, startApi, tokenFor, uniqueExam } from './scanning-helpers';
import type { Api, Harness } from './scanning-helpers';

describe('scan-hub simulator against the real scanning API', () => {
  let h: Harness;
  let api: Api;
  beforeAll(async () => {
    h = await createHarness();
    api = await startApi(h);
  });
  afterAll(async () => {
    await api.close();
    await h.close();
  });

  const hubToken = (hubId: string) => tokenFor({ sub: `hub-${hubId}`, role: 'hub', hubId });
  async function job(spec: Omit<HubJobSpec, 'platformUrl'>) {
    const report = newReport('test', spec.sheets.length);
    await runHubJob({ ...spec, platformUrl: api.base }, report);
    return report;
  }
  const base = (examId: string, n: number, extra: Partial<Parameters<typeof buildSheetBatch>[0]> = {}) => buildSheetBatch({ examId, rollNos: rolls(n), seed: 'hub-sim-test', ...extra });
  const bytesOf = (plan: ReturnType<typeof buildSheetBatch>) => plan.sheets.map((s) => renderSheet(s, 'hub-sim-test').length);

  it('scenario 7: the connection drops in the middle of a chunk and the hub resumes; then another hub uploads the same batch; and the same hub uploads it again', async () => {
    const examId = uniqueExam('sim7');
    const plan = base(examId, 60);
    await assignSeats(h, examId, seatsFor(plan.sheets.map((s) => s.rollNo)));
    const sizes = bytesOf(plan);
    // drop during the 31st sheet, after two whole 1 KiB chunks were accepted and 300 bytes of the third were sent
    const breakAfterBytes = sizes.slice(0, 30).reduce((a, b) => a + b, 0) + 2048 + 300;
    const first = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test', breakAfterBytes, autoResume: true });
    expect(first).toMatchObject({ state: 'DONE', uploaded: 60, duplicates: 0, conflicts: 0, drops: 1, restarts: 1, errors: [] });
    expect(first.resumed).toBeGreaterThanOrEqual(1); // the 31st sheet continued from the server's offset, not from zero
    expect(first.passes[0]).toMatchObject({ completed: true });
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(60);
    expect(await outboxJobs(h, examId)).toHaveLength(60);
    expect(await outboxEvents(h, 'batch.completed', examId)).toHaveLength(1);
    for (const s of plan.sheets) expect(h.store.objects.get(`sheets/${primaryImageKey(examId, s.rollNo)}`)!.equals(renderSheet(s, 'hub-sim-test'))).toBe(true);

    // another hub uploads the very same batch
    const other = await job({ examId, hubId: 'D02', token: hubToken('D02'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test' });
    expect(other).toMatchObject({ state: 'DONE', uploaded: 0, duplicates: 60, conflicts: 0, errors: [] });
    expect(other.passes[0]!.batch).toMatchObject({ state: 'COMPLETE', stored: 60, duplicatesIgnored: 60 });
    // the first hub, same batch id, a second time (duplicateBatch)
    const again = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test', duplicateBatch: true });
    expect(again).toMatchObject({ state: 'DONE', uploaded: 0, duplicates: 60 });
    expect(again.passes[0]!.skippedAlreadyStored).toBe(60);
    // an operator token can replay a batch AS another hub
    const asHub = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test', duplicateBatch: true, asHubId: 'D03', asToken: hubToken('D03') });
    expect(asHub.passes[1]).toMatchObject({ hubId: 'D03', duplicates: 60 });

    // nothing was stored twice by any of it
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(60);
    expect(await count(h, `select 1 from sheet_images where exam_id = $1`, [examId])).toBe(60);
    expect(await outboxJobs(h, examId)).toHaveLength(60);
    expect(h.store.keys(`${examId}/`)).toHaveLength(60);
    await runJobs(h, { examId });
    expect(await outboxEvents(h, 'sheet.read', examId)).toHaveLength(60);
    expect((await invariants(h.deps, examId)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('a flaky link: the connection is cut during every 5th sheet; the hub restarts each time and still delivers everything exactly once', async () => {
    const examId = uniqueExam('sim-flaky');
    const plan = base(examId, 50);
    const r = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test', chunkBytes: 700, breakEverySheets: 5, autoResume: true });
    expect(r).toMatchObject({ state: 'DONE', uploaded: 50, drops: 10, restarts: 10, errors: [] });
    expect(r.resumed).toBeGreaterThanOrEqual(5);
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(50);
    expect(await outboxJobs(h, examId)).toHaveLength(50);
    expect(await count(h, `select 1 from sheet_images where exam_id = $1`, [examId])).toBe(50);
  });

  it('a hub that dies at the drop (autoResume off) leaves an unfinished batch; the restarted hub skips what is stored and continues the half-sent sheet', async () => {
    const examId = uniqueExam('sim-restart');
    const plan = base(examId, 40);
    const sizes = bytesOf(plan);
    const breakAfterBytes = sizes.slice(0, 20).reduce((a, b) => a + b, 0) + 2048 + 100;
    const dead = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test', breakAfterBytes, autoResume: false });
    expect(dead.state).toBe('FAILED');
    expect(dead.errors.join(' ')).toContain('connection dropped');
    expect(dead.uploaded).toBe(20);
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(20);
    const batch = await api.call('GET', `/api/v1/hubs/D01/batches/B1?examId=${examId}`, { token: hubToken('D01') });
    expect(batch.body).toMatchObject({ state: 'OPEN', stored: 20, missing: 20 });

    const revived = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test' });
    expect(revived).toMatchObject({ state: 'DONE', uploaded: 20, duplicates: 0, errors: [] });
    expect(revived.passes[0]!.skippedAlreadyStored).toBe(20);
    expect(revived.resumed).toBe(1); // the half-sent sheet continued from the server's offset
    expect(revived.passes[0]).toMatchObject({ completed: true });
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(40);
    expect(await outboxJobs(h, examId)).toHaveLength(40);
  });

  it('scenarios 8, 15 and 16 end to end with an oracle: the platform reads exactly what the generator says, flags what it must, and completes after humans and rescans', async () => {
    const examId = uniqueExam('sim-oracle');
    const rollNos = rolls(80);
    const seats = seatsFor(rollNos, 'C-001', (i) => 1 + (i % 3));
    await assignSeats(h, examId, seats);
    const plan = buildSheetBatch({
      examId,
      rollNos: rollNos.map((rollNo, i) => ({ rollNo, shift: 1 + (i % 3) })),
      seed: 'oracle',
      unreadableCount: 3,
      corruptCount: 2,
      absentCount: 4,
      includeAbsentSheets: true, // a sheet shows up for 4 candidates the centre marked absent
    });
    // the centre reports attendance (hours late, whatever: last write wins)
    await applyAttendance(h.deps, examId, {
      centreId: 'C-001',
      entries: rollNos.map((rollNo) => ({ rollNo, status: plan.expected[rollNo]!.kind === 'ABSENT' ? ('ABSENT' as const) : ('PRESENT' as const), recordedAt: '2026-12-05T09:00:00.000Z' })),
    });
    const up = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'oracle', chunkBytes: 4096, shuffle: true, concurrency: 4 });
    expect(up).toMatchObject({ state: 'DONE', uploaded: 80, errors: [] });
    await runJobs(h, { examId });

    // OK sheets: exactly the generated answers and shift
    for (const roll of plan.rolls.ok) {
      const row = (await h.deps.pool.query(`select status, responses, shift, read_by from sheets where exam_id = $1 and roll_no = $2`, [examId, roll])).rows[0];
      expect(row, roll).toMatchObject({ status: 'READ', responses: plan.expected[roll]!.responses, shift: plan.expected[roll]!.shift, read_by: 'OMR' });
    }
    expect((await outboxEvents(h, 'sheet.read', examId)).length).toBe(plan.rolls.ok.length + plan.rolls.absent.length); // absent candidates' sheets are read too, but flagged
    expect((await openItems(h, examId, 'UNREADABLE')).map((i) => i.roll_no).sort()).toEqual([...plan.rolls.unreadable].sort());
    expect((await openItems(h, examId, 'CORRUPT')).map((i) => i.roll_no).sort()).toEqual([...plan.rolls.corrupt].sort());
    expect((await openItems(h, examId, 'ABSENT_CONFLICT')).map((i) => i.roll_no).sort()).toEqual([...plan.rolls.absent].sort());
    expect(await outboxEvents(h, 'sheet.flagged', examId)).toHaveLength(4);
    expect(await outboxEvents(h, 'ops.alert', examId)).toHaveLength(2);
    let cov = await coverage(h.deps, examId);
    expect(cov).toMatchObject({ presentCount: 76, absentCount: 4, readPending: 0, unreadableOpen: 3, corruptOpen: 2, flaggedOpen: 4, complete: false });

    // people: transcribe the unreadable sheets, reject the sheets of the absent candidates
    for (const it of await openItems(h, examId, 'UNREADABLE')) await resolveItem(h.deps, examId, it.id, 'rev-1', { answers: plan.expected[it.roll_no]!.responses });
    for (const it of await openItems(h, examId, 'ABSENT_CONFLICT')) await resolveItem(h.deps, examId, it.id, 'rev-1', { decision: 'REJECT_SHEET' });
    // hub: rescan the corrupt ones
    const rescans = plan.sheets.filter((s) => s.corrupt).map(rescanOf);
    const rescan = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B2', sheets: rescans, seed: 'oracle' });
    expect(rescan).toMatchObject({ state: 'DONE', uploaded: 2 });
    await runJobs(h, { examId });
    for (const s of rescans) expect((await h.deps.pool.query(`select status, responses from sheets where exam_id = $1 and roll_no = $2`, [examId, s.rollNo])).rows[0]).toMatchObject({ status: 'READ', responses: s.responses });

    cov = await coverage(h.deps, examId);
    expect(cov).toMatchObject({ unreadableOpen: 0, corruptOpen: 0, flaggedOpen: 0, readPending: 0, presentWithoutSheet: 0, voided: 4, complete: true });
    expect((await invariants(h.deps, examId)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('many sheets in flight at once are all stored exactly once', async () => {
    const examId = uniqueExam('sim-conc');
    const plan = base(examId, 40);
    const r = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test', chunkBytes: 2048, concurrency: 6, shuffle: true });
    expect(r).toMatchObject({ state: 'DONE', uploaded: 40, errors: [] });
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(40);
    expect(await outboxJobs(h, examId)).toHaveLength(40);
  });

  it('a platform that answers 503 for a while is waited out with retries and back-off', async () => {
    const examId = uniqueExam('sim-503');
    const plan = base(examId, 12);
    const pause = setTimeout(() => (chaos.paused = true), 30); // the whole service "stops" (every request gets 503) ...
    const resume = setTimeout(() => (chaos.paused = false), 600); // ... and comes back
    try {
      const r = await job({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test', chunkBytes: 1024 });
      expect(r).toMatchObject({ state: 'DONE', uploaded: 12, errors: [] });
      expect(r.retries).toBeGreaterThan(0);
    } finally {
      clearTimeout(pause);
      clearTimeout(resume);
      chaos.paused = false;
    }
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(12);
    expect(await outboxJobs(h, examId)).toHaveLength(12);
  });

  it('a refused session (another hub\'s token) and an unreachable platform are reported as failed jobs, not hangs', async () => {
    const examId = uniqueExam('sim-fail');
    const plan = base(examId, 3);
    const wrong = await job({ examId, hubId: 'D01', token: hubToken('D09'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test' });
    expect(wrong.state).toBe('FAILED');
    expect(wrong.errors.join(' ')).toContain('403');
    const report = newReport('down', plan.sheets.length);
    await runHubJob({ examId, hubId: 'D01', token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, platformUrl: 'http://127.0.0.1:1', maxRetries: 2 }, report);
    expect(report.state).toBe('FAILED');
    expect(report.errors.length).toBeGreaterThan(0);
  });

  describe('control API', () => {
    let simServer: Server;
    let simBase: string;
    beforeAll(async () => {
      const jobs = new JobManager(undefined, (hubId) => hubToken(hubId));
      const app = createHttpApp({ cfg: loadConfig('scan-hub', 0, { database: false }), routes: simRoutes({ clock: h.clock } as unknown as ServiceContext, jobs), pool: null, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
      simServer = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      simBase = `http://127.0.0.1:${(simServer.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
      await new Promise<void>((r) => simServer.close(() => r()));
    });

    it('POST /_control/jobs runs a job on the simulator; GET reports progress; /_stats aggregates; /_control/plan generates sheets', async () => {
      const examId = uniqueExam('sim-api');
      const planRes = await fetch(`${simBase}/_control/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ examId, rollNos: rolls(12), seed: 'api', unreadableCount: 1, corruptCount: 1 }) });
      const plan = (await planRes.json()) as ReturnType<typeof buildSheetBatch>;
      expect(plan.sheets).toHaveLength(12);
      expect(plan.rolls.unreadable).toHaveLength(1);

      const started = await fetch(`${simBase}/_control/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ examId, hubId: 'D01', platformUrl: api.base, token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, chunkBytes: 4096, seed: 'api', breakEverySheets: 4, autoResume: true }),
      });
      expect(started.status).toBe(202);
      const { jobId } = (await started.json()) as { jobId: string };
      let report: any;
      for (let i = 0; i < 200; i++) {
        report = await (await fetch(`${simBase}/_control/jobs/${jobId}`)).json();
        if (report.state === 'DONE' || report.state === 'FAILED') break;
        await sleep(50);
      }
      expect(report).toMatchObject({ jobId, state: 'DONE', sheetsPlanned: 12, uploaded: 12, drops: 3, restarts: 3, errors: [] });
      expect(report.bytesSent).toBeGreaterThan(0);
      const stats = await (await fetch(`${simBase}/_stats`)).json();
      expect(stats).toMatchObject({ jobs: { total: 1, done: 1 }, uploaded: 12 });
      expect((await fetch(`${simBase}/_control/jobs/nope`)).status).toBe(404);
      expect((await fetch(`${simBase}/_control/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ examId }) })).status).toBe(400);
      expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(12);
    });

    it('"duplicateBatch ... as asHubId" works without handing the simulator that hub\'s credentials (it signs the hub token itself)', async () => {
      const examId = uniqueExam('sim-as');
      const plan = base(examId, 6);
      const post = (body: unknown) => fetch(`${simBase}/_control/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ jobId: string }>);
      const wait = async (id: string) => {
        for (let i = 0; i < 200; i++) {
          const r: any = await (await fetch(`${simBase}/_control/jobs/${id}`)).json();
          if (r.done) return r;
          await sleep(50);
        }
        throw new Error('job did not finish');
      };
      const { jobId } = await post({ examId, hubId: 'D01', platformUrl: api.base, token: hubToken('D01'), batchId: 'B1', sheets: plan.sheets, seed: 'hub-sim-test', duplicateBatch: true, asHubId: 'D05' });
      const r = await wait(jobId);
      expect(r).toMatchObject({ state: 'DONE', done: true, uploaded: 6, duplicates: 6, errors: [] });
      expect(r.passes[1]).toMatchObject({ hubId: 'D05', duplicates: 6, completed: true });
      expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(6);
    });
  });
});
