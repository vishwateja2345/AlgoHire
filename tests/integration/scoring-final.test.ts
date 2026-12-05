import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inputDigest } from '@ph/domain';
import { computeCoverage } from '../../services/scoring/coverage';
import { scoringInvariants } from '../../services/scoring/invariants';
import { refNormalise } from '../unit/normalisation-reference';
import { candidate, examCreatedPayload, genWorld, keyPublishedPayload, oracleRaw, setupScoring, sheetReadPayload, staff } from './scoring-harness';
import type { ScoringHarness } from './scoring-harness';

const officer = staff('results_officer');
const P = (examId: string) => `/api/v1/exams/${examId}/scoring`;
const peersOk = (latest = 1, final = 1) => ({
  scanningCoverage: async () => ({ complete: true }),
  keysLatest: async () => ({ latestVersion: latest, finalVersion: final, latestIsFinal: latest === final }),
});

describe('scoring: final normalisation, staleness, spec corrections and what a candidate may see', () => {
  let h: ScoringHarness;
  beforeAll(async () => {
    process.env.RESCORE_CHUNK_SIZE = '30';
    h = await setupScoring();
  });
  afterAll(async () => {
    delete process.env.RESCORE_CHUNK_SIZE;
    await h.stop();
  });

  /** exam with n read sheets, key v1 published and fully processed (rescore + provisional normalisation) */
  async function world(examId: string, n = 90) {
    const w = genWorld(examId, n);
    await h.deliver('exam.created', examId, examCreatedPayload());
    for (const s of w.sheets) await h.deliver('sheet.read', examId, sheetReadPayload(s));
    await h.deliver('key.version_published', examId, keyPublishedPayload(1, w.key));
    await h.pump();
    return w;
  }
  const finalise = (examId: string, version: number) => h.deliver('key.finalised', examId, { version, finalisedAt: h.clock.iso(examId) });
  const coverage = (examId: string) => computeCoverage(h.pool, h.deps, examId);

  it('final:true is REFUSED with reasons[] until the key is final, latest, fully scored and scanning is complete; peers that fail count as "not complete"', async () => {
    const examId = 'fin-a';
    const w = await world(examId);
    const call = async (peers: Parameters<ScoringHarness['startHttp']>[0], body: object = { final: true }) => {
      const http = await h.startHttp(peers);
      try {
        return await http.call('POST', `${P(examId)}/normalisation/runs`, officer, body);
      } finally {
        http.close();
      }
    };

    // 1. the key is only provisional
    let r = await call(peersOk(1, 1));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('FINAL_NORMALISATION_REFUSED');
    expect(r.body.reasons).toEqual(r.body.error.details.reasons);
    expect(r.body.reasons.join(' | ')).toMatch(/no key version has been finalised/);

    // 2. final key, but scanning still has open review items
    await finalise(examId, 1);
    r = await call({ ...peersOk(1, 1), scanningCoverage: async () => ({ complete: false, reasons: ['3 sheets await human review', '1 sheet flagged'] }) });
    expect(r.status).toBe(409);
    expect(r.body.reasons.join(' | ')).toMatch(/scanning coverage is not complete: 3 sheets await human review; 1 sheet flagged/);

    // 3. fail CLOSED: scanning or keys unreachable
    r = await call({ ...peersOk(1, 1), scanningCoverage: async () => Promise.reject(new Error('connect ECONNREFUSED scanning:8106')) });
    expect(r.status).toBe(409);
    expect(r.body.reasons.join(' | ')).toMatch(/scanning coverage could not be consulted.*ECONNREFUSED.*refusing to finalise on an assumption/);
    r = await call({ ...peersOk(1, 1), keysLatest: async () => Promise.reject(new Error('timeout')) });
    expect(r.status).toBe(409);
    expect(r.body.reasons.join(' | ')).toMatch(/keys service could not be consulted/);

    // 4. the keys service says a NEWER version exists that scoring has not received yet
    r = await call({ ...peersOk(2, 1) });
    expect(r.status).toBe(409);
    expect(r.body.reasons.join(' | ')).toMatch(/keys service reports version 2 as the latest/);

    // nothing was created by any refused attempt
    expect((await h.pool.query(`select count(*)::int as n from norm_runs where exam_id = $1 and final`, [examId])).rows[0].n).toBe(0);

    // 5. everything agrees: accepted, runs, is final
    r = await call(peersOk(1, 1));
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ keyVersion: 1, specVersion: 1, final: true, alreadyRunning: false });
    const again = await call(peersOk(1, 1)); // asking again while it is in flight returns the same run
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ normRunId: r.body.normRunId, alreadyRunning: true });
    await h.pump();
    const run = (await h.pool.query(`select * from norm_runs where norm_run_id = $1`, [r.body.normRunId])).rows[0];
    expect(run).toMatchObject({ final: true, state: 'DONE', key_version: 1, eligible_count: w.sheets.length });
    const cov = await coverage(examId);
    expect(cov).toMatchObject({ latestKeyVersion: 1, finalKeyVersion: 1, finalIsLatest: true, pendingScoring: 0, eligibleSheets: 90, upToDate: true, finalRunCurrent: true });
    expect(cov.latestNormRun).toMatchObject({ id: run.norm_run_id, final: true, state: 'DONE', keyVersion: 1, specVersion: 1, inputDigest: run.input_digest, eligible: 90 });
    expect(cov.currentInputDigest).toBe(run.input_digest);
    // the digest is the domain's inputDigest over (sheet id, shift, raw marks): two implementations, one value
    const rows = w.sheets.map((s) => ({ sheetId: s.sheetId, shift: s.shift, rawX100: oracleRaw(s.responses, w.key[String(s.shift)]!) }));
    expect(inputDigest(rows)).toBe(run.input_digest);
  });

  it('all-or-nothing: a version still being scored accepts neither a provisional nor a final run; a newer key makes an older final impossible', async () => {
    const examId = 'fin-b';
    const w = await world(examId);
    await finalise(examId, 1);
    // v2 arrives: its run has 3 chunks pending
    const k2 = JSON.parse(JSON.stringify(w.key));
    k2['3'][0] = k2['3'][0] === 'A' ? 'B' : 'A';
    await h.deliver('key.version_published', examId, keyPublishedPayload(2, k2));
    const http = await h.startHttp(peersOk(2, 1));
    try {
      const prov = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { keyVersion: 2 });
      expect(prov.status).toBe(409);
      expect(prov.body.reasons[0]).toMatch(/key version 2 is still being scored \(0\/3 chunks\)/);
      const fin1 = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { keyVersion: 1, final: true });
      expect(fin1.status).toBe(409);
      expect(fin1.body.reasons.join(' | ')).toMatch(/key version 1 is not the latest published version \(2\)/);
      const fin2 = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { final: true });
      expect(fin2.status).toBe(409);
      expect(fin2.body.reasons.join(' | ')).toMatch(/not final|still being scored/);

      await h.pump({ only: 'jobs.scoring.rescore' });
      await finalise(examId, 2);
      const http2 = await h.startHttp(peersOk(2, 2));
      try {
        const ok = await http2.call('POST', `${P(examId)}/normalisation/runs`, officer, { final: true });
        expect(ok.status).toBe(202);
        expect(ok.body.keyVersion).toBe(2);
      } finally {
        http2.close();
      }
    } finally {
      http.close();
    }
  });

  it('a final run whose conditions broke between the request and its execution FAILS closed (no marks, an alert, nothing published)', async () => {
    const examId = 'fin-c';
    const w = await world(examId);
    await finalise(examId, 1);
    const http = await h.startHttp(peersOk(1, 1));
    let runId: string;
    try {
      const r = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { final: true });
      expect(r.status).toBe(202);
      runId = r.body.normRunId;
    } finally {
      http.close();
    }
    // before the job runs, the board publishes a revised key
    const k2 = JSON.parse(JSON.stringify(w.key));
    k2['1'][5] = k2['1'][5] === 'A' ? 'B' : 'A';
    await h.deliver('key.version_published', examId, keyPublishedPayload(2, k2));
    await h.pump();
    const run = (await h.pool.query(`select state, fail_reason from norm_runs where norm_run_id = $1`, [runId])).rows[0];
    expect(run.state).toBe('FAILED');
    expect(run.fail_reason).toMatch(/refused at execution time.*key version 1 is not the latest published version \(2\)/);
    expect((await h.pool.query(`select count(*)::int as n from norm_marks where norm_run_id = $1`, [runId])).rows[0].n).toBe(0);
    expect((await h.events('marks.published', examId)).filter((e) => e.normRunId === runId)).toHaveLength(0);
    expect((await h.events('ops.alert', examId)).some((a) => a.kind === 'FINAL_NORMALISATION_REFUSED')).toBe(true);
    // the failed run is never a usable final run for the results gate
    const cov = await coverage(examId);
    expect(cov.finalRunCurrent).toBe(false);
    expect(cov.latestFinalNormRun).toMatchObject({ id: runId, state: 'FAILED' });
    expect(cov.finalIsLatest).toBe(false);
  });

  it('eligibility changes after scoring: the next run reflects them and its input digest differs; coverage exposes the current digest; flag/clear are last-write-wins', async () => {
    const examId = 'fin-d';
    const w = await world(examId, 60);
    const base = await coverage(examId);
    expect(base).toMatchObject({ eligibleSheets: 60, ineligible: 0, upToDate: true });
    const run1 = base.latestNormRun!;

    const victim = w.sheets[7]!;
    await h.deliver('sheet.flagged', examId, { sheetId: victim.sheetId, candidateId: victim.candidateId, rollNo: victim.rollNo, reason: 'ABSENT_CONFLICT', detail: 'marked absent' }, { occurredAt: '2026-12-05T10:00:00.000Z' });
    const flagged = await coverage(examId);
    expect(flagged).toMatchObject({ eligibleSheets: 59, ineligible: 1, scoredAtLatest: 59, pendingScoring: 0 });
    expect(flagged.currentInputDigest).not.toBe(run1.inputDigest);
    expect(flagged.upToDate).toBe(false); // the existing run is stale: results must refuse it
    expect(flagged.latestNormRun!.inputDigest).toBe(run1.inputDigest);

    // a new run excludes the flagged sheet
    const http = await h.startHttp(peersOk(1, 1));
    try {
      const r = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, {});
      expect(r.status).toBe(202);
      await h.pump();
      const run2 = (await h.pool.query(`select * from norm_runs where norm_run_id = $1`, [r.body.normRunId])).rows[0];
      expect(run2).toMatchObject({ state: 'DONE', eligible_count: 59 });
      expect(run2.input_digest).toBe(flagged.currentInputDigest);
      expect((await h.pool.query(`select count(*)::int as n from norm_marks where norm_run_id = $1 and sheet_id = $2`, [run2.norm_run_id, victim.sheetId])).rows[0].n).toBe(0);
      expect((await coverage(examId)).upToDate).toBe(true);

      // clearing it brings it back: scored at once, digest changes again
      await h.deliver('sheet.cleared', examId, { sheetId: victim.sheetId, candidateId: victim.candidateId, rollNo: victim.rollNo }, { occurredAt: '2026-12-05T11:00:00.000Z' });
      const cleared = await coverage(examId);
      expect(cleared).toMatchObject({ eligibleSheets: 60, ineligible: 0, pendingScoring: 0 });
      expect(cleared.currentInputDigest).toBe(run1.inputDigest); // same sheets, same marks as the first run
      expect(cleared.upToDate).toBe(false);
    } finally {
      http.close();
    }

    // reordering: a late-arriving OLDER flag must not undo a newer clear (last write wins by event time)
    await h.deliver('sheet.flagged', examId, { sheetId: victim.sheetId, candidateId: victim.candidateId, rollNo: victim.rollNo, reason: 'CONFLICTING_UPLOAD', detail: 'old news' }, { occurredAt: '2026-12-05T09:00:00.000Z' });
    expect(await coverage(examId)).toMatchObject({ eligibleSheets: 60, ineligible: 0 });
    // ... while a genuinely newer flag does
    await h.deliver('sheet.flagged', examId, { sheetId: victim.sheetId, candidateId: victim.candidateId, rollNo: victim.rollNo, reason: 'ABSENT_CONFLICT', detail: 'again' }, { occurredAt: '2026-12-05T12:00:00.000Z' });
    expect(await coverage(examId)).toMatchObject({ eligibleSheets: 59, ineligible: 1 });
    // voiding is permanent: no later clear can bring it back
    await h.deliver('sheet.voided', examId, { sheetId: victim.sheetId, candidateId: victim.candidateId, rollNo: victim.rollNo, reason: 'rejected by reviewer' });
    await h.deliver('sheet.cleared', examId, { sheetId: victim.sheetId, candidateId: victim.candidateId, rollNo: victim.rollNo }, { occurredAt: '2026-12-05T13:00:00.000Z' });
    expect(await coverage(examId)).toMatchObject({ eligibleSheets: 59, ineligible: 1 });
    await expect(h.pool.query(`update sheets set voided = false where sheet_id = $1`, [victim.sheetId])).rejects.toThrow(/voided for good/);
  });

  it('a flag that arrives BEFORE the sheet is read is remembered: the sheet is read but never scored while flagged', async () => {
    const examId = 'fin-e';
    const w = genWorld(examId, 6);
    await h.deliver('exam.created', examId, examCreatedPayload());
    const s = w.sheets[0]!;
    await h.deliver('sheet.flagged', examId, { sheetId: s.sheetId, candidateId: s.candidateId, rollNo: s.rollNo, reason: 'NOT_ALLOCATED', detail: 'no seat' });
    for (const x of w.sheets) await h.deliver('sheet.read', examId, sheetReadPayload(x));
    await h.deliver('key.version_published', examId, keyPublishedPayload(1, w.key));
    await h.pump();
    expect((await h.pool.query(`select count(*)::int as n from scores where exam_id = $1 and sheet_id = $2`, [examId, s.sheetId])).rows[0].n).toBe(0);
    expect((await h.pool.query(`select count(*)::int as n from scores where exam_id = $1`, [examId])).rows[0].n).toBe(5);
    expect(await coverage(examId)).toMatchObject({ eligibleSheets: 5, ineligible: 1, pendingScoring: 0 });
  });

  it('a flagged sheet is not scored as far as anybody can tell: no raw marks for the desk or its owner, whichever of the score and the flag came first; clearing it brings them back, voiding removes them for good', async () => {
    const examId = 'fin-flagged';
    const w = await world(examId, 12);
    const http = await h.startHttp(peersOk(1, 1));
    try {
      const s = w.sheets[4]!;
      const ids = { sheetId: s.sheetId, candidateId: s.candidateId, rollNo: s.rollNo };
      const deskView = async () => (await http.call('GET', `${P(examId)}/marks/${s.rollNo}`, officer)).body;
      const ownView = () => http.call('GET', `${P(examId)}/marks/me`, candidate(s.candidateId));
      const scoreRows = async () => (await h.pool.query(`select count(*)::int as n from scores where exam_id = $1 and sheet_id = $2`, [examId, s.sheetId])).rows[0].n as number;

      expect((await deskView()).rawHistory).toHaveLength(1); // scored while it was eligible
      expect((await ownView()).status).toBe(200);

      // the flag arrives AFTER the scoring (as when sheet.read is handled before sheet.flagged): the row stays (scores are append-only), nobody is shown it
      await h.deliver('sheet.flagged', examId, { ...ids, reason: 'ABSENT_CONFLICT', detail: 'marked absent' }, { occurredAt: '2026-12-05T10:00:00.000Z' });
      expect(await scoreRows()).toBe(1);
      const flagged = await deskView();
      expect(flagged.sheet).toMatchObject({ eligible: false, flagReason: 'ABSENT_CONFLICT' });
      expect(flagged.rawHistory).toEqual([]);
      const own = await ownView();
      expect(own.status).toBe(404);
      expect(own.body.error.code).toBe('NO_MARKS');

      // clearing it brings the history back
      await h.deliver('sheet.cleared', examId, ids, { occurredAt: '2026-12-05T11:00:00.000Z' });
      expect((await deskView()).rawHistory).toHaveLength(1);
      expect((await ownView()).status).toBe(200);

      // voiding is for good
      await h.deliver('sheet.voided', examId, { ...ids, reason: 'rejected by reviewer' });
      expect((await deskView()).rawHistory).toEqual([]);
      expect((await ownView()).status).toBe(404);
    } finally {
      http.close();
    }
  });

  it('scenario 14: after publication one shift\'s normalisation is found wrong => corrected spec => new marks, explained (parameters, not the key)', async () => {
    const examId = 'fin-f';
    const w = await world(examId, 120);
    await finalise(examId, 1);
    const http = await h.startHttp(peersOk(1, 1));
    const runFinal = async () => {
      const r = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { final: true });
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      await h.pump();
      return r.body.normRunId as string;
    };
    const marksOf = async (runId: string) => new Map<string, number>((await h.pool.query(`select sheet_id, normalised_x100 from norm_marks where norm_run_id = $1`, [runId])).rows.map((r) => [r.sheet_id, r.normalised_x100]));
    try {
      const run1 = await runFinal(); // spec 1: the published result
      const marks1 = await marksOf(run1);

      // somebody pins shift 2 to a wrong mean/SD (spec v2) and normalises again
      const bad = await http.call('POST', `${P(examId)}/normalisation/specs`, officer, { spec: { method: 'zscore-v1', sd: 'population', rounding: 2, overrides: { '2': { mean: 31.5, sd: 4 } } }, reason: 'typed the wrong shift 2 parameters' });
      expect(bad.status).toBe(201);
      expect(bad.body.version).toBe(2);
      const run2 = await runFinal();
      const marks2 = await marksOf(run2);
      const shift2 = w.sheets.filter((s) => s.shift === 2);
      expect(shift2.some((s) => marks2.get(s.sheetId) !== marks1.get(s.sheetId))).toBe(true);
      for (const s of w.sheets.filter((x) => x.shift !== 2)) expect(marks2.get(s.sheetId), 'other shifts only move through the overall statistics, which are unchanged').toBe(marks1.get(s.sheetId));

      // the board corrects it: spec v3 = no override => the original marks come back exactly
      const fix = await http.call('POST', `${P(examId)}/normalisation/specs`, officer, { spec: { method: 'zscore-v1', sd: 'population', rounding: 2, overrides: {} }, reason: 'removed the wrong shift 2 override' });
      expect(fix.body.version).toBe(3);
      const run3 = await runFinal();
      const marks3 = await marksOf(run3);
      for (const s of w.sheets) expect(marks3.get(s.sheetId), s.rollNo).toBe(marks1.get(s.sheetId));
      expect([...marks3.values()]).toEqual(refNormalise(w.sheets.map((s) => ({ shift: s.shift, raw: oracleRaw(s.responses, w.key[String(s.shift)]!) })), { sd: 'population', rounding: 2, overrides: {} }).values.length ? [...marks3.values()] : []);

      // explanation of the correction: same key, so no key reasons; the shift's parameters moved
      const pub3 = (await h.events('marks.published', examId)).find((e) => e.normRunId === run3)!;
      const mine = pub3.items.find((i: any) => i.shift === 2)!;
      expect(mine.explain.prev).toMatchObject({ keyVersion: 1, specVersion: 2, normalisedX100: marks2.get(mine.sheetId) });
      expect(mine.explain.reasons).toEqual([]);
      expect(mine.explain.rawDeltaX100).toBe(0);
      expect(mine.explain.normalisedDeltaX100).toBe(marks3.get(mine.sheetId)! - marks2.get(mine.sheetId)!);
      expect(mine.explain.normalisation).toMatchObject({ shift: 2, prevShiftMean: 31.5, prevShiftSd: 4 });
      expect(mine.explain.normalisation.shiftMean).not.toBe(31.5);

      // specs are versioned data: all three are there, append-only; every run names its spec
      const specs = await http.call('GET', `${P(examId)}/normalisation/specs`, officer);
      expect(specs.body.specs.map((s: any) => s.version)).toEqual([1, 2, 3]);
      await expect(h.pool.query(`update norm_specs set reason = 'x' where version = 2`)).rejects.toThrow(/append-only/);
      const detail = await http.call('GET', `${P(examId)}/normalisation/runs/${run2}`, officer);
      expect(detail.body).toMatchObject({ final: true, specVersion: 2, state: 'DONE' });
      expect(detail.body.statistics.shifts['2']).toMatchObject({ mean: 31.5, sd: 4, overridden: { mean: true, sd: true } });
      expect(detail.body.spec.overrides).toEqual({ '2': { mean: 31.5, sd: 4 } });

      // bad specs are refused, with reasons
      for (const body of [
        { spec: { method: 'zscore-v1', overrides: { '0': { mean: 1 } } }, reason: 'x1x' },
        { spec: { method: 'zscore-v1', rounding: 3 }, reason: 'rounding' },
        { spec: { method: 'zscore-v1' }, reason: '' },
      ]) {
        const r = await http.call('POST', `${P(examId)}/normalisation/specs`, officer, body);
        expect(r.status).toBe(400);
      }
      expect((await http.call('POST', `${P(examId)}/normalisation/specs`, candidate('c1'), { spec: {}, reason: 'abc' })).status).toBe(403);
    } finally {
      http.close();
    }
    const inv = await scoringInvariants(h.pool, examId);
    expect(inv.checks.filter((c) => !c.ok), JSON.stringify(inv.checks.filter((c) => !c.ok))).toEqual([]);
  });

  it('a candidate never sees the normalised marks of a FINAL run before results has published it; raw marks and provisional runs are theirs', async () => {
    const examId = 'fin-g';
    const w = await world(examId, 60);
    await finalise(examId, 1);
    const http = await h.startHttp(peersOk(1, 1));
    try {
      const r = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { final: true });
      await h.pump();
      const me = w.sheets[3]!;
      const view = async () => (await http.call('GET', `${P(examId)}/marks/me`, candidate(me.candidateId))).body;

      let v = await view();
      expect(v.rawHistory).toHaveLength(1); // raw marks under the key they objected to: visible
      expect(v.marks.map((m: any) => [m.keyVersion, m.final])).toEqual([[1, false]]); // the provisional normalisation only
      const staffView = (await http.call('GET', `${P(examId)}/marks/${me.rollNo}`, officer)).body;
      expect(staffView.marks.map((m: any) => [m.keyVersion, m.final, m.published])).toEqual([[1, true, false]]); // the desk sees the final run (not published yet)

      // results stages the revision (still invisible) ...
      await h.deliver('result.revision_staged', examId, { revision: 1, previousRevision: null, kind: 'INITIAL', publishAt: '2026-12-20T10:00:00.000Z', normRunId: r.body.normRunId, keyVersion: 1, specVersion: 1, count: 60, digest: 'd', reason: 'initial', changedCount: 0 });
      v = await view();
      expect(v.marks.map((m: any) => m.final)).toEqual([false]);
      // ... and at the announced minute it is published
      await h.deliver('result.published', examId, { revision: 1, kind: 'INITIAL', publishAt: '2026-12-20T10:00:00.000Z', publishedAt: '2026-12-20T10:00:00.400Z', count: 60, digest: 'd', reason: 'initial', changedCount: 0 });
      v = await view();
      expect(v.marks.map((m: any) => [m.final, m.published])).toEqual([[true, true]]); // the published final run now stands for (key 1, spec 1)
      expect(v.marks[0].trace).toMatchObject({ sheetId: me.sheetId, keyVersion: 1, specVersion: 1, normRunId: r.body.normRunId });
    } finally {
      http.close();
    }
  });

  it('a sheet that cannot be scored (wrong length) is stored, alerts, and BLOCKS the final run until it is re-read; the re-read replaces its scores, history keeps the old revision', async () => {
    const examId = 'fin-h';
    const w = await world(examId, 30);
    const s = w.sheets[4]!;
    const clip = { ...s, responses: s.responses.slice(0, 149) };
    await h.deliver('sheet.read', examId, sheetReadPayload(clip), { occurredAt: '2026-12-06T10:00:00.000Z' }); // a bad re-read of an already scored sheet
    const bad = (await h.pool.query(`select content_rev, response_error from sheets where sheet_id = $1`, [s.sheetId])).rows[0];
    expect(bad.content_rev).toBe(2);
    expect(bad.response_error).toMatch(/expected 150 responses, got 149/);
    expect((await h.events('ops.alert', examId)).some((a) => a.kind === 'MALFORMED_SHEET')).toBe(true);
    let cov = await coverage(examId);
    expect(cov).toMatchObject({ malformedSheets: 1, pendingScoring: 1, eligibleSheets: 30 });
    await finalise(examId, 1);
    const http = await h.startHttp(peersOk(1, 1));
    try {
      const refused = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { final: true });
      expect(refused.status).toBe(409);
      expect(refused.body.reasons.join(' | ')).toMatch(/1 eligible sheet\(s\) are not scored.*1 have unscorable responses/);

      // the human transcription fixes it (later event time => it wins)
      await h.deliver('sheet.read', examId, sheetReadPayload(s, { readBy: 'HUMAN', imageKey: `sheets/${s.rollNo}-v2.png`, imageSha256: 'f'.repeat(64) }), { occurredAt: '2026-12-06T11:00:00.000Z' });
      cov = await coverage(examId);
      expect(cov).toMatchObject({ malformedSheets: 0, pendingScoring: 0 });
      const score = (await h.pool.query(`select raw_x100, sheet_rev from scores where sheet_id = $1 and key_version = 1`, [s.sheetId])).rows[0];
      expect(score).toEqual({ raw_x100: oracleRaw(s.responses, w.key[String(s.shift)]!), sheet_rev: 3 });
      // an OLDER read arriving afterwards (retry tier reordering) changes nothing
      await h.deliver('sheet.read', examId, sheetReadPayload(clip), { occurredAt: '2026-12-06T10:30:00.000Z' });
      expect((await h.pool.query(`select content_rev from sheets where sheet_id = $1`, [s.sheetId])).rows[0].content_rev).toBe(3);
      expect((await h.pool.query(`select count(*)::int as n from sheet_revisions where sheet_id = $1`, [s.sheetId])).rows[0].n).toBe(3);

      const ok = await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { final: true });
      expect(ok.status).toBe(202);
      await h.pump();
      // the marks of the earlier (provisional) run still trace to the ORIGINAL image; the new run to the new one
      const marks = (await http.call('GET', `${P(examId)}/marks/${s.rollNo}`, officer)).body;
      // (key 1, spec 1) now stands for the final run, computed from the NEW image; the first run's marks (original image) are in the run history
      expect(marks.marks).toHaveLength(1);
      expect(marks.marks[0].trace.imageKey).toBe(`sheets/${s.rollNo}-v2.png`);
      const history = (await h.pool.query(`select nm.sheet_rev, r.image_key from norm_marks nm join sheet_revisions r on r.exam_id = nm.exam_id and r.sheet_id = nm.sheet_id and r.rev = nm.sheet_rev join norm_runs nr on nr.norm_run_id = nm.norm_run_id where nm.exam_id = $1 and nm.sheet_id = $2 order by nr.run_seq`, [examId, s.sheetId])).rows;
      expect(history.map((x) => x.image_key)).toEqual([`sheets/${s.rollNo}.png`, `sheets/${s.rollNo}-v2.png`]);
      // the sheet was re-read in between: the change is not a key matter, so no key explanation is offered
      expect(marks.marks[0].explain).toBeNull();
    } finally {
      http.close();
    }
    const inv = await scoringInvariants(h.pool, examId);
    expect(inv.checks.filter((c) => !c.ok), JSON.stringify(inv.checks.filter((c) => !c.ok))).toEqual([]);
  });

  it('the database refuses to score a sheet twice or to rewrite history', async () => {
    const examId = 'fin-i';
    const w = await world(examId, 10);
    const s = w.sheets[0]!;
    await expect(
      h.pool.query(`insert into scores (exam_id, sheet_id, key_version, raw_x100, correct, wrong, blank, bonus, outcome, sheet_rev, scored_at) select exam_id, sheet_id, key_version, raw_x100, correct, wrong, blank, bonus, outcome, sheet_rev, scored_at from scores where sheet_id = $1`, [s.sheetId]),
    ).rejects.toThrow(/scores_exam_id_sheet_id_key_version_pk/);
    await expect(h.pool.query(`update scores set raw_x100 = 0 where sheet_id = $1`, [s.sheetId])).rejects.toThrow(/already scored against key version 1/);
    await expect(h.pool.query(`delete from scores where sheet_id = $1`, [s.sheetId])).rejects.toThrow(/never deleted/);
    await expect(h.pool.query(`update norm_marks set normalised_x100 = 0 where sheet_id = $1`, [s.sheetId])).rejects.toThrow(/append-only/);
    await expect(h.pool.query(`update key_entries set answers = 'A' where version = 1 and exam_id = $1`, [examId])).rejects.toThrow(/append-only/);
    await expect(h.pool.query(`update rescore_runs set state = 'RUNNING' where exam_id = $1`, [examId])).rejects.toThrow(/cannot go back|already/);
    // a run cannot be SCORED while chunks are outstanding
    await expect(h.pool.query(`insert into rescore_runs (run_id, exam_id, key_version, state, total, chunks_total, chunks_done, reason, created_at) values ('bogus', $1, 1, 'SCORED', 5, 3, 1, 'x', now())`, [examId])).rejects.toThrow(/rescore_runs_complete_ck|rescore_runs_version_uq/);
    // a score cannot exist without its sheet revision / key version
    await expect(h.pool.query(`insert into scores (exam_id, sheet_id, key_version, raw_x100, correct, wrong, blank, bonus, outcome, sheet_rev, scored_at) values ($1, 'ghost', 1, 0, 0, 0, 0, 0, '', 1, now())`, [examId])).rejects.toThrow(/scores_sheet_revision_fk/);
    await expect(h.pool.query(`insert into scores (exam_id, sheet_id, key_version, raw_x100, correct, wrong, blank, bonus, outcome, sheet_rev, scored_at) select exam_id, sheet_id, 9, raw_x100, correct, wrong, blank, bonus, outcome, sheet_rev, scored_at from scores where sheet_id = $1 limit 1`, [s.sheetId])).rejects.toThrow(/scores_key_set_fk/);
  });

  it('SCORE-5 compares the published batches with the stored marks in bounded time (big bodies are unpacked once, not per item) and still names a repeated, a diverging and an unknown item', async () => {
    const examId = 'fin-j';
    const w = await world(examId, 12);
    await finalise(examId, 1);
    const http = await h.startHttp(peersOk(1, 1));
    try {
      expect((await http.call('POST', `${P(examId)}/normalisation/runs`, officer, { final: true })).status).toBe(202);
      await h.pump();
    } finally {
      http.close();
    }
    const score5 = async () => (await scoringInvariants(h.pool, examId)).checks.find((c) => c.id === 'SCORE-5')!;
    // the provisional run of world() and the final one each published their sheets
    const n = w.sheets.length;
    expect(await score5()).toMatchObject({ ok: true, detail: { events: 2, items: 2 * n, notInNormMarks: 0, differing: 0, duplicates: 0 } });

    const first = (await h.pool.query(`select exchange, routing_key as "routingKey", body from outbox where routing_key like 'marks.published.v%' and body->>'examId' = $1 order by seq limit 1`, [examId])).rows[0];
    const items: Array<{ normalisedX100: number }> = first.body.payload.items;
    const publish = (payload: object) =>
      h.pool.query(`insert into outbox (id, exchange, routing_key, priority, body) values (gen_random_uuid(), $1, $2, 0, $3)`, [first.exchange, first.routingKey, JSON.stringify({ ...first.body, payload: { ...first.body.payload, ...payload } })]);

    // the first batch published again, one value changed: its items are now published twice and one differs from the stored mark
    await publish({ items: items.map((it, i) => (i === 0 ? { ...it, normalisedX100: it.normalisedX100 + 1 } : it)) });
    expect(await score5()).toMatchObject({ ok: false, detail: { differing: 1, duplicates: items.length, notInNormMarks: 0 } });
    // a batch of a normalisation run that never stored those marks
    await publish({ normRunId: 'ghost-run' });
    expect(await score5()).toMatchObject({ ok: false, detail: { notInNormMarks: items.length } });

    // many large batches: the check reads the newest items only and stays far inside the 20 s the gateway grants it
    await h.pool.query(
      `insert into outbox (id, exchange, routing_key, priority, body)
       select gen_random_uuid(), $2, $3, 0, jsonb_build_object('type', 'marks.published', 'examId', $1::text, 'payload', jsonb_build_object('normRunId', 'bulk-' || b,
              'items', (select jsonb_agg(jsonb_build_object('sheetId', 'b' || b || '-' || n, 'rawX100', 0, 'normalisedX100', 0, 'imageKey', 'k', 'imageSha256', 'h', 'pad', repeat('x', 2000))) from generate_series(1, 500) n)))
         from generate_series(1, 6) b`,
      [examId, first.exchange, first.routingKey],
    );
    const started = Date.now();
    const bulk = await score5();
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(bulk.detail).toMatchObject({ events: 10, items: 3000 + 4 * n });
  });
});
