import type { Clock, Logger, Pool, Redis } from '@ph/kernel';
import { envInt, withTx } from '@ph/kernel';
import { LruTtl, PUT_IF_NEWER, RedisGuard, SingleFlight } from './cache';
import { buildVerifyBody, UNKNOWN_TOKEN } from './cardstatus';
import type { VerifyRow } from './cardstatus';
import { GateCache, nextPublishAtMs, noticeItems, resultsStatus, visibleKey, visibleRevisions } from './gate';
import type { GateRevision, ResultsStatus } from './gate';
import { DEFAULT_RATES, RateLimiter } from './ratelimit';
import { buildLookupBody } from './resultdoc';
import type { ResultDoc } from './resultdoc';
import { checkDob } from './security';
import { computeStats, materialiseStats } from './stats';
import type { StatsDoc } from './stats';
import { verifyToken } from './tokens';

export interface LookupDeps {
  pool: Pool;
  redis: Redis | null;
  clock: Clock;
  qrSecret: string;
  log: Logger;
}

/** Gate evaluation of one request: the revisions, the exam clock reading and what is visible at that instant. */
export interface GateView {
  revs: GateRevision[];
  nowMs: number;
  vis: GateRevision[];
  vkey: string;
}

export type ResultOutcome =
  | { kind: 'not_yet'; publishAt: string | null }
  | { kind: 'rate_limited' }
  | { kind: 'not_found' }
  | { kind: 'no_result' }
  | { kind: 'ok'; body: string };

const ZERO_HASH = '0'.repeat(64);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

interface Entry {
  /** R = a result exists, N = known candidate without a result, - = unknown roll number */
  kind: 'R' | 'N' | '-';
  hash: string | null;
  body: string;
}
const parseEntry = (s: string): Entry => (s.charCodeAt(0) === 45 ? { kind: '-', hash: null, body: '' } : { kind: s[0] as 'R' | 'N', hash: s.slice(1, 65), body: s.slice(65) });

const Q_ENTRY = `
  select q.roll_no, c.dob_hash, r.revision, r.doc
    from unnest($2::text[]) as q(roll_no)
    left join candidates c on c.exam_id = $1 and c.roll_no = q.roll_no
    left join result_rows r on r.exam_id = $1 and r.roll_no = q.roll_no and r.revision = any($3::int[])
   order by q.roll_no, r.revision`;

interface EntryRequest {
  roll: string;
  resolve: (entry: string) => void;
  reject: (error: unknown) => void;
}

/**
 * Read side of the lookup service: the publication gate, the result lookups (identity proof, caches, single-flight),
 * and the QR verification. Everything here reads only this service's own projections.
 */
export class LookupService {
  readonly gate: GateCache;
  readonly guard: RedisGuard;
  readonly limiter: RateLimiter;
  private readonly bodies: LruTtl<string>;
  private readonly rolls = new LruTtl<string | null>(50_000, 60_000);
  private readonly examNames = new LruTtl<string | null>(1_000, 60_000);
  private readonly flights = new SingleFlight();
  private readonly pendingEntries = new Map<string, EntryRequest[]>();
  private readonly marked = new LruTtl<number>(1_000, 120_000);
  /** notice board JSON per exam, valid for 2 s and only while the set of visible revisions is the one it was built for */
  private readonly notices = new LruTtl<{ key: string; body: string }>(1_000, 2_000);
  /** results-page statistics JSON per (exam, highest visible revision), valid for 5 s; only ever filled while the gate is open */
  private readonly statsBodies = new LruTtl<string>(1_000, 5_000);
  private readonly bodyTtlMs: number;

  constructor(readonly d: LookupDeps) {
    this.guard = new RedisGuard(d.redis);
    this.gate = new GateCache((examId) => this.loadRevisions(examId), envInt('LOOKUP_GATE_TTL_MS', 500));
    this.bodyTtlMs = envInt('LOOKUP_LRU_TTL_MS', 5_000);
    this.bodies = new LruTtl<string>(envInt('LOOKUP_LRU_MAX', 50_000), this.bodyTtlMs);
    this.limiter = new RateLimiter(this.guard, {
      ipPerMin: envInt('LOOKUP_RATE_IP_PER_MIN', DEFAULT_RATES.ipPerMin),
      checkinPerMin: envInt('LOOKUP_RATE_CHECKIN_PER_MIN', DEFAULT_RATES.checkinPerMin),
      failLimit: envInt('LOOKUP_RATE_FAIL_LIMIT', DEFAULT_RATES.failLimit),
      failWindowSec: envInt('LOOKUP_RATE_FAIL_WINDOW_SEC', DEFAULT_RATES.failWindowSec),
    });
  }

  /* ------------------------------------------------------------------ the gate */

  private async loadRevisions(examId: string): Promise<GateRevision[]> {
    const { rows } = await this.d.pool.query({ name: 'lk_revisions', text: `select revision, kind, status, publish_at, reason, key_version, spec_version, count, changed_count from result_revisions where exam_id = $1 order by revision`, values: [examId] });
    return rows.map((r) => ({
      revision: r.revision,
      kind: r.kind,
      status: r.status,
      publishAtMs: r.publish_at ? (r.publish_at as Date).getTime() : null,
      reason: r.reason,
      keyVersion: r.key_version,
      specVersion: r.spec_version,
      count: r.count,
      changedCount: r.changed_count,
    }));
  }

  /** The exam clock is read on EVERY call: this is what makes all replicas cross the announced minute together. */
  async gateNow(examId: string): Promise<GateView> {
    const nowMs = this.d.clock.nowMs(examId);
    const revs = await this.gate.get(examId);
    const vis = visibleRevisions(revs, nowMs);
    return { revs, nowMs, vis, vkey: visibleKey(vis) };
  }

  async status(examId: string): Promise<ResultsStatus> {
    const g = await this.gateNow(examId);
    return resultsStatus(g.revs, g.nowMs);
  }

  /**
   * JSON body of the public notice board feed: the visible revisions, newest first (nothing before the first minute). Cached in-process
   * for 2 s per exam, keyed by the visible revision set (its highest member is the "highest visible revision"), so the instant a
   * correction becomes visible the old body is not served any more, and the gate itself is still evaluated on every call.
   */
  async notifications(examId: string): Promise<string> {
    const g = await this.gateNow(examId);
    const hit = this.notices.get(examId);
    if (hit && hit.key === g.vkey) return hit.body;
    const body = JSON.stringify({ items: noticeItems(g.revs, g.nowMs) });
    this.notices.set(examId, { key: g.vkey, body });
    return body;
  }

  /**
   * JSON body of GET /results/stats: the statistics of the HIGHEST VISIBLE revision. Gate first (before the minute: not_yet and nothing
   * at all is read, built or cached), then an in-process cache of 5 s keyed by (exam, highest visible revision), then one primary-key
   * read of the stored statistics (computed when the revision became READY). The gate is evaluated on every call; the cache only
   * decides whether the serialised body has to be rebuilt.
   */
  async stats(examId: string): Promise<{ kind: 'not_yet'; publishAt: string | null } | { kind: 'ok'; body: string }> {
    const g = await this.gateNow(examId);
    if (g.vis.length === 0) return this.notYet(g);
    const top = g.vis[g.vis.length - 1]!;
    const key = `${examId}:${top.revision}`;
    let body = this.statsBodies.get(key);
    if (body === undefined) {
      body = await this.flights.run(`stats:${key}`, async () => {
        const stats = await this.revisionStats(examId, top.revision);
        return JSON.stringify({ revision: top.revision, publishedAt: new Date(top.publishAtMs!).toISOString(), ...stats });
      });
      this.statsBodies.set(key, body);
    }
    return { kind: 'ok', body };
  }

  /** One primary-key read. If the row is not there (the READY transaction could not build it) derive it from the rows, once and idempotently. */
  private async revisionStats(examId: string, revision: number): Promise<StatsDoc> {
    const hit = (await this.d.pool.query({ name: 'lk_stats', text: `select stats from result_revision_stats where exam_id = $1 and revision = $2`, values: [examId, revision] })).rows[0];
    if (hit) return hit.stats as StatsDoc;
    const doc = await computeStats(this.d.pool, examId, revision);
    // best effort and bounded: a rebuild may hold the rows locked, and a request must never wait for that
    void withTx(this.d.pool, async (tx) => {
      await tx.query(`set local lock_timeout = '1500ms'`);
      await materialiseStats(tx, examId, revision);
    }).catch((e) => this.d.log.debug({ examId, revision, err: (e as Error).message }, 'revision statistics not stored'));
    return doc;
  }

  private notYet(g: GateView): { kind: 'not_yet'; publishAt: string | null } {
    return { kind: 'not_yet', publishAt: iso(nextPublishAtMs(g.revs, g.nowMs)) };
  }

  /* ------------------------------------------------------------------ result lookups */

  /** Public lookup: roll number + date of birth. Order matters: gate, then abuse limits, then identity. */
  async lookupPublic(examId: string, rollNo: string, dob: string, ip: string): Promise<ResultOutcome> {
    const g = await this.gateNow(examId);
    if (g.vis.length === 0) return this.notYet(g);
    if (!(await this.limiter.allowIp(ip)) || this.limiter.isLocked(examId, rollNo)) return { kind: 'rate_limited' };
    const e = await this.entry(examId, rollNo, g);
    if (!checkDob(this.d.qrSecret, rollNo, dob, e.hash)) {
      await this.limiter.recordFailure(examId, rollNo);
      return { kind: 'not_found' };
    }
    return e.kind === 'R' ? { kind: 'ok', body: e.body } : { kind: 'no_result' };
  }

  /** Candidate lookup: the JWT subject is the proof of identity, no DOB needed, only their own roll number is ever read. */
  async lookupCandidate(examId: string, candidateId: string): Promise<ResultOutcome> {
    const g = await this.gateNow(examId);
    if (g.vis.length === 0) return this.notYet(g);
    const roll = await this.rollOfCandidate(examId, candidateId, g.vis);
    if (!roll) return { kind: 'not_found' };
    const e = await this.entry(examId, roll, g);
    return e.kind === 'R' ? { kind: 'ok', body: e.body } : { kind: 'no_result' };
  }

  /** The visible documents of one roll number, oldest revision first (helpdesk answers). Empty while the gate is closed. */
  async visibleDocs(examId: string, rollNo: string): Promise<Array<{ rev: GateRevision; doc: ResultDoc }>> {
    const g = await this.gateNow(examId);
    if (g.vis.length === 0) return [];
    const { rows } = await this.d.pool.query(`select revision, doc from result_rows where exam_id = $1 and roll_no = $2 and revision = any($3::int[]) order by revision`, [examId, rollNo, g.vis.map((v) => v.revision)]);
    const byRev = new Map<number, ResultDoc>(rows.map((r) => [r.revision as number, r.doc as ResultDoc]));
    if (!byRev.has(g.vis[g.vis.length - 1]!.revision)) return [];
    return g.vis.filter((v) => byRev.has(v.revision)).map((v) => ({ rev: v, doc: byRev.get(v.revision)! }));
  }

  private async rollOfCandidate(examId: string, candidateId: string, vis: GateRevision[]): Promise<string | null> {
    const k = `${examId}:${candidateId}`;
    const hit = this.rolls.get(k);
    if (hit !== undefined) return hit;
    let roll: string | null = (await this.d.pool.query({ name: 'lk_roll_of_candidate', text: `select roll_no from candidates where exam_id = $1 and candidate_id = $2`, values: [examId, candidateId] })).rows[0]?.roll_no ?? null;
    if (!roll) {
      roll = (await this.d.pool.query({ name: 'lk_roll_of_result', text: `select roll_no from result_rows where exam_id = $1 and revision = any($2::int[]) and candidate_id = $3 limit 1`, values: [examId, vis.map((v) => v.revision), candidateId] })).rows[0]?.roll_no ?? null;
    }
    this.rolls.set(k, roll, roll ? 60_000 : 5_000);
    return roll;
  }

  /**
   * Hot path: in-process LRU -> Redis GET -> a batched indexed query on a miss. Callers only get here after the gate opens.
   * The cache key carries the visible revision set, so a correction or a withdrawal uses a different cache entry.
   */
  private async entry(examId: string, roll: string, g: GateView): Promise<Entry> {
    const key = `res:${examId}:${roll}:${g.vkey}`;
    const local = this.bodies.get(key);
    if (local !== undefined) return parseEntry(local);
    const s = await this.flights.run(key, async () => {
      const cached = await this.guard.run((r) => r.get(key));
      if (cached) return cached;
      const built = await this.queueEntry(examId, roll, g);
      const ttl = built.charCodeAt(0) === 45 ? 10 : 60;
      // resvk:<exam> records which visible-revision sets have cache entries (LOOK-1 inspects it); one refresh per set and ~20 s is enough
      const markKey = `${examId}:${g.vkey}`;
      const t = Date.now();
      const mark = (this.marked.get(markKey) ?? 0) + 20_000 < t;
      if (mark) this.marked.set(markKey, t);
      void this.guard.run(async (r) => {
        if (mark) await r.multi().set(key, built, 'EX', ttl).zadd(`resvk:${examId}`, t + 80_000, g.vkey).expire(`resvk:${examId}`, 120).exec();
        else await r.set(key, built, 'EX', ttl);
        return true;
      }).then((cached) => {
        // A circuit skip or timeout must not suppress the revision marker on the next successful cache fill.
        if (mark && cached !== true && this.marked.get(markKey) === t) this.marked.delete(markKey);
      });
      return built;
    });
    this.bodies.set(key, s, s.charCodeAt(0) === 45 ? Math.min(10_000, this.bodyTtlMs) : this.bodyTtlMs);
    return parseEntry(s);
  }

  /** Group same-exam cold misses for one visible revision set before acquiring a connection. */
  private queueEntry(examId: string, roll: string, gate: GateView): Promise<string> {
    const key = `${examId}:${gate.vkey}`;
    return new Promise((resolve, reject) => {
      const existing = this.pendingEntries.get(key);
      if (existing) {
        existing.push({ roll, resolve, reject });
        return;
      }
      const batch = [{ roll, resolve, reject }];
      this.pendingEntries.set(key, batch);
      setImmediate(() => {
        this.pendingEntries.delete(key);
        void this.loadEntries(examId, gate.vis, batch);
      });
    });
  }

  private async loadEntries(examId: string, visible: GateRevision[], batch: EntryRequest[]): Promise<void> {
    const revisions = visible.map((revision) => revision.revision);
    const latest = revisions[revisions.length - 1]!;
    // Bound each query and release its connection before reading the next chunk.
    const batchSize = 64;
    for (let offset = 0; offset < batch.length; offset += batchSize) {
      const requests = batch.slice(offset, offset + batchSize);
      try {
        const { rows } = await this.d.pool.query<{ roll_no: string; dob_hash: string | null; revision: number | null; doc: ResultDoc | null }>({
          name: 'lk_entries',
          text: Q_ENTRY,
          values: [examId, requests.map(({ roll }) => roll), revisions],
        });
        const byRoll = new Map<string, typeof rows>();
        for (const row of rows) {
          const matching = byRoll.get(row.roll_no);
          if (matching) matching.push(row);
          else byRoll.set(row.roll_no, [row]);
        }
        for (const request of requests) {
          const matching = byRoll.get(request.roll) ?? [];
          const hash = matching[0]?.dob_hash ?? null;
          const documents = new Map(matching.map(({ revision, doc }) => [revision, doc]));
          if (!documents.get(latest)) {
            request.resolve(hash === null ? '-' : `N${hash}`);
            continue;
          }
          const entries = visible.flatMap((rev) => {
            const doc = documents.get(rev.revision);
            return doc ? [{ rev, doc }] : [];
          });
          request.resolve(`R${hash ?? ZERO_HASH}${JSON.stringify(buildLookupBody(request.roll, entries))}`);
        }
      } catch (error) {
        for (const request of requests) request.reject(error);
      }
    }
  }

  /* ------------------------------------------------------------------ QR verification */

  private async examName(examId: string): Promise<string | null> {
    const hit = this.examNames.get(examId);
    if (hit !== undefined) return hit;
    const name: string | null = (await this.d.pool.query({ name: 'lk_exam_name', text: `select name from exams where exam_id = $1`, values: [examId] })).rows[0]?.name ?? null;
    this.examNames.set(examId, name, name ? 60_000 : 2_000);
    return name;
  }

  /** JSON body for GET /verify/:token. No personal data; a bad signature and a not-yet-projected token look the same. */
  async verify(token: string): Promise<string> {
    const unknown = JSON.stringify(UNKNOWN_TOKEN);
    const claims = verifyToken(this.d.qrSecret, token);
    if (!claims) return unknown;
    const key = `verify:${token}`;
    const cached = await this.guard.run((r) => r.hget(key, 'body'));
    if (cached) return cached;
    // the token carries no exam id; if two exams ever share one (ids repeat in seeded data) the most recent change wins
    const { rows } = await this.d.pool.query({
      name: 'lk_verify',
      text: `select exam_id, candidate_id, version, status, issued_at, invalidated_at, superseded_at, reason, centre_name, district, shift_label, shift_date, shift_start, rev
         from card_versions where token = $1 order by rev desc limit 1`,
      values: [token],
    });
    const r = rows[0];
    if (!r) return unknown;
    // defence in depth: the token must be bound to the very candidate and version of the row it matched
    if (String(r.candidate_id).toLowerCase() !== claims.candidateId || r.version !== claims.version) {
      this.d.log.warn({ token: token.slice(0, 8) }, 'verified token does not match its card row');
      return unknown;
    }
    const row: VerifyRow = {
      version: r.version,
      status: r.status,
      issuedAtMs: r.issued_at ? r.issued_at.getTime() : null,
      invalidatedAtMs: r.invalidated_at ? r.invalidated_at.getTime() : null,
      supersededAtMs: r.superseded_at ? r.superseded_at.getTime() : null,
      reason: r.reason,
      centreName: r.centre_name,
      district: r.district,
      shiftLabel: r.shift_label,
      shiftDate: r.shift_date,
      shiftStart: r.shift_start,
    };
    const body = JSON.stringify(buildVerifyBody(row, await this.examName(r.exam_id)));
    void this.guard.run((rd) => rd.eval(PUT_IF_NEWER, 1, key, String(r.rev), body, '5000'));
    return body;
  }
}
