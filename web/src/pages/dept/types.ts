/* Shapes of the departments service (services/departments/routes.ts) and the small pure helpers the department portal builds on them. */
import { api, ApiError } from '../../lib/api';
import { asArray, isObj, num } from '../../lib/extract';
import { useExamPath } from '../../lib/exam';
import { fmtDay, fmtHm, plural } from '../../lib/format';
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

/** A failing service names itself in its message; people read this instead (the reference number is kept for the helpdesk). */
export function plainError(e: unknown): unknown {
  if (e instanceof ApiError && e.status >= 500) return new ApiError(e.status, e.code, 'The service that holds this information is not answering just now. Nothing has been lost; try again in a minute.', e.details, e.traceId);
  return e;
}

/** The current list, or an earlier revision (which the API answers with `valid: false`). */
export function useSelection(deptId: string | null, o: { revision?: number; enabled?: boolean } = {}): Query<SelectionDoc> {
  const ex = useExamPath();
  const base = deptId ? ex(`/departments/${encodeURIComponent(deptId)}/selection`) : null;
  const path = base && o.revision ? `${base}?revision=${o.revision}` : base;
  return useQuery<SelectionDoc>(async (signal) => normaliseSelection(await api(path!, { signal })), [path], {
    enabled: !!path && o.enabled !== false,
    // before publication the answer is "not yet"; look again every few seconds so the list appears by itself. A numbered revision never changes, so it is read once.
    pollMs: (data, error) => (o.revision ? null : isNotPublished(error) ? 5000 : data ? 20_000 : 10_000),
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

/** Where the Board sends this department's signed notifications (null until the department has registered an address). */
export interface ServerAddress {
  webhookUrl: string | null;
  updatedAt: string | null;
}
export function useServerAddress(deptId: string | null): Query<ServerAddress> {
  const ex = useExamPath();
  const path = deptId ? ex(`/departments/${encodeURIComponent(deptId)}/webhook`) : null;
  return useQuery<ServerAddress>(
    async (signal) => {
      const r = await api<{ webhookUrl?: unknown; updatedAt?: unknown }>(path!, { signal });
      return { webhookUrl: typeof r?.webhookUrl === 'string' && r.webhookUrl ? r.webhookUrl : null, updatedAt: typeof r?.updatedAt === 'string' ? r.updatedAt : null };
    },
    [path],
    { enabled: !!path, pollMs: 30_000 },
  );
}

/** "hooks.revenue.example" from a full address; the whole address stays on the Deliveries tab. */
export const hostOf = (url: string | null | undefined): string => {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return url ?? '';
  }
};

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

/** "Fri 4 Dec 2026, 20:48 IST" (the portal writes every date the same way) */
export const fmtWhen = (x: string | number | Date | null | undefined): string => (x === null || x === undefined || x === '' ? '—' : `${fmtDay(x)}, ${fmtHm(x)} IST`);

/* ------------------------------------------------------------------ comparing a revision with the one before it */
/** The notification before `revision` that this department received (a revision can be missing from the feed, so "before" means the nearest older one). */
export const previousBody = (entries: readonly FeedEntry[] | undefined, revision: number): Notification | undefined =>
  [...(entries ?? [])].filter((e) => e.revision < revision).sort((a, b) => b.revision - a.revision)[0]?.body;

export interface Was {
  rank: number;
  marks: number;
  postId: string;
  postTitle: string;
  name: string;
}
/**
 * new     not on this post's list in the revision before
 * moved   was selected for another post of the same department
 * marks   still selected for the post, with different normalised marks
 * rank    still selected for the post, same marks, different rank (others moved)
 * same    nothing changed
 * first   there is no earlier revision, every name is new
 * unknown there is an earlier revision but its list could not be loaded
 */
export type RowChange = 'new' | 'moved' | 'marks' | 'rank' | 'same' | 'first' | 'unknown';

export interface RevisionDiff {
  /** revision compared against; null when this is the first list or the earlier list is not available */
  against: number | null;
  was: Map<string, Was>;
  change: (post: PostList, row: SelectedRow) => RowChange;
  /** candidates who left a post of this department and are selected for another one of its posts now */
  movedAway: Set<string>;
  totals: { added: number; removed: number; changed: number; marks: number; rank: number; moved: number; staying: number };
}

export function compareRevisions(posts: readonly PostList[], prev: { revision?: number; posts: readonly PostList[] } | undefined, revision: number): RevisionDiff {
  const was = new Map<string, Was>();
  for (const p of prev?.posts ?? []) for (const s of p.selected) was.set(s.rollNo, { rank: s.rank, marks: s.normalisedX100, postId: p.postId, postTitle: p.title, name: s.name });
  const now = new Set(posts.flatMap((p) => p.selected.map((s) => s.rollNo)));
  const movedAway = new Set(posts.flatMap((p) => p.removed).filter((r) => now.has(r)));
  const change = (post: PostList, row: SelectedRow): RowChange => {
    if (!prev) return revision <= 1 ? 'first' : 'unknown';
    const w = was.get(row.rollNo);
    if (post.added.includes(row.rollNo) || !w || w.postId !== post.postId) return w ? 'moved' : 'new';
    if (w.marks !== row.normalisedX100) return 'marks';
    return w.rank !== row.rank ? 'rank' : 'same';
  };
  const totals = { ...changeCounts(posts), marks: 0, rank: 0, moved: 0, staying: 0 };
  for (const p of posts) {
    for (const s of p.selected) {
      const c = change(p, s);
      if (c === 'marks') totals.marks++;
      else if (c === 'rank') totals.rank++;
      else if (c === 'moved') totals.moved++;
    }
  }
  // a rank that only moved because others moved is not a change to the candidate's own result: it is listed, but not counted
  totals.staying = totals.marks;
  return { against: prev ? (prev.revision ?? null) : null, was, change, movedAway, totals };
}

/** "Revision 2: 14 selections changed (9 added, 5 removed)" */
export function summarise(n: Notification, prev?: Notification): string {
  const c = changeCounts(n.posts);
  if (n.kind === 'SELECTION_LIST' || n.revision <= 1) return `Revision ${n.revision}: first selection list, ${plural(selectedTotal(n.posts), 'candidate')} selected for ${plural(n.posts.length, 'post')}`;
  const d = prev ? compareRevisions(n.posts, prev, n.revision).totals : null;
  if (c.changed === 0) {
    if (!d) return `Revision ${n.revision}: no candidate added or removed`;
    if (d.staying === 0) return `Revision ${n.revision}: your list is unchanged`;
    return `Revision ${n.revision}: the same candidates stay selected; marks changed for ${d.staying}`;
  }
  const head = `Revision ${n.revision}: ${plural(c.changed, 'selection')} changed (${c.added} added, ${c.removed} removed)`;
  return d && d.staying ? `${head}; marks changed for ${d.staying} more` : head;
}

/* ------------------------------------------------------------------ one candidate across the revisions (the audit trail of a row) */
export interface CandidateStep {
  revision: number;
  seq: number;
  kind: string;
  reason: string | null;
  publishedAt: string;
  selected: boolean;
  postId?: string;
  postTitle?: string;
  rank?: number;
  marks?: number;
  name?: string;
}
export function candidateHistory(entries: readonly FeedEntry[], rollNo: string): CandidateStep[] {
  return [...entries]
    .sort((a, b) => a.revision - b.revision)
    .map((e) => {
      const base = { revision: e.revision, seq: e.seq, kind: e.kind, reason: e.reason, publishedAt: e.body.publishedAt || e.createdAt };
      for (const p of e.body.posts) {
        const s = p.selected.find((x) => x.rollNo === rollNo);
        if (s) return { ...base, selected: true, postId: p.postId, postTitle: p.title, rank: s.rank, marks: s.normalisedX100, name: s.name };
      }
      return { ...base, selected: false };
    });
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
  // notifications go out in order, so only the oldest waiting one is actually being retried; the others sit behind it
  const next = waiting[0]?.nextAttemptAt ?? null;
  return { headSeq, ackSeq, waiting, dead: rows.filter((r) => r.state === 'DEAD'), nextRetryAt: next };
}

/* ------------------------------------------------------------------ delivery wording (screens say words, never codes) */
/** Neutral for anything that is going to plan; amber only once an attempt has failed; red once the platform has given up. */
export function deliveryTag(d: { state: string; attempts: number }): { tone: 'ok' | 'warn' | 'bad'; text: string } {
  if (d.state === 'DELIVERED') return { tone: 'ok', text: 'Delivered' };
  if (d.state === 'DEAD') return { tone: 'bad', text: 'Stopped retrying' };
  return d.attempts > 0 ? { tone: 'warn', text: 'Retrying' } : { tone: 'ok', text: 'Waiting' };
}

/** What a failed attempt means for the department, in words. The raw answer is kept for the technical view. */
export function explainDeliveryError(error: string | null, status: number | null): string {
  if (!error) return '';
  if (error === 'NO_WEBHOOK_URL') return 'No address for your server is on file.';
  const code = /^HTTP (\d{3})/.exec(error)?.[1] ?? (status && status >= 300 ? String(status) : null);
  if (code) {
    const n = Number(code);
    if (n === 401 || n === 403) return `Your server refused the notification (answer ${code}).`;
    if (n >= 500) return `Your server answered with an error (answer ${code}).`;
    if (n >= 400) return `Your server rejected the notification (answer ${code}).`;
    return `Your server redirected the request (answer ${code}); redirects are not followed.`;
  }
  if (/timeout|timed out|aborted/i.test(error)) return 'Your server did not answer within 5 seconds.';
  if (/ECONNREFUSED|refused/i.test(error)) return 'Your server refused the connection.';
  if (/ENOTFOUND|getaddrinfo|dns/i.test(error)) return 'The address of your server could not be found.';
  if (/certificate|ssl|tls/i.test(error)) return 'The secure connection to your server could not be set up.';
  return 'Your server could not be reached.';
}

/* ------------------------------------------------------------------ CSV (opens in Excel: UTF-8 BOM, formulas neutralised) */
export function csvCell(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const csvOf = (header: string[], rows: Array<Array<string | number>>): string => `\uFEFF${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
