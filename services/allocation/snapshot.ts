import { gunzipSync, gzipSync, constants as zc } from 'node:zlib';
import { allocInputDigest, allocOutputDigest, allocate } from '@ph/domain';
import type { AllocInput } from '@ph/domain';
import type { Queryable, Tx } from './common';
import type { RunRecord } from './runs';
import { loadApplicants, loadSlots } from './store';

/**
 * A compressed copy of the input of every applied FULL run, so `POST /runs/:id/verify` can replay it years
 * later and prove "same input digest => same output digest" without trusting today's data. The snapshot is
 * skipped above ALLOC_SNAPSHOT_MAX_APPLICANTS (default 1,000,000, i.e. never at the 9-lakh scale; ~20 MB gzipped).
 */
const SNAPSHOT_MAX = Number(process.env.ALLOC_SNAPSHOT_MAX_APPLICANTS ?? 1_000_000);

export function encodeSnapshot(input: AllocInput): Buffer {
  const parts: Buffer[] = [Buffer.from(`{"v":1,"seed":${JSON.stringify(input.seed)},"applicants":[`)];
  let buf: string[] = [];
  let first = true;
  const flush = () => {
    if (buf.length === 0) return;
    parts.push(Buffer.from((first ? '' : ',') + buf.join(',')));
    first = false;
    buf = [];
  };
  for (const a of input.applicants) {
    buf.push(JSON.stringify([a.candidateId, a.rollNo, typeof a.submittedAt === 'number' ? new Date(a.submittedAt).toISOString() : a.submittedAt, a.prefs, a.groundFloor, a.scribe]));
    if (buf.length >= 2000) flush();
  }
  flush();
  parts.push(Buffer.from('],"slots":' + JSON.stringify(input.slots.map((s) => [s.centreId, s.shift, s.district, s.capacity, s.groundCapacity, s.scribeCapacity])) + '}'));
  return gzipSync(Buffer.concat(parts), { level: zc.Z_BEST_SPEED });
}

export function decodeSnapshot(data: Buffer): AllocInput {
  const j = JSON.parse(gunzipSync(data).toString('utf8')) as { v: number; seed: string; applicants: Array<[string, string, string, string[], boolean, boolean]>; slots: Array<[string, number, string, number, number, number]> };
  if (j.v !== 1) throw new Error(`unknown snapshot version ${j.v}`);
  return {
    seed: j.seed,
    applicants: j.applicants.map(([candidateId, rollNo, submittedAt, prefs, groundFloor, scribe]) => ({ candidateId, rollNo, submittedAt, prefs, groundFloor, scribe })),
    slots: j.slots.map(([centreId, shift, district, capacity, groundCapacity, scribeCapacity]) => ({ centreId, shift, district, capacity, groundCapacity, scribeCapacity })),
  };
}

export async function saveSnapshot(tx: Tx, run: Pick<RunRecord, 'runId' | 'examId'>, input: AllocInput): Promise<void> {
  if (input.applicants.length > SNAPSHOT_MAX) return;
  const data = encodeSnapshot(input);
  await tx.query(`insert into run_inputs (run_id, exam_id, snapshot, bytes) values ($1, $2, $3, $4) on conflict (run_id) do nothing`, [run.runId, run.examId, data, data.length]);
}

export interface VerifyResult {
  runId: string;
  kind: string;
  source: 'snapshot' | 'current-data';
  /** the recomputed output equals the stored one (and, when replaying current data, the input is unchanged) */
  identical: boolean;
  inputDigest: string | null;
  outputDigest: string | null;
  recomputedInputDigest: string;
  recomputedDigest: string;
  /** current-data replays only: today's applicants/slots differ from the run's input, so no conclusion is possible */
  inputChanged?: boolean;
  applicants: number;
}

/**
 * Recomputes a FULL run and compares. From the stored input snapshot when there is one (also for UNCHANGED
 * runs: the snapshot of any run with the same input digest is the same input), otherwise from the current data.
 */
export async function verifyRun(db: Queryable, run: RunRecord): Promise<VerifyResult> {
  let input: AllocInput;
  let source: VerifyResult['source'] = 'snapshot';
  const snap = run.inputDigest
    ? (await db.query(`select i.snapshot from run_inputs i join runs r on r.run_id = i.run_id where r.exam_id = $1 and r.input_digest = $2 order by r.created_at limit 1`, [run.examId, run.inputDigest])).rows[0]
    : undefined;
  if (snap) input = decodeSnapshot(snap.snapshot as Buffer);
  else {
    source = 'current-data';
    input = { applicants: await loadApplicants(db, run.examId, 'active'), slots: await loadSlots(db, run.examId), seed: run.seed };
  }
  const result = allocate(input);
  const recomputedInputDigest = allocInputDigest(input);
  const recomputedDigest = allocOutputDigest(result.assignments);
  const inputChanged = source === 'current-data' ? recomputedInputDigest !== run.inputDigest : undefined;
  return {
    runId: run.runId,
    kind: run.kind,
    source,
    identical: recomputedDigest === run.outputDigest && recomputedInputDigest === run.inputDigest,
    inputDigest: run.inputDigest,
    outputDigest: run.outputDigest,
    recomputedInputDigest,
    recomputedDigest,
    ...(inputChanged === undefined ? {} : { inputChanged }),
    applicants: input.applicants.length,
  };
}
