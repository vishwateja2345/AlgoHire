import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { EVENTS_EXCHANGE, JOBS_EXCHANGE, postId, rollNoOf } from '@ph/contracts';
import { FakeClock, Rng, createHttpApp, createLogger, createTestDb, loadConfig, setRuntime, signToken, withTx } from '@ph/kernel';
import type { Pool, TestDb } from '@ph/kernel';
import { handleInput } from '../../services/results/handlers';
import { TUNING } from '../../services/results/env';
import type { LedgerEvent, Remotes, ResultsEnv } from '../../services/results/env';
import { publishDue } from '../../services/results/publisher';
import { requestRevision } from '../../services/results/revisions';
import { routes } from '../../services/results/routes';
import { runStageJob } from '../../services/results/stage';

/**
 * Test harness for the results service: a real Postgres (real migrations, triggers included), the real handlers, routes,
 * staging job and publisher, with the neighbours replaced by in-memory fakes: a ledger that records every event in order,
 * scoring / scanning coverage objects, and a "lookup" that acknowledges a revision once it has received every row.
 */

export const T_PUBLISH = '2026-12-12T04:30:00.000Z';

export interface SeedCandidate {
  candidateId: string;
  rollNo: string;
  name: string;
  dob: string;
  postPrefs: string[];
  submittedAt: string;
  shift: number;
  raw: number;
  normalised: number;
  wrong: number;
}

export interface ScoringCoverage {
  latestKeyVersion: number | null;
  finalKeyVersion: number | null;
  finalIsLatest: boolean;
  eligibleSheets: number;
  scoredAtLatest: number;
  pendingScoring: number;
  ineligible: number;
  runs: { running: number };
  latestNormRun: { id: string; keyVersion: number; specVersion: number; final: boolean; inputDigest: string; state: string; eligible: number } | null;
  currentInputDigest: string;
  upToDate: boolean;
}

export class Harness {
  readonly clock = new FakeClock(Date.parse('2026-12-05T04:30:00Z'));
  readonly log = createLogger('results-test', 'test', 'silent');
  readonly ledger: LedgerEvent[] = [];
  readonly jobs: Array<{ examId: string; revision: number }> = [];
  scoring: unknown = null;
  scanning: unknown = { complete: true, reasons: [] };
  scoringError: Error | null = null;
  scanningError: Error | null = null;
  ledgerError: Error | null = null;
  ledgerCalls = 0;
  private seq = 0;
  private server?: Server;
  baseUrl = '';
  readonly cfg = loadConfig('results', 8109, { database: false });
  readonly remotes: Remotes;
  env!: ResultsEnv;

  constructor(
    readonly db: TestDb,
    readonly examId: string,
  ) {
    this.remotes = {
      scoringCoverage: async () => {
        if (this.scoringError) throw this.scoringError;
        return structuredClone(this.scoring);
      },
      scanningCoverage: async () => {
        if (this.scanningError) throw this.scanningError;
        return structuredClone(this.scanning);
      },
      ledgerEvents: async (examId, types, afterSeq, limit) => {
        this.ledgerCalls++;
        if (this.ledgerError) throw this.ledgerError;
        const events = this.ledger.filter((e) => e.examId === examId && e.seq > afterSeq && types.includes(e.type)).slice(0, limit);
        return { events: structuredClone(events), nextAfterSeq: events.length ? events[events.length - 1]!.seq : afterSeq };
      },
    };
    this.env = { pool: db.pool, clock: this.clock, log: this.log, remotes: this.remotes };
    setRuntime({ service: 'results', instance: 'results@test', clock: this.clock });
  }

  static async create(examId: string, db?: TestDb): Promise<Harness> {
    return new Harness(db ?? (await createTestDb('results')), examId);
  }

  now(): Date {
    return this.clock.now(this.examId);
  }
  nowIso(): string {
    return this.clock.iso(this.examId);
  }
  advance(ms: number): void {
    this.clock.advance(ms, this.examId);
  }
  /** exam clock to an absolute instant */
  setNow(iso: string): void {
    this.clock.advance(Date.parse(iso) - this.clock.nowMs(this.examId), this.examId);
  }

  /* ------------------------------------------------------------ event delivery (with the kernel's inbox semantics) */

  envelope(type: string, payload: unknown, at?: string, id: string = randomUUID()) {
    return { id, type, version: 1, examId: this.examId, occurredAt: at ?? this.nowIso(), producer: 'test', traceId: 't', payload };
  }

  /** Delivers one event to the results consumer in one transaction with an inbox row (a repeated id is a no-op) and records it in the ledger. */
  async deliver(type: string, payload: unknown, opts: { at?: string; id?: string; record?: boolean } = {}): Promise<string> {
    const env = this.envelope(type, payload, opts.at, opts.id);
    await withTx(this.db.pool, async (tx) => {
      const ins = await tx.query(`insert into inbox (consumer, message_id) values ('q.results.inputs', $1) on conflict do nothing`, [env.id]);
      if (ins.rowCount === 0) return;
      await handleInput(this.env, env as never, tx);
    });
    if (opts.record !== false) this.record(env);
    return env.id;
  }

  record(e: { id: string; type: string; examId: string; occurredAt: string; payload: unknown }): void {
    this.ledger.push({ seq: ++this.seq, id: e.id, type: e.type, examId: e.examId, occurredAt: e.occurredAt, payload: structuredClone(e.payload) });
  }

  /** Moves this exam's new outbox rows to the ledger (events) or the job list (jobs), like the relay + ledger consumer would. */
  async relay(): Promise<{ events: LedgerEvent[]; jobs: Array<{ examId: string; revision: number }> }> {
    const { rows } = await this.db.pool.query(`select seq, exchange, body from outbox where published_at is null and body->>'examId' = $1 order by seq`, [this.examId]);
    const events: LedgerEvent[] = [];
    const jobs: Array<{ examId: string; revision: number }> = [];
    for (const r of rows) {
      if (r.exchange === EVENTS_EXCHANGE) {
        this.record(r.body);
        events.push(this.ledger[this.ledger.length - 1]!);
      } else if (r.exchange === JOBS_EXCHANGE) {
        jobs.push({ examId: r.body.examId, revision: r.body.payload.revision });
      }
    }
    await this.db.pool.query(`update outbox set published_at = now() where seq = any($1::bigint[])`, [rows.map((r) => r.seq)]);
    this.jobs.push(...jobs);
    return { events, jobs };
  }

  /** Runs every queued stage job (as the worker would) and relays what it emitted. */
  async runJobs(): Promise<void> {
    await this.relay();
    while (this.jobs.length) {
      const j = this.jobs.shift()!;
      await runStageJob(this.env, j.examId, j.revision);
      await this.relay();
    }
  }

  eventsOf(type: string, filter?: (p: any) => boolean): LedgerEvent[] {
    return this.ledger.filter((e) => e.examId === this.examId && e.type === type && (!filter || filter(e.payload)));
  }

  /**
   * Plays the lookup service: it has received `result.revision_staged` and every `result.rows` page of the revision
   * (counting distinct roll numbers, like the real projection) and only then acknowledges with lookup.revision_ready.
   */
  async lookupAcknowledges(revision: number): Promise<{ received: number; count: number }> {
    await this.relay();
    const staged = this.eventsOf('result.revision_staged', (p) => p.revision === revision)[0];
    if (!staged) throw new Error(`lookup has not seen revision ${revision} staged`);
    const rolls = new Set<string>();
    for (const e of this.eventsOf('result.rows', (p) => p.revision === revision)) for (const i of e.payload.items) rolls.add(i.rollNo);
    const count = staged.payload.count as number;
    if (rolls.size !== count) throw new Error(`lookup holds ${rolls.size} of ${count} rows`);
    await this.deliver('lookup.revision_ready', { revision, count, digest: staged.payload.digest }, { record: true });
    return { received: rolls.size, count };
  }

  /* ------------------------------------------------------------ seeding */

  /** Deterministic candidates with plenty of ties: marks drawn from few values, few distinct birth dates. */
  makeCandidates(n: number, seed = 'seed'): SeedCandidate[] {
    const rng = new Rng(seed);
    const dobs = ['1996-03-01', '1998-07-19', '1999-01-05', '2000-10-10', '2002-02-02'];
    const out: SeedCandidate[] = [];
    for (let i = 1; i <= n; i++) {
      const prefs = new Set<string>();
      const want = rng.int(1, 3);
      while (prefs.size < want) prefs.add(postId(rng.int(1, 3), rng.int(1, 2)));
      const normalised = rng.int(60, 75) * 100 + rng.pick([0, 25, 50]);
      out.push({
        candidateId: `cand-${String(i).padStart(5, '0')}`,
        rollNo: rollNoOf(i),
        name: `Candidate ${i}`,
        dob: rng.pick(dobs),
        postPrefs: [...prefs],
        submittedAt: new Date(Date.UTC(2026, 9, 1, 10, 0, 0) + rng.int(0, 5) * 3_600_000).toISOString(),
        shift: 1 + (i % 3),
        raw: normalised,
        normalised,
        wrong: rng.int(0, 4),
      });
    }
    return out;
  }

  async deliverCandidates(cs: SeedCandidate[]): Promise<void> {
    for (let i = 0; i < cs.length; i += 500) {
      await this.deliver('application.completed', {
        items: cs.slice(i, i + 500).map((c) => ({
          candidateId: c.candidateId,
          rollNo: c.rollNo,
          name: c.name,
          dob: c.dob,
          phone: '+910000000000',
          email: 'x@example.test',
          category: 'GEN',
          needs: { groundFloor: false, scribe: false },
          districtPrefs: ['D01'],
          postPrefs: c.postPrefs,
          submittedAt: c.submittedAt,
          photo: { key: 'k', version: 1, sha256: 'x' },
          waived: false,
        })),
      });
    }
  }

  async deliverPosts(vacancies: Record<string, number>, deptNames: Record<string, string> = {}): Promise<void> {
    await this.deliver('post.defined', {
      items: Object.entries(vacancies).map(([pid, v]) => {
        const deptId = pid.replace(/-P\d+$/, '');
        return { postId: pid, deptId, deptName: deptNames[deptId] ?? `Department ${deptId}`, title: `Post ${pid}`, vacancies: v };
      }),
    });
  }

  markItem(c: SeedCandidate, run: { keyVersion: number; specVersion: number }, explain: unknown = null) {
    return {
      candidateId: c.candidateId,
      rollNo: c.rollNo,
      shift: c.shift,
      sheetId: `sheet-${c.candidateId}`,
      imageKey: `exam/${c.rollNo}.png`,
      imageSha256: 'f'.repeat(64),
      rawX100: c.raw,
      correct: Math.floor(c.raw / 100),
      wrong: c.wrong,
      blank: 0,
      bonus: 0,
      normalisedX100: c.normalised,
      explain,
    };
  }

  /** norm.completed + marks.published (pages of <= 500) for a run, in the given order (marks first stresses reordering). */
  async deliverNormRun(
    runId: string,
    cs: SeedCandidate[],
    o: { keyVersion?: number; specVersion?: number; final?: boolean; inputDigest?: string; explain?: (c: SeedCandidate) => unknown; marksFirst?: boolean } = {},
  ): Promise<void> {
    const keyVersion = o.keyVersion ?? 2;
    const specVersion = o.specVersion ?? 1;
    const complete = () =>
      this.deliver('norm.completed', {
        normRunId: runId,
        keyVersion,
        specVersion,
        final: o.final ?? true,
        inputDigest: o.inputDigest ?? `digest-${runId}`,
        eligible: cs.length,
        stats: { overall: { n: cs.length, mean: 6800, sd: 500 }, shifts: { '1': { n: 1, mean: 1, sd: 1 }, '2': { n: 1, mean: 1, sd: 1 }, '3': { n: 1, mean: 1, sd: 1 } } },
      });
    const pages = async () => {
      for (let i = 0; i < cs.length; i += 500) {
        await this.deliver('marks.published', { normRunId: runId, keyVersion, specVersion, final: o.final ?? true, items: cs.slice(i, i + 500).map((c) => this.markItem(c, { keyVersion, specVersion }, o.explain ? o.explain(c) : null)) });
      }
    };
    if (o.marksFirst) {
      await pages();
      await complete();
    } else {
      await complete();
      await pages();
    }
  }

  async finaliseKey(version: number): Promise<void> {
    await this.deliver('key.version_published', {
      version,
      status: version === 1 ? 'PROVISIONAL' : 'REVISED',
      basedOn: version === 1 ? null : version - 1,
      shifts: {},
      changes: [],
      reason: 'test',
      publishedAt: this.nowIso(),
    });
    await this.deliver('key.finalised', { version, finalisedAt: this.nowIso() });
  }

  /** Makes the fake scoring service report the given run as final, done and fresh. */
  scoringSays(runId: string, eligible: number, o: Partial<ScoringCoverage> & { keyVersion?: number; specVersion?: number; digest?: string } = {}): void {
    const keyVersion = o.keyVersion ?? 2;
    const digest = o.digest ?? `digest-${runId}`;
    this.scoring = {
      latestKeyVersion: keyVersion,
      finalKeyVersion: keyVersion,
      finalIsLatest: true,
      eligibleSheets: eligible,
      scoredAtLatest: eligible,
      pendingScoring: 0,
      ineligible: 0,
      runs: { running: 0 },
      latestNormRun: { id: runId, keyVersion, specVersion: o.specVersion ?? 1, final: true, inputDigest: digest, state: 'DONE', eligible },
      currentInputDigest: digest,
      upToDate: true,
      ...o,
    } satisfies ScoringCoverage;
  }

  /** Everything a first publication needs: candidates, posts, a final key, one final run, healthy neighbours. */
  async seedExam(o: { candidates?: number; vacancies?: Record<string, number>; seed?: string; runId?: string } = {}): Promise<{ cs: SeedCandidate[]; runId: string }> {
    const cs = this.makeCandidates(o.candidates ?? 40, o.seed ?? 'seed');
    const runId = o.runId ?? 'run-1';
    await this.deliverCandidates(cs);
    await this.deliverPosts(o.vacancies ?? { [postId(1, 1)]: 3, [postId(1, 2)]: 2, [postId(2, 1)]: 2, [postId(2, 2)]: 1, [postId(3, 1)]: 2, [postId(3, 2)]: 1 });
    await this.finaliseKey(2);
    await this.deliverNormRun(runId, cs);
    this.scoringSays(runId, cs.length);
    return { cs, runId };
  }

  /* ------------------------------------------------------------ http */

  async startHttp(): Promise<void> {
    const app = createHttpApp({ cfg: this.cfg, routes: routes(this.env), pool: this.db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
    await new Promise<void>((resolve) => {
      this.server = app.listen(0, '127.0.0.1', () => resolve());
    });
    this.baseUrl = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stopHttp(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  token(role: string, sub = `${role}-1`, extra: Record<string, string> = {}): string {
    return signToken({ sub, role: role as never, ...extra }, this.cfg.jwtSecret);
  }

  async http(method: string, path: string, o: { role?: string; body?: unknown; headers?: Record<string, string>; token?: string } = {}): Promise<{ status: number; body: any; headers: Headers }> {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    const token = o.token ?? (o.role ? this.token(o.role) : undefined);
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(this.baseUrl + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  url(p: string): string {
    return `/api/v1/exams/${this.examId}/results${p}`;
  }

  /** Asks for a revision as the results officer would. */
  ask(o: { publishAt?: string; reason?: string | null; normRunId?: string | null; idempotencyKey?: string | null } = {}) {
    return requestRevision(this.env, { examId: this.examId, normRunId: o.normRunId ?? null, publishAt: o.publishAt ?? T_PUBLISH, reason: o.reason ?? null, actor: 'officer-1', idempotencyKey: o.idempotencyKey ?? null });
  }

  /** Revision 1: staged, acknowledged by lookup, recorded as published at its minute. */
  async publishFirst(publishAt = T_PUBLISH): Promise<void> {
    const out = await this.ask({ publishAt });
    if (out.kind !== 'created') throw new Error(`blocked: ${out.preflight.blockers.join('; ')}`);
    await this.runJobs();
    await this.lookupAcknowledges(out.revision.revision);
    this.setNow(publishAt);
    const r = await publishDue(this.env, { examId: this.examId });
    if (r.published.length !== 1) throw new Error(`expected one publication, got ${JSON.stringify(r)}`);
    await this.relay();
  }

  /** A correction (shift 2 lost 4 marks) staged, acknowledged and published "now". Returns the corrected candidates. */
  async publishCorrection(cs: SeedCandidate[], reason = 'Shift 2 normalisation parameters were wrong', runId = 'run-2'): Promise<SeedCandidate[]> {
    const cs2 = corrected(cs);
    await this.deliverNormRun(runId, cs2, { specVersion: 2, explain: explainFor });
    this.scoringSays(runId, cs2.length, { specVersion: 2 });
    const out = await this.ask({ publishAt: this.nowIso(), reason });
    if (out.kind !== 'created') throw new Error(`blocked: ${out.preflight.blockers.join('; ')}`);
    await this.runJobs();
    await this.lookupAcknowledges(out.revision.revision);
    const r = await publishDue(this.env, { examId: this.examId });
    if (r.published.length !== 1) throw new Error(`expected one publication, got ${JSON.stringify(r)}`);
    await this.relay();
    return cs2;
  }

  /** One tick of the publisher for this exam. */
  publishTick() {
    return publishDue(this.env, { examId: this.examId });
  }

  async count(table: string, where = '', params: unknown[] = []): Promise<number> {
    return (await this.db.pool.query(`select count(*)::int as n from ${table} where exam_id = $1 ${where}`, [this.examId, ...params])).rows[0].n;
  }
}

/** Independent reference for the merit order (plain loops, no shared code with the domain module). */
export function referenceMerit(cs: SeedCandidate[]): Array<{ rollNo: string; rank: number; position: number }> {
  const sorted = [...cs].sort((a, b) => {
    if (a.normalised !== b.normalised) return b.normalised - a.normalised;
    if (a.wrong !== b.wrong) return a.wrong - b.wrong;
    if (a.dob !== b.dob) return a.dob < b.dob ? -1 : 1;
    if (a.submittedAt !== b.submittedAt) return a.submittedAt < b.submittedAt ? -1 : 1;
    return a.rollNo < b.rollNo ? -1 : 1;
  });
  return sorted.map((c, i) => ({
    rollNo: c.rollNo,
    position: i + 1,
    rank: 1 + cs.filter((o) => o.normalised > c.normalised || (o.normalised === c.normalised && (o.wrong < c.wrong || (o.wrong === c.wrong && o.dob < c.dob)))).length,
  }));
}

/** Independent reference for serial dictatorship: walk the order, take the first preferred post with room. */
export function referenceSelection(order: SeedCandidate[], vacancies: Record<string, number>): Map<string, string> {
  const left = { ...vacancies };
  const out = new Map<string, string>();
  for (const c of order) {
    const p = c.postPrefs.find((x) => (left[x] ?? 0) > 0);
    if (p) {
      left[p]!--;
      out.set(c.rollNo, p);
    }
  }
  return out;
}

export function setSmallPages(rows = 10, pagesPerTx = 2): () => void {
  const old = { pageRows: TUNING.pageRows, pagesPerTx: TUNING.pagesPerTx };
  TUNING.pageRows = rows;
  TUNING.pagesPerTx = pagesPerTx;
  return () => Object.assign(TUNING, old);
}

export const VAC = { [postId(1, 1)]: 3, [postId(1, 2)]: 2, [postId(2, 1)]: 2, [postId(2, 2)]: 1, [postId(3, 1)]: 2, [postId(3, 2)]: 1 };

/** A correction: shift 2's normalisation was wrong, so its candidates lose 4 marks; they also get an explanation. */
export const SHIFT2_DROP = 400;
export function corrected(cs: SeedCandidate[]): SeedCandidate[] {
  return cs.map((c) => (c.shift === 2 ? { ...c, normalised: c.normalised - SHIFT2_DROP } : c));
}
export const explainFor = (c: SeedCandidate) =>
  c.shift === 2
    ? { prev: { keyVersion: 2, specVersion: 1, rawX100: c.raw, normalisedX100: c.normalised + SHIFT2_DROP }, rawDeltaX100: 0, normalisedDeltaX100: -SHIFT2_DROP, reasons: [], normalisation: null }
    : null;

/**
 * A pool whose N-th promise-style `connect()` (the one every `withTx` and the staging lock make) fails as if the worker
 * had been killed at that moment. `pool.query` and callback-style connects pass straight through (and are not counted).
 */
export function killedAtConnect(pool: Pool, n: number): { pool: Pool; opened: () => number } {
  let opened = 0;
  const proxy = new Proxy(pool, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (prop === 'connect') {
        return (...args: unknown[]) => {
          if (args.length) return (target.connect as (...a: unknown[]) => unknown)(...args);
          opened++;
          return opened === n ? Promise.reject(new Error('worker killed')) : target.connect();
        };
      }
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { pool: proxy, opened: () => opened };
}
