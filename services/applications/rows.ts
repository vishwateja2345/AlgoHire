import type { CandidateRecord } from '@ph/contracts';
import type { ExamConfig } from './exam';
import { windowState } from './exam';
import type { FullProfile, Profile } from './profile';

export type Status = 'DRAFT' | 'SUBMITTED' | 'COMPLETE' | 'WITHDRAWN';
export type FeeStatus = 'PENDING' | 'PAID' | 'WAIVED' | 'SEEDED';

export interface AppRow {
  exam_id: string;
  candidate_id: string;
  roll_no: string | null;
  roll_seq: number | null;
  status: Status;
  profile: Profile;
  fee_status: FeeStatus;
  waived: boolean;
  fee_ref: string | null;
  seeded: boolean;
  submitted_at: Date | null;
  completed_at: Date | null;
  withdrawn_at: Date | null;
  withdraw_reason: string | null;
  photo_key: string | null;
  photo_version: number;
  photo_sha256: string | null;
  created_at: Date;
  updated_at: Date;
}

export const APP_COLUMNS =
  'exam_id, candidate_id, roll_no, roll_seq, status, profile, fee_status, waived, fee_ref, seeded, submitted_at, completed_at, withdrawn_at, withdraw_reason, photo_key, photo_version, photo_sha256, created_at, updated_at';

export interface PhotoRef {
  key: string;
  version: number;
  sha256: string;
}

export const photoOf = (r: Pick<AppRow, 'photo_key' | 'photo_version' | 'photo_sha256'>): PhotoRef | null =>
  r.photo_key && r.photo_sha256 ? { key: r.photo_key, version: r.photo_version, sha256: r.photo_sha256 } : null;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** What a candidate owes right now: the exam fee while SUBMITTED, nothing once complete/withdrawn, unknown while still a draft. */
export function feeDueOf(r: Pick<AppRow, 'status'>, feePaise: number): { amountPaise: number } | null {
  if (r.status === 'DRAFT') return null;
  return { amountPaise: r.status === 'SUBMITTED' ? feePaise : 0 };
}

/** The candidate's own view of their application (GET .../applications/me). */
export function applicationView(r: AppRow, config: ExamConfig, nowMs: number) {
  const state = windowState(config, nowMs);
  return {
    examId: r.exam_id,
    candidateId: r.candidate_id,
    status: r.status,
    rollNo: r.roll_no,
    feeStatus: r.fee_status,
    waived: r.waived,
    feeDue: feeDueOf(r, config.feePaise),
    profile: r.profile,
    photo: photoOf(r),
    submittedAt: iso(r.submitted_at),
    completedAt: iso(r.completed_at),
    withdrawnAt: iso(r.withdrawn_at),
    withdrawReason: r.withdraw_reason,
    applicationClosesAt: config.applicationClosesAt, // also inside `window`; convenient for forms that only need the deadline
    window: { opensAt: config.applicationOpensAt, closesAt: config.applicationClosesAt, state },
    profileEditable: r.status === 'DRAFT' && state !== 'CLOSED',
  };
}

/** The synthetic "nothing saved yet" view (no row is created by a read). */
export function emptyApplicationView(examId: string, candidateId: string, config: ExamConfig, nowMs: number) {
  const state = windowState(config, nowMs);
  return {
    examId,
    candidateId,
    status: 'DRAFT' as Status,
    rollNo: null,
    feeStatus: 'PENDING' as FeeStatus,
    waived: false,
    feeDue: null,
    profile: {} as Profile,
    photo: null,
    submittedAt: null,
    completedAt: null,
    withdrawnAt: null,
    withdrawReason: null,
    applicationClosesAt: config.applicationClosesAt,
    window: { opensAt: config.applicationOpensAt, closesAt: config.applicationClosesAt, state },
    profileEditable: state !== 'CLOSED',
  };
}

/** Everything downstream services need to know about a completed application (contract: CandidateRecord). */
export function candidateRecordOf(r: AppRow): CandidateRecord {
  const p = r.profile as FullProfile;
  return {
    candidateId: r.candidate_id,
    rollNo: r.roll_no!,
    name: p.name,
    dob: p.dob,
    phone: p.phone,
    email: p.email,
    category: p.category,
    needs: p.needs,
    districtPrefs: p.districtPrefs,
    postPrefs: p.postPrefs,
    submittedAt: r.submitted_at!.toISOString(),
    photo: { key: r.photo_key!, version: r.photo_version, sha256: r.photo_sha256! },
    waived: r.waived,
  };
}
