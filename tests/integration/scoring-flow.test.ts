import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { diffKeys } from '@ph/domain';
import { scoringInvariants } from '../../services/scoring/invariants';
import { refNormalise } from '../unit/normalisation-reference';
import { EXAM, candidate, examCreatedPayload, genWorld, keyPublishedPayload, oracleRaw, setupScoring, sheetReadPayload, staff } from './scoring-harness';
import type { ScoringHarness } from './scoring-harness';

const N = 300;

describe('scoring: sheets, key versions, the re-score saga and normalisation (scenario 10 shape)', () => {
  let h: ScoringHarness;
  const world = genWorld('scenario-10', N);
  const keyV2: Record<string, string[]> = JSON.parse(JSON.stringify(world.key));
  const changedCells = [
    { shift: 1, q: 17 },
    { shift: 2, q: 90 },
    { shift: 3, q: 150 },
  ];

  beforeAll(async () => {
    process.env.RESCORE_CHUNK_SIZE = '40';
    h = await setupScoring();
    await h.deliver('exam.created', EXAM, examCreatedPayload());
  });
  afterAll(async () => {
    delete process.env.RESCORE_CHUNK_SIZE;
    await h.stop();
  });

  const rawAt = async (version: number) =>
    new Map<string, number>((await h.pool.query(`select sheet_id, raw_x100 from scores where exam_id = $1 and key_version = $2`, [EXAM, version])).rows.map((r) => [r.sheet_id, r.raw_x100]));
  const normAt = async (runId: string) =>
    new Map<string, number>((await h.pool.query(`select sheet_id, normalised_x100 from norm_marks where norm_run_id = $1`, [runId])).rows.map((r) => [r.sheet_id, r.normalised_x100]));

  it('sheets that arrive before any key are stored unscored; the first key scores ALL shifts through chunks; a provisional normalisation follows', async () => {
    // arrival is shuffled; 25 reads are delivered twice (new message ids) and 10 twice with the SAME message id
    const order = [...world.sheets].sort((a, b) => (a.rollNo < b.rollNo ? 1 : -1));
    for (const s of order) await h.deliver('sheet.read', EXAM, sheetReadPayload(s));
    for (const s of order.slice(0, 25)) await h.deliver('sheet.read', EXAM, sheetReadPayload(s));
    for (const s of order.slice(25, 35)) await h.deliver('sheet.read', EXAM, sheetReadPayload(s), { id: '11111111-1111-4111-8111-111111111111' });
    expect((await h.pool.query(`select count(*)::int as n from sheets where exam_id = $1`, [EXAM])).rows[0].n).toBe(N);
    expect((await h.pool.query(`select count(*)::int as n from sheet_revisions where exam_id = $1`, [EXAM])).rows[0].n).toBe(N); // duplicates created no revision
    expect((await h.pool.query(`select count(*)::int as n from scores`)).rows[0].n).toBe(0);

    await h.deliver('key.version_published', EXAM, keyPublishedPayload(1, world.key));
    const run = (await h.pool.query(`select * from rescore_runs where exam_id = $1 and key_version = 1`, [EXAM])).rows[0];
    expect(run).toMatchObject({ state: 'RUNNING', total: N, chunks_total: 8, chunks_done: 0 });
    expect(await h.events('rescore.started', EXAM)).toHaveLength(1);
    expect(await h.pendingJobs('jobs.scoring.rescore')).toHaveLength(8);
    // a redelivered key event plans nothing twice
    await h.deliver('key.version_published', EXAM, keyPublishedPayload(1, world.key));
    expect(await h.pendingJobs('jobs.scoring.rescore')).toHaveLength(8);

    const pumped = await h.pump({ only: 'jobs.scoring.rescore' });
    expect(pumped.rescore).toBe(8);
    expect((await h.pool.query(`select state, chunks_done from rescore_runs where run_id = $1`, [run.run_id])).rows[0]).toEqual({ state: 'SCORED', chunks_done: 8 });
    const done = await h.events('rescore.completed', EXAM);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ keyVersion: 1, scored: N });

    // every shift scored against v1, exactly the independent oracle
    const raw1 = await rawAt(1);
    expect(raw1.size).toBe(N);
    for (const s of world.sheets) expect(raw1.get(s.sheetId), s.rollNo).toBe(oracleRaw(s.responses, world.key[String(s.shift)]!));

    // provisional normalisation (final=false) of the latest key was enqueued by the saga, once
    expect(await h.pendingJobs('jobs.scoring.normalise')).toHaveLength(1);
    await h.pump();
    const nr = (await h.pool.query(`select * from norm_runs where exam_id = $1 order by run_seq`, [EXAM])).rows;
    expect(nr).toHaveLength(1);
    expect(nr[0]).toMatchObject({ key_version: 1, spec_version: 1, final: false, state: 'DONE', eligible_count: N, trigger: 'RESCORE', batches_total: 1, batches_emitted: 1 });
    expect((await h.pool.query(`select state from rescore_runs where run_id = $1`, [run.run_id])).rows[0].state).toBe('DONE');

    // normalised marks equal the independent exact reference
    const expected = refNormalise(
      world.sheets.map((s) => ({ shift: s.shift, raw: raw1.get(s.sheetId)! })),
      { sd: 'population', rounding: 2, overrides: {} },
    );
    const norm = await normAt(nr[0].norm_run_id);
    world.sheets.forEach((s, i) => expect(norm.get(s.sheetId), s.rollNo).toBe(expected.values[i]));

    // marks.published: one batch, every mark traces to its image, key and spec; nothing to explain yet
    const pub = await h.events('marks.published', EXAM);
    expect(pub).toHaveLength(1);
    expect(pub[0]).toMatchObject({ normRunId: nr[0].norm_run_id, keyVersion: 1, specVersion: 1, final: false });
    expect(pub[0]!.items).toHaveLength(N);
    for (const it of pub[0]!.items) {
      const s = world.sheets.find((x) => x.sheetId === it.sheetId)!;
      expect(it).toMatchObject({ candidateId: s.candidateId, rollNo: s.rollNo, shift: s.shift, imageKey: `sheets/${s.rollNo}.png`, rawX100: raw1.get(s.sheetId), normalisedX100: norm.get(s.sheetId), explain: null });
      expect(it.imageSha256).toHaveLength(64);
    }
    const nc = await h.events('norm.completed', EXAM);
    expect(nc).toHaveLength(1);
    expect(nc[0]).toMatchObject({ keyVersion: 1, specVersion: 1, final: false, eligible: N, inputDigest: nr[0].input_digest });
    expect(nc[0]!.stats.overall.n).toBe(N);
    expect(Object.keys(nc[0]!.stats.shifts).sort()).toEqual(['1', '2', '3']);

    const inv = await scoringInvariants(h.pool, EXAM);
    expect(inv.checks.filter((c) => !c.ok), JSON.stringify(inv.checks.filter((c) => !c.ok))).toEqual([]);
  });

  it('the revised key changes 3 answers and drops 1 question: every sheet is re-scored against ALL shifts, normalisation is recomputed, every candidate can see why', async () => {
    // v2: shift 1 Q17 answer changed; shift 2 Q90 gains an alternate; shift 3 Q150 answer changed; shift 2 Q5 dropped
    const flip = (a: string) => (a === 'A' ? 'B' : 'A');
    keyV2['1']![16] = flip(world.key['1']![16]!);
    keyV2['2']![89] = [...new Set((world.key['2']![89]! + 'D').split(''))].sort().join('');
    keyV2['3']![149] = flip(world.key['3']![149]!);
    keyV2['2']![4] = '!';
    const changes = [1, 2, 3].flatMap((shift) => diffKeys(world.key[String(shift)]!, keyV2[String(shift)]!).map((d) => ({ shift, q: d.q, before: d.before, after: d.after })));
    expect(changes).toHaveLength(4);

    await h.deliver('key.version_published', EXAM, keyPublishedPayload(2, keyV2, { changes, reason: 'committee revised Q17, Q90, Q150 and dropped Q5 of shift 2' }));
    const run2 = (await h.pool.query(`select * from rescore_runs where exam_id = $1 and key_version = 2`, [EXAM])).rows[0];
    expect(run2).toMatchObject({ state: 'RUNNING', total: N, chunks_total: 8 });
    // while the run is incomplete a normalisation over "some shifts at v2" cannot even be requested (all-or-nothing)
    const http = await h.startHttp();
    try {
      const early = await http.call('POST', `/api/v1/exams/${EXAM}/scoring/normalisation/runs`, staff('results_officer'), { keyVersion: 2 });
      expect(early.status).toBe(409);
      expect(early.body.reasons[0]).toMatch(/still being scored \(0\/8 chunks\)/);

      await h.pump({ only: 'jobs.scoring.rescore' });
      await h.pump();
      expect((await h.pool.query(`select state from rescore_runs where run_id = $1`, [run2.run_id])).rows[0].state).toBe('DONE');

      const raw1 = await rawAt(1);
      const raw2 = await rawAt(2);
      expect(raw2.size).toBe(N);
      let affected = 0;
      for (const s of world.sheets) {
        expect(raw2.get(s.sheetId), s.rollNo).toBe(oracleRaw(s.responses, keyV2[String(s.shift)]!));
        if (raw2.get(s.sheetId) !== raw1.get(s.sheetId)) affected++;
      }
      expect(affected).toBeGreaterThan(20); // the dropped question alone moves everyone who got it wrong or blank

      // normalisation recomputed for v2: a NEW run, compared with the exact reference
      const runs = (await h.pool.query(`select * from norm_runs where exam_id = $1 order by run_seq`, [EXAM])).rows;
      expect(runs.map((r) => [r.key_version, r.final, r.state])).toEqual([[1, false, 'DONE'], [2, false, 'DONE']]);
      const norm2 = await normAt(runs[1].norm_run_id);
      const expected2 = refNormalise(world.sheets.map((s) => ({ shift: s.shift, raw: raw2.get(s.sheetId)! })), { sd: 'population', rounding: 2, overrides: {} });
      world.sheets.forEach((s, i) => expect(norm2.get(s.sheetId), s.rollNo).toBe(expected2.values[i]));
      const norm1 = await normAt(runs[0].norm_run_id);

      // each candidate can see WHY: reasons sum to the raw delta; normalised delta matches; the parameter move is shown
      const pub = (await h.events('marks.published', EXAM)).find((e) => e.keyVersion === 2)!;
      expect(pub.items).toHaveLength(N);
      let withReasons = 0;
      for (const it of pub.items) {
        const s = world.sheets.find((x) => x.sheetId === it.sheetId)!;
        const ex = it.explain;
        expect(ex, s.rollNo).not.toBeNull();
        expect(ex.prev).toEqual({ keyVersion: 1, specVersion: 1, rawX100: raw1.get(s.sheetId), normalisedX100: norm1.get(s.sheetId) });
        expect(ex.rawDeltaX100).toBe(raw2.get(s.sheetId)! - raw1.get(s.sheetId)!);
        expect(ex.reasons.reduce((a: number, r: { deltaX100: number }) => a + r.deltaX100, 0)).toBe(ex.rawDeltaX100);
        expect(ex.normalisedDeltaX100).toBe(norm2.get(s.sheetId)! - norm1.get(s.sheetId)!);
        expect(ex.normalisation).toMatchObject({ shift: s.shift });
        if (ex.reasons.length > 0) withReasons++;
        for (const r of ex.reasons) {
          expect(changes.some((c) => c.shift === s.shift && c.q === r.q)).toBe(true); // only cells that changed, on THEIR paper
          expect(r.yourAnswer).toBe(s.responses[r.q - 1]);
        }
      }
      expect(withReasons).toBe(affected);
      const shift1Stats = (await h.events('norm.completed', EXAM)).find((e) => e.keyVersion === 2)!.stats.shifts['1'];
      const shift1Raw = world.sheets.filter((s) => s.shift === 1).map((s) => raw2.get(s.sheetId)!);
      expect(shift1Stats.n).toBe(shift1Raw.length);
      expect(shift1Stats.mean).toBeCloseTo(shift1Raw.reduce((a, b) => a + b, 0) / shift1Raw.length / 100, 9);

      // the results desk sees everything with trace; a candidate sees only their own, with the same explanation
      const one = world.sheets.find((s) => raw2.get(s.sheetId) !== raw1.get(s.sheetId))!;
      const staffView = await http.call('GET', `/api/v1/exams/${EXAM}/scoring/marks/${one.rollNo}`, staff('results_officer'));
      expect(staffView.status).toBe(200);
      expect(staffView.body.marks.map((m: any) => [m.keyVersion, m.specVersion])).toEqual([[1, 1], [2, 1]]);
      expect(staffView.body.marks[1].trace).toEqual({ sheetId: one.sheetId, imageKey: `sheets/${one.rollNo}.png`, imageSha256: expect.any(String), keyVersion: 2, specVersion: 1, normRunId: runs[1].norm_run_id });
      expect(staffView.body.rawHistory[1].changeFromPrevious.reasons.reduce((a: number, r: any) => a + r.deltaX100, 0)).toBe(raw2.get(one.sheetId)! - raw1.get(one.sheetId)!);

      const mine = await http.call('GET', `/api/v1/exams/${EXAM}/scoring/marks/me`, candidate(one.candidateId));
      expect(mine.status).toBe(200);
      expect(mine.body.rollNo).toBe(one.rollNo);
      expect(mine.body.marks[1].explain.reasons.length).toBeGreaterThan(0);
      expect(mine.body.marks[1].normalisedX100).toBe(norm2.get(one.sheetId));
      // ownership: only your own marks exist for you; another candidate's roll number is staff-only
      const other = world.sheets.find((s) => s.candidateId !== one.candidateId)!;
      expect((await http.call('GET', `/api/v1/exams/${EXAM}/scoring/marks/${other.rollNo}`, candidate(one.candidateId))).status).toBe(403);
      expect((await http.call('GET', `/api/v1/exams/${EXAM}/scoring/marks/me`, candidate('someone-without-a-sheet'))).status).toBe(404);
      expect((await http.call('GET', `/api/v1/exams/${EXAM}/scoring/marks/me`, null)).status).toBe(401);
    } finally {
      http.close();
    }

    const inv = await scoringInvariants(h.pool, EXAM);
    expect(inv.checks.filter((c) => !c.ok), JSON.stringify(inv.checks.filter((c) => !c.ok))).toEqual([]);
    // every sheet has exactly one score per key version (2 versions x N sheets), never more
    expect((await h.pool.query(`select count(*)::int as n from scores where exam_id = $1`, [EXAM])).rows[0].n).toBe(2 * N);
  });
});
