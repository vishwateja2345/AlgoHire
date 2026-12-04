/**
 * The publication gate. A revision is visible iff
 *     status = 'READY'  AND  examClock.now(examId) >= publish_at
 * and that is evaluated by every request. Nothing flips at the minute: there is no timer, no event that
 * has to arrive and no cache to invalidate, so every replica crosses the instant together (clock skew only).
 */
export type RevisionStatus = 'STAGING' | 'READY' | 'WITHDRAWN';

export interface GateRevision {
  revision: number;
  kind: 'INITIAL' | 'CORRECTION' | null;
  status: RevisionStatus;
  publishAtMs: number | null;
  reason: string | null;
  keyVersion: number | null;
  specVersion: number | null;
  /** announced number of rows / how many candidates' results changed (only the public notice feed needs them) */
  count?: number | null;
  changedCount?: number | null;
}

export const isVisible = (r: GateRevision, nowMs: number): boolean => r.status === 'READY' && r.publishAtMs !== null && nowMs >= r.publishAtMs;

/** Visible revisions, oldest first. */
export function visibleRevisions(revs: readonly GateRevision[], nowMs: number): GateRevision[] {
  return revs.filter((r) => isVisible(r, nowMs)).sort((a, b) => a.revision - b.revision);
}

/** Part of every result cache key: a newly visible (or no longer visible) revision changes it, so a correction is picked up at once. */
export const visibleKey = (visible: readonly GateRevision[]): string => visible.map((r) => r.revision).join('-');

/** Earliest announced minute among revisions that could still become visible (not withdrawn). */
export function nextPublishAtMs(revs: readonly GateRevision[], nowMs: number): number | null {
  let best: number | null = null;
  for (const r of revs) {
    if (r.status === 'WITHDRAWN' || r.publishAtMs === null || isVisible(r, nowMs)) continue;
    if (best === null || r.publishAtMs < best) best = r.publishAtMs;
  }
  return best;
}

export interface ResultsStatus {
  state: 'NOT_ANNOUNCED' | 'ANNOUNCED' | 'LIVE';
  publishAt?: string;
  revision?: number;
  publishedAt?: string;
}

/** Public status: ANNOUNCED reveals only the announced minute; LIVE means a revision is visible right now. */
export function resultsStatus(revs: readonly GateRevision[], nowMs: number): ResultsStatus {
  const vis = visibleRevisions(revs, nowMs);
  if (vis.length > 0) {
    const top = vis[vis.length - 1]!;
    return { state: 'LIVE', revision: top.revision, publishedAt: new Date(top.publishAtMs!).toISOString() };
  }
  const next = nextPublishAtMs(revs, nowMs);
  if (next === null) return { state: 'NOT_ANNOUNCED' };
  return { state: 'ANNOUNCED', publishAt: new Date(next).toISOString() };
}

/** One entry of the public notice board ("Result Notification" / "Supplementary Result Notification"). */
export interface Notice {
  revision: number;
  kind: 'INITIAL' | 'CORRECTION' | null;
  publishedAt: string;
  publishAt: string;
  reason: string | null;
  changedCount: number | null;
  keyVersion: number | null;
  specVersion: number | null;
  count: number | null;
}

/**
 * The notice board feed: ONLY revisions that are visible right now (READY and the exam clock has reached their minute), newest
 * first. It filters through the same gate as every lookup, so a STAGING or WITHDRAWN revision, or the announced minute of one that is
 * not live yet, cannot appear however the caller uses it. `publishedAt` is the instant the revision became visible (its announced
 * minute), exactly like `publishedAt` in a candidate's result document: it does not depend on the informational result.published event.
 */
export function noticeItems(revs: readonly GateRevision[], nowMs: number): Notice[] {
  return visibleRevisions(revs, nowMs)
    .reverse()
    .map((r) => {
      const at = new Date(r.publishAtMs!).toISOString();
      return {
        revision: r.revision,
        kind: r.kind,
        publishedAt: at,
        publishAt: at,
        reason: r.reason,
        changedCount: r.changedCount ?? null,
        keyVersion: r.keyVersion,
        specVersion: r.specVersion,
        count: r.count ?? null,
      };
    });
}

/**
 * Per-process cache of the (tiny) revision list of an exam. Revisions change rarely and only through events, so a
 * sub-second TTL keeps the hot path off the database; the exam clock is still read on every request.
 * If the database is unreachable the last known list keeps being used for up to `staleMs`.
 */
export class GateCache {
  private entries = new Map<string, { at: number; revs: GateRevision[] }>();
  private inflight = new Map<string, Promise<GateRevision[]>>();

  constructor(
    private readonly load: (examId: string) => Promise<GateRevision[]>,
    private readonly ttlMs = 500,
    private readonly staleMs = 600_000,
    private readonly maxEntries = 1000,
    private readonly nowFn: () => number = Date.now,
  ) {}

  async get(examId: string): Promise<GateRevision[]> {
    const t = this.nowFn();
    const e = this.entries.get(examId);
    if (e && t - e.at < this.ttlMs) return e.revs;
    let p = this.inflight.get(examId);
    if (!p) {
      p = this.load(examId)
        .then((revs) => {
          this.entries.delete(examId);
          this.entries.set(examId, { at: this.nowFn(), revs });
          if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
          return revs;
        })
        .finally(() => this.inflight.delete(examId));
      this.inflight.set(examId, p);
    }
    try {
      return await p;
    } catch (err) {
      if (e && t - e.at < this.staleMs) return e.revs;
      throw err;
    }
  }

  invalidate(examId?: string): void {
    if (examId) this.entries.delete(examId);
    else this.entries.clear();
  }
}
