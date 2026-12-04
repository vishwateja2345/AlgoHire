import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXAM, candidate, examCreatedPayload, genWorld, keyPublishedPayload, setupScoring, sheetReadPayload, staff } from './scoring-harness';
import type { Http, ScoringHarness } from './scoring-harness';

const P = `/api/v1/exams/${EXAM}/scoring`;

describe('scoring: HTTP surface (roles, ownership, shapes)', () => {
  let h: ScoringHarness;
  let http: Http;
  const w = genWorld('http', 40);
  beforeAll(async () => {
    process.env.RESCORE_CHUNK_SIZE = '25';
    h = await setupScoring();
    http = await h.startHttp();
    await h.deliver('exam.created', EXAM, examCreatedPayload());
    for (const s of w.sheets) await h.deliver('sheet.read', EXAM, sheetReadPayload(s));
    await h.deliver('key.version_published', EXAM, keyPublishedPayload(1, w.key));
  });
  afterAll(async () => {
    http.close();
    delete process.env.RESCORE_CHUNK_SIZE;
    await h.stop();
  });

  it('overview endpoints are for the results desk and the experts, nobody else', async () => {
    for (const path of ['summary', 'runs', 'normalisation/runs', 'normalisation/specs']) {
      expect((await http.call('GET', `${P}/${path}`, null)).status, path).toBe(401);
      expect((await http.call('GET', `${P}/${path}`, candidate('c1'))).status, path).toBe(403);
      expect((await http.call('GET', `${P}/${path}`, staff('helpdesk'))).status, path).toBe(403);
      expect((await http.call('GET', `${P}/${path}`, staff('results_officer'))).status, path).toBe(200);
    }
    expect((await http.call('GET', `${P}/summary`, staff('key_expert'))).status).toBe(200);
    expect((await http.call('GET', `${P}/summary`, staff('admin'))).status).toBe(200);
  });

  it('summary and runs show the saga while it runs and when it is done', async () => {
    const officer = staff('results_officer');
    let s = (await http.call('GET', `${P}/summary`, officer)).body;
    expect(s.sheets).toMatchObject({ known: 40, read: 40, eligible: 40, ineligible: 0 });
    expect(s.keyVersions).toEqual([{ version: 1, status: 'PROVISIONAL', final: false, scored: 0, pending: 40 }]);
    expect(s.rescoreRuns[0]).toMatchObject({ keyVersion: 1, state: 'RUNNING', chunksTotal: 2, chunksDone: 0 });

    // manual resume re-sends the pending chunks (and is allowed for the desk, not for experts or candidates)
    expect((await http.call('POST', `${P}/rescore`, staff('key_expert'), {})).status).toBe(403);
    const resumed = await http.call('POST', `${P}/rescore`, officer, {});
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ keyVersion: 1, state: 'RUNNING', requeuedChunks: 2 });
    expect((await http.call('POST', `${P}/rescore`, officer, { keyVersion: 7 })).status).toBe(404);

    await h.pump();
    s = (await http.call('GET', `${P}/summary`, officer)).body;
    expect(s.keyVersions[0]).toMatchObject({ scored: 40, pending: 0 });
    expect(s.rescoreRuns[0]).toMatchObject({ state: 'DONE', chunksDone: 2 });
    expect(s.normalisationRuns[0]).toMatchObject({ keyVersion: 1, final: false, state: 'DONE', eligible: 40 });
    const runs = (await http.call('GET', `${P}/runs`, officer)).body.runs;
    expect(runs[0]).toMatchObject({ keyVersion: 1, state: 'DONE', total: 40, scoredByChunks: 40 });

    const nr = (await http.call('GET', `${P}/normalisation/runs`, officer)).body.runs;
    expect(nr).toHaveLength(1);
    const detail = (await http.call('GET', `${P}/normalisation/runs/${nr[0].normRunId}`, officer)).body;
    expect(detail.statistics.unit).toBe('marks');
    expect(detail.statistics.overall.n).toBe(40);
    expect(Object.keys(detail.statistics.shifts)).toEqual(['1', '2', '3']);
    expect(detail.spec).toMatchObject({ method: 'zscore-v1', sd: 'population', rounding: 2, overrides: {} });
    expect(detail.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect((await http.call('GET', `${P}/normalisation/runs/nope`, officer)).status).toBe(404);
  });

  it('marks by roll number: desk and helpdesk only; unknown roll => 404; a candidate has /marks/me and nothing else', async () => {
    const s = w.sheets[2]!;
    expect((await http.call('GET', `${P}/marks/${s.rollNo}`, staff('helpdesk'))).status).toBe(200);
    expect((await http.call('GET', `${P}/marks/${s.rollNo}`, staff('results_officer'))).body).toMatchObject({ rollNo: s.rollNo, candidateId: s.candidateId, shift: s.shift });
    expect((await http.call('GET', `${P}/marks/SG26999999`, staff('results_officer'))).status).toBe(404);
    expect((await http.call('GET', `${P}/marks/${s.rollNo}`, candidate(s.candidateId))).status).toBe(403);
    const mine = await http.call('GET', `${P}/marks/me`, candidate(s.candidateId));
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ rollNo: s.rollNo });
    expect(mine.body.rawHistory).toHaveLength(1);
    expect(mine.body.rawHistory[0].trace).toMatchObject({ sheetId: s.sheetId, keyVersion: 1, imageKey: `sheets/${s.rollNo}.png` });
    // a voided sheet has no marks to show its owner
    await h.deliver('sheet.voided', EXAM, { sheetId: s.sheetId, candidateId: s.candidateId, rollNo: s.rollNo, reason: 'void' });
    expect((await http.call('GET', `${P}/marks/me`, candidate(s.candidateId))).status).toBe(404);
  });

  it('internal endpoints take the service token only', async () => {
    const base = http.url;
    const get = async (path: string, headers: Record<string, string>) => fetch(base + path, { headers });
    for (const path of [`/internal/exams/${EXAM}/coverage`, `/internal/exams/${EXAM}/invariants`]) {
      expect((await get(path, {})).status).toBe(401);
      expect((await http.call('GET', path, staff('results_officer'))).status).toBe(403);
      const ok = await get(path, { 'x-service-token': 'dev-only-service-token' });
      expect(ok.status).toBe(200);
    }
    const cov = (await (await get(`/internal/exams/${EXAM}/coverage`, { 'x-service-token': 'dev-only-service-token' })).json()) as any;
    expect(cov).toMatchObject({ latestKeyVersion: 1, finalKeyVersion: null, finalIsLatest: false, eligibleSheets: 39, scoredAtLatest: 39, pendingScoring: 0, ineligible: 1, runs: { running: 0 }, finalRunCurrent: false });
    expect(cov.latestNormRun).toMatchObject({ keyVersion: 1, specVersion: 1, final: false, state: 'DONE', eligible: 40 });
    expect(cov.upToDate).toBe(false); // one sheet was voided after that run: it is stale
    const inv = (await (await get(`/internal/exams/${EXAM}/invariants`, { 'x-service-token': 'dev-only-service-token' })).json()) as any;
    expect(inv.service).toBe('scoring');
    expect(inv.checks.map((c: { id: string }) => c.id)).toEqual(['SCORE-1', 'SCORE-2', 'SCORE-3', 'SCORE-4', 'SCORE-5', 'SCORE-6', 'SCORE-7']);
    expect(inv.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
  });

  it('reads never write: coverage and the spec list of an exam nobody has touched leave no rows (version 1 is virtual until first use)', async () => {
    const other = 'never-seen-exam';
    const cov = await fetch(`${http.url}/internal/exams/${other}/coverage`, { headers: { 'x-service-token': 'dev-only-service-token' } });
    expect(cov.status).toBe(200);
    expect(((await cov.json()) as any).latestSpecVersion).toBe(1);
    const specs = await http.call('GET', `/api/v1/exams/${other}/scoring/normalisation/specs`, staff('results_officer'));
    expect(specs.body.specs).toEqual([expect.objectContaining({ version: 1, createdBy: 'system', createdAt: null })]);
    expect((await h.pool.query(`select count(*)::int as n from norm_specs where exam_id = $1`, [other])).rows[0].n).toBe(0);
    // the first real use stores it: publishing version 2 persists version 1 alongside
    const v2 = await http.call('POST', `/api/v1/exams/${other}/scoring/normalisation/specs`, staff('results_officer'), { spec: { method: 'zscore-v1', sd: 'sample' }, reason: 'sample SD please' });
    expect(v2.body.version).toBe(2);
    expect((await http.call('GET', `/api/v1/exams/${other}/scoring/normalisation/specs`, staff('results_officer'))).body.specs.map((x: any) => [x.version, x.createdBy])).toEqual([[1, 'system'], [2, 'results_officer-1']]);
  });

  it('normalisation runs: validation, unknown versions, and the roles that may start one', async () => {
    const officer = staff('results_officer');
    expect((await http.call('POST', `${P}/normalisation/runs`, candidate('c'), {})).status).toBe(403);
    expect((await http.call('POST', `${P}/normalisation/runs`, staff('key_expert'), {})).status).toBe(403);
    expect((await http.call('POST', `${P}/normalisation/runs`, officer, { keyVersion: 9 })).status).toBe(404);
    expect((await http.call('POST', `${P}/normalisation/runs`, officer, { specVersion: 9 })).status).toBe(404);
    expect((await http.call('POST', `${P}/normalisation/runs`, officer, { final: 'yes' })).status).toBe(400);
    const ok = await http.call('POST', `${P}/normalisation/runs`, officer, {});
    expect(ok.status).toBe(202);
    expect(ok.body).toMatchObject({ keyVersion: 1, specVersion: 1, final: false });
  });
});
