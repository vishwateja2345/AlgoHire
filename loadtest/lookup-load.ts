import http from 'node:http';
import os from 'node:os';
import { fork, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SERVICE_PORTS, serviceUrl } from '@ph/contracts';
import { Rng, sleep } from '@ph/kernel';
import { Stack, until } from '../scenarios/lib/http';
import { detectKnee } from './knee';
import type { Knee } from './knee';
import { adhocCtx, configureCampaign, createWorld, defineDepartments, examNowMs, finaliseKey, finalNormalisation, mintRoles, patientStack, stageRevision, waitCampaignComplete, waitPublished, windowFor } from '../scenarios/lib/pubworld';
import type { World } from '../scenarios/lib/pubworld';

/**
 * Load test of the public result lookup (the "20 lakh visitors in the first hour" problem), scaled down to one machine.
 *
 *   node dist/loadtest/lookup-load.js [--exam <examId> | --build <candidates>] [--target lookup|gateway|edge] [options]
 *   make loadtest exam=<examId>            (or: make loadtest build=1000)
 *   docs/loadtest.md has the method, the measured numbers and the extrapolation to 20 lakh lookups in the first hour.
 *
 * What it does, in order (any phase can be skipped with --phases pre,minute,ramp):
 *   fixture  an exam whose revision is staged or published: --exam, or --build N, which runs the real pipeline (seeded applicants, allocation, key,
 *            sheets through the scan-hub simulator, scoring, FINAL normalisation, staged revision, the same world scenario 12 builds) and KEEPS it
 *            (exams are never deleted: reuse it with --exam <printed id>; scenario 12 leaves a published one behind as well). The candidate pool
 *            comes from the demo-only applications export.
 *   pre      BEFORE the announced minute (a published exam's clock is put back to 90 s before it): a constant arrival rate of lookups; every
 *            answer must be a bare 425 and none may carry data. This is the cheapest path: the gate answers before any cache or identity check.
 *   minute   the exam clock is set a few seconds before the minute while the same open-loop load keeps arriving; counts early answers (a result
 *            or an identity verdict before the minute), late 425s, the instant of the first result.
 *   ramp     AFTER the minute: an OPEN-LOOP ramp of arrival rates (requests are issued on a schedule whatever the answers do, so a slow system
 *            builds a queue like a real crowd; a closed loop would politely slow down). Latency is measured from the SCHEDULED instant (no
 *            coordinated omission). Mix: hot rolls (a few popular candidates, in-process cache), cold rolls (a round robin through the whole pool:
 *            Redis, then Postgres after the cache of the pool is emptied before every step) and wrong-DOB lookups (identical 404, never data).
 *   knee     the first step where the system stops keeping up (completion < 95 %, errors > 1 %, p95 > 3 x the baseline, goodput collapse) AND the
 *            next step is as bad (a shared machine has bad seconds: one bad step is noise), the highest rate that still meets the SLO, and the
 *            component that limits it (loadtest/knee.ts): a rate limiter that refuses (429), a saturated
 *            Node process (CPU cores from each /metrics), the generator itself, a slow dependency (round trips of Redis and Postgres sampled beside the
 *            load), or the machine (load average).
 *
 * The generator is open loop in `--workers` processes (default 3; 0 = this process): one Node process generates a few thousand requests a second at
 * most, and on a shared machine its schedule suffers whenever the scheduler leaves it waiting. A step whose generator could not hold the schedule is
 * flagged and says nothing about the system. Connections are pooled (`--sockets`, default 512): the accept queue of a laptop is 128, so an unbounded
 * pool turns a stall of the generator into a storm of new connections.
 *
 * Targets: `lookup` = the lookup service directly, every request from its own source address (X-Forwarded-For): the crowd of the real day.
 * `gateway` = the platform's public edge; one test machine is ONE address there, whose limit is 6,000 requests a minute (and X-Forwarded-For is
 * not believed), so above ~100 requests/s it measures the limiter. `edge` = a private copy of the gateway process started by this script with the
 * per-address limit lifted and the first proxy hop trusted: the full gateway -> lookup path, one source address per request, without touching the
 * shared gateway (needs `node scripts/build.mjs`; under compose raise RATE_LIMIT_PER_MIN on a dedicated stack instead, see docs/operations.md).
 *
 * Options: --rates 50,100,... (requests/s per step)  --seconds 8 (per step)  --warmup 3  --hot 0.8 --hot-set 0.02 --wrong-dob 0.02  --pool 20000
 * --pre-rate 150 --pre-seconds 6  --minute-rate 300 --lead 4  --slo-p99 1000  --max-error 0.01  --past-knee 2 (steps measured after the knee)
 * --workers 3  --sockets 512  --replicas 1 (--target lookup: N-1 extra lookup processes of the same build, round robin: horizontal scaling)
 * --mix-seed N (default: different every run, so that two runs do not lock the same roll numbers with wrong proofs)
 * --flush-cache false  --json <file>  --label <text>. Every option can also be given as LOAD_<NAME> in the environment.
 *
 * The clock of a published fixture is restored at the end. Exit code 0 = ran, 2 = a correctness violation (an early answer, a wrong document).
 */
interface Person {
  rollNo: string;
  dob: string;
}

interface Opts {
  exam?: string;
  build?: number;
  target: 'lookup' | 'gateway' | 'edge';
  base: string;
  rates: number[];
  seconds: number;
  warmupSeconds: number;
  hot: number;
  hotSet: number;
  wrongDob: number;
  pool: number;
  phases: Set<string>;
  preRate: number;
  preSeconds: number;
  minuteRate: number;
  leadSeconds: number;
  sloP99: number;
  maxError: number;
  pastKnee: number;
  maxInflight: number;
  /** keep-alive connections of all generator processes together (the OS accept queue of a laptop is 128: an unbounded pool turns a stall into a connection storm) */
  sockets: number;
  /** generator processes (0 = in this process) */
  workers: number;
  /** extra lookup processes of the same build started next to the running one for this test (--target lookup): replicas share its Redis, Postgres and broker */
  replicas: number;
  /** builds the fixture (--build) */
  seed: number;
  /** the random draws of the traffic mix (default: different every run, so that a second run does not lock the same roll numbers with wrong proofs) */
  mixSeed: number;
  json?: string;
  label: string;
  flushCache: boolean;
}

function parseArgs(argv: string[]): Opts {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(a.slice(2), next);
      i++;
    } else flags.set(a.slice(2), 'true');
  }
  const get = (k: string, d?: string): string | undefined => flags.get(k) ?? process.env[`LOAD_${k.toUpperCase().replace(/-/g, '_')}`] ?? d;
  const num = (k: string, d: number): number => {
    const v = Number(get(k, String(d)));
    if (!Number.isFinite(v) || v < 0) throw new Error(`--${k} must be a non-negative number`);
    return v;
  };
  const target = (get('target', 'lookup') as Opts['target']) ?? 'lookup';
  if (!['lookup', 'gateway', 'edge'].includes(target)) throw new Error('--target must be lookup, gateway or edge');
  const rates = (get('rates', '50,100,200,400,800,1200,1600,2400,3200') as string).split(',').map(Number);
  if (!rates.every((r) => Number.isFinite(r) && r > 0)) throw new Error('--rates must be comma-separated positive numbers (requests per second)');
  const exam = get('exam');
  const build = get('build') !== undefined ? num('build', 0) : undefined;
  if (exam && build) throw new Error('give --exam or --build, not both');
  if (Math.round(num('replicas', 1)) > 1 && target !== 'lookup') throw new Error('--replicas applies to --target lookup (the replicas are extra lookup processes)');
  return {
    exam,
    build: !exam && build === undefined ? 1000 : build,
    target,
    base: (get('base', process.env.BASE_URL ?? 'http://localhost:8080') as string).replace(/\/$/, ''),
    rates,
    seconds: num('seconds', 8),
    warmupSeconds: num('warmup', 3),
    hot: num('hot', 0.8),
    hotSet: num('hot-set', 0.02),
    wrongDob: num('wrong-dob', 0.02),
    pool: num('pool', 20_000),
    phases: new Set((get('phases', 'pre,minute,ramp') as string).split(',').map((s) => s.trim())),
    preRate: num('pre-rate', 150),
    preSeconds: num('pre-seconds', 6),
    minuteRate: num('minute-rate', 300),
    leadSeconds: num('lead', 4),
    sloP99: num('slo-p99', 1000),
    maxError: num('max-error', 0.01),
    pastKnee: num('past-knee', 2),
    maxInflight: num('max-inflight', 6000),
    sockets: Math.max(16, num('sockets', 512)),
    workers: Math.round(num('workers', 3)),
    replicas: Math.max(1, Math.round(num('replicas', 1))),
    seed: num('seed', 7),
    mixSeed: num('mix-seed', Date.now() % 1_000_000),
    json: get('json'),
    label: get('label', '') as string,
    flushCache: get('flush-cache', 'true') !== 'false',
  };
}

/* ------------------------------------------------------------------------------------------------ small helpers */

const pct = (sorted: number[], p: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!);
const r1 = (x: number): number => Math.round(x * 10) / 10;
const visitorAddress = (i: number): string => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${(i & 255) || 1}`;
const errorCodeOf = (body: Buffer): string | undefined => {
  try {
    const j = JSON.parse(body.toString('utf8'));
    const c = j?.error?.code ?? j?.code;
    return typeof c === 'string' ? c.slice(0, 40) : undefined;
  } catch {
    return undefined;
  }
};
// a wrong proof must still be a valid calendar date (a 29 February with another year is not: the service answers 400, not the identical 404)
const wrongDobOf = (dob: string): string => `${dob.slice(0, 4) === '1990' ? '1991' : '1990'}${dob.slice(4) === '-02-29' ? '-02-28' : dob.slice(4)}`;

interface Scrape {
  cpu: number;
  rss: number;
  loopP99: number;
  /** process_start_time_seconds: another value later means the process was restarted in between */
  startedAt: number;
}

async function scrapeCpu(url: string | null): Promise<Scrape | null> {
  if (!url) return null;
  try {
    const text = await (await fetch(`${url}/metrics`, { signal: AbortSignal.timeout(4000) })).text();
    const get = (m: string) => Number(new RegExp(`^${m} ([0-9.eE+-]+)$`, 'm').exec(text)?.[1] ?? NaN);
    const cpu = get('process_cpu_user_seconds_total') + get('process_cpu_system_seconds_total');
    // prom-client resets its event-loop-delay histogram at every scrape: the value read at the end of a step is that step's p99
    return Number.isFinite(cpu) ? { cpu, rss: get('process_resident_memory_bytes'), loopP99: get('nodejs_eventloop_lag_p99_seconds'), startedAt: get('process_start_time_seconds') } : null;
  } catch {
    return null;
  }
}

/**
 * A round trip to a dependency of the lookup path (Redis: the per-address limiter on every request and the result cache; Postgres: the
 * cache miss), sampled every ~50 ms in a separate connection WHILE a step runs. The lookup service bounds every Redis call at 250 ms and
 * trips a 3 s breaker after one slow call, so a slow Redis shows up in the lookup's latency long before any Node process is busy.
 */
interface Rtt {
  n: number;
  p50: number;
  p99: number;
  max: number;
}

class Probe {
  private stopped = true;
  private loop: Promise<void> | null = null;
  private samples: number[] = [];

  constructor(
    readonly name: string,
    private readonly ping: () => Promise<void>,
    private readonly close: () => Promise<void>,
  ) {}

  begin(): void {
    this.samples = [];
    this.stopped = false;
    this.loop = (async () => {
      while (!this.stopped) {
        const t0 = performance.now();
        await this.ping().then(
          () => this.samples.push(performance.now() - t0),
          () => this.samples.push(2000),
        );
        await sleep(50);
      }
    })();
  }

  async end(): Promise<Rtt | null> {
    this.stopped = true;
    await this.loop;
    const s = [...this.samples].sort((a, b) => a - b);
    return s.length === 0 ? null : { n: s.length, p50: r1(pct(s, 50)), p99: r1(pct(s, 99)), max: r1(s[s.length - 1]!) };
  }

  shutdown(): Promise<void> {
    this.stopped = true;
    return this.close().catch(() => undefined);
  }
}

async function redisProbe(): Promise<Probe | null> {
  try {
    const { default: Redis } = await import('ioredis');
    const r = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true, maxRetriesPerRequest: 0, connectTimeout: 2000, commandTimeout: 2000, retryStrategy: () => null, enableOfflineQueue: false });
    r.on('error', () => undefined);
    await r.connect();
    await r.ping();
    return new Probe('redis', async () => void (await r.ping()), async () => void r.disconnect());
  } catch {
    return null;
  }
}

async function postgresProbe(): Promise<Probe | null> {
  try {
    const pg = (await import('pg')).default;
    const client = new pg.Client({ connectionString: process.env.LOOKUP_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://svc_lookup:svc_lookup@localhost:5432/lookup', connectionTimeoutMillis: 2000, query_timeout: 2000 });
    client.on('error', () => undefined);
    await client.connect();
    await client.query('select 1');
    return new Probe('postgres', async () => void (await client.query('select 1')), async () => void (await client.end()));
  } catch {
    return null;
  }
}

/**
 * Empties the Redis result cache of this exam's candidates so that the cold part of a step reaches Postgres. The keys are `res:<exam>:<roll>:<visible
 * revisions joined by ->` (services/lookup/gate.ts `visibleKey`), so they are deleted by name: a SCAN over a shared Redis with hundreds of thousands
 * of rate-limiter keys blocks it for hundreds of milliseconds per call.
 */
async function flushResultCache(examId: string, vkey: string, rolls: readonly string[]): Promise<number | null> {
  const { default: Redis } = await import('ioredis');
  const r = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2000, retryStrategy: () => null });
  r.on('error', () => undefined);
  try {
    await r.connect();
    let n = 0;
    for (let i = 0; i < rolls.length; i += 500) n += await r.unlink(...rolls.slice(i, i + 500).map((roll) => `res:${examId}:${roll}:${vkey}`));
    return n;
  } catch {
    return null;
  } finally {
    r.disconnect();
  }
}

/* ------------------------------------------------------------------------------------------- the open-loop client */

type Kind = 'hot' | 'cold' | 'wrong';
interface Pick {
  kind: Kind;
  person: Person;
  body: Buffer;
}

interface Answer {
  kind: Kind;
  status: number;
  /** from the SCHEDULED instant of the request (includes any lag of this generator and any queueing in the client) */
  ms: number;
  /** from the actual send */
  serviceMs: number;
  /** wall-clock milliseconds (comparable across the generator processes) */
  sentAt: number;
  endAt: number;
  scheduledAt: number;
  problem?: string;
  /** error.code of the body of a refusal (429, 5xx, ...): what the target said, not only that it said no */
  code?: string;
}

/** wall-clock time with sub-millisecond resolution, monotonic within the process */
const nowEpoch = (): number => performance.timeOrigin + performance.now();

interface StepStats {
  name: string;
  phase: string;
  rate: number;
  seconds: number;
  planned: number;
  launched: number;
  shed: number;
  /** requests sent again on a fresh connection because a pooled keep-alive connection had been closed under them (what a browser does) */
  retried: number;
  answered: number;
  status: Record<string, number>;
  /** what the refusals said: "<status> <error.code>" -> count (e.g. "503 BUSY": a database pool that timed out) */
  codes: Record<string, number>;
  transportErrors: number;
  timeouts: number;
  problems: number;
  errors: number;
  errorRate: number;
  completionRatio: number;
  goodputRps: number;
  launchRps: number;
  meanLagMs: number;
  maxLagMs: number;
  generatorLimited: boolean;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  byKind: Record<Kind, { n: number; p50: number; p95: number; p99: number }>;
  distinctCold: number;
  coldRequests: number;
  cpuCores: Record<string, number>;
  /** CPU milliseconds a process spent per answered request (independent of how much CPU the machine gave it: the capacity figure of a core) */
  cpuMsPerRequest: Record<string, number>;
  /** event-loop delay p99 (ms, includes ~10 ms of sampling resolution) of each process under test, over the step */
  loopLagP99Ms: Record<string, number>;
  generatorCores: number;
  generatorProcesses: number;
  /** round trip of a dependency measured beside the load, over the step */
  rtt: Record<string, Rtt>;
  /** processes under test that were gone or restarted during the step: its numbers say nothing about the system */
  restarted: string[];
  loadavg: number;
  loadavgBefore: number;
  problemSamples: string[];
}

class OpenLoop {
  private readonly agents: http.Agent[];
  private inflight = 0;
  private counter = 0;
  private retried = 0;

  /** `urls`: the replicas of the target; requests go round robin, what a load balancer in front of them does */
  constructor(
    private readonly urls: URL[],
    sockets: number,
    private readonly pickNext: () => Pick,
    private readonly examId: string,
    private readonly maxInflight: number,
    private readonly timeoutMs = 10_000,
    private readonly addressBase = 0,
  ) {
    const each = Math.max(8, Math.ceil(sockets / urls.length));
    this.agents = urls.map(() => new http.Agent({ keepAlive: true, maxSockets: each, maxFreeSockets: Math.min(each, 1024) }));
  }

  close(): void {
    for (const a of this.agents) a.destroy();
  }

  inFlight(): number {
    return this.inflight;
  }

  /** One request on a schedule. Resolves with the answer (never rejects). */
  private fire(scheduledAt: number, p: Pick, sink: (a: Answer) => void): void {
    this.inflight++;
    const sentAt = nowEpoch();
    const n = ++this.counter;
    const address = visitorAddress(this.addressBase + n);
    const url = this.urls[n % this.urls.length]!;
    const agent = this.agents[n % this.urls.length]!;
    const done = (status: number, body: Buffer | null, problem?: string) => {
      this.inflight--;
      const endAt = nowEpoch();
      sink({ kind: p.kind, status, ms: endAt - scheduledAt, serviceMs: endAt - sentAt, sentAt, endAt, scheduledAt, problem: problem ?? (body ? this.judge(status, body, p) : undefined), code: body && status >= 429 && status !== 425 ? errorCodeOf(body) : undefined });
    };
    let finished = false;
    const once = (status: number, body: Buffer | null, problem?: string) => {
      if (finished) return;
      finished = true;
      done(status, body, problem);
    };
    const attempt = (canRetry: boolean): void => {
      let answered = false;
      const req = http.request(
        {
          host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname,
          port: url.port || 80,
          path: url.pathname,
          method: 'POST',
          agent,
          headers: { 'content-type': 'application/json', 'content-length': p.body.length, 'x-forwarded-for': address, accept: 'application/json' },
        },
        (res) => {
          answered = true;
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => once(res.statusCode ?? 0, Buffer.concat(chunks)));
          res.on('error', (e: Error) => once(0, null, `response: ${e.message}`));
        },
      );
      req.setTimeout(this.timeoutMs, () => req.destroy(new Error('timeout')));
      req.on('error', (e: Error) => {
        const code = (e as NodeJS.ErrnoException).code;
        // the connection was reset before any answer started (a pooled connection the other side had closed, or a full accept queue): the
        // lookup is a read, so sending it again once on a fresh connection is what a browser does
        if (canRetry && !answered && (code === 'ECONNRESET' || code === 'EPIPE')) {
          this.retried++;
          return attempt(false);
        }
        once(0, null, e.message === 'timeout' ? 'timeout' : `transport: ${code ?? e.message}`);
      });
      req.end(p.body);
    };
    attempt(true);
  }

  /**
   * Opens up to `count` keep-alive connections at once (the accept queue of a laptop is 128, so at most ~100 per replica) before the load starts: a
   * stall of this process (a shared, oversubscribed machine) then fires a burst of requests over connections that exist, not a storm of new ones.
   */
  async prewarm(count: number): Promise<void> {
    const n = Math.max(0, Math.min(Math.ceil(count / this.urls.length), 100));
    await Promise.all(
      this.urls.flatMap((url, k) =>
        Array.from({ length: n }, () =>
          new Promise<void>((resolve) => {
            const req = http.request({ host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname, port: url.port || 80, path: '/healthz', method: 'GET', agent: this.agents[k] }, (res) => {
              res.resume();
              res.on('end', resolve);
              res.on('error', () => resolve());
            });
            req.setTimeout(5000, () => req.destroy());
            req.on('error', () => resolve());
            req.end();
          }),
        ),
      ),
    );
  }

  /** What an answer may say. Anything else is a problem of the platform, not of the load. */
  private judge(status: number, body: Buffer, p: Pick): string | undefined {
    if (status === 200) {
      if (p.kind === 'wrong') return 'a wrong date of birth got a 200';
      try {
        const j = JSON.parse(body.toString('utf8'));
        if (j.rollNo !== p.person.rollNo) return `document of ${j.rollNo} served for ${p.person.rollNo}`;
        if (!j.marks || typeof j.rank !== 'number' || typeof j.revision !== 'number') return 'document without marks/rank/revision';
        if (body.includes(p.person.dob)) return 'the document echoes the date of birth';
      } catch {
        return 'a 200 that is not JSON';
      }
      return undefined;
    }
    if (status === 404 && p.kind === 'wrong') {
      const t = body.toString('utf8').toLowerCase();
      return t.includes('normalised') || t.includes('"marks"') ? 'the 404 carries candidate data' : undefined;
    }
    return undefined;
  }

  /**
   * Issues `rate` requests per second for `seconds` on a fixed schedule, whatever the answers do (open loop), then waits for the stragglers.
   * `onAnswer` sees every answer of this run (also late ones: they are part of the picture).
   */
  async run(rate: number, seconds: number, onAnswer: (a: Answer) => void, startAtEpoch?: number): Promise<{ launched: number; shed: number; retried: number; meanLagMs: number; maxLagMs: number }> {
    const total = Math.max(1, Math.round(rate * seconds));
    const t0 = startAtEpoch ?? nowEpoch();
    const retried0 = this.retried;
    let launched = 0;
    let shed = 0;
    let lagSum = 0;
    let lagMax = 0;
    let pending = 0;
    const sink = (a: Answer) => {
      pending--;
      onAnswer(a);
    };
    await new Promise<void>((resolve) => {
      const tick = () => {
        const now = nowEpoch();
        const due = Math.min(total, Math.floor(((now - t0) / 1000) * rate) + 1);
        while (launched < due) {
          const scheduled = t0 + (launched * 1000) / rate;
          const lag = now - scheduled;
          lagSum += lag;
          if (lag > lagMax) lagMax = lag;
          launched++;
          if (this.inflight >= this.maxInflight) {
            shed++;
            onAnswer({ kind: 'hot', status: 0, ms: now - scheduled, serviceMs: 0, sentAt: now, endAt: now, scheduledAt: scheduled, problem: 'shed: too many requests already in flight in the client' });
            continue;
          }
          pending++;
          this.fire(scheduled, this.pickNext(), sink);
        }
        if (launched >= total) return resolve();
        setTimeout(tick, 1);
      };
      tick();
    });
    const deadline = performance.now() + this.timeoutMs + 2000;
    while (pending > 0 && performance.now() < deadline) await sleep(20);
    return { launched, shed, retried: this.retried - retried0, meanLagMs: lagSum / Math.max(1, launched), maxLagMs: lagMax };
  }
}

/* -------------------------------------------------------------------------------------------------- the traffic mix */

class Mixer {
  private readonly hotSet: Person[];
  private readonly cold: Person[];
  private coldCursor = 0;
  private readonly wrongCount = new Map<string, number>();
  private readonly bodies = new Map<string, Buffer>();
  private rng: Rng;
  readonly coldSeen = new Set<string>();
  coldRequests = 0;

  /**
   * `part`: one generator process of `count`. Every process derives the same hot set from the seed (the popular candidates are the same for
   * everybody) but draws independently, and owns a disjoint slice of the cold rolls: the cap of wrong proofs per roll number then holds across
   * processes and their round robins do not overlap.
   */
  constructor(
    private readonly pool: Person[],
    private readonly hot: number,
    hotSetFraction: number,
    private readonly wrong: number,
    seed: number,
    part: { index: number; count: number } = { index: 0, count: 1 },
  ) {
    this.rng = new Rng(seed);
    const shuffled = this.rng.shuffle([...pool]);
    const h = Math.max(1, Math.min(pool.length, Math.max(20, Math.round(pool.length * hotSetFraction))));
    this.hotSet = shuffled.slice(0, h);
    let cold = shuffled.slice(Math.min(h, shuffled.length - 1));
    if (cold.length === 0) cold = shuffled;
    const slice = part.count > 1 ? cold.filter((_, i) => i % part.count === part.index) : cold;
    this.cold = slice.length > 0 ? slice : cold;
    if (part.count > 1) this.rng = new Rng(seed * 1009 + part.index + 1);
  }

  private body(p: Person, wrongDob: boolean): Buffer {
    const k = `${p.rollNo}|${wrongDob ? 'x' : 'ok'}`;
    let b = this.bodies.get(k);
    if (!b) this.bodies.set(k, (b = Buffer.from(JSON.stringify({ rollNo: p.rollNo, dob: wrongDob ? wrongDobOf(p.dob) : p.dob }))));
    return b;
  }

  resetStep(): void {
    this.coldSeen.clear();
    this.coldRequests = 0;
  }

  size(): { hot: number; cold: number } {
    return { hot: this.hotSet.length, cold: this.cold.length };
  }

  next(): Pick {
    const u = this.rng.next();
    if (u < this.wrong) {
      // wrong proofs go to cold rolls, at most 3 each: ten failures lock a roll number for five minutes and that would turn the test into a lock test
      for (let tries = 0; tries < 8; tries++) {
        const p = this.cold[this.rng.int(0, this.cold.length - 1)]!;
        const n = this.wrongCount.get(p.rollNo) ?? 0;
        if (n < 3) {
          this.wrongCount.set(p.rollNo, n + 1);
          return { kind: 'wrong', person: p, body: this.body(p, true) };
        }
      }
    } else if (u < this.wrong + this.hot) {
      // popularity is skewed: a few candidates are looked up again and again (a fixed share of the hot set gets most of the hot traffic)
      const idx = Math.floor(Math.pow(this.rng.next(), 2.2) * this.hotSet.length);
      const p = this.hotSet[idx]!;
      return { kind: 'hot', person: p, body: this.body(p, false) };
    }
    const p = this.cold[this.coldCursor++ % this.cold.length]!;
    this.coldRequests++;
    this.coldSeen.add(p.rollNo);
    return { kind: 'cold', person: p, body: this.body(p, false) };
  }
}

/* ------------------------------------------------------------------------------- generators: in this process, or several */

interface RunResult {
  launched: number;
  shed: number;
  retried: number;
  meanLagMs: number;
  maxLagMs: number;
  cold: { distinct: number; requests: number };
  /** CPU seconds all generator processes used while the run lasted */
  cpuSeconds: number;
  processes: number;
}

interface Generator {
  warm(): Promise<void>;
  run(rate: number, seconds: number, onAnswer: (a: Answer) => void, startAtEpoch?: number): Promise<RunResult>;
  close(): void;
}

interface GenSpec {
  /** lookup endpoints of the replicas under test (round robin) */
  urls: string[];
  examId: string;
  pool: Person[];
  hot: number;
  hotSet: number;
  wrong: number;
  seed: number;
  /** keep-alive connections and in-flight requests of ALL generator processes together */
  sockets: number;
  maxInflight: number;
}

class LocalGenerator implements Generator {
  private readonly mixer: Mixer;
  private readonly loop: OpenLoop;
  private readonly sockets: number;

  constructor(spec: GenSpec) {
    this.mixer = new Mixer(spec.pool, spec.hot, spec.hotSet, spec.wrong, spec.seed);
    this.loop = new OpenLoop(spec.urls.map((u) => new URL(u)), spec.sockets, () => this.mixer.next(), spec.examId, spec.maxInflight);
    this.sockets = spec.sockets;
  }

  warm(): Promise<void> {
    return this.loop.prewarm(this.sockets);
  }

  async run(rate: number, seconds: number, onAnswer: (a: Answer) => void, startAtEpoch?: number): Promise<RunResult> {
    this.mixer.resetStep();
    const cpu0 = process.cpuUsage();
    const r = await this.loop.run(rate, seconds, onAnswer, startAtEpoch);
    const cpu = process.cpuUsage(cpu0);
    return { ...r, cold: { distinct: this.mixer.coldSeen.size, requests: this.mixer.coldRequests }, cpuSeconds: (cpu.user + cpu.system) / 1e6, processes: 1 };
  }

  close(): void {
    this.loop.close();
  }
}

/** One answer on the wire between a generator process and the orchestrator: [kind, status, ms, serviceMs, sentAt, endAt, problem] */
type PackedAnswer = [number, number, number, number, number, number, string | null, string | null];
const KINDS: Kind[] = ['hot', 'cold', 'wrong'];

type DoneMessage = {
  t: 'done';
  id: number;
  run: { launched: number; shed: number; retried: number; meanLagMs: number; maxLagMs: number };
  cold: { distinct: number; requests: number };
  cpuSeconds: number;
  answers: PackedAnswer[];
};
type ToWorker = ({ t: 'init'; index: number; count: number } & GenSpec) | { t: 'warm'; id: number } | { t: 'run'; id: number; rate: number; seconds: number; startAtEpoch: number } | { t: 'exit' };
type FromWorker = { t: 'ready' } | { t: 'warmed'; id: number } | DoneMessage | { t: 'failed'; id: number; message: string };

/**
 * The same open loop in N child processes of this script (`--gen-worker`): one Node process generates a few thousand requests a second at most,
 * and on a shared machine its schedule suffers whenever the scheduler leaves it waiting. Every process gets rate/N, an independent random
 * stream, its own addresses and a disjoint slice of the cold rolls, and starts at the same wall-clock instant.
 */
class WorkerGenerator implements Generator {
  private readonly kids: ChildProcess[] = [];
  private readonly pending = new Map<number, { need: number; got: FromWorker[]; resolve: (m: FromWorker[]) => void; reject: (e: Error) => void }>();
  private seq = 0;
  private closing = false;

  static async start(n: number, spec: GenSpec): Promise<WorkerGenerator> {
    const g = new WorkerGenerator();
    try {
      await Promise.all(Array.from({ length: n }, (_, index) => g.spawn(index, n, spec)));
    } catch (e) {
      g.close();
      throw e;
    }
    return g;
  }

  private spawn(index: number, count: number, spec: GenSpec): Promise<void> {
    const kid = fork(process.argv[1]!, ['--gen-worker'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    this.kids.push(kid);
    return new Promise<void>((resolve, reject) => {
      let ready = false;
      kid.on('message', (m: FromWorker) => {
        if (m.t === 'ready') {
          ready = true;
          resolve();
          return;
        }
        const p = this.pending.get(m.id);
        if (!p) return;
        if (m.t === 'failed') {
          this.pending.delete(m.id);
          p.reject(new Error(`generator process ${index}: ${m.message}`));
          return;
        }
        p.got.push(m);
        if (p.got.length >= p.need) {
          this.pending.delete(m.id);
          p.resolve(p.got);
        }
      });
      kid.on('exit', (code, signal) => {
        const err = new Error(`generator process ${index} exited (${signal ?? code})`);
        if (!ready) return reject(err);
        if (this.closing) return;
        for (const [id, p] of this.pending) {
          this.pending.delete(id);
          p.reject(err);
        }
      });
      const init: ToWorker = { ...spec, t: 'init', index, count, sockets: Math.max(8, Math.ceil(spec.sockets / count)), maxInflight: Math.ceil(spec.maxInflight / count) };
      kid.send(init);
    });
  }

  private ask<T extends FromWorker>(make: (id: number) => ToWorker): Promise<T[]> {
    const id = ++this.seq;
    return new Promise<FromWorker[]>((resolve, reject) => {
      this.pending.set(id, { need: this.kids.length, got: [], resolve, reject });
      for (const kid of this.kids) kid.send(make(id), (err) => err && reject(err));
    }) as Promise<T[]>;
  }

  async warm(): Promise<void> {
    await this.ask((id) => ({ t: 'warm', id }));
  }

  async run(rate: number, seconds: number, onAnswer: (a: Answer) => void, startAtEpoch?: number): Promise<RunResult> {
    const n = this.kids.length;
    const start = startAtEpoch ?? Date.now() + 400;
    const done = await this.ask<DoneMessage>((id) => ({ t: 'run', id, rate: rate / n, seconds, startAtEpoch: start }));
    const r: RunResult = { launched: 0, shed: 0, retried: 0, meanLagMs: 0, maxLagMs: 0, cold: { distinct: 0, requests: 0 }, cpuSeconds: 0, processes: n };
    let lag = 0;
    for (const d of done) {
      r.launched += d.run.launched;
      r.shed += d.run.shed;
      r.retried += d.run.retried;
      lag += d.run.meanLagMs * d.run.launched;
      r.maxLagMs = Math.max(r.maxLagMs, d.run.maxLagMs);
      r.cold.distinct += d.cold.distinct;
      r.cold.requests += d.cold.requests;
      r.cpuSeconds += d.cpuSeconds;
      for (const a of d.answers) onAnswer({ kind: KINDS[a[0]]!, status: a[1], ms: a[2], serviceMs: a[3], sentAt: a[4], endAt: a[5], scheduledAt: a[5] - a[2], problem: a[6] ?? undefined, code: a[7] ?? undefined });
    }
    r.meanLagMs = lag / Math.max(1, r.launched);
    return r;
  }

  close(): void {
    this.closing = true;
    for (const kid of this.kids) {
      try {
        kid.send({ t: 'exit' } satisfies ToWorker);
      } catch {
        /* already gone */
      }
      setTimeout(() => kid.kill('SIGKILL'), 2000).unref();
    }
  }
}

/** The body of a `--gen-worker` process: waits for its orders from the orchestrator and exits when the orchestrator goes away. */
function workerMain(): void {
  let mixer: Mixer | null = null;
  let loop: OpenLoop | null = null;
  let sockets = 0;
  const send = (m: FromWorker) => process.send!(m);
  process.on('disconnect', () => process.exit(0));
  process.on('message', (m: ToWorker) => {
    if (m.t === 'init') {
      const mx = (mixer = new Mixer(m.pool, m.hot, m.hotSet, m.wrong, m.seed, { index: m.index, count: m.count }));
      loop = new OpenLoop(m.urls.map((u) => new URL(u)), m.sockets, () => mx.next(), m.examId, m.maxInflight, 10_000, m.index * 4_000_000);
      sockets = m.sockets;
      send({ t: 'ready' });
    } else if (m.t === 'warm') {
      void loop!.prewarm(sockets).then(() => send({ t: 'warmed', id: m.id }));
    } else if (m.t === 'run') {
      const mx = mixer!;
      const lp = loop!;
      void (async () => {
        mx.resetStep();
        const answers: PackedAnswer[] = [];
        const cpu0 = process.cpuUsage();
        const run = await lp.run(m.rate, m.seconds, (a) => answers.push([KINDS.indexOf(a.kind), a.status, Math.round(a.ms * 1000) / 1000, Math.round(a.serviceMs * 1000) / 1000, a.sentAt, a.endAt, a.problem ?? null, a.code ?? null]), m.startAtEpoch);
        const cpu = process.cpuUsage(cpu0);
        send({ t: 'done', id: m.id, run, cold: { distinct: mx.coldSeen.size, requests: mx.coldRequests }, cpuSeconds: (cpu.user + cpu.system) / 1e6, answers });
      })().catch((e) => send({ t: 'failed', id: m.id, message: e instanceof Error ? e.message : String(e) }));
    } else if (m.t === 'exit') {
      loop?.close();
      process.exit(0);
    }
  });
}

/* ------------------------------------------------------------------------------------------------------- fixture */

interface Fixture {
  examId: string;
  built: boolean;
  /** announced minute (ISO) of the revision the test uses */
  publishAt: string;
  /** the exam clock offset at the start (restored at the end) and whether results were live then */
  startOffsetMs: number;
  wasLive: boolean;
  candidates: number | null;
}

async function loadPool(stack: Stack, examId: string, max: number): Promise<Person[]> {
  const out: Person[] = [];
  let cursor: string | undefined;
  while (out.length < max) {
    const r = await stack.admin.get<{ items: Array<{ rollNo: string; dob: string }>; nextCursor?: string | null }>(`/api/v1/exams/${examId}/applications/export`, { query: { limit: Math.min(5000, max - out.length), cursor }, timeoutMs: 120_000 });
    out.push(...r.body.items.map((i) => ({ rollNo: i.rollNo, dob: i.dob })));
    if (!r.body.nextCursor || r.body.items.length === 0) break;
    cursor = r.body.nextCursor;
  }
  return out;
}

async function resolveFixture(stack: Stack, o: Opts, log: (m: string) => void): Promise<Fixture> {
  if (o.exam) {
    const st = (await stack.anon.get<{ state: string; publishAt?: string; publishedAt?: string }>(`/api/v1/exams/${o.exam}/results/status`)).body;
    if (st.state === 'NOT_ANNOUNCED') throw new Error(`exam ${o.exam} has no staged or published revision (run scenario 12 first, or use --build)`);
    const clock = await stack.clock.get(o.exam);
    const at = st.state === 'LIVE' ? st.publishedAt! : st.publishAt!;
    log(`exam ${o.exam}: results ${st.state}, announced minute ${at}, exam clock offset ${Math.round(clock.offsetMs / 1000)} s`);
    return { examId: o.exam, built: false, publishAt: at, startOffsetMs: clock.offsetMs, wasLive: st.state === 'LIVE', candidates: null };
  }
  const n = o.build!;
  const examId = `lt-${o.seed}-${Date.now().toString(36).slice(-5)}`;
  log(`building a fixture of ${n} candidates through the real pipeline: exam ${examId} (this takes minutes; it is kept afterwards, reuse it with --exam ${examId})`);
  const ctx = adhocCtx(stack, examId, String(o.seed), String(n), (m) => log(`  ${m}`));
  const world = await createWorld(ctx, { n });
  await defineDepartments(world);
  await finaliseKey(world);
  const run = await finalNormalisation(world);
  const publishAt = new Date(Math.ceil(((await examNowMs(world)) + 3_600_000) / 1000) * 1000).toISOString();
  await stageRevision(world, { normRunId: run.normRunId, publishAt });
  // the notification campaign of the revision starts at publication: let it finish in seconds so that it does not run during the measurements
  await configureCampaign(world, 1, { windowSeconds: windowFor(n), smsReceiptTimeoutSec: 5, waReceiptTimeoutSec: 15 });
  const clock = await stack.clock.get(examId);
  log(`fixture ${examId} staged: revision 1 for ${publishAt} (exam clock)`);
  return { examId, built: true, publishAt, startOffsetMs: clock.offsetMs, wasLive: false, candidates: n };
}

/* ------------------------------------------------------------------------------------------------------ private edge */

interface Edge {
  base: string;
  metrics: string;
  stop: () => Promise<void>;
}

/** Processes this script started (the private gateway, extra replicas): never left behind, whatever way the script ends */
const spawned: ChildProcess[] = [];
process.on('exit', () => {
  for (const c of spawned) if (c.exitCode === null) c.kill('SIGTERM');
});
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

async function startPrivateEdge(log: (m: string) => void): Promise<Edge> {
  const main = path.resolve(process.cwd(), 'dist/services/gateway/main.js');
  if (!existsSync(main)) throw new Error(`${main} not found: run \`node scripts/build.mjs\` (--target edge starts a private copy of the gateway)`);
  const port = 18_000 + Math.floor(Math.random() * 1000);
  const lookupReachableLocally = await fetch(`http://localhost:${SERVICE_PORTS.lookup}/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // the tool only works against a demonstration stack (its candidate pool comes from a demo-only endpoint), so its private copies are too
    DEMO_MODE: process.env.DEMO_MODE ?? 'true',
    PORT: String(port),
    RATE_LIMIT_PER_MIN: '1000000000',
    TRUSTED_PROXY_HOPS: '1',
    CHAOS_ENABLED: 'false',
    LOG_LEVEL: 'warn',
    ROLE: 'all',
    ...(lookupReachableLocally && !process.env.SERVICE_HOST_MODE ? { SERVICE_HOST_MODE: 'localhost' } : {}),
  };
  const child: ChildProcess = spawn('node', ['--enable-source-maps', main], { cwd: process.cwd(), env, stdio: ['ignore', 'ignore', 'inherit'] });
  spawned.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error(`the private gateway exited with ${child.exitCode}`);
    if (await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false)) break;
    await sleep(250);
    if (i === 79) throw new Error('the private gateway did not become healthy in 20 s');
  }
  log(`private edge (gateway process, per-address limit lifted, first proxy hop trusted) listening on ${base}`);
  return {
    base,
    metrics: base,
    stop: async () => {
      child.kill('SIGTERM');
      await sleep(500);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

/**
 * Extra replicas of the lookup service for `--replicas N`: N-1 more processes of the same build on private ports. They are what `compose up --scale
 * lookup=N` or a second VM would be: same Redis, same Postgres, same broker (the service is designed for N copies: the inbox, advisory locks and the
 * Redis-held limiter counters are shared; consumers compete on the same queues; one relay leader per database). They are stopped (SIGTERM: the
 * consumers drain) at the end of the run.
 */
async function startReplicas(extra: number, log: (m: string) => void): Promise<Edge[]> {
  const main = path.resolve(process.cwd(), 'dist/services/lookup/main.js');
  if (!existsSync(main)) throw new Error(`${main} not found: run \`node scripts/build.mjs\` (--replicas starts more lookup processes)`);
  const lookupReachableLocally = await fetch(`http://localhost:${SERVICE_PORTS.lookup}/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
  const out: Edge[] = [];
  try {
    for (let i = 0; i < extra; i++) {
      const port = 18_000 + Math.floor(Math.random() * 1000);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DEMO_MODE: process.env.DEMO_MODE ?? 'true',
        PORT: String(port),
        CHAOS_ENABLED: 'false',
        LOG_LEVEL: 'warn',
        ROLE: 'all',
        ...(process.env.LOOKUP_DATABASE_URL ? { DATABASE_URL: process.env.LOOKUP_DATABASE_URL } : {}),
        ...(lookupReachableLocally && !process.env.SERVICE_HOST_MODE ? { SERVICE_HOST_MODE: 'localhost' } : {}),
      };
      const child: ChildProcess = spawn('node', ['--enable-source-maps', main], { cwd: process.cwd(), env, stdio: ['ignore', 'ignore', 'inherit'] });
      spawned.push(child);
      const base = `http://127.0.0.1:${port}`;
      const stop = async () => {
        child.kill('SIGTERM');
        for (let k = 0; k < 40 && child.exitCode === null; k++) await sleep(250);
        if (child.exitCode === null) child.kill('SIGKILL');
      };
      out.push({ base, metrics: base, stop });
      for (let k = 0; ; k++) {
        if (child.exitCode !== null) throw new Error(`the extra lookup replica exited with ${child.exitCode}`);
        if (await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)) break;
        await sleep(250);
        if (k === 160) throw new Error('the extra lookup replica did not become ready in 40 s');
      }
    }
  } catch (e) {
    await Promise.all(out.map((r) => r.stop()));
    throw e;
  }
  log(`${extra} extra lookup replica(s) started next to the running one: ${out.map((r) => r.base).join(', ')}`);
  return out;
}

/* ------------------------------------------------------------------------------------------------------- the steps */

/** What was measured around one step besides the answers */
interface Measured {
  cores: Record<string, number>;
  cpuSeconds: Record<string, number>;
  loopLagP99Ms: Record<string, number>;
  rtt: Record<string, Rtt>;
  /** processes under test that were gone or restarted while the step ran (somebody else's restart of the shared stack) */
  restarted: string[];
  generator: number;
  processes: number;
  loadBefore: number;
  loadAfter: number;
}

function summarise(
  name: string,
  phase: string,
  rate: number,
  seconds: number,
  answers: Answer[],
  run: { launched: number; shed: number; retried: number; meanLagMs: number; maxLagMs: number },
  cold: { distinct: number; requests: number },
  cpu: Measured,
  expected: (a: Answer) => boolean,
): StepStats {
  const status: Record<string, number> = {};
  const codes: Record<string, number> = {};
  let transportErrors = 0;
  let timeouts = 0;
  let problems = 0;
  const problemSamples: string[] = [];
  const good: Answer[] = [];
  for (const a of answers) {
    if (a.status === 0) {
      if (a.problem === 'timeout') timeouts++;
      else if (!a.problem?.startsWith('shed')) transportErrors++; // shed requests are counted in `shed`: the client's own in-flight cap, not a failure of the target
      if (problemSamples.length < 5 && a.problem) problemSamples.push(a.problem);
      continue;
    }
    status[String(a.status)] = (status[String(a.status)] ?? 0) + 1;
    if (a.code) codes[`${a.status} ${a.code}`] = (codes[`${a.status} ${a.code}`] ?? 0) + 1;
    if (a.problem) {
      problems++;
      if (problemSamples.length < 5) problemSamples.push(a.problem);
    }
    if (expected(a) && !a.problem) good.push(a);
  }
  const answered = answers.filter((a) => a.status !== 0).length;
  const errors = run.launched - good.length;
  const lat = good.map((a) => a.ms).sort((x, y) => x - y);
  const byKind = (k: Kind) => {
    const l = good.filter((a) => a.kind === k).map((a) => a.ms).sort((x, y) => x - y);
    return { n: l.length, p50: r1(pct(l, 50)), p95: r1(pct(l, 95)), p99: r1(pct(l, 99)) };
  };
  const generatorLimited = run.meanLagMs > 25 || run.launched < Math.round(rate * seconds * 0.97) || cpu.generator / Math.max(1, cpu.processes) > 0.85;
  return {
    name,
    phase,
    rate,
    seconds,
    planned: Math.round(rate * seconds),
    launched: run.launched,
    shed: run.shed,
    retried: run.retried,
    answered,
    status,
    codes,
    transportErrors,
    timeouts,
    problems,
    errors,
    errorRate: run.launched === 0 ? 0 : errors / run.launched,
    completionRatio: run.launched === 0 ? 1 : answered / run.launched,
    goodputRps: r1(good.length / seconds),
    launchRps: r1(run.launched / seconds),
    meanLagMs: r1(run.meanLagMs),
    maxLagMs: r1(run.maxLagMs),
    generatorLimited,
    p50: r1(pct(lat, 50)),
    p95: r1(pct(lat, 95)),
    p99: r1(pct(lat, 99)),
    max: r1(lat[lat.length - 1] ?? 0),
    byKind: { hot: byKind('hot'), cold: byKind('cold'), wrong: byKind('wrong') },
    distinctCold: cold.distinct,
    coldRequests: cold.requests,
    cpuCores: cpu.cores,
    cpuMsPerRequest: Object.fromEntries(Object.entries(cpu.cpuSeconds).map(([k, s]) => [k, answered > 0 ? Math.round((s * 1000 * 100) / answered) / 100 : 0])),
    loopLagP99Ms: cpu.loopLagP99Ms,
    generatorCores: r1(cpu.generator),
    generatorProcesses: cpu.processes,
    rtt: cpu.rtt,
    restarted: cpu.restarted,
    loadavg: r1(cpu.loadAfter),
    loadavgBefore: r1(cpu.loadBefore),
    problemSamples,
  };
}

const kneeOf = (steps: readonly StepStats[], o: Opts): Knee => detectKnee(steps, { maxError: o.maxError, sloP99: o.sloP99, machineCores: os.cpus().length });

/* --------------------------------------------------------------------------------------------------------- main */

async function main(): Promise<number> {
  const o = parseArgs(process.argv.slice(2));
  const log = (m: string) => console.log(m);
  const hostInfo = { cpus: os.cpus().length, model: os.cpus()[0]?.model ?? 'unknown', memGb: Math.round(os.totalmem() / 2 ** 30), platform: `${os.platform()} ${os.release()}`, node: process.version };
  log(`machine: ${hostInfo.model}, ${hostInfo.cpus} cores, ${hostInfo.memGb} GB, ${hostInfo.platform}, node ${hostInfo.node}; load average at start ${os.loadavg().map((x) => r1(x)).join(' / ')}`);

  const root = new Stack(o.base);
  // the platform may be restarting under somebody else's feet (shared stack): wait for the logins to work instead of failing at once
  await until('the platform answers a login', async () => {
    await root.connect();
    return true;
  }, { timeoutMs: 120_000, everyMs: 3000 });
  const stack = patientStack(root);
  const fixture = await resolveFixture(stack, o, log);
  const examId = fixture.examId;
  const T = Date.parse(fixture.publishAt);
  // just enough of a scenario world for the helpers that wait for the publication and its notification campaign
  const lite = { examId, stack, roles: (await mintRoles(stack)).roles } as unknown as World;

  const pool = await loadPool(stack, examId, o.pool);
  if (pool.length === 0) throw new Error('the applications export returned no candidates (it is demo-only: DEMO_MODE must be on)');
  const mixer = new Mixer(pool, o.hot, o.hotSet, o.wrongDob, o.mixSeed);
  const sizes = mixer.size();
  log(`candidate pool: ${pool.length} (applications export); hot set ${sizes.hot}, cold ${sizes.cold}; mix: ${Math.round(o.hot * 100)}% hot, ${Math.round((1 - o.hot - o.wrongDob) * 100)}% cold (round robin), ${Math.round(o.wrongDob * 100)}% wrong DOB; mix seed ${o.mixSeed}`);

  let edge: Edge | null = null;
  let replicas: Edge[] = [];
  let lookupBase = process.env.CROWD_LOOKUP_URL ?? serviceUrl('lookup');
  if (!(await fetch(`${lookupBase}/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false))) lookupBase = `http://localhost:${SERVICE_PORTS.lookup}`;
  let targetBase: string;
  let gatewayMetrics: string | null = null;
  if (o.target === 'lookup') {
    targetBase = lookupBase;
    if (o.replicas > 1) replicas = await startReplicas(o.replicas - 1, log);
  } else if (o.target === 'gateway') {
    targetBase = o.base;
    gatewayMetrics = o.base;
  } else {
    edge = await startPrivateEdge(log);
    targetBase = edge.base;
    gatewayMetrics = edge.metrics;
  }
  const lookupBases = [lookupBase, ...replicas.map((r) => r.base)];
  const url = new URL(`${targetBase}/api/v1/exams/${examId}/results/lookup`);
  const urls = o.target === 'lookup' ? lookupBases.map((b) => `${b}/api/v1/exams/${examId}/results/lookup`) : [url.toString()];
  log(`target: ${o.target} (${urls.map((u) => new URL(u).origin).join(', ')}${replicas.length ? `: ${lookupBases.length} replicas, round robin` : ''}); lookup metrics ${lookupBase}${gatewayMetrics ? `, gateway metrics ${gatewayMetrics}` : ''}`);

  const spec: GenSpec = { urls, examId, pool, hot: o.hot, hotSet: o.hotSet, wrong: o.wrongDob, seed: o.mixSeed, sockets: o.sockets, maxInflight: o.maxInflight };
  const gen: Generator = o.workers > 0 ? await WorkerGenerator.start(o.workers, spec) : new LocalGenerator(spec);
  await gen.warm();
  const probes = (await Promise.all([redisProbe(), postgresProbe()])).filter((p): p is Probe => p !== null);
  log(`load generator: ${o.workers > 0 ? `${o.workers} processes` : 'this process'}, ${o.sockets} keep-alive connections, open loop; dependency probes beside the load: ${probes.map((p) => p.name).join(', ') || 'none (Redis and Postgres not reachable from here)'}`);
  const watch = (): Record<string, string | null> => ({
    ...(lookupBases.length === 1 ? { lookup: lookupBase } : Object.fromEntries(lookupBases.map((b, i) => [`lookup#${i + 1}`, b]))),
    ...(gatewayMetrics ? { gateway: gatewayMetrics } : {}),
  });
  const violations: string[] = [];
  const steps: StepStats[] = [];
  const report: Record<string, unknown> = {};
  let exitCode = 0;

  // what the processes under test burn with no load from here (timers, consumers, other users of the shared stack): subtracted from the CPU per request
  const idle: Record<string, number> = {};
  {
    const before: Record<string, Scrape | null> = {};
    for (const [k, u] of Object.entries(watch())) before[k] = await scrapeCpu(u);
    const t0 = performance.now();
    await sleep(3000);
    const secs = (performance.now() - t0) / 1000;
    for (const [k, u] of Object.entries(watch())) {
      const after = await scrapeCpu(u);
      const b = before[k];
      if (after && b) idle[k] = Math.max(0, (after.cpu - b.cpu) / secs);
    }
    report.idleCores = Object.fromEntries(Object.entries(idle).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
    log(`idle CPU of the processes under test (3 s, no load from here): ${Object.entries(idle).map(([k, v]) => `${k} ${Math.round(v * 1000) / 1000} cores`).join(', ') || 'not measured'}`);
  }

  const measure = async (fn: () => Promise<RunResult>): Promise<Measured & { value: RunResult }> => {
    const before: Record<string, Scrape | null> = {};
    for (const [k, u] of Object.entries(watch())) before[k] = await scrapeCpu(u);
    const loadBefore = os.loadavg()[0]!;
    for (const p of probes) p.begin();
    const t0 = performance.now();
    const value = await fn();
    const secs = (performance.now() - t0) / 1000;
    const rtt: Record<string, Rtt> = {};
    for (const p of probes) {
      const r = await p.end();
      if (r) rtt[p.name] = r;
    }
    const cores: Record<string, number> = {};
    const cpuSeconds: Record<string, number> = {};
    const loopLagP99Ms: Record<string, number> = {};
    const restarted: string[] = [];
    for (const [k, u] of Object.entries(watch())) {
      const after = await scrapeCpu(u);
      const b = before[k];
      // somebody else's rolling restart of the shared stack: a process that is gone or has another start time was not under test for the whole step
      if (!after || !b || (Number.isFinite(after.startedAt) && Number.isFinite(b.startedAt) && after.startedAt !== b.startedAt)) {
        restarted.push(k);
        continue;
      }
      cores[k] = r1((after.cpu - b.cpu) / secs);
      // net of what the process burns without our load, so that this is the cost of a request and not of the stack around it
      cpuSeconds[k] = Math.max(0, after.cpu - b.cpu - (idle[k] ?? 0) * secs);
      if (Number.isFinite(after.loopP99)) loopLagP99Ms[k] = r1(after.loopP99 * 1000);
    }
    // several replicas: the cost of a lookup is the CPU of all of them over all the answers
    const replicaKeys = Object.keys(cpuSeconds).filter((k) => k.startsWith('lookup#'));
    if (replicaKeys.length > 1) cpuSeconds.lookup = replicaKeys.reduce((s, k) => s + cpuSeconds[k]!, 0);
    return { value, cores, cpuSeconds, loopLagP99Ms, rtt, restarted, generator: value.cpuSeconds / secs, processes: value.processes, loadBefore, loadAfter: os.loadavg()[0]! };
  };

  try {
    /* ---------------------------------------------------------------------------- pre: before the announced minute */
    if (o.phases.has('pre')) {
      // a published exam is put back before its minute (visibility is a function of the exam clock, so this is the same state as before publication)
      const examNow = Date.parse((await stack.clock.get(examId)).now);
      if (examNow >= T - 30_000) await stack.clock.setTo(examId, new Date(T - 90_000).toISOString());
      log(`\nPHASE pre-minute: ${o.preRate} lookups/s for ${o.preSeconds} s, exam clock ${new Date((await stack.clock.get(examId)).now).toISOString()} (the minute is ${fixture.publishAt})`);
      const answers: Answer[] = [];
      const m = await measure(() => gen.run(o.preRate, o.preSeconds, (a) => answers.push(a)));
      const leaks = answers.filter((a) => a.status === 200 || a.status === 404);
      const s = summarise('pre-minute (425 expected)', 'pre', o.preRate, o.preSeconds, answers, m.value, { distinct: 0, requests: 0 }, m, (a) => a.status === 425);
      steps.push(s);
      if (leaks.length) violations.push(`${leaks.length} lookups before the minute got an answer other than 425 (status ${leaks[0]!.status})`);
      log(fmt(s));
      log(`  every answer before the minute was a bare 425: ${leaks.length === 0 && s.status['425'] === s.answered ? 'yes' : 'NO'}`);
    }

    /* ----------------------------------------------------------------------------------------- the minute, at rate */
    if (o.phases.has('minute')) {
      const rate = o.minuteRate;
      const lead = o.leadSeconds;
      const rtt = await (async () => {
        const t: number[] = [];
        for (let i = 0; i < 5; i++) {
          const t0 = performance.now();
          await fetch(`${lookupBase}/api/v1/exams/${examId}/results/status`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.arrayBuffer(), () => undefined);
          t.push(performance.now() - t0);
        }
        return t.sort((a, b) => a - b)[2]!;
      })();
      const tol = Math.max(500, Math.min(4000, Math.round(3 * rtt)));
      let localT = 0;
      let leadMs = Math.max(lead * 1000, 8 * rtt + 2000);
      for (let attempt = 0; ; attempt++) {
        const set = await stack.clock.setTo(examId, new Date(T - leadMs).toISOString());
        localT = T - (set.offsetMs as number);
        if (localT - Date.now() >= Math.min(leadMs, 2500) || attempt >= 4) break;
        leadMs *= 2;
      }
      const after = 5;
      const seconds = Math.ceil((localT - Date.now()) / 1000) + after;
      log(`\nPHASE the minute: ${rate} lookups/s through the minute (clock set ${r1(leadMs / 1000)} s before it, ${seconds} s of load, tolerance for a late 425 ${tol} ms)`);
      await gen.warm();
      const answers: Answer[] = [];
      const m = await measure(() => gen.run(rate, seconds, (a) => answers.push(a), Date.now() + 300));
      let early = 0;
      let late = 0;
      let firstServed = Infinity;
      let lastNotYet = -Infinity;
      let n425 = 0;
      let n200 = 0;
      for (const a of answers) {
        if (a.status === 200 || a.status === 404) {
          if (a.endAt < localT - 50) early++;
          firstServed = Math.min(firstServed, a.sentAt - localT);
          n200++;
        } else if (a.status === 425) {
          n425++;
          lastNotYet = Math.max(lastNotYet, a.sentAt - localT);
          if (a.sentAt > localT + tol) late++;
        }
      }
      const s = summarise('the minute (425 then 200)', 'minute', rate, seconds, answers, m.value, m.value.cold, m, (a) => a.status === 200 || a.status === 404 || a.status === 425);
      steps.push(s);
      if (early) violations.push(`${early} answers (a result or an identity verdict) were served BEFORE the announced minute`);
      if (late) violations.push(`${late} lookups that started more than ${tol} ms after the minute were still told "not yet"`);
      if (s.problems) violations.push(`${s.problems} wrong documents: ${s.problemSamples.join('; ')}`);
      report.minute = { rate, seconds, rttMs: r1(rtt), toleranceMs: tol, early, late, n425, n200, firstServedMsAfterMinute: Number.isFinite(firstServed) ? r1(firstServed) : null, lastNotYetStartMsAfterMinute: Number.isFinite(lastNotYet) ? r1(lastNotYet) : null };
      log(fmt(s));
      log(`  ${n425} x 425 then ${n200} results; early answers ${early}, late 425s ${late}; first result started ${Number.isFinite(firstServed) ? r1(firstServed) : '?'} ms after the minute, last "not yet" started ${Number.isFinite(lastNotYet) ? r1(lastNotYet) : '?'} ms after it`);
    }

    /* ------------------------------------------------------------------------------------------------------- ramp */
    if (o.phases.has('ramp')) {
      // the minute must have passed: the clock is moved past it here, the publication is recorded by the results service and its campaign finishes,
      // so that nothing but the lookups runs during the measurements
      const nowExam = Date.parse((await stack.clock.get(examId)).now);
      if (nowExam < T + 1000) await stack.clock.setTo(examId, new Date(T + 1000).toISOString());
      if (!fixture.wasLive) {
        const live = await until('the results are live', async () => {
          const st = (await stack.anon.get<{ state: string; revision?: number }>(`/api/v1/exams/${examId}/results/status`)).body;
          return st.state === 'LIVE' ? st : false;
        }, { timeoutMs: 60_000, everyMs: 500 }).catch(() => null);
        if (live?.revision) {
          await waitPublished(lite, live.revision, 120_000).catch(() => log('  (the results service has not recorded the publication: it may be stopped; lookups do not need it)'));
          log('waiting for the notification campaign of the revision to finish (so that it does not share the machine with the measurements)');
          await waitCampaignComplete(lite, live.revision, 300_000).catch(() => log('  (the campaign made no progress for 5 minutes; measuring anyway)'));
        }
      }
      log(`\nPHASE ramp: open loop, ${o.warmupSeconds} s warm-up then ${o.rates.join(', ')} lookups/s for ${o.seconds} s each`);
      await gen.warm();
      if (o.warmupSeconds > 0) await gen.run(Math.min(o.rates[0]!, 100), o.warmupSeconds, () => undefined);
      const rolls = pool.map((p) => p.rollNo);
      const vkey = o.flushCache
        ? (await stack.anon.get<{ items: Array<{ revision: number }> }>(`/api/v1/exams/${examId}/results/notifications`)).body.items
            .map((i) => i.revision)
            .sort((a, b) => a - b)
            .join('-')
        : '';
      let emptyFlushes = 0;
      for (const rate of o.rates) {
        let s!: StepStats;
        let answers: Answer[] = [];
        for (let attempt = 0; attempt < 2; attempt++) {
          if (o.flushCache) {
            const n = await flushResultCache(examId, vkey, rolls);
            if (n === 0 && ++emptyFlushes === 2) log('  (the cache flush found no cached results twice: the cold figures may include Redis hits; is the cache key format still res:<exam>:<roll>:<revisions>?)');
          }
          answers = [];
          const m = await measure(() => gen.run(rate, o.seconds, (a) => answers.push(a)));
          s = summarise(`${rate}/s`, 'ramp', rate, o.seconds, answers, m.value, m.value.cold, m, (a) => (a.kind === 'wrong' ? a.status === 404 : a.status === 200));
          if (s.restarted.length === 0 || attempt === 1) break;
          log(`  (${s.restarted.join(', ')} was restarted or unreachable during the ${rate}/s step: waiting for it, then measuring the step again)`);
          await until('the processes under test answer again', async () => (await Promise.all(Object.values(watch()).map((u) => scrapeCpu(u)))).every(Boolean), { timeoutMs: 180_000, everyMs: 2000 }).catch(() => undefined);
          await sleep(4000);
        }
        steps.push(s);
        const bad = answers.filter((a) => a.problem && a.status !== 0);
        if (bad.length) violations.push(`${bad.length} wrong answers at ${rate}/s: ${bad.slice(0, 3).map((a) => a.problem).join('; ')}`);
        log(fmt(s));
        const rampSteps = steps.filter((x) => x.phase === 'ramp');
        const knee = kneeOf(rampSteps, o);
        if (knee.firstDegraded) {
          const idx = rampSteps.findIndex((x) => x.rate === knee.firstDegraded!.rate);
          if (rampSteps.length - 1 - idx >= Math.max(1, o.pastKnee)) {
            log(`  (stopping: ${rampSteps.length - 1 - idx} step(s) past the knee at ${knee.firstDegraded.rate}/s)`);
            break;
          }
        }
        if (s.generatorLimited) {
          log('  (stopping: the load generator itself can not hold this rate on this machine; the numbers above this are not the system\'s)');
          break;
        }
        if (s.errorRate > 0.5 && s.restarted.length === 0) break;
        await sleep(1000);
      }
      report.knee = kneeOf(steps.filter((x) => x.phase === 'ramp'), o);
    }
  } finally {
    gen.close();
    for (const p of probes) await p.shutdown();
    if (edge) await edge.stop().catch(() => undefined);
    await Promise.all(replicas.map((r) => r.stop().catch(() => undefined)));
    // a published fixture goes back to where its clock was
    if (!fixture.built && fixture.wasLive) await stack.clock.setTo(examId, new Date(Date.now() + fixture.startOffsetMs).toISOString()).catch((e) => console.error(`could not restore the exam clock: ${e}`));
  }

  const knee = report.knee as Knee | undefined;
  log('');
  if (knee) {
    log(`baseline step: ${knee.baseline ? `${knee.baseline.rate}/s (p95 ${knee.baseline.p95} ms, p99 ${knee.baseline.p99} ms)` : 'none'}`);
    log(`first degraded step: ${knee.firstDegraded ? `${knee.firstDegraded.rate}/s: ${knee.firstDegraded.reasons.join('; ')}` : 'none in the tested range'}`);
    log(`highest rate meeting the SLO (errors <= 0.1%, p99 <= ${o.sloP99} ms): ${knee.maxGoodRate ?? 'none'}/s`);
    log(`limiting component: ${knee.limiting}${knee.detail ? ` (${knee.detail})` : ''}`);
    // the cost of one request in CPU time does not depend on how much CPU the machine happened to give the process: capacity per core and the 20 lakh/hour arithmetic
    const costStep = steps.filter((x) => x.phase === 'ramp' && x.answered > 0 && (x.cpuMsPerRequest.lookup ?? 0) > 0).sort((a, b) => b.rate - a.rate).find((x) => !x.generatorLimited && x.errorRate <= 0.01);
    if (costStep) {
      const ms = costStep.cpuMsPerRequest.lookup!;
      const perCore = Math.round(1000 / ms);
      const avg = 2_000_000 / 3600;
      log(`cost of a lookup at ${costStep.rate}/s: ${ms} ms of lookup CPU per request (net of idle) -> one core of the lookup service = about ${perCore}/s; 20 lakh in the first hour = ${r1(avg)}/s on average = ${r1((avg * ms) / 1000)} cores, a 6x peak (${r1(avg * 6)}/s) = ${r1((avg * 6 * ms) / 1000)} cores`);
      report.capacityHint = { atRate: costStep.rate, cpuMsPerRequest: ms, perCore, averageRps: r1(avg), averageCores: r1((avg * ms) / 1000), peak6xCores: r1((avg * 6 * ms) / 1000) };
    }
  }
  if (violations.length) {
    log(`\nCORRECTNESS VIOLATIONS:\n  - ${violations.join('\n  - ')}`);
    exitCode = 2;
  } else log('\nno early answer, no late "not yet", no wrong or leaking document in the whole run');

  const summary = {
    at: new Date().toISOString(),
    label: o.label,
    exam: examId,
    fixtureBuilt: fixture.built,
    candidates: fixture.candidates ?? pool.length,
    poolSize: pool.length,
    mix: { hot: o.hot, hotSet: sizes.hot, cold: sizes.cold, wrongDob: o.wrongDob },
    target: o.target,
    targetUrl: url.origin,
    machine: { ...hostInfo, loadAverageAtStart: os.loadavg() },
    options: { rates: o.rates, seconds: o.seconds, warmupSeconds: o.warmupSeconds, flushCache: o.flushCache, maxInflight: o.maxInflight, sockets: o.sockets, workers: o.workers, replicas: o.replicas, seed: o.seed, mixSeed: o.mixSeed },
    steps,
    ...report,
    violations,
  };
  mkdirSync('loadtest/results', { recursive: true });
  const file = o.json ?? `loadtest/results/lookup-${o.target}-${Date.now()}.json`;
  writeFileSync(file, JSON.stringify(summary, null, 2));
  log(`report: ${file}`);
  return exitCode;
}

function fmt(s: StepStats): string {
  const k = s.byKind;
  const cpu = Object.entries(s.cpuCores).map(([n, v]) => `${n} ${v}`).join(', ');
  const perReq = Object.entries(s.cpuMsPerRequest).map(([n, v]) => `${n} ${v}`).join(', ');
  const lag = Object.entries(s.loopLagP99Ms).map(([n, v]) => `${n} ${v}`).join(', ');
  const rtt = Object.entries(s.rtt).map(([n, v]) => `${n} ${v.p50}/${v.p99}/${v.max}`).join(', ');
  return (
    `  ${String(s.name).padEnd(26)} offered ${String(s.rate).padStart(5)}/s  launched ${String(s.launchRps).padStart(7)}/s  goodput ${String(s.goodputRps).padStart(7)}/s  ` +
    `p50 ${String(s.p50).padStart(7)} p95 ${String(s.p95).padStart(7)} p99 ${String(s.p99).padStart(7)} max ${String(s.max).padStart(7)} ms  ` +
    `errors ${r1(s.errorRate * 100)}% ${JSON.stringify(s.status)}${Object.keys(s.codes).length ? ` ${JSON.stringify(s.codes)}` : ''}${s.timeouts ? ` timeouts ${s.timeouts}` : ''}${s.transportErrors ? ` transport ${s.transportErrors}` : ''}${s.shed ? ` shed ${s.shed}` : ''}${s.retried ? ` (retried once on a fresh connection: ${s.retried})` : ''}\n` +
    `  ${''.padEnd(26)} hot p50/p99 ${k.hot.p50}/${k.hot.p99} (${k.hot.n})  cold ${k.cold.p50}/${k.cold.p99} (${k.cold.n}, ${s.distinctCold} distinct of ${s.coldRequests})  wrong-DOB 404 ${k.wrong.p50}/${k.wrong.p99} (${k.wrong.n})\n` +
    `  ${''.padEnd(26)} cpu cores: ${cpu || 'n/a'}, generator ${s.generatorCores} (${s.generatorProcesses} proc); cpu ms/request: ${perReq || 'n/a'}; event-loop lag p99 ms: ${lag || 'n/a'}; load ${s.loadavgBefore} -> ${s.loadavg}\n` +
    `  ${''.padEnd(26)} dependency round trip p50/p99/max ms beside the load: ${rtt || 'not measured'}${s.generatorLimited ? '  [GENERATOR-LIMITED: lag ' + s.meanLagMs + ' ms]' : ''}${s.restarted.length ? '  [RESTARTED during the step: ' + s.restarted.join(', ') + ' (somebody else restarted the shared stack): excluded from the knee]' : ''}`
  );
}

if (process.argv.includes('--gen-worker')) workerMain();
else
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.stack ?? e.message : e);
      process.exit(1);
    },
  );
