/* Answer key and objections: what the key service sends, and the small rules this page applies to it. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { useExamPath } from '../../lib/exam';
import { useApi } from '../../lib/hooks';
import type { Query } from '../../lib/hooks';
import { statusLabel } from '../../lib/labels';
import type { RefundDoc } from '../../lib/portal';

/** A key entry: "B", "AC" (any of these is accepted) or "!" (dropped: every candidate is credited). */
export const DROPPED = '!';

export interface KeyMeta {
  version: number;
  status: 'PROVISIONAL' | 'REVISED' | string;
  basedOn?: number | null;
  reason?: string;
  publishedAt: string;
  finalisedAt?: string | null;
  objectionDeadline?: string | null;
  final?: boolean;
  changeCount?: number;
}
export interface KeyList {
  latestVersion: number | null;
  finalVersion: number | null;
  versions: KeyMeta[];
}
export interface KeyDetail {
  version: number;
  shifts: Record<string, string[]>;
}

/* ------------------------------------------------------------------ entries */
export const isDropped = (e: string | undefined): boolean => e === DROPPED;
export const lettersOf = (e: string | undefined): string[] => (!e || e === DROPPED ? [] : e.split(''));

/** "B", "A or C", "A, B or D", "dropped". */
export function entryText(e: string | undefined): string {
  if (e === undefined) return '—';
  if (e === DROPPED) return 'dropped';
  const l = lettersOf(e);
  return l.length <= 1 ? (l[0] ?? '—') : `${l.slice(0, -1).join(', ')} or ${l[l.length - 1]}`;
}

export type ChangeKind = 'ANSWER_CHANGED' | 'ALTERNATE_ADDED' | 'DROPPED' | 'RESTORED';
export interface Change {
  q: number;
  before: string;
  after: string;
  kind: ChangeKind;
}

export function diffEntries(before: string[] | undefined, after: string[] | undefined): Change[] {
  if (!before || !after) return [];
  const out: Change[] = [];
  for (let i = 0; i < after.length; i++) {
    const b = before[i];
    const a = after[i];
    if (b === undefined || a === undefined || a === b) continue;
    const kind: ChangeKind = a === DROPPED ? 'DROPPED' : b === DROPPED ? 'RESTORED' : lettersOf(b).every((x) => lettersOf(a).includes(x)) ? 'ALTERNATE_ADDED' : 'ANSWER_CHANGED';
    out.push({ q: i + 1, before: b, after: a, kind });
  }
  return out;
}

export function changeText(c: Change): string {
  switch (c.kind) {
    case 'DROPPED':
      return `Q${c.q} dropped (the key was ${entryText(c.before)}); everyone is credited`;
    case 'RESTORED':
      return `Q${c.q} is back in the key as ${entryText(c.after)}`;
    case 'ALTERNATE_ADDED':
      return `Q${c.q} now accepts ${entryText(c.after)} (it was ${entryText(c.before)})`;
    default:
      return `Q${c.q}: ${entryText(c.before)} → ${entryText(c.after)}`;
  }
}

/** "Version 2 changed 2 answers and dropped 1 question": counts, in the words a candidate would use. */
export function changeSummary(changes: Change[]): string {
  const dropped = changes.filter((c) => c.kind === 'DROPPED').length;
  const rest = changes.length - dropped;
  const parts = [rest ? `${rest} answer${rest === 1 ? '' : 's'}` : '', dropped ? `${dropped} question${dropped === 1 ? '' : 's'} dropped` : ''].filter(Boolean);
  return parts.join(' and ');
}

/* ------------------------------------------------------------------ the objection window */
export type WindowState = 'none' | 'open' | 'closed' | 'final';
export interface ObjWindow {
  state: WindowState;
  version: number | null;
  deadlineMs: number | null;
}
/** Judged on the exam's clock, as the key service judges it: the latest version decides; a final key closes objections. */
export function objectionWindow(list: KeyList | undefined, nowMs: number): ObjWindow {
  const latest = latestOf(list);
  if (!latest) return { state: 'none', version: null, deadlineMs: null };
  if (latest.finalisedAt || latest.final) return { state: 'final', version: latest.version, deadlineMs: null };
  const d = latest.objectionDeadline ? Date.parse(latest.objectionDeadline) : null;
  if (d !== null && Number.isFinite(d) && nowMs >= d) return { state: 'closed', version: latest.version, deadlineMs: d };
  return { state: 'open', version: latest.version, deadlineMs: d !== null && Number.isFinite(d) ? d : null };
}
export const latestOf = (list: KeyList | undefined): KeyMeta | undefined => (list?.versions.length ? [...list.versions].sort((a, b) => b.version - a.version)[0] : undefined);

export const versionLabel = (v: KeyMeta): string => `Version ${v.version}`;
export const versionKind = (v: KeyMeta): string => (v.finalisedAt || v.final ? 'Final' : v.status === 'REVISED' ? 'Revised' : 'Provisional');

/* ------------------------------------------------------------------ loading the key */
/**
 * The version list (polled: a revised key can appear while the page is open) and, for each version, its answers.
 * A published version's answers never change, so each is fetched once; its status (final or not) comes from the list.
 */
export function useKeys(): { list: Query<KeyList>; details: Record<number, KeyDetail | undefined>; failed: Record<number, unknown>; retry: (v: number) => void } {
  const ex = useExamPath();
  const list = useApi<KeyList>(ex('/keys/versions'), { pollMs: 30_000 });
  const [details, setDetails] = useState<Record<number, KeyDetail | undefined>>({});
  const [failed, setFailed] = useState<Record<number, unknown>>({});
  const asked = useRef(new Set<number>());
  const path = ex('/keys/versions');
  const versions = list.data?.versions;
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!versions || !path) return;
    for (const v of versions) {
      if (asked.current.has(v.version)) continue;
      asked.current.add(v.version);
      api<KeyDetail>(`${path}/${v.version}`)
        .then((d) => {
          setFailed((m) => (m[v.version] === undefined ? m : { ...m, [v.version]: undefined }));
          setDetails((m) => ({ ...m, [v.version]: { version: v.version, shifts: d.shifts ?? {} } }));
        })
        .catch((e) => {
          asked.current.delete(v.version);
          setFailed((m) => ({ ...m, [v.version]: e }));
        });
    }
  }, [versions, path, again]);
  const retry = (v: number) => {
    asked.current.delete(v);
    setAgain((n) => n + 1);
  };
  return { list, details, failed, retry };
}

/* ------------------------------------------------------------------ objections */
export type ObjStatus = 'AWAITING_PAYMENT' | 'FILED' | 'UPHELD' | 'REJECTED';
export interface Objection {
  objectionId: string;
  batchId: string;
  shift: number;
  q: number;
  claimed: string;
  reason: string;
  status: ObjStatus | string;
  filedAgainstVersion: number;
  decidedInVersion?: number | null;
  decidedAt?: string | null;
  note?: string | null;
  refundPaise?: number;
  createdAt: string;
}
export interface Batch {
  batchId: string;
  status: 'AWAITING_PAYMENT' | 'PAID' | string;
  amountPaise: number;
  filedAgainstVersion?: number;
  createdAt: string;
  paidAt?: string | null;
  questions?: number[];
}
export interface ObjectionsDoc {
  objections: Objection[];
  batches: Batch[];
}

export const STATUS_TEXT: Record<string, { label: string; tone: 'warn' | 'doing' | 'done' | 'todo'; plain: string }> = {
  AWAITING_PAYMENT: { label: 'Awaiting payment', tone: 'warn', plain: 'Saved, not filed. It counts only after the fee for the whole batch is paid.' },
  FILED: { label: 'Filed', tone: 'doing', plain: 'Paid and with the Board. It is decided when a revised key is published.' },
  UPHELD: { label: 'Upheld', tone: 'done', plain: 'The Board changed the key for this question.' },
  REJECTED: { label: 'Rejected', tone: 'todo', plain: 'The key for this question stayed as it was.' },
};
/** Any status code, in words: the four objection statuses above, else the shared vocabulary (never the raw code). */
export const statusText = (code: string): { label: string; tone: 'warn' | 'doing' | 'done' | 'todo'; plain: string } => STATUS_TEXT[code] ?? { label: statusLabel(code), tone: 'todo', plain: '' };

export const shortId = (id: string): string => id.replace(/^[a-z]_/, '').replace(/-/g, '').slice(0, 8).toUpperCase();

/** The refund row of an objection, if the payments service has one (matched by objection id, or by the refund reference "objection:<id>"). */
export const refundOf = (o: Objection, refunds: RefundDoc[] | undefined): RefundDoc | undefined => refunds?.find((r) => r.objectionId === o.objectionId || r.refundRef === `objection:${o.objectionId}`);

/** Where the candidate's objections stand, counted. */
export interface ObjSummary {
  total: number;
  awaiting: number;
  filed: number;
  upheld: number;
  rejected: number;
  refundDuePaise: number;
}
export function summariseObjections(doc: ObjectionsDoc | undefined): ObjSummary {
  const out: ObjSummary = { total: 0, awaiting: 0, filed: 0, upheld: 0, rejected: 0, refundDuePaise: 0 };
  for (const o of doc?.objections ?? []) {
    out.total++;
    if (o.status === 'AWAITING_PAYMENT') out.awaiting++;
    else if (o.status === 'FILED') out.filed++;
    else if (o.status === 'UPHELD') {
      out.upheld++;
      out.refundDuePaise += o.refundPaise ?? 0;
    } else if (o.status === 'REJECTED') out.rejected++;
  }
  return out;
}

/** question -> status, for the grid (one objection per question, whichever version it was filed against) */
export function objectedMap(doc: ObjectionsDoc | undefined, shift: number | undefined): Map<number, ObjStatus> {
  const m = new Map<number, ObjStatus>();
  for (const o of doc?.objections ?? []) if (shift === undefined || o.shift === shift) m.set(o.q, o.status as ObjStatus);
  return m;
}

/** What the questions the candidate has picked would cost, and what comes back, for 0 .. n objections upheld. */
export function feeOutcomes(n: number, feePaise: number): Array<{ upheld: number; refundPaise: number; netPaise: number }> {
  if (n <= 0) return [];
  const picks = n === 1 ? [0, 1] : n === 2 ? [0, 1, 2] : [0, 1, n];
  return picks.map((u) => ({ upheld: u, refundPaise: u * feePaise, netPaise: (n - u) * feePaise }));
}

/* ------------------------------------------------------------------ drafts, kept for this tab only */
export interface Pick {
  claimed: string;
  reason: string;
}
export function useDraft(roll: string | null | undefined, version: number | null): [Record<number, Pick>, (next: Record<number, Pick>) => void] {
  const key = roll && version ? `ph.objections.draft.${roll}.${version}` : null;
  const read = (): Record<number, Pick> => {
    if (!key) return {};
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? '{}') as Record<number, Pick>;
    } catch {
      return {};
    }
  };
  const [picks, setPicks] = useState<Record<number, Pick>>(read);
  const loaded = useRef(key);
  useEffect(() => {
    if (loaded.current !== key) {
      loaded.current = key;
      setPicks(read());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const set = (next: Record<number, Pick>) => {
    setPicks(next);
    if (!key) return;
    try {
      if (Object.keys(next).length) sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
    } catch {
      /* private mode */
    }
  };
  return useMemo(() => [picks, set], [picks, key]); // eslint-disable-line react-hooks/exhaustive-deps
}
