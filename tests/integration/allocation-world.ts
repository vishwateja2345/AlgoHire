import { createHash } from 'node:crypto';
import { SystemClock, createTestDb, setRuntime, withTx } from '@ph/kernel';
import type { Pool, TestDb } from '@ph/kernel';
import type { PayloadOf } from '@ph/contracts';
import type { CentreInput } from '../../services/allocation/centres';
import { upsertCentres } from '../../services/allocation/centres';
import type { OpDeps } from '../../services/allocation/common';
import { runNow } from '../../services/allocation/exec';
import { onApplicationCompleted, onExamCreated, withdrawApplicant } from '../../services/allocation/ingest';
import type { RunRecord } from '../../services/allocation/runs';
import { failingInvariants } from '../../services/allocation/invariants';
import { ccode, dcode } from '../unit/allocation-helpers';

export const deps: OpDeps = { clock: new SystemClock() };

export async function testDb(): Promise<TestDb> {
  setRuntime({ service: 'allocation', clock: deps.clock });
  return createTestDb('allocation');
}

let seq = 0;
export const newExamId = (): string => `exam-${Date.now().toString(36)}-${++seq}`;

export const examPayload = (shifts = [1, 2, 3]): PayloadOf<'exam.created'> => ({
  name: 'Saptagiri State Recruitment Exam',
  shortName: 'SSRB-26',
  year: 2026,
  shifts: shifts.map((id) => ({ id, label: `Shift ${id}`, date: id <= 1 ? '2026-12-12' : '2026-12-13', startTime: '09:00', endTime: '12:00' })),
  applicationOpensAt: '2026-10-01T00:00:00Z',
  applicationClosesAt: '2026-11-15T00:00:00Z',
  feePaise: 50_000,
  objectionFeePaise: 10_000,
  questionsPerShift: 150,
  options: ['A', 'B', 'C', 'D'],
  marking: { correct: 100, wrong: -25, blank: 0 },
});

export async function createExam(pool: Pool, examId: string, shifts = [1, 2, 3]): Promise<void> {
  await withTx(pool, (tx) => onExamCreated(tx, examId, examPayload(shifts), 'block'));
}

export async function putCentres(pool: Pool, examId: string, centres: CentreInput[]) {
  return withTx(pool, (tx) => upsertCentres(tx, deps, examId, centres, 'block'));
}

export interface TestApplicant {
  candidateId: string;
  rollNo: string;
  submittedAt: string;
  prefs: string[];
  ground?: boolean;
  scribe?: boolean;
}

export async function putApplicants(pool: Pool, examId: string, list: TestApplicant[]): Promise<void> {
  for (let i = 0; i < list.length; i += 500) {
    const items = list.slice(i, i + 500).map((a) => ({
      candidateId: a.candidateId,
      rollNo: a.rollNo,
      name: `Candidate ${a.rollNo}`,
      dob: '2000-01-01',
      phone: '9000000000',
      email: `${a.candidateId}@example.org`,
      category: 'GEN',
      needs: { groundFloor: a.ground ?? false, scribe: a.scribe ?? false },
      districtPrefs: a.prefs,
      postPrefs: [],
      submittedAt: a.submittedAt,
      photo: { key: 'k', version: 1, sha256: 'x' },
      waived: false,
    }));
    await withTx(pool, (tx) => onApplicationCompleted(tx, examId, items, new Date().toISOString()));
  }
}

export const withdraw = (pool: Pool, examId: string, candidateId: string, rollNo: string, reason = 'DISQUALIFIED') =>
  withTx(pool, (tx) => withdrawApplicant(tx, deps, { examId, candidateId, rollNo, reason, at: new Date().toISOString() }, 'block'));

export const runFull = (pool: Pool, examId: string, o: { seed?: string; replace?: boolean } = {}): Promise<RunRecord> => runNow(pool, deps, { examId, kind: 'FULL', seed: o.seed ?? 'ssrb', replace: o.replace });
export const runTopup = (pool: Pool, examId: string, seed = 'ssrb'): Promise<RunRecord> => runNow(pool, deps, { examId, kind: 'TOPUP', seed });
export const runCancel = (pool: Pool, examId: string, centreId: string, reason = 'flood'): Promise<RunRecord> => runNow(pool, deps, { examId, kind: 'CANCEL_MOVE', seed: 'ssrb', centreId, reason });

/** Regular centres: n centres, district of centre i = ((i-1) % districts)+1, equal seats per shift. */
export function centres(n: number, districts: number, seats: number | ((i: number) => number), ground = 2, scribe = 1): CentreInput[] {
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1;
    const s = typeof seats === 'number' ? seats : seats(i);
    return { centreId: ccode(i), name: `Centre ${i}`, district: dcode(((i - 1) % districts) + 1), address: `${i} Main Road`, seatsPerShift: s, groundSeats: Math.min(ground, s), scribeSlots: Math.min(scribe, s) };
  });
}

/** random-looking uuid, deterministic per index: real candidate ids are random uuids (random B-tree inserts), unlike a counter */
export const uuidOf = (i: number): string => {
  const h = createHash('md5').update(`cand-${i}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export function applicants(n: number, districts: number, rng: () => number, o: { groundRate?: number; scribeRate?: number; skew?: number; offset?: number; uuid?: boolean } = {}): TestApplicant[] {
  const base = Date.parse('2026-11-01T00:00:00Z');
  const off = o.offset ?? 0;
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1 + off;
    const pick = () => dcode(1 + Math.floor(Math.pow(rng(), 1 + (o.skew ?? 0)) * districts));
    const prefs: string[] = [];
    const want = 1 + Math.floor(rng() * 3);
    for (let t = 0; t < 9 && prefs.length < want; t++) {
      const d = pick();
      if (!prefs.includes(d)) prefs.push(d);
    }
    return {
      candidateId: o.uuid ? uuidOf(i) : `cand-${String(i).padStart(7, '0')}`,
      rollNo: `SG26${String(i).padStart(6, '0')}`,
      submittedAt: new Date(base + i * 1000 + Math.floor(rng() * 900)).toISOString(),
      prefs,
      ground: rng() < (o.groundRate ?? 0),
      scribe: rng() < (o.scribeRate ?? 0),
    };
  });
}

export async function expectInvariants(pool: Pool, examId: string): Promise<void> {
  const bad = await failingInvariants(pool, examId);
  if (bad.length) throw new Error(`invariants violated:\n${bad.join('\n')}`);
}

export async function outboxCount(pool: Pool, examId: string, type?: string): Promise<number> {
  const r = await pool.query(`select count(*)::int as n from outbox where body->>'examId' = $1 and ($2::text is null or body->>'type' = $2)`, [examId, type ?? null]);
  return r.rows[0].n;
}

export async function outboxEvents(pool: Pool, examId: string, type: string): Promise<Array<{ payload: any; seq: number }>> {
  const r = await pool.query(`select seq, body->'payload' as payload from outbox where body->>'examId' = $1 and body->>'type' = $2 order by seq`, [examId, type]);
  return r.rows.map((x) => ({ payload: x.payload, seq: x.seq }));
}

export async function seatMap(pool: Pool, examId: string): Promise<Map<string, string>> {
  const r = await pool.query(`select candidate_id, centre_id, shift, seat_no, assignment_version from assignments where exam_id = $1`, [examId]);
  return new Map(r.rows.map((x) => [x.candidate_id as string, `${x.centre_id}/${x.shift}/${x.seat_no}/v${x.assignment_version}`]));
}
