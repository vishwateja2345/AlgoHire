import { badRequest } from '@ph/kernel';
import type { Deps } from './deps';
import { requireExam } from './exams';
import { maskName, maskPhone } from './profile';
import type { Profile } from './profile';
import { rollNoOf, rollSeqOf } from './rolls';
import type { FeeStatus, Status } from './rows';

const STATUSES: Status[] = ['DRAFT', 'SUBMITTED', 'COMPLETE', 'WITHDRAWN'];
const FEE_STATUSES: FeeStatus[] = ['PENDING', 'PAID', 'WAIVED', 'SEEDED'];

/** Counts by status / fee status for the controller's and helpdesk's dashboards. */
export async function summary(d: Deps, examId: string) {
  await requireExam(d.pool, examId);
  const [groups, counter] = await Promise.all([
    d.pool.query<{ status: Status; fee_status: FeeStatus; seeded: boolean; n: number }>(
      `select status, fee_status, seeded, count(*)::int as n from applications where exam_id = $1 group by status, fee_status, seeded`,
      [examId],
    ),
    d.pool.query<{ next: number }>(`select next from roll_counters where exam_id = $1`, [examId]),
  ]);
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  const byFeeStatus = Object.fromEntries(FEE_STATUSES.map((s) => [s, 0])) as Record<FeeStatus, number>;
  let total = 0;
  let seeded = 0;
  for (const g of groups.rows) {
    byStatus[g.status] += g.n;
    byFeeStatus[g.fee_status] += g.n;
    total += g.n;
    if (g.seeded) seeded += g.n;
  }
  const next = counter.rows[0]?.next ?? 1;
  return {
    examId,
    total,
    byStatus,
    byFeeStatus,
    byStatusAndFeeStatus: groups.rows.map((g) => ({ status: g.status, feeStatus: g.fee_status, count: g.n })),
    seeded,
    organic: total - seeded,
    rollNumbers: { assigned: next - 1, next: rollNoOf(next) },
  };
}

/** Helpdesk view of one application: identity is masked and there is no DOB, e-mail or photo. */
export async function lookupByRollNo(d: Deps, examId: string, rollNo: string) {
  await requireExam(d.pool, examId);
  const { rows } = await d.pool.query<{ roll_no: string; status: Status; fee_status: FeeStatus; profile: Profile; submitted_at: Date | null }>(
    `select roll_no, status, fee_status, profile, submitted_at from applications where exam_id = $1 and roll_no = $2`,
    [examId, rollNo.trim().toUpperCase()],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    rollNo: r.roll_no,
    status: r.status,
    feeStatus: r.fee_status,
    name: r.profile.name ? maskName(r.profile.name) : null,
    phone: r.profile.phone ? maskPhone(r.profile.phone) : null,
    submittedAt: r.submitted_at ? r.submitted_at.toISOString() : null,
  };
}

export const EXPORT_MAX_LIMIT = 5_000;

export interface ExportItem {
  candidateId: string;
  rollNo: string;
  name: string | null;
  dob: string | null;
  category: string | null;
  needs: { groundFloor: boolean; scribe: boolean };
  districtPrefs: string[];
  postPrefs: string[];
  submittedAt: string | null;
  status: Status;
  feeStatus: FeeStatus;
}

/**
 * DEMO/TEST export. Keyset pagination on the integer roll sequence (unique index (exam_id, roll_seq)): every page is an
 * index range scan of `limit` rows, whatever the depth, so walking 900,000 applications never degrades (no OFFSET).
 * Roll numbers are handed out in commit order and never change, so a row can neither be skipped nor repeated by writes
 * that happen while a client is paging. Applications that have no roll number yet (drafts) are not part of the export.
 */
export async function exportPage(d: Deps, examId: string, cursor: string | undefined, limit: number): Promise<{ items: ExportItem[]; nextCursor: string | null }> {
  await requireExam(d.pool, examId);
  let after = 0;
  if (cursor) {
    const seq = rollSeqOf(cursor.trim().toUpperCase());
    if (seq === null) throw badRequest('cursor must be a roll number, e.g. the nextCursor of the previous page', undefined, 'INVALID_CURSOR');
    after = seq;
  }
  const { rows } = await d.pool.query<{
    candidate_id: string;
    roll_no: string;
    name: string | null;
    dob: string | null;
    category: string | null;
    needs: { groundFloor: boolean; scribe: boolean } | null;
    district_prefs: string[] | null;
    post_prefs: string[] | null;
    submitted_at: Date | null;
    status: Status;
    fee_status: FeeStatus;
  }>(
    `select candidate_id, roll_no, profile->>'name' as name, profile->>'dob' as dob, profile->>'category' as category, profile->'needs' as needs,
            profile->'districtPrefs' as district_prefs, profile->'postPrefs' as post_prefs, submitted_at, status, fee_status
       from applications
      where exam_id = $1 and roll_seq > $2
      order by roll_seq
      limit $3`,
    [examId, after, limit + 1], // one extra row tells whether another page exists without a second query
  );
  const page = rows.slice(0, limit);
  const items: ExportItem[] = page.map((r) => ({
    candidateId: r.candidate_id,
    rollNo: r.roll_no,
    name: r.name,
    dob: r.dob,
    category: r.category,
    needs: r.needs ?? { groundFloor: false, scribe: false },
    districtPrefs: r.district_prefs ?? [],
    postPrefs: r.post_prefs ?? [],
    submittedAt: r.submitted_at ? r.submitted_at.toISOString() : null,
    status: r.status,
    feeStatus: r.fee_status,
  }));
  return { items, nextCursor: rows.length > limit ? page[page.length - 1]!.roll_no : null };
}
