/**
 * Scenario 6 - Thousands of candidates try to download their admit cards while generation is still running.
 *
 * Purpose
 *   "They see where theirs is, and nothing falls over." Release day: the bulk run is far from finished and the whole candidate
 *   population arrives. The status page must answer from the read model (position in the queue, people ahead, ETA), the
 *   download endpoint must say "not ready, you are number N" instead of failing, the QR check must keep working, nobody may
 *   see another candidate's data, and when a card is ready the PDF must download.
 *
 * Load injected
 *   `pollers` candidates (spread evenly over the queue, each from its own source address) poll while the run renders:
 *   ~80% their status page (GET cards/me/status, lookup read model), ~12% the download endpoint (409 CARD_NOT_READY while it
 *   waits, the PDF when ready), ~8% the public status check by roll number with and without the date of birth. Every poller keeps
 *   polling until it has seen its own card READY. After the run the admit card service is stopped (chaos pause) while the
 *   pollers' status pages and the QR check are exercised once more.
 *
 * What is checked
 *   - no request fails: no 5xx, no 429, no timeout, no connection error on any of the three kinds (409 CARD_NOT_READY is the
 *     documented answer of the download while a card is queued);
 *   - latency: the p95 of the status page during generation stays under max(3 s at tiny/small, 10 x the idle p95) and its slowest answer
 *     under 15 s (reported next to the idle baseline);
 *   - the queue position is right and consistent: ordinal = the candidate's rank by roll number, ahead = max(0, ordinal - done),
 *     0 <= ETA <= ahead, state never goes backwards (NOT_RELEASED -> QUEUED -> GENERATING -> READY), `ahead` never grows for a candidate
 *     once the run has been planned;
 *   - when READY: the status carries version, centre, shift, seat and the download link; the PDF downloads (200, %PDF, recorded size,
 *     ETag = token) and the QR check says VALID; the public check without a date of birth never reveals the seat or the link;
 *   - the generation itself finishes: planned = done = N, nothing failed (rate per worker is reported);
 *   - with the admit card service paused: the status pages and the QR check still answer (read model), the download says 503.
 *   Afterwards the runner checks every service invariant.
 *
 * Scale (cards / pollers / poll period): tiny 1,500 / 600 / 8 s (75 requests/s), small 6,000 / 2,000 / 10 s (200/s), medium 30,000 / 8,000 / 20 s
 *   (400/s), large 150,000 / 25,000 / 30 s (830/s), full 900,000 / 100,000 / 60 s (1,670/s: several lookup replicas). One lookup process
 *   serves a few hundred requests/s (docs/operations.md), so the rates are chosen to stay below that at the small scales and to need
 *   `docker compose up --scale lookup=N` above. Pollers come from distinct simulated addresses (the edge limits per address; a crowd
 *   has many). At `full` the 900,000 downloads of the 48 hours are the load test's job (`make loadtest`).
 */
import type { Scenario, ScenarioCtx } from '../lib/runner';
import { until } from '../lib/http';
import { SERVICE_PORTS, serviceUrl } from '@ph/contracts';
import { Rng, sleep } from '@ph/kernel';
import {
  buildSeatedWorld,
  cardHistory,
  cardRun,
  cardSummary,
  mapPool,
  mintCandidates,
  pauseComponent,
  percentile,
  readModelStatus,
  releaseCards,
  sampleSpread,
  verifyToken,
  waitForCards,
} from '../lib/world';
import type { Client } from '../lib/world';

type Kind = 'status' | 'download' | 'public';
interface Poller {
  idx: number;
  id: string;
  kind: Kind;
  client: Client;
  rollNo: string;
  dob?: string;
  lastAhead: number | null;
  lastRank: number;
  readyAt: number | null;
  stateSeen: Set<string>;
  readyBody?: any;
}

interface Tally {
  n: number;
  /** requests that still failed after the client's own retries */
  errors: Array<{ status: number | string; what: string }>;
  /** requests that needed a retry because the connection failed or the edge answered 502/503/504 (a restarting replica) */
  retried: number;
  /** why they were retried: HTTP status or connection error code */
  retriedBy: Record<string, number>;
  lat: number[];
}
const tally = (): Tally => ({ n: 0, errors: [], retried: 0, retriedBy: {}, lat: [] });

/**
 * One poll as a browser does it: when the connection fails or the edge answers 502/503/504 (a replica restarting), the page retries
 * after 1, 2 and 4 seconds. The latency a person experiences includes the waits. Only a poll that still fails after the retries is an error.
 */
async function poll(url: string, init: RequestInit, t: Tally): Promise<Awaited<ReturnType<typeof timed>>> {
  let r = await timed(url, init);
  for (let attempt = 0; attempt < 3 && (r.status === 0 || r.status === 502 || r.status === 503 || r.status === 504); attempt++) {
    t.retried++;
    const why = r.status === 0 ? (/\(([A-Z_]+)\)/.exec(r.err ?? '')?.[1] ?? 'fetch error') : String(r.status);
    t.retriedBy[why] = (t.retriedBy[why] ?? 0) + 1;
    const wait = 1000 * 2 ** attempt;
    await sleep(wait);
    const again = await timed(url, init);
    r = { ...again, ms: r.ms + wait + again.ms };
  }
  return r;
}

const RANK: Record<string, number> = { NOT_RELEASED: 0, QUEUED: 1, GENERATING: 2, READY: 3 };

/**
 * Where the crowd knocks. The lookup service is the component built for the crowd (read model + Redis, stateless replicas behind a
 * load balancer); a real crowd has thousands of addresses, which one test machine cannot imitate through the gateway (it believes
 * only the TCP peer). So the crowd goes to the lookup service directly when it is reachable (CROWD_LOOKUP_URL, then the
 * service URL of the stack, then localhost:8110), each poller presenting its own X-Forwarded-For; otherwise through the gateway.
 * CROWD_TARGET=gateway forces the gateway.
 */
async function pickCrowdBase(ctx: ScenarioCtx): Promise<{ base: string; direct: boolean }> {
  if ((process.env.CROWD_TARGET ?? 'auto') !== 'gateway') {
    const candidates = [process.env.CROWD_LOOKUP_URL, serviceUrl('lookup'), `http://localhost:${SERVICE_PORTS.lookup}`].filter((u): u is string => Boolean(u));
    for (const u of candidates) {
      try {
        const r = await fetch(`${u.replace(/\/$/, '')}/healthz`, { signal: AbortSignal.timeout(1500) });
        if (r.ok) return { base: u.replace(/\/$/, ''), direct: true };
      } catch {
        /* not reachable from here */
      }
    }
  }
  return { base: ctx.stack.base, direct: false };
}

async function timed(url: string, init: RequestInit): Promise<{ status: number; ms: number; body: any; err?: string; headers?: Headers }> {
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, ms: performance.now() - t0, body, headers: res.headers };
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    return { status: 0, ms: performance.now() - t0, body: null, err: `${String(e)}${cause ? ` (${cause.code ?? cause.message})` : ''}` };
  }
}

export const scenario06: Scenario = {
  id: 6,
  slug: 'mass-card-downloads',
  title: 'Thousands poll and download admit cards while generation runs: they see their place, nothing errors',
  invariants: [8, 10],
  level: 'strong',
  async run(ctx) {
    const n = ctx.pick({ tiny: 1500, small: 6000, medium: 30_000, large: 150_000, full: 900_000 });
    const pollerCount = Math.min(n, ctx.pick({ tiny: 600, small: 2000, medium: 8000, large: 25_000, full: 100_000 }));
    const periodMs0 = ctx.pick({ tiny: 8000, small: 10_000, medium: 20_000, large: 30_000, full: 60_000 });
    const p95Limit = ctx.pick({ tiny: 3000, small: 3000, medium: 3500, large: 4000, full: 5000 }); // a person still calls this responsive; measured on a shared dev host: tiny 0.45-2.6 s, small 2.3 s
    const gateway = ctx.stack.base;
    const crowd = await pickCrowdBase(ctx);
    // through the edge one address may make 6,000 requests a minute (RATE_LIMIT_PER_MIN, and the gateway never believes a client-supplied
    // X-Forwarded-For): a single machine cannot be a crowd there, so it paces itself to stay under that budget
    const periodMs = crowd.direct ? periodMs0 : Math.max(periodMs0, Math.ceil(pollerCount / 60) * 1000);
    const examId = ctx.examId;
    ctx.log(`the crowd polls ${crowd.direct ? `the lookup service directly (${crowd.base}), each poller from its own source address` : `through the gateway (${gateway}), paced to ${Math.round(pollerCount / (periodMs / 1000))} requests/s`}; downloads go through the gateway`);

    const world = await ctx.step(`build the world: ${n} seated candidates, admit card inputs in place`, () => buildSeatedWorld(ctx, n, { forCards: true }));
    const ids = world.pop.ids();

    /* ------------------------------------------------------------------ the crowd */
    const pollerIdx = sampleSpread(
      Array.from({ length: n }, (_, i) => i),
      pollerCount,
    );
    const clients = await ctx.step(`mint ${pollerIdx.length} candidate sessions (one source address each)`, () => mintCandidates(ctx, pollerIdx.map((i) => ids[i]!)));
    const pollers: Poller[] = pollerIdx.map((idx, k) => ({
      idx,
      id: ids[idx]!,
      kind: (k % 25 < 20 ? 'status' : k % 25 === 20 ? 'download' : 'public') as Kind,
      client: clients.get(ids[idx]!)!,
      rollNo: world.pop.rollNo(idx),
      lastAhead: null,
      lastRank: 0,
      readyAt: null,
      stateSeen: new Set(),
    }));
    // public pollers prove their identity with the date of birth (their own application tells it)
    await mapPool(
      pollers.filter((p) => p.kind === 'public'),
      16,
      async (p) => void (p.dob = (await p.client.get(`/api/v1/exams/${examId}/applications/me`)).body.profile.dob as string),
    );
    const mk = (p: Poller): { url: string; init: RequestInit } => {
      const ip = { 'x-forwarded-for': p.client.fixedHeaders['x-forwarded-for']!, accept: 'application/json' };
      const auth = { ...ip, authorization: `Bearer ${p.client.token}` };
      if (p.kind === 'status') return { url: `${crowd.base}/api/v1/exams/${examId}/cards/me/status`, init: { headers: auth } };
      if (p.kind === 'download') return { url: `${gateway}/api/v1/exams/${examId}/cards/me/download`, init: { headers: auth } };
      return { url: `${crowd.base}/api/v1/exams/${examId}/cards/lookup`, init: { method: 'POST', headers: { ...ip, 'content-type': 'application/json' }, body: JSON.stringify({ rollNo: p.rollNo, dob: p.dob }) } };
    };

    /* ------------------------------------------------------------------ idle baseline */
    const baseline = await ctx.step('baseline: status page latency while nothing is happening', async () => {
      const probe = pollers.filter((p) => p.kind === 'status').slice(0, 200);
      const lat: number[] = [];
      let notReleased = 0;
      await mapPool(probe, 10, async (p) => {
        const { url, init } = mk(p);
        const r = await timed(url, init);
        lat.push(r.ms);
        if (r.status === 200 && r.body?.state === 'NOT_RELEASED') notReleased++;
      });
      return { p50: percentile(lat, 50), p95: percentile(lat, 95), notReleased, n: probe.length };
    });
    ctx.check('before the release every status page answers NOT_RELEASED', baseline.notReleased === baseline.n, baseline);

    /* ------------------------------------------------------------------ release and poll */
    const t0 = Date.now();
    const { runId } = await releaseCards(ctx);
    let stopping = false;
    const T: Record<Kind, Tally> = { status: tally(), download: tally(), public: tally() };
    const publicNoDob = tally();
    const violations: Record<string, Array<unknown>> = { ordinal: [], ahead: [], eta: [], rank: [], aheadGrew: [], shape: [], leak: [] };
    const perState: Record<string, number> = {};
    let planned = false;
    const pending = new Set<Poller>(pollers);

    const observe = (p: Poller, state: string, position: any): void => {
      perState[state] = (perState[state] ?? 0) + 1;
      p.stateSeen.add(state);
      const rank = RANK[state];
      if (rank === undefined) violations.shape!.push({ idx: p.idx, state });
      else {
        if (rank < p.lastRank) violations.rank!.push({ idx: p.idx, from: p.lastRank, to: rank });
        p.lastRank = Math.max(p.lastRank, rank);
      }
      if (position) {
        if (position.ordinal !== p.idx + 1) violations.ordinal!.push({ idx: p.idx, ordinal: position.ordinal });
        if (position.aheadOfYou !== Math.max(0, position.ordinal - position.runDone)) violations.ahead!.push({ idx: p.idx, position });
        if (!Number.isInteger(position.etaSeconds) || position.etaSeconds < 0 || position.etaSeconds > position.aheadOfYou || (position.aheadOfYou === 0 && position.etaSeconds !== 0)) violations.eta!.push({ idx: p.idx, position });
        if (planned && p.lastAhead !== null && position.aheadOfYou > p.lastAhead + 0) violations.aheadGrew!.push({ idx: p.idx, was: p.lastAhead, now: position.aheadOfYou });
        p.lastAhead = position.aheadOfYou;
      }
    };

    const loop = async (p: Poller): Promise<void> => {
      const jitter = new Rng(`${ctx.seed}:poller:${p.idx}`);
      await sleep(jitter.next() * periodMs);
      while (!stopping && p.readyAt === null) {
        const { url, init } = mk(p);
        const t = T[p.kind];
        const r = await poll(url, init, t);
        t.n++;
        t.lat.push(r.ms);
        if (p.kind === 'status') {
          if (r.status !== 200) t.errors.push({ status: r.status || r.err!, what: 'status page' });
          else {
            observe(p, r.body.state, r.body.position);
            if (r.body.state === 'READY') {
              p.readyAt = Date.now();
              p.readyBody = r.body;
            }
          }
        } else if (p.kind === 'download') {
          if (r.status === 200) {
            p.readyAt = Date.now();
            observe(p, 'READY', null);
          } else if (r.status === 409 && r.body?.error?.code === 'CARD_NOT_READY') {
            const d = r.body.error.details ?? {};
            if (d.state === 'QUEUED' && d.ordinal !== undefined && d.ordinal !== p.idx + 1) violations.ordinal!.push({ idx: p.idx, download: d });
            perState['download:409'] = (perState['download:409'] ?? 0) + 1;
          } else t.errors.push({ status: r.status || r.err!, what: 'download' });
        } else {
          if (r.status !== 200) t.errors.push({ status: r.status || r.err!, what: 'public lookup' });
          else {
            observe(p, r.body.state, r.body.position);
            if (r.body.state === 'READY') p.readyAt = Date.now();
          }
          // the same check without the date of birth: only state and position, never the seat
          const a = await poll(`${crowd.base}/api/v1/exams/${examId}/cards/status?rollNo=${p.rollNo}`, { headers: { 'x-forwarded-for': p.client.fixedHeaders['x-forwarded-for']! } }, publicNoDob);
          publicNoDob.n++;
          publicNoDob.lat.push(a.ms);
          if (a.status !== 200) publicNoDob.errors.push({ status: a.status || a.err!, what: 'public status without DOB' });
          else if (a.body.centre || a.body.seatNo !== undefined || a.body.downloadUrl || a.body.shift) violations.leak!.push({ idx: p.idx, keys: Object.keys(a.body) });
        }
        if (p.readyAt === null) await sleep(periodMs * (0.8 + jitter.next() * 0.4));
      }
      pending.delete(p);
    };
    const loops = pollers.map((p) => loop(p));

    // ground truth of the generation, sampled while the crowd polls
    const trajectory: Array<{ t: number; done: number }> = [];
    const watcher = (async () => {
      while (!stopping) {
        const r = await cardRun(ctx, runId).catch(() => null);
        if (r) {
          trajectory.push({ t: Date.now() - t0, done: r.done });
          if (r.planned >= n || r.state !== 'PLANNING') planned = true;
        }
        await sleep(1000);
      }
    })();

    const run = await ctx.step(`generation runs while ${pollers.length} candidates poll (every ~${periodMs / 1000}s)`, async () => (await waitForCards(ctx, { runId, expected: n }))!);
    const genMs = Date.now() - t0;
    await ctx.step('every poller sees its own card READY', () =>
      until(`${pending.size} pollers still waiting`, async () => (pending.size === 0 ? true : false), { timeoutMs: Math.max(60_000, periodMs * 12), everyMs: 500 }).catch(() => undefined),
    );
    stopping = true;
    await Promise.all([...loops, watcher]);
    ctx.log(`generation: ${run.done}/${n} in ${Math.round(genMs / 1000)}s under load (${Math.round((n / genMs) * 1000)} cards/s, run avg ${run.avgRatePerSec}/s)`);

    /* ------------------------------------------------------------------ verdicts */
    const stat = (t: Tally) => `${t.n} requests, p50 ${Math.round(percentile(t.lat, 50))} ms, p95 ${Math.round(percentile(t.lat, 95))} ms, p99 ${Math.round(percentile(t.lat, 99))} ms, max ${Math.round(Math.max(0, ...t.lat))} ms, ${t.retried} retried after a connection error/502 (${JSON.stringify(t.retriedBy)}), ${t.errors.length} errors`;
    ctx.log(`status page    : ${stat(T.status)}   (idle baseline p50 ${Math.round(baseline.p50)} ms, p95 ${Math.round(baseline.p95)} ms)`);
    ctx.log(`download       : ${stat(T.download)}`);
    ctx.log(`public (DOB)   : ${stat(T.public)}`);
    ctx.log(`public (no DOB): ${stat(publicNoDob)}`);
    ctx.log(`observed states: ${JSON.stringify(perState)}`);
    const errs = [...T.status.errors, ...T.download.errors, ...T.public.errors, ...publicNoDob.errors];
    const retried = T.status.retried + T.download.retried + T.public.retried + publicNoDob.retried;
    ctx.check(`nothing fell over: ${T.status.n + T.download.n + T.public.n + publicNoDob.n} requests, no 5xx / 429 / timeout / connection error left after the browser's own retries (${retried} needed one)`, errs.length === 0, { count: errs.length, byStatus: errs.reduce<Record<string, number>>((m, e) => ((m[String(e.status)] = (m[String(e.status)] ?? 0) + 1), m), {}), sample: errs.slice(0, 5) });
    const p95 = percentile(T.status.lat, 95);
    // the bound scales with the machine's own idle speed (measured just before the run), so a busy laptop does not fail the scenario but a collapse does
    const limit = Math.max(p95Limit, Math.round(10 * baseline.p95));
    ctx.check(`the status page stayed responsive during generation (p95 ${Math.round(p95)} ms <= ${limit} ms = max(${p95Limit}, 10 x idle p95 ${Math.round(baseline.p95)}); max ${Math.round(Math.max(0, ...T.status.lat))} ms < 15 s)`, p95 <= limit && Math.max(0, ...T.status.lat) < 15_000, { p95, limit, max: Math.max(0, ...T.status.lat) });
    ctx.check('queue positions: the ordinal is the candidate\'s rank by roll number', violations.ordinal!.length === 0, violations.ordinal!.slice(0, 3));
    ctx.check('queue positions: people ahead = max(0, ordinal - done), exactly as documented', violations.ahead!.length === 0, violations.ahead!.slice(0, 3));
    ctx.check('queue positions: 0 <= ETA <= people ahead, and ETA is 0 when nobody is ahead', violations.eta!.length === 0, violations.eta!.slice(0, 3));
    ctx.check('a candidate never moves backwards (NOT_RELEASED -> QUEUED -> GENERATING -> READY)', violations.rank!.length === 0 && violations.shape!.length === 0, [...violations.rank!, ...violations.shape!].slice(0, 3));
    ctx.check('the number of people ahead never grows for a candidate once the run is planned', violations.aheadGrew!.length === 0, violations.aheadGrew!.slice(0, 3));
    ctx.check('the public check without a date of birth never reveals the seat, shift, centre or the download link', violations.leak!.length === 0, violations.leak!.slice(0, 3));
    const queuedSeen = pollers.filter((p) => p.stateSeen.has('QUEUED') || p.stateSeen.has('GENERATING')).length;
    // how many see a queue depends on how long generation lasts against the poll period (a quiet host renders 1,500 cards in ~15 s): this only has to show the run was not vacuous
    ctx.check(`candidates really saw a queue position while waiting (${queuedSeen} of ${pollers.length})`, queuedSeen >= Math.max(20, Math.floor(pollers.length * 0.15)), { queuedSeen });
    ctx.check('every poller ended up with its card READY', pending.size === 0 && pollers.every((p) => p.readyAt !== null), { stillWaiting: pollers.filter((p) => p.readyAt === null).length });

    ctx.eq('the run planned a card for every candidate and finished them all', [run.planned, run.done, run.failed, run.state], [n, n, 0, 'COMPLETED']);
    const sum = await cardSummary(ctx);
    ctx.eq('N cards ISSUED, none queued or replaced', [sum.cards.ISSUED, sum.cards.QUEUED, sum.cards.SUPERSEDED], [n, 0, 0]);

    /* ------------------------------------------------------------------ ready: the PDF, the QR, the read model */
    const ready = pollers.filter((p) => p.kind === 'status' && p.readyBody).slice(0, 400);
    ctx.check('every READY status carries version 1, centre, shift, seat and the download link', ready.every((p) => p.readyBody.version === 1 && p.readyBody.centre?.name && p.readyBody.shift?.label && Number.isInteger(p.readyBody.seatNo) && p.readyBody.downloadUrl === `/api/v1/exams/${examId}/cards/me/download`), ready.filter((p) => !(p.readyBody.centre?.name && p.readyBody.downloadUrl)).slice(0, 2).map((p) => p.readyBody));
    const sample = sampleSpread(pollers, ctx.pick({ tiny: 120, small: 200, medium: 300, large: 400, full: 500 }));
    const downloads = await ctx.step(`ready: ${sample.length} candidates download their PDF and their QR verifies`, () =>
      mapPool(sample, 16, async (p) => {
        const dl = await p.client.getBytes(`/api/v1/exams/${examId}/cards/me/download`);
        const h = await cardHistory(ctx, p.id);
        const token = h.versions[0]?.token ?? '';
        const v = await until('QR verifies', async () => {
          const r = await verifyToken(ctx, token);
          return r.valid ? r : false;
        }, { timeoutMs: 30_000, everyMs: 200 });
        return { ok: dl.status === 200 && dl.bytes.subarray(0, 5).toString('latin1') === '%PDF-' && dl.bytes.length === h.versions[0]!.sizeBytes && dl.headers.get('etag') === `"${token}"`, valid: v.valid && v.status === 'VALID' && v.cardVersion === 1 };
      }),
    );
    ctx.check('the PDFs download (200, %PDF, recorded size, ETag = token) and every QR check says VALID', downloads.every((d) => d.ok && d.valid), downloads.filter((d) => !(d.ok && d.valid)).length);
    const rm = await readModelStatus(ctx);
    ctx.check('the lookup read model holds N READY cards and N VALID tokens', rm.projections.cardsCurrent.byState.ISSUED === n && rm.projections.cardVersions.byStatus.VALID === n, rm.projections.cardsCurrent);

    /* ------------------------------------------------------------------ the read model survives the card service being down */
    await ctx.step('the admit card service is stopped: status pages and the QR check keep answering', async () => {
      const probe = sampleSpread(
        pollers.filter((p) => p.kind === 'status'),
        60,
      );
      const tokens = await mapPool(probe, 12, async (p) => (await cardHistory(ctx, p.id)).versions[0]!.token);
      await pauseComponent(ctx, 'admitcards');
      try {
        const results = await mapPool(probe, 12, async (p) => {
          const st = await timed(`${crowd.base}/api/v1/exams/${examId}/cards/me/status`, mk(p).init);
          const dl = await timed(`${gateway}/api/v1/exams/${examId}/cards/me/download`, mk({ ...p, kind: 'download' }).init);
          return { st: st.status === 200 && st.body.state === 'READY', dl: dl.status };
        });
        const verifies = await mapPool(tokens, 12, (t) => verifyToken(ctx, t));
        ctx.check('status pages answer READY from the read model while the admit card service is down', results.every((r) => r.st), results.filter((r) => !r.st).length);
        ctx.check('the QR check still answers VALID (the lookup service does not depend on the card service)', verifies.every((v) => v.valid && v.status === 'VALID'), verifies.filter((v) => !v.valid).slice(0, 2));
        ctx.check('the download says the service is unavailable (503): it never pretends and never hangs', results.every((r) => r.dl === 503), results.map((r) => r.dl).slice(0, 5));
      } finally {
        await ctx.stack.chaos.resume('admitcards');
      }
    });
    ctx.log(`generation trajectory (s: done): ${trajectory.filter((_, i) => i % Math.max(1, Math.floor(trajectory.length / 8)) === 0).map((x) => `${Math.round(x.t / 1000)}:${x.done}`).join('  ')}`);
  },
};
