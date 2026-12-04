import { AppError, conflict, withTx } from '@ph/kernel';
import { ensureAvatars } from './avatars';
import { announceCompleted } from './completion';
import type { Deps } from './deps';
import { requireExam } from './exams';
import { ALL_DISTRICT_CODES, candidateIdOf, generateChunk, toCandidateRecord } from './generator';
import type { SeedSpec } from './generator';
import { rollNoOf } from './rolls';

/**
 * DEMO / TEST BACKDOOR. Seeding creates COMPLETE applications with fee_status SEEDED: it deliberately bypasses the
 * submit -> payment -> complete flow (there is no payment and no `application.submitted` for these candidates), so that
 * a scenario can have hundreds of thousands of applicants without paying for each. It is gated to DEMO_MODE and to admins.
 */

/** Rows per transaction / per INSERT ... SELECT FROM unnest(...). */
export const SEED_CHUNK = 5_000;

export interface SeedRequest {
  count: number;
  seed: string;
  startIndex: number;
  needsRate: number;
  waiverRate: number;
  districts: string[];
}

export interface SeedResult {
  examId: string;
  seed: string;
  startIndex: number;
  requested: number;
  created: number;
  skipped: number;
  firstRollNo: string;
  lastRollNo: string;
  firstCandidateId: string;
  lastCandidateId: string;
  chunks: number;
  durationMs: number;
}

/**
 * Seeds applicants #startIndex .. #startIndex+count-1 of the exam, chunk by chunk (one transaction per chunk).
 *
 * Idempotent and crash-safe:
 *  - applicant #i always has candidate id uuidv5(`<examId>:cand:<i>`) and roll number rollNoOf(i + 1): re-seeding an index
 *    range finds every row already there (ON CONFLICT DO NOTHING on the candidate) and inserts - and announces - nothing;
 *  - a chunk's rows, its `application.completed` events and its counter bump commit together, so a SIGKILL leaves a clean
 *    prefix and simply repeating the request finishes the job with exactly the data an uninterrupted run would have;
 *  - the roll counter only advances to cover rows that were actually inserted (GREATEST), and stays >= the highest seeded roll
 *    so organic submissions continue after the seeded block.
 * Roll numbers come from the index, not from the live counter, therefore a range must not collide with organic numbers
 * (409 ROLL_RANGE_IN_USE) and must not leave a hole in the sequence (409 ROLL_GAP).
 */
export async function seedApplicants(d: Deps, examId: string, req: SeedRequest, opts: { chunkSize?: number } = {}): Promise<SeedResult> {
  const t0 = Date.now();
  const exam = await requireExam(d.pool, examId);
  const avatars = await ensureAvatars(d.store, d.log);
  const spec: SeedSpec = {
    examId,
    seed: req.seed,
    needsRate: req.needsRate,
    waiverRate: req.waiverRate,
    districts: req.districts.length > 0 ? req.districts : ALL_DISTRICT_CODES,
    window: { startMs: Date.parse(exam.config.applicationOpensAt), endMs: Date.parse(exam.config.applicationClosesAt) },
    avatars,
  };
  const chunkSize = opts.chunkSize ?? SEED_CHUNK;
  let created = 0;
  let chunks = 0;
  for (let off = 0; off < req.count; off += chunkSize) {
    const n = Math.min(chunkSize, req.count - off);
    created += await seedChunk(d, spec, req.startIndex + off, n);
    chunks++;
    if (chunks % 20 === 0) d.log.info({ examId, done: off + n, of: req.count, created }, 'seeding progress');
  }
  const last = req.startIndex + req.count - 1;
  return {
    examId,
    seed: req.seed,
    startIndex: req.startIndex,
    requested: req.count,
    created,
    skipped: req.count - created,
    firstRollNo: rollNoOf(req.startIndex + 1),
    lastRollNo: rollNoOf(last + 1),
    firstCandidateId: candidateIdOf(examId, req.startIndex),
    lastCandidateId: candidateIdOf(examId, last),
    chunks,
    durationMs: Date.now() - t0,
  };
}

const INSERT_SEEDED = `
  insert into applications (exam_id, candidate_id, roll_no, roll_seq, status, profile, fee_status, waived, seeded, submitted_at, completed_at, photo_key, photo_version, photo_sha256)
  select $1, u.candidate_id, u.roll_no, u.roll_seq, 'COMPLETE', u.profile::jsonb, 'SEEDED', u.waived, true, u.submitted_at::timestamptz, u.submitted_at::timestamptz, u.photo_key, 1, u.photo_sha256
    from unnest($2::text[], $3::text[], $4::int[], $5::text[], $6::boolean[], $7::text[], $8::text[], $9::text[])
      as u(candidate_id, roll_no, roll_seq, profile, waived, submitted_at, photo_key, photo_sha256)
  on conflict (exam_id, candidate_id) do nothing
  returning candidate_id`;

async function seedChunk(d: Deps, spec: SeedSpec, startIndex: number, n: number): Promise<number> {
  const examId = spec.examId;
  const rows = generateChunk(spec, startIndex, n); // CPU work happens outside the transaction
  const candidateIds: string[] = [];
  const rollNos: string[] = [];
  const rollSeqs: number[] = [];
  const profiles: string[] = [];
  const waived: boolean[] = [];
  const submittedAt: string[] = [];
  const photoKeys: string[] = [];
  const photoShas: string[] = [];
  for (const a of rows) {
    candidateIds.push(a.candidateId);
    rollNos.push(a.rollNo);
    rollSeqs.push(a.rollSeq);
    profiles.push(JSON.stringify(a.profile));
    waived.push(a.waived);
    submittedAt.push(a.submittedAt);
    photoKeys.push(a.photo.key);
    photoShas.push(a.photo.sha256);
  }
  const firstSeq = startIndex + 1;
  const lastSeq = startIndex + n;

  return withTx(d.pool, async (tx) => {
    // Serialises with organic submitters and other seeders; also what makes "check, then insert" race-free.
    const counter = await tx.query<{ next: number }>(`select next from roll_counters where exam_id = $1 for update`, [examId]);
    if (counter.rows.length === 0) throw new AppError(500, 'NO_COUNTER', 'roll number counter is missing');
    const next = counter.rows[0]!.next;
    if (firstSeq > next) {
      throw conflict(
        `seeding from startIndex ${startIndex} would leave roll numbers ${rollNoOf(next)}..${rollNoOf(firstSeq - 1)} unassigned; the sequence must stay gap-free (start at or below ${next - 1})`,
        'ROLL_GAP',
        { nextFreeIndex: next - 1 },
      );
    }
    const clash = await tx.query<{ roll_seq: number }>(
      `select roll_seq from applications where exam_id = $1 and seeded = false and roll_seq between $2 and $3 order by roll_seq limit 1`,
      [examId, firstSeq, lastSeq],
    );
    if (clash.rows[0]) {
      throw conflict(
        `roll number ${rollNoOf(clash.rows[0].roll_seq)} already belongs to a real application, so index ${clash.rows[0].roll_seq - 1} cannot be seeded (start at ${next - 1})`,
        'ROLL_RANGE_IN_USE',
        { nextFreeIndex: next - 1 },
      );
    }

    const ins = await tx.query<{ candidate_id: string }>(INSERT_SEEDED, [examId, candidateIds, rollNos, rollSeqs, profiles, waived, submittedAt, photoKeys, photoShas]);
    // Every roll number of the range must now belong to its seeded applicant (inserted now, or by an earlier identical run).
    // A shortfall means one of these candidate ids already exists as a real draft: skipping it silently would leave a hole.
    const present = await tx.query<{ n: number }>(`select count(*)::int as n from applications where exam_id = $1 and roll_seq between $2 and $3`, [examId, firstSeq, lastSeq]);
    if (present.rows[0]!.n !== n) {
      throw conflict('some candidate ids of this range already exist as real applications without the seeded roll numbers', 'SEED_ID_COLLISION', { startIndex, count: n });
    }
    if (ins.rows.length === 0) return 0;
    const inserted = new Set(ins.rows.map((r) => r.candidate_id));
    const fresh = inserted.size === rows.length ? rows : rows.filter((a) => inserted.has(a.candidateId));
    await tx.query(`update roll_counters set next = greatest(next, $2) where exam_id = $1`, [examId, fresh[fresh.length - 1]!.rollSeq + 1]);
    await announceCompleted(tx, examId, fresh.map(toCandidateRecord));
    return fresh.length;
  });
}
