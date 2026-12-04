import { ApiError, api } from './api';
import { useExamPath } from './exam';
import { isObj } from './extract';
import { useQuery } from './hooks';
import type { Query } from './hooks';

export interface Profile {
  name: string;
  dob: string;
  phone: string;
  email: string;
  category: string;
  needs: { groundFloor: boolean; scribe: boolean };
  districtPrefs: string[];
  postPrefs: string[];
  waiverClaim: { category: string; certificateNo: string } | null;
}

export interface AppDoc {
  rollNo: string | null;
  status: 'DRAFT' | 'SUBMITTED' | 'COMPLETE' | 'WITHDRAWN' | string;
  profile: Profile | null;
  feeStatus?: string;
  submittedAt?: string | null;
  completedAt?: string | null;
  photo?: { version: number } | null;
  applicationClosesAt?: string;
}

export interface IntentDoc {
  id: string;
  purpose: 'EXAM_FEE' | 'OBJECTION_FEE' | string;
  refId?: string | null;
  status: string;
  amountPaise: number;
  orderId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}
export interface LedgerDoc {
  id: string;
  kind: 'CHARGE' | 'REFUND' | 'WAIVER' | string;
  amountPaise: number;
  ref: string;
  intentId?: string | null;
  createdAt: string;
}
export interface PaymentsDoc {
  intents: IntentDoc[];
  ledger: LedgerDoc[];
  obligations: Array<{ purpose: string; amountPaise: number; status?: string }>;
}

export interface CardStatus {
  state: 'NOT_RELEASED' | 'QUEUED' | 'GENERATING' | 'READY' | 'REPLACED' | string;
  version?: number;
  token?: string;
  position?: { ordinal: number; aheadOfYou: number; runDone: number; runTotal: number; etaSeconds: number; ratePerSec?: number };
  downloadUrl?: string;
  centre?: { id?: string; name: string; district?: string; address?: string };
  shift?: { id?: number; label: string; date: string; startTime: string; endTime?: string };
  seatNo?: number;
  accommodations?: { groundFloor: boolean; scribe: boolean };
  issuedAt?: string;
}

export interface Notice {
  id: string;
  kind: string;
  title?: string;
  text?: string;
  createdAt: string;
  channels?: Array<{ channel: string; state: string }>;
}

const emptyProfile = (): Profile => ({ name: '', dob: '', phone: '', email: '', category: '', needs: { groundFloor: false, scribe: false }, districtPrefs: ['', '', ''], postPrefs: [], waiverClaim: null });

export function normaliseApp(raw: unknown): AppDoc | null {
  if (!isObj(raw)) return null;
  const p = isObj(raw.profile) ? raw.profile : raw;
  const profile: Profile = {
    ...emptyProfile(),
    ...(p as Partial<Profile>),
    needs: { groundFloor: !!p.needs?.groundFloor, scribe: !!p.needs?.scribe },
    districtPrefs: Array.isArray(p.districtPrefs) ? [...p.districtPrefs, '', '', ''].slice(0, 3) : ['', '', ''],
    postPrefs: Array.isArray(p.postPrefs) ? p.postPrefs : [],
    waiverClaim: p.waiverClaim ?? null,
  };
  return {
    rollNo: raw.rollNo ?? raw.roll_no ?? null,
    status: raw.status ?? 'DRAFT',
    profile,
    feeStatus: raw.feeStatus ?? raw.fee_status,
    submittedAt: raw.submittedAt ?? raw.submitted_at ?? null,
    completedAt: raw.completedAt ?? raw.completed_at ?? null,
    photo: raw.photo ?? (raw.photoVersion || raw.photo_version ? { version: raw.photoVersion ?? raw.photo_version } : null),
    applicationClosesAt: raw.applicationClosesAt,
  };
}

/** 404 here simply means "no application yet", not a failure. */
export function useMyApplication(): Query<AppDoc | null> {
  const ex = useExamPath();
  const path = ex('/applications/me');
  return useQuery<AppDoc | null>(
    async (signal) => {
      try {
        return normaliseApp(await api(path!, { signal }));
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
    [path],
    { enabled: !!path },
  );
}

export function useMyPayments(pollMs?: number | ((d: PaymentsDoc | undefined) => number | null)): Query<PaymentsDoc> {
  const ex = useExamPath();
  const path = ex('/payments/me');
  return useQuery<PaymentsDoc>(
    async (signal) => {
      const r = await api<any>(path!, { signal });
      return { intents: Array.isArray(r?.intents) ? r.intents : [], ledger: Array.isArray(r?.ledger) ? r.ledger : Array.isArray(r?.entries) ? r.entries : [], obligations: Array.isArray(r?.obligations) ? r.obligations : [] };
    },
    [path],
    { enabled: !!path, pollMs: typeof pollMs === 'function' ? (d) => pollMs(d) : pollMs },
  );
}

export function useMyCard(): Query<CardStatus> {
  const ex = useExamPath();
  const path = ex('/cards/me/status');
  return useQuery<CardStatus>((signal) => api<CardStatus>(path!, { signal }), [path], {
    enabled: !!path,
    pollMs: (d) => (d?.state === 'QUEUED' || d?.state === 'GENERATING' || d?.state === 'REPLACED' ? 2500 : d?.state === 'READY' ? 30_000 : 20_000),
  });
}

export function useInbox(pollMs = 30_000): Query<Notice[]> {
  const ex = useExamPath();
  const path = ex('/notifications/me');
  return useQuery<Notice[]>(
    async (signal) => {
      const r = await api<any>(path!, { signal });
      return (Array.isArray(r) ? r : (r?.notifications ?? r?.items ?? [])) as Notice[];
    },
    [path],
    { enabled: !!path, pollMs },
  );
}

export const isLiveIntent = (i: IntentDoc): boolean => ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED'].includes(i.status);
export const examFeeIntent = (p?: PaymentsDoc): IntentDoc | undefined => p?.intents.filter((i) => i.purpose === 'EXAM_FEE').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).find(isLiveIntent) ?? p?.intents.filter((i) => i.purpose === 'EXAM_FEE')[0];

export const NOTICE_TITLES: Record<string, string> = {
  RESULT: 'Your result is published',
  RESULT_REVISED: 'Your result was revised',
  CARD_REISSUED: 'Your admit card was reissued',
  CARD_READY: 'Your admit card is ready',
  REFUND_ISSUED: 'Refund issued',
  APPLICATION_RECEIVED: 'Application received',
};
