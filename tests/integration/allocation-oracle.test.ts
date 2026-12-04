import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, TestDb } from '@ph/kernel';
import { auditAllocation, auditCancellation } from '../../scenarios/lib/oracle-allocation';
import type { OracleApplicant, OracleCentre, OracleSeat } from '../../scenarios/lib/oracle-allocation';
import { generateCentres } from '../../services/allocation/generate';
import { dcode, mulberry32 } from '../unit/allocation-helpers';
import { createExam, newExamId, putApplicants, putCentres, runCancel, runFull, testDb, uuidOf } from './allocation-world';
import type { TestApplicant } from './allocation-world';

/**
 * Cross-validation against the independent oracle the scenario runner uses (scenarios/lib/oracle-allocation.ts, written
 * from the controller's requirements, not from this service). Worlds mimic scenario 02: the applications generator's needs
 * (5% needy, 30% of them with a scribe, half of those also on the ground floor, the rest ground-floor only) and preferences
 * (distinct districts, 70% from a "home" cluster), capacity about 1.06 x the population, 3 shifts.
 */
let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.drop();
});

function population(n: number, districts: number, seed: number, needsRate = 0.05): TestApplicant[] {
  const rng = mulberry32(seed);
  const codes = Array.from({ length: districts }, (_, i) => dcode(i + 1));
  const pickFree = (pool: string[], taken: string[]): string | null => {
    const start = Math.floor(rng() * pool.length);
    for (let i = 0; i < pool.length; i++) {
      const v = pool[(start + i) % pool.length]!;
      if (!taken.includes(v)) return v;
    }
    return null;
  };
  const lo = Date.parse('2026-10-01T00:00:00Z');
  const hi = Date.parse('2026-11-15T00:00:00Z');
  return Array.from({ length: n }, (_, i) => {
    const needy = rng() < needsRate;
    let scribe = false;
    let ground = false;
    if (needy) {
      scribe = rng() < 0.3;
      ground = scribe ? rng() < 0.5 : true;
    }
    const want = Math.min(3, codes.length);
    const home = Math.floor(rng() * codes.length);
    const cluster = Array.from({ length: Math.min(5, codes.length) }, (_, k) => codes[(home + k) % codes.length]!);
    const prefs: string[] = [];
    while (prefs.length < want) prefs.push((rng() < 0.7 ? pickFree(cluster, prefs) : null) ?? pickFree(codes, prefs)!);
    return { candidateId: uuidOf(i + seed * 1_000_003), rollNo: `SG26${String(i + 1).padStart(6, '0')}`, submittedAt: new Date(Math.floor(lo + rng() * (hi - lo))).toISOString(), prefs, ground, scribe };
  });
}

async function exportAll(pool: Pool, examId: string) {
  const [a, c, s, u] = await Promise.all([
    pool.query(`select candidate_id, roll_no, submitted_at, district_prefs, needs_ground, needs_scribe from applicants where exam_id = $1`, [examId]),
    pool.query(`select centre_id, district, status, seats_per_shift, ground_seats, scribe_slots from centres where exam_id = $1`, [examId]),
    pool.query(`select candidate_id, centre_id, shift, seat_no, ground, scribe, fallback, assignment_version from assignments where exam_id = $1`, [examId]),
    pool.query(`select candidate_id from unallocated where exam_id = $1`, [examId]),
  ]);
  const applicants: OracleApplicant[] = a.rows.map((r) => ({ candidateId: r.candidate_id, rollNo: r.roll_no, submittedAt: (r.submitted_at as Date).toISOString(), prefs: r.district_prefs, groundFloor: r.needs_ground, scribe: r.needs_scribe }));
  const centres: OracleCentre[] = c.rows.map((r) => ({ centreId: r.centre_id, district: r.district, status: r.status, seatsPerShift: r.seats_per_shift, groundSeats: r.ground_seats, scribeSlots: r.scribe_slots }));
  const seats: Array<OracleSeat & { assignmentVersion: number }> = s.rows.map((r) => ({ candidateId: r.candidate_id, centreId: r.centre_id, shift: r.shift, seatNo: r.seat_no, ground: r.ground, scribe: r.scribe, fallback: r.fallback, assignmentVersion: r.assignment_version }));
  return { applicants, centres, seats, unseated: u.rows.map((r) => r.candidate_id as string) };
}

const SCALES = {
  tiny: { n: 300, centres: 8, districts: 3, spreadLimit: 40, seeds: [1, 2, 3, 4, 5, 6] },
  small: { n: 3000, centres: 16, districts: 5, spreadLimit: 15, seeds: [1, 2, 3] },
  medium: { n: 30_000, centres: 60, districts: 10, spreadLimit: 6, seeds: [1] },
} as const;

async function world(n: number, centresN: number, districts: number, seed: number) {
  const examId = newExamId();
  await createExam(db.pool, examId);
  await putCentres(db.pool, examId, generateCentres({ seed: `c${seed}`, centres: centresN, districts, minSeats: 200, maxSeats: 1200, targetCandidates: n }, 3));
  await putApplicants(db.pool, examId, population(n, districts, seed));
  return examId;
}

describe('FULL allocation judged by the independent scenario oracle', () => {
  for (const [name, sc] of Object.entries(SCALES)) {
    for (const seed of sc.seeds) {
      it(`${name} scale (${sc.n} applicants, ${sc.centres} centres, ${sc.districts} districts), seed ${seed}: no violation of any rule, comparable shifts, identical rerun`, { timeout: 300_000 }, async () => {
        const examId = await world(sc.n, sc.centres, sc.districts, seed);
        const run = await runFull(db.pool, examId);
        expect(run).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
        const x = await exportAll(db.pool, examId);
        expect(x.applicants).toHaveLength(sc.n);
        const audit = auditAllocation({ applicants: x.applicants, centres: x.centres, shifts: [1, 2, 3], seats: x.seats, reportedUnseated: x.unseated });
        expect(audit.violations, JSON.stringify(audit.violations).slice(0, 1500)).toEqual([]);
        expect(audit.ok).toBe(true);
        expect(audit.facts.maxShiftSpreadPct).toBeLessThanOrEqual(sc.spreadLimit);
        expect(audit.facts.laneSeated).toBe(audit.facts.laneApplicants); // supply exists: every need is met
        expect(audit.facts.replayedGeneral).toBeGreaterThan(0);
        const again = await runFull(db.pool, examId);
        expect(again).toMatchObject({ outcome: 'UNCHANGED', inputDigest: run.inputDigest, outputDigest: run.outputDigest });
      });
    }
  }

  it('the result is a pure function of the data: the same population in a fresh exam (other candidate ids) gets the identical seats by roll number', { timeout: 300_000 }, async () => {
    const n = 3000;
    const a = await world(n, 16, 5, 9);
    const b = newExamId();
    await createExam(db.pool, b);
    await putCentres(db.pool, b, generateCentres({ seed: 'c9', centres: 16, districts: 5, minSeats: 200, maxSeats: 1200, targetCandidates: n }, 3));
    // same people (roll numbers, preferences, needs, times) under different candidate ids
    await putApplicants(db.pool, b, population(n, 5, 9).map((p, i) => ({ ...p, candidateId: uuidOf(i + 77_000_000) })));
    await runFull(db.pool, a);
    await runFull(db.pool, b);
    const byRoll = async (examId: string) => {
      const r = await db.pool.query(`select p.roll_no, a.centre_id, a.shift, a.seat_no, a.ground, a.scribe, a.fallback from assignments a join applicants p on p.exam_id = a.exam_id and p.candidate_id = a.candidate_id where a.exam_id = $1`, [examId]);
      return new Map(r.rows.map((x) => [x.roll_no as string, `${x.centre_id}|${x.shift}|${x.seat_no}|${x.ground}|${x.scribe}|${x.fallback}`]));
    };
    const [ma, mb] = [await byRoll(a), await byRoll(b)];
    expect(ma.size).toBe(n);
    expect([...ma].filter(([roll, v]) => mb.get(roll) !== v)).toEqual([]);
  });
});

describe('centre cancellation judged by the independent scenario oracle', () => {
  it('medium scale: exactly the cancelled centre moves, tiers are respected, versions bump by one, nobody else is disturbed', { timeout: 300_000 }, async () => {
    const sc = SCALES.medium;
    const examId = await world(sc.n, sc.centres, sc.districts, 3);
    await runFull(db.pool, examId);
    const before = await exportAll(db.pool, examId);
    // cancel the busiest centre
    const load = new Map<string, number>();
    for (const s of before.seats) load.set(s.centreId, (load.get(s.centreId) ?? 0) + 1);
    const victim = [...load].sort((x, y) => y[1] - x[1])[0]![0];
    const op = await runCancel(db.pool, examId, victim, 'flood, three days before the exam');
    expect(op).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
    expect(op.stats).toMatchObject({ unplaced: 0 });
    const after = await exportAll(db.pool, examId);
    const audit = auditCancellation({ cancelledCentreId: victim, before: before.seats, after: after.seats, applicants: after.applicants, centres: after.centres, shifts: [1, 2, 3] });
    expect(audit.violations, JSON.stringify(audit.violations).slice(0, 1500)).toEqual([]);
    expect(audit.moved).toBe(load.get(victim));
    expect(audit.untouchedChecked).toBe(before.seats.length - audit.moved);
    // and the general invariants of the oracle still hold for the combined result (the general-lane replay only applies to a pure FULL result)
    const whole = auditAllocation({ applicants: after.applicants, centres: after.centres, shifts: [1, 2, 3], seats: after.seats, reportedUnseated: after.unseated, replayGeneral: false });
    expect(whole.violations.filter((v) => !v.rule.startsWith('PREFERENCE')), JSON.stringify(whole.violations).slice(0, 1200)).toEqual([]);
  });
});
