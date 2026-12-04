/* Shapes of the departments service (services/departments/routes.ts) and the small pure helpers the department portal builds on them. */
import { api, ApiError } from '../../lib/api';
import { asArray, isObj, num } from '../../lib/extract';
import { useExamPath } from '../../lib/exam';
import { useQuery } from '../../lib/hooks';
import type { Query } from '../../lib/hooks';

export interface SelectedRow {
  rollNo: string;
  name: string;
  rank: number;
  normalisedX100: number;
  /** not sent today: shown only if the API starts to send it */
  category?: string;
}
export interface PostList {
  postId: string;
  title: string;
  vacancies: number;
  /** the FULL current selection of the post, in merit order (never only the delta) */
  selected: SelectedRow[];
  added: string[];
  removed: string[];
}
export interface Notification {
  eventId: string;
  seq: number;
  kind: string;
  exam: string;
  revision: number;
  reason: string | null;
  publishedAt: string;
  department: { id: string; name: string };
  posts: PostList[];
  digest: string;
}
export type DeliveryState = 'PENDING' | 'DELIVERED' | 'DEAD';
export interface FeedEntry {
  seq: number;
  eventId: string;
  kind: string;
  revision: number;
  reason: string | null;
  createdAt: string;
  /** unix seconds at which the platform signed this copy (pulled entries are signed afresh at pull time) */
  timestamp: number | null;
  signature: string | null;
  /** the exact signed bytes */
  rawBody: string;
  body: Notification;
  delivery: { state: DeliveryState; attempts: number; deliveredAt: string | null; lastStatus: number | null; lastError: string | null };
}
export interface FeedDoc {
  deptId: string;
  headSeq: number;
  hasMore: boolean;
  entries: FeedEntry[];
  /** only if the API chooses to return the department's own secret (the platform does not today) */
  secret: string | null;
}
export interface DeliveryRow {
  seq: number;
  revision: number;
  eventId: string;
  state: DeliveryState;
  attempts: number;
  firstDueAt: string | null;
  nextAttemptAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
  deliveredAt: string | null;
}
export interface SelectionDoc {
  deptId: string;
  department: { id: string; name: string } | null;
  revision: number;
  valid: boolean;
  supersededByRevision: number | null;
  kind: string;
  reason: string | null;
  publishedAt: string | null;
  digest: string;
  seq: number;
  posts: PostList[];
  history: Array<{ revision: number; seq: number; kind: string; reason: string | null; valid: boolean }>;
}

/* ------------------------------------------------------------------ parsing */
const str = (x: unknown, d = ''): string => (typeof x === 'string' ? x : x === null || x === undefined ? d : String(x));
const strOrNull = (x: unknown): string | null => (typeof x === 'string' && x !== '' ? x : null);

function post(p: unknown): PostList {
  const o = isObj(p) ? p : {};
  return {
    postId: str(o.postId),
    title: str(o.title, str(o.postId)),
    vacancies: num(o.vacancies) ?? 0,
    selected: asArray<Record<string, unknown>>(o.selected).map((s) => ({
      rollNo: str(s.rollNo),
      name: str(s.name),
      rank: num(s.rank) ?? 0,
      normalisedX100: num(s.normalisedX100) ?? 0,
      ...(typeof s.category === 'string' ? { category: s.category } : {}),
    })),
    added: asArray<string>(o.added).map(String),
    removed: asArray<string>(o.removed).map(String),
  };
}

function notification(b: unknown): Notification {
  const o = isObj(b) ? b : {};
  const d = isObj(o.department) ? o.department : {};
  return {
    eventId: str(o.eventId),
    seq: num(o.seq) ?? 0,
    kind: str(o.kind),
    exam: str(o.exam),
    revision: num(o.revision) ?? 0,
    reason: strOrNull(o.reason),
    publishedAt: str(o.publishedAt),
    department: { id: str(d.id), name: str(d.name) },
    posts: asArray(o.posts).map(post),
    digest: str(o.digest),
  };
}

const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

export function normaliseFeed(raw: unknown): FeedDoc {
  const o = isObj(raw) ? raw : {};
  const entries: FeedEntry[] = asArray<Record<string, unknown>>(o, 'entries').map((e) => {
    const rawBody = str(e.rawBody, isObj(e.body) ? JSON.stringify(e.body) : '');
    const body = notification(isObj(e.body) ? e.body : parseJson(rawBody));
    const dl = isObj(e.delivery) ? e.delivery : {};
    return {
      seq: num(e.seq) ?? body.seq,
      eventId: str(e.eventId, body.eventId),
      kind: str(e.kind, body.kind),
      revision: num(e.revision) ?? body.revision,
      reason: strOrNull(e.reason) ?? body.reason,
      createdAt: str(e.createdAt),
      timestamp: num(e.timestamp) ?? null,
      signature: strOrNull(e.signature),
      rawBody,
      body,
      delivery: { state: (str(dl.state, 'PENDING') as DeliveryState), attempts: num(dl.attempts) ?? 0, deliveredAt: strOrNull(dl.deliveredAt), lastStatus: num(dl.lastStatus) ?? null, lastError: strOrNull(dl.lastError) },
    };
  });
  entries.sort((a, b) => a.seq - b.seq);
  return { deptId: str(o.deptId), headSeq: num(o.headSeq) ?? entries.at(-1)?.seq ?? 0, hasMore: o.hasMore === true, entries, secret: strOrNull(o.secret) };
}

export function normaliseDeliveries(raw: unknown): DeliveryRow[] {
  return asArray<Record<string, unknown>>(raw, 'deliveries')
    .map((r) => ({
      seq: num(r.seq) ?? 0,
      revision: num(r.revision) ?? 0,
      eventId: str(r.eventId),
      state: str(r.state, 'PENDING') as DeliveryState,
      attempts: num(r.attempts) ?? 0,
      firstDueAt: strOrNull(r.firstDueAt),
      nextAttemptAt: strOrNull(r.nextAttemptAt),
      lastStatus: num(r.lastStatus) ?? null,
      lastError: strOrNull(r.lastError),
      deliveredAt: strOrNull(r.deliveredAt),
    }))
    .sort((a, b) => a.seq - b.seq);
}

export function normaliseSelection(raw: unknown): SelectionDoc {
  const o = isObj(raw) ? raw : {};
  const d = isObj(o.department) ? o.department : null;
  return {
    deptId: str(o.deptId),
    department: d ? { id: str(d.id), name: str(d.name) } : null,
    revision: num(o.revision) ?? 0,
    valid: o.valid !== false,
    supersededByRevision: num(o.supersededByRevision) ?? null,
    kind: str(o.kind),
    reason: strOrNull(o.reason),
    publishedAt: strOrNull(o.publishedAt),
    digest: str(o.digest),
    seq: num(o.seq) ?? 0,
    posts: asArray(o.posts).map(post),
    history: asArray<Record<string, unknown>>(o.history).map((h) => ({ revision: num(h.revision) ?? 0, seq: num(h.seq) ?? 0, kind: str(h.kind), reason: strOrNull(h.reason), valid: h.valid === true })),
  };
}

/* ------------------------------------------------------------------ data hooks (all paths are the department's own) */
export const isNotPublished = (e: unknown): boolean => e instanceof ApiError && e.code === 'NOT_PUBLISHED';

/** The current list, or an earlier revision (which the API answers with `valid: false`). */
export function useSelection(deptId: string | null, o: { revision?: number; enabled?: boolean } = {}): Query<SelectionDoc> {
  const ex = useExamPath();
  const base = deptId ? ex(`/departments/${encodeURIComponent(deptId)}/selection`) : null;
  const path = base && o.revision ? `${base}?revision=${o.revision}` : base;
  return useQuery<SelectionDoc>(async (signal) => normaliseSelection(await api(path!, { signal })), [path], {
    enabled: !!path && o.enabled !== false,
    // before publication the answer is "not yet"; look again every few seconds so the list appears by itself
    pollMs: (data, error) => (isNotPublished(error) ? 5000 : data ? 20_000 : 10_000),
  });
}

export function useDeptFeed(deptId: string | null): Query<FeedDoc> {
  const ex = useExamPath();
  const path = deptId ? ex(`/departments/${encodeURIComponent(deptId)}/feed?afterSeq=0&limit=500`) : null;
  return useQuery<FeedDoc>(async (signal) => normaliseFeed(await api(path!, { signal })), [path], { enabled: !!path, pollMs: 15_000 });
}

export function useDeliveries(deptId: string | null): Query<DeliveryRow[]> {
  const ex = useExamPath();
  const path = deptId ? ex(`/departments/${encodeURIComponent(deptId)}/deliveries?limit=500`) : null;
  return useQuery<DeliveryRow[]>(async (signal) => normaliseDeliveries(await api(path!, { signal })), [path], { enabled: !!path, pollMs: 8000 });
}

/* ------------------------------------------------------------------ what a notification says */
export const kindLabel = (kind: string): string => (kind === 'SELECTION_LIST' ? 'First list' : kind === 'SELECTION_REVISION' ? 'Correction' : kind || 'Notification');

export function changeCounts(posts: readonly PostList[]): { added: number; removed: number; changed: number } {
  const added = posts.reduce((n, p) => n + p.added.length, 0);
  const removed = posts.reduce((n, p) => n + p.removed.length, 0);
  // a candidate who moved between two of the department's posts is one changed selection, not two
  const distinct = new Set(posts.flatMap((p) => [...p.added, ...p.removed]));
  return { added, removed, changed: distinct.size };
}

export const selectedTotal = (posts: readonly PostList[]): number => posts.reduce((n, p) => n + p.selected.length, 0);
export const vacancyTotal = (posts: readonly PostList[]): number => posts.reduce((n, p) => n + p.vacancies, 0);

/** "Revision 2: 14 selections changed (9 added, 5 removed)" */
export function summarise(n: Notification): string {
  const c = changeCounts(n.posts);
  if (n.kind === 'SELECTION_LIST' || n.revision <= 1) return `Revision ${n.revision}: first selection list, ${selectedTotal(n.posts)} selected for ${n.posts.length} ${n.posts.length === 1 ? 'post' : 'posts'}`;
  if (c.changed === 0) return `Revision ${n.revision}: your list is unchanged`;
  return `Revision ${n.revision}: ${c.changed} ${c.changed === 1 ? 'selection' : 'selections'} changed (${c.added} added, ${c.removed} removed)`;
}

/* ------------------------------------------------------------------ acknowledged / catch-up */
export interface Catchup {
  headSeq: number;
  /** highest seq n such that every notification 1..n has been acknowledged (2xx) by the department's endpoint */
  ackSeq: number;
  waiting: DeliveryRow[];
  dead: DeliveryRow[];
  nextRetryAt: string | null;
}

export const entryAsDelivery = (e: FeedEntry): DeliveryRow => ({
  seq: e.seq,
  revision: e.revision,
  eventId: e.eventId,
  state: e.delivery.state,
  attempts: e.delivery.attempts,
  firstDueAt: e.createdAt || null,
  nextAttemptAt: null,
  lastStatus: e.delivery.lastStatus,
  lastError: e.delivery.lastError,
  deliveredAt: e.delivery.deliveredAt,
});

export function catchUp(headSeq: number, rows: readonly DeliveryRow[]): Catchup {
  const bySeq = new Map(rows.map((r) => [r.seq, r]));
  let ackSeq = 0;
  while (ackSeq < headSeq && bySeq.get(ackSeq + 1)?.state === 'DELIVERED') ackSeq++;
  const waiting = rows.filter((r) => r.state === 'PENDING');
  const next = waiting.map((r) => r.nextAttemptAt).filter((x): x is string => !!x).sort()[0] ?? null;
  return { headSeq, ackSeq, waiting, dead: rows.filter((r) => r.state === 'DEAD'), nextRetryAt: next };
}

/* ------------------------------------------------------------------ CSV (opens in Excel: UTF-8 BOM, formulas neutralised) */
export function csvCell(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const csvOf = (header: string[], rows: Array<Array<string | number>>): string => `\uFEFF${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
