import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestDb } from '@ph/kernel';
import { generateCentres } from '../../services/allocation/generate';
import { assignmentsDigest } from '../../services/allocation/store';
import { mulberry32 } from '../unit/allocation-helpers';
import { applicants, centres, createExam, expectInvariants, newExamId, outboxEvents, putApplicants, putCentres, runCancel, runFull, seatMap, testDb } from './allocation-world';

let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.drop();
});

const timing = (r: { stats: any; durationMs: number | null }) => JSON.stringify({ ...r.stats?.timings, durationMs: r.durationMs });

describe('allocation at scale (real Postgres)', () => {
  it('a 20,000-applicant FULL run over 450 centres completes; the second run is UNCHANGED', { timeout: 300_000 }, async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    const gen = generateCentres({ centres: 450, targetCandidates: 20_000, seed: 'scale-20k' }, 3);
    await putCentres(db.pool, examId, gen);
    const t0 = Date.now();
    await putApplicants(db.pool, examId, applicants(20_000, 30, mulberry32(20), { groundRate: 0.02, scribeRate: 0.01, skew: 2, uuid: true }));
    const tIngest = Date.now() - t0;

    const t1 = Date.now();
    const first = await runFull(db.pool, examId);
    const tFirst = Date.now() - t1;
    expect(first).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
    expect(first.stats).toMatchObject({ assigned: 20_000, unallocated: 0 });
    expect(first.stats!.lane.unmet).toBe(0);
    await expectInvariants(db.pool, examId);
    expect(await assignmentsDigest(db.pool, examId)).toEqual({ count: 20_000, digest: first.outputDigest });

    const t2 = Date.now();
    const second = await runFull(db.pool, examId);
    const tSecond = Date.now() - t2;
    expect(second).toMatchObject({ state: 'COMPLETED', outcome: 'UNCHANGED', outputDigest: first.outputDigest, inputDigest: first.inputDigest });
    console.log(`[allocation scale 20k] ingest=${tIngest}ms first FULL=${tFirst}ms (${timing(first)}) second FULL (UNCHANGED)=${tSecond}ms rounds=${JSON.stringify(first.stats!.rounds)} fallback=${first.stats!.fallback}`);
  });

  it('cancelling a centre that seats 900 candidates moves exactly those 900 and disturbs nobody else', { timeout: 120_000 }, async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    // D01 has a single big centre (300 seats x 3 shifts = 900); the other districts have room for the evacuees
    await putCentres(db.pool, examId, centres(6, 6, 300, 20, 10));
    const people = applicants(1200, 3, mulberry32(77), { groundRate: 0.02, scribeRate: 0.01 });
    // everybody lists D01, D02, D03 in that order: round 1 fills D01 to the last seat, the rest spill to D02
    await putApplicants(db.pool, examId, people.map((p) => ({ ...p, prefs: ['D01', 'D02', 'D03'] })));
    const full = await runFull(db.pool, examId);
    expect(full.stats).toMatchObject({ assigned: 1200, unallocated: 0 });

    const atVictim = (await db.pool.query(`select candidate_id from assignments where exam_id = $1 and centre_id = 'C-001'`, [examId])).rows.map((r) => r.candidate_id as string);
    expect(atVictim).toHaveLength(900);
    const before = await seatMap(db.pool, examId);
    const untouched = await assignmentsDigest(db.pool, examId, { excludeCentreId: 'C-001' });
    const evBefore = (await outboxEvents(db.pool, examId, 'seat.assigned')).length;

    const op = await runCancel(db.pool, examId, 'C-001', 'flood warning, three days before the exam');
    expect(op).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
    expect(op.stats).toMatchObject({ affected: 900, moved: 900, unplaced: 0 });

    const after = await seatMap(db.pool, examId);
    const changed = [...after.keys()].filter((k) => after.get(k) !== before.get(k));
    expect(changed.sort()).toEqual([...atVictim].sort()); // exactly the 900, nobody else
    expect(await assignmentsDigest(db.pool, examId, { excludeRunId: op.runId })).toEqual(untouched); // 1200-900 others are byte-identical
    expect((await db.pool.query(`select count(*)::int n from assignments where exam_id = $1 and centre_id = 'C-001'`, [examId])).rows[0].n).toBe(0);

    // the outbox says the same: seat.assigned for exactly the moved candidates, previous seat set, version bumped
    const events = (await outboxEvents(db.pool, examId, 'seat.assigned')).slice(evBefore);
    expect(events.map((e) => e.payload.items.length)).toEqual([500, 400]);
    const items = events.flatMap((e) => e.payload.items);
    expect(items.map((i: any) => i.candidateId).sort()).toEqual([...atVictim].sort());
    expect(items.every((i: any) => i.previous?.centreId === 'C-001' && i.assignmentVersion === 2)).toBe(true);
    expect(events[0]!.payload).toMatchObject({ kind: 'CANCEL_MOVE', runId: op.runId });
    await expectInvariants(db.pool, examId);
    console.log(`[allocation cancel 900] ${timing(op)} sameShift=${op.stats!.sameShift} sameDistrict=${op.stats!.sameDistrict} otherPreference=${op.stats!.otherPreference} fallback=${op.stats!.fallback}`);
  });

  const N = Number(process.env.ALLOC_SCALE_N ?? 100_000);
  it(`DB write path: FULL of ${N.toLocaleString()} applicants (bulk unnest in chunks, one transaction, events in batches of 500), second run UNCHANGED`, { timeout: 1_800_000 }, async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    await putCentres(db.pool, examId, generateCentres({ centres: 450, targetCandidates: N, seed: 'scale-big' }, 3));
    const t0 = Date.now();
    await putApplicants(db.pool, examId, applicants(N, 30, mulberry32(5), { groundRate: 0.015, scribeRate: 0.008, skew: 1.5, uuid: true }));
    const tIngest = Date.now() - t0;

    const t1 = Date.now();
    const first = await runFull(db.pool, examId);
    const tFirst = Date.now() - t1;
    expect(first).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
    expect(first.stats).toMatchObject({ assigned: N, unallocated: 0 });
    const rows = await assignmentsDigest(db.pool, examId);
    expect(rows).toEqual({ count: N, digest: first.outputDigest });
    const inv = await db.pool.query(`select count(*)::int n from slots where exam_id = $1 and assigned > capacity`, [examId]);
    expect(inv.rows[0].n).toBe(0);
    await expectInvariants(db.pool, examId);

    const t2 = Date.now();
    const second = await runFull(db.pool, examId);
    const tSecond = Date.now() - t2;
    expect(second).toMatchObject({ outcome: 'UNCHANGED', outputDigest: first.outputDigest });
    const batches = (await outboxEvents(db.pool, examId, 'seat.assigned')).length;
    expect(batches).toBe(Math.ceil(N / 500));
    console.log(`[allocation DB write path ${N}] ingest=${tIngest}ms FULL=${tFirst}ms ${timing(first)} UNCHANGED re-run=${tSecond}ms seat.assigned batches=${batches}`);
  });
});
