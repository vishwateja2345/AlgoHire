/**
 * Scenario 12: results go live at the announced minute, for everyone at once, and lookups keep working with the scoring services stopped.
 *
 * Purpose   The chairman: "it must go live at the exact minute we announce, for everyone at once". The IT cell: lookups must work at peak
 *           even with the scoring services stopped. Design decision D1 makes visibility a pure function of (revision state, exam clock):
 *           a revision is visible iff it is READY in the lookup service and examClock >= publishAt. Nothing runs at the minute.
 * Setup     A complete exam through the public APIs (seeded applicants, real allocation, answer key, sheets uploaded by the scan-hub
 *           simulator and read by OMR, scoring, final key, FINAL normalisation) and a staged revision 1 whose publishAt is an instant on the
 *           EXAM clock one hour away. The independent oracle (exact normalisation, merit order, selection) predicts every answer.
 * Faults    * the scoring AND results services (and their workers) are stopped for the whole minute (chaos pause; SCENARIO_STOP_MODE=process
 *             really stops the processes through the dev-stack supervisor / docker compose);
 *           * the exam clock is set a few seconds before the minute, so the minute arrives in the middle of a burst of hundreds of parallel
 *             lookups plus sequential streams; wrong-date-of-birth lookups are mixed in. A crowd needs thousands of source addresses, which
 *             the public edge (one address = 6,000 requests a minute, X-Forwarded-For not believed) cannot give one test machine: the crowd
 *             therefore knocks on the lookup service directly, each visitor with its own address (CROWD_TARGET=gateway forces the edge), while
 *             a paced trickle of lookups goes through the public gateway and is judged by exactly the same rules.
 * Checks    before the minute: every lookup (right or wrong DOB, direct and through the edge) is 425 and carries no result data, no marks/name
 *           in headers, no cacheable validators, no cache entry exists in Redis, the public notice list is empty, results/stats/helpdesk/staff
 *           and department views show nothing, no result.published / selection.revised event exists and the notification campaign has sent
 *           nothing; across the minute: zero early answers, zero wrong answers (every 200 equals the oracle for that candidate), zero late 425s,
 *           no flapping back to 425 once somebody saw a result, every request answered 200/425/404 as it must be;
 *           after: every candidate gets exactly the oracle's document, public lookup == candidate /me, the notice list shows the revision,
 *           with scoring and results STILL stopped; then the services are restored, the results service records the publication, and the
 *           notification campaign of the revision completes (invariant 9 sees it).
 * Invariants 6 (nobody sees any result before the announced minute; a result is published only after the gate), 10 (no personal data in
 *           answers), 9 (notifications still go out after publication) plus every platform invariant at the end (LOOK-1..., RES-*, NOTIF-*).
 * Scale     tiny 200 candidates (a few minutes on a loaded machine), small 1,500 (all of them looked up several times; 3,000 sequential), medium
 *           6,000, large 24,000, full = 9 lakh candidates and the brief's 20 lakh lookups in the first hour (average 556/s; the burst concurrency
 *           2,000 models the peak): the same code, the same checks, run against a multi-replica lookup tier. Only tiny..medium are run in CI.
 *           `full` is `--scale full`: hours of setup (seeding, scanning and scoring 9 lakh sheets; staging alone took ~3 minutes in the measurements of
 *           docs/services/results.md), so it is a documented configuration that this repository has not been run at.
 */
import { campaignOf, checkAll, closeLookupAgents, closedGateProblems, createWorld, defineDepartments, examNowMs, expectation, finaliseKey, finalNormalisation, lookupOnce, lookupProblems, latencyStats, burst, ledgerCounts, redisKeys, round1, secondsSince, stageRevision, statusOf, stopServices, sweep, visitorAddress, waitCampaignComplete, waitPublished, windowFor, configureCampaign, getRevision, transport } from '../lib/pubworld';
import type { LookupBody, RawLookup } from '../lib/pubworld';
import type { Scenario } from '../lib/runner';
import { sleep } from '@ph/kernel';
import { until } from '../lib/http';

const STOP = ['scoring', 'scoring-worker', 'results', 'results-worker'];
/** what a stopped service looks like from the edge: the gateway cannot reach it (502/504) or it is paused (503) */
const DOWN = [502, 503, 504];

interface Tally {
  total: number;
  n425: number;
  n200: number;
  n404: number;
  /** answers of the public edge's own per-address limiter (only tolerated on the paced gateway trickle) */
  throttled: number;
  tolerate429: boolean;
  early200: string[];
  late425: string[];
  wrong200: string[];
  leaks: string[];
  unexpected: string[];
  /** earliest completion of a 200, latest start of a 425 (local wall clock) */
  min200End: number;
  max425Start: number;
  last425End: number;
  lat: Array<Pick<RawLookup, 'startMs' | 'endMs' | 'status'>>;
  returnedToClosed: boolean;
}

const newTally = (tolerate429 = false): Tally => ({ total: 0, n425: 0, n200: 0, n404: 0, throttled: 0, tolerate429, early200: [], late425: [], wrong200: [], leaks: [], unexpected: [], min200End: Infinity, max425Start: -Infinity, last425End: -Infinity, lat: [], returnedToClosed: false });

/** One lookup through the public edge: its own limiter (429) is not an answer about results, so a throttled call is repeated a little later. */
async function viaEdge(base: string, examId: string, rollNo: string, dob: string, visitor: string, wrongDob = false): Promise<RawLookup> {
  let r = await lookupOnce(base, examId, rollNo, dob, { visitor, wrongDob });
  for (let k = 0; k < 6 && r.status === 429; k++) {
    await sleep(2000);
    r = await lookupOnce(base, examId, rollNo, dob, { visitor, wrongDob });
  }
  return r;
}

/** Round-trip time of a cheap public call (median of five), used to size the lead before the minute on a loaded machine. */
async function roundTripMs(base: string, examId: string): Promise<number> {
  const t: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    await fetch(`${base}/api/v1/exams/${examId}/results/status`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.arrayBuffer()).catch(() => undefined);
    t.push(Date.now() - t0);
  }
  return t.sort((a, b) => a - b)[2]!;
}

export const scenario12: Scenario = {
  id: 12,
  slug: 'result-day',
  title: 'Results go live at the announced minute for everyone at once; lookups survive with scoring and results stopped',
  invariants: [6, 9, 10],
  level: 'strong',
  async run(ctx) {
    ctx.onCleanup(async () => closeLookupAgents());
    const n = ctx.pick({ tiny: 200, small: 1500, medium: 6000, large: 24000, full: 900_000 });
    // visitors refreshing the page: `concurrency` independent clients, each asking again every `thinkMs` (a closed loop at full speed would only
    // measure how fast the edge can queue); `streams` strictly sequential clients add `seqTarget` requests spread over the window
    const loadProfile = { useCandidateCount: false };
    const concurrency = ctx.pick({ tiny: 150, small: 300, medium: 500, large: 800, full: 2000 }, loadProfile);
    const thinkMs = ctx.pick({ tiny: 300, small: 600, medium: 1000, large: 1500, full: 1000 }, loadProfile);
    const streams = ctx.pick({ tiny: 4, small: 8, medium: 12, large: 16, full: 32 }, loadProfile);
    const seqTarget = ctx.pick({ tiny: 400, small: 3000, medium: 4000, large: 6000, full: 20_000 }, loadProfile);
    const leadMs = ctx.pick({ tiny: 5, small: 5, medium: 6, large: 8, full: 10 }, loadProfile) * 1000;
    const postMs = 3000;
    const edgeStreams = 2;

    const world = await createWorld(ctx, { n });
    const { stack } = world; // the stack with a patient admin client; the crowd and the edge are reached explicitly below
    const gateway = stack.base;
    const crowd = world.crowd;
    ctx.log(`the crowd knocks on ${crowd.direct ? `the lookup service directly (${crowd.base}), one source address per visitor` : `the public gateway (${crowd.base}): one address, so the edge's own limit of 6,000 requests a minute will bind`}; ${edgeStreams} streams use the public gateway (${gateway})`);
    await ctx.step('40 departments, final answer key, FINAL normalisation', async () => {
      await defineDepartments(world);
      await finaliseKey(world);
    });
    const run = await finalNormalisation(world);
    const exp = expectation(world);

    /* ---------------------------------------------------------------- stage: sealed until the announced minute */
    const examNow = await examNowMs(world);
    const publishAt = new Date(Math.ceil((examNow + 3_600_000) / 1000) * 1000).toISOString();
    const T = Date.parse(publishAt);
    const staged = await ctx.step(`stage revision 1, publishAt ${publishAt} on the exam clock`, async () => {
      const st = await stageRevision(world, { normRunId: run.normRunId, publishAt });
      // scaled-down delivery window (n / 500 s keeps the brief's 500 messages/s) and receipt time-outs, so the campaign finishes inside the scenario
      await configureCampaign(world, 1, { windowSeconds: windowFor(n), smsReceiptTimeoutSec: 5, waReceiptTimeoutSec: 15 });
      return st;
    });
    ctx.log(`staged ${n} rows in ${staged.stagingMs} ms (sealed in the read model, invisible)`);
    ctx.eq('the staged revision digest equals the independent oracle (every rank, position, mark and selection)', staged.manifest.digest, exp.digest);
    ctx.eq('the revision is sealed: not visible, not live', [staged.manifest.visible, staged.manifest.live], [false, false]);

    /* ---------------------------------------------------------------- before the minute: nothing at all */
    const sampleIds = ctx.rng.shuffle([...world.cands]).slice(0, 5);
    const wrongDobOf = (dob: string): string => (dob.slice(0, 4) === '1990' ? `1991${dob.slice(4)}` : `1990${dob.slice(4)}`);
    await ctx.step('before the minute: every lookup is 425 and carries no result data', async () => {
      const everyone = world.cands.length <= 30_000 ? world.cands : ctx.rng.shuffle([...world.cands]).slice(0, 30_000);
      const rs = await sweep(crowd.base, ctx.examId, everyone, 48);
      const bad: string[] = [];
      rs.forEach((r, i) => bad.push(...closedGateProblems(r, everyone[i]!, publishAt)));
      checkAll(ctx, 'every lookup before the minute is a bare 425 (no data, no cacheable header)', bad, rs.length);
      const wrongDob = ctx.rng.shuffle([...world.cands]).slice(0, Math.min(60, n));
      const wr = await Promise.all(wrongDob.map((c, i) => lookupOnce(crowd.base, ctx.examId, c.rollNo, wrongDobOf(c.dob), { visitor: visitorAddress(900_000 + i), wrongDob: true })));
      checkAll(ctx, 'a WRONG date of birth before the minute is the same bare 425 (the gate answers before identity is even looked at)', wr.flatMap((r, i) => closedGateProblems(r, wrongDob[i]!, publishAt)), wr.length);
      const edge = await Promise.all(sampleIds.map((c, i) => viaEdge(gateway, ctx.examId, c.rollNo, i % 2 === 0 ? c.dob : wrongDobOf(c.dob), visitorAddress(910_000 + i), i % 2 === 1)));
      checkAll(ctx, 'through the PUBLIC gateway too: right and wrong date of birth are the same bare 425', edge.flatMap((r, i) => closedGateProblems(r, sampleIds[i]!, publishAt)), edge.length);

      const status = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/status`);
      ctx.eq('public status says ANNOUNCED with the minute and nothing else', status.body, { state: 'ANNOUNCED', publishAt });
      const notices = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/notifications`);
      ctx.eq('the public notification list is empty before the minute', notices.body, { items: [] });
      const stats = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/stats`, { ok: [425] });
      ctx.check('public statistics are 425 before the minute', stats.status === 425 && !JSON.stringify(stats.body).includes('histogram'), { status: stats.status, body: stats.body });

      const tokens = await stack.candidateTokens(sampleIds.map((c) => c.candidateId));
      const me = await Promise.all(sampleIds.map((c) => tokens.get(c.candidateId)!.get(`/api/v1/exams/${ctx.examId}/results/me`, { ok: [425] })));
      ctx.check('the signed-in candidate gets 425 too (no data)', me.every((r) => r.status === 425 && !('marks' in (r.body ?? {}))), me.map((r) => r.status));
      const merit = await world.roles.resultsOfficer.get(`/api/v1/exams/${ctx.examId}/results/merit`, { ok: [403] });
      ctx.check('even the results desk cannot read merit rows before the minute (403 NOT_PUBLISHED)', merit.status === 403 && merit.body?.error?.code === 'NOT_PUBLISHED', merit.body);
      const manifest = await getRevision(world, 1);
      ctx.check('staff see only the manifest (counts and digest), never rows', manifest.count === n && !('items' in (manifest as object)), manifest);
      const tl = await world.roles.helpdesk.get(`/api/v1/exams/${ctx.examId}/timeline/${sampleIds[0]!.rollNo}`);
      ctx.check(
        'the helpdesk timeline shows no result before the minute',
        tl.body.answers.whyDidMyMarksChange === 'Results are not published yet.' && !tl.body.entries.some((e: { kind: string }) => e.kind === 'RESULT_PUBLISHED'),
        tl.body.answers,
      );
      const keys = await redisKeys(`res:${ctx.examId}:*`, gateway);
      ctx.check('no result is cached while the gate is closed (no res:* key in Redis)', keys !== null && keys.length === 0, keys?.slice(0, 5) ?? 'Set REDIS_URL to the Redis instance serving this stack.');

      // every other path to a result is shut as well: departments, the event history, the notification campaign
      const dept = world.departments[0]!;
      const sel = await stack.admin.get(`/api/v1/exams/${ctx.examId}/departments/${dept.deptId}/selection`, { ok: [403, 404] });
      ctx.check('a department cannot read its selection list before the minute (403 NOT_PUBLISHED)', sel.status === 403 && sel.body?.error?.code === 'NOT_PUBLISHED', { status: sel.status, body: sel.body?.error });
      const counts = await ledgerCounts(world);
      ctx.check('nothing was announced about a result: no result.published and no selection.revised event exists yet', !counts['result.published.v1'] && !counts['selection.revised.v1'], counts);
      const camp = await campaignOf(world, 1);
      ctx.check('the notification campaign exists but is only COLLECTING: not one message was sent', camp?.state === 'COLLECTING' && camp.reached === 0 && (camp.actual?.SMS?.accepted ?? 0) + (camp.actual?.WHATSAPP?.accepted ?? 0) === 0, { state: camp?.state, reached: camp?.reached, actual: camp?.actual });
    });

    /* ---------------------------------------------------------------- stop the services behind the read model */
    const stopped = await ctx.step('stop the scoring and results services (and their workers)', async () => stopServices(ctx, STOP));
    ctx.log(`stop mode: ${stopped.mode}`);
    const downProbe = async () => ({
      scoring: await statusOf(world.strict.resultsOfficer, `/api/v1/exams/${ctx.examId}/scoring/summary`),
      results: await statusOf(world.strict.resultsOfficer, `/api/v1/exams/${ctx.examId}/results/revisions`),
    });
    const down1 = await downProbe();
    ctx.check('scoring and results really are down (the edge cannot reach them: 502/503/504)', DOWN.includes(down1.scoring) && DOWN.includes(down1.results), down1);
    const svc = await stack.admin.get<{ services: Array<{ name: string; ok: boolean }> }>('/api/v1/ops/services');
    ctx.check('the control room lists scoring and results as down', ['scoring', 'results'].every((s) => svc.body.services.find((x) => x.name === s)?.ok === false), svc.body.services.filter((s) => !s.ok).map((s) => s.name));

    /* ---------------------------------------------------------------- the minute, in the middle of a burst */
    const tally = newTally();
    const seq = newTally();
    const edge = newTally(true);
    await ctx.step(`the minute arrives during ${concurrency} parallel lookups, ${streams} sequential streams and ${edgeStreams} streams through the public gateway`, async () => {
      transport.retried = 0;
      transport.failed = 0;
      const rtt = Math.max(await roundTripMs(crowd.base, ctx.examId), await roundTripMs(gateway, ctx.examId));
      const tolMs = Math.max(500, Math.min(4000, Math.round(3 * rtt)));
      const lead = Math.max(leadMs, 8 * rtt + 4000, 12_000);
      let localT = Infinity;
      let windowEnd = Infinity;
      let hardStop = Infinity;
      let finished = false;
      const judge = (t: Tally) => (r: RawLookup, c: (typeof world.cands)[number]) => {
        const e = exp.byRoll.get(c.rollNo)!;
        t.total++;
        if (t.lat.length < 4000 || t.total % 10 === 0) t.lat.push({ startMs: r.startMs, endMs: r.endMs, status: r.status });
        if (r.error) return void t.unexpected.push(`${c.rollNo}: ${r.error}`);
        if (r.status === 429 && t.tolerate429) return void t.throttled++;
        if (r.status === 425) {
          if (t.n200 > 0) t.returnedToClosed = true;
          t.n425++;
          t.max425Start = Math.max(t.max425Start, r.startMs);
          t.last425End = Math.max(t.last425End, r.endMs);
          if (r.startMs > localT + tolMs) t.late425.push(`${c.rollNo}: 425 started ${r.startMs - localT} ms after the minute`);
          const p = closedGateProblems(r, c, publishAt);
          if (p.length) t.leaks.push(...p.slice(0, 2));
        } else if (r.status === 200) {
          t.n200++;
          t.min200End = Math.min(t.min200End, r.endMs);
          if (r.wrongDob) t.wrong200.push(`${c.rollNo}: 200 for a WRONG date of birth`);
          if (r.endMs < localT - 50) t.early200.push(`${c.rollNo}: answered ${localT - r.endMs} ms BEFORE the minute`);
          const p = lookupProblems(r.body as LookupBody, c, e, { revision: 1, publishAt, keyVersion: 1, specVersion: 1 });
          if (p.length) t.wrong200.push(...p.slice(0, 2));
        } else if (r.status === 404 && r.wrongDob) {
          t.n404++;
          if (r.endMs < localT - 50) t.early200.push(`${c.rollNo}: identity answered (404) before the minute`);
          const text = JSON.stringify(r.body).toLowerCase();
          if (text.includes(c.name.toLowerCase()) || text.includes('normalised')) t.leaks.push(`${c.rollNo}: the 404 mentions candidate data`);
        } else {
          t.unexpected.push(`${c.rollNo}: status ${r.status} (wrongDob=${r.wrongDob})`);
        }
      };
      const streamTallies = Array.from({ length: streams }, () => newTally());
      const edgeTallies = Array.from({ length: edgeStreams }, () => newTally(true));
      // a slow shared machine answers fewer requests in the same seconds: the sequential and the gateway streams therefore keep going (up to 90 s after the
      // minute) until they have recorded enough answers on both sides of the minute to be a meaningful sample; correctness is judged per request either way
      const answered = (ts: Tally[]) => ts.reduce((a, t) => a + t.n200 + t.n404, 0);
      const notYet = (ts: Tally[]) => ts.reduce((a, t) => a + t.n425, 0);
      const seqNeed = Math.max(60, Math.round(seqTarget * 0.25));
      const timeIsUp = () => finished || Date.now() >= hardStop;
      const seqEnough = () => timeIsUp() || (Date.now() >= windowEnd + 500 && notYet(streamTallies) + answered(streamTallies) >= seqNeed && answered(streamTallies) >= 10);
      const edgeEnough = () => timeIsUp() || (Date.now() >= windowEnd + 500 && answered(edgeTallies) >= 12);
      const startedAt = Date.now();
      const sequential = Promise.all([
        ...streamTallies.map((t, k) => burst({ base: crowd.base, examId: ctx.examId, cands: world.cands, concurrency: 1, untilMs: Infinity, stop: seqEnough, rng: ctx.rng, pauseMs: 5, visitorBase: 5_000_000 + k * 100_000 }, judge(t))),
        // the public gateway: about 10 requests a second per stream, far below its per-address budget
        ...edgeTallies.map((t, k) => burst({ base: gateway, examId: ctx.examId, cands: world.cands, concurrency: 1, untilMs: Infinity, stop: edgeEnough, rng: ctx.rng, pauseMs: 90, visitorBase: 9_000_000 + k * 100_000 }, judge(t))),
      ]);
      const [bursts, stamp, streamCounts] = await (async () => {
        try {
          // Give every stream a closed-gate sample before opening the release window. Congestion in the initial burst must not prevent these observations.
          await until('all direct and gateway streams observed the closed gate', async () => [...streamTallies, ...edgeTallies].every((t) => t.n425 >= 3), { timeoutMs: 60_000, everyMs: 100 });
          const set = await stack.clock.setTo(ctx.examId, new Date(T - lead).toISOString());
          localT = T - set.offsetMs;
          windowEnd = localT + postMs;
          hardStop = localT + 90_000;
          if (localT - Date.now() < 1000) throw new Error('the clock adjustment took too long to observe the release burst');
          ctx.log(`median round trip ${rtt} ms, ${round1((localT - Date.now()) / 1000)} s until release, ${tolMs} ms post-release tolerance for 425`);
          const stampede = (async () => {
            await sleep(Math.max(0, localT - 20 - Date.now()));
            const visitors = ctx.rng.shuffle([...world.cands]).slice(0, concurrency);
            await Promise.all(visitors.map(async (c, i) => judge(tally)(await lookupOnce(crowd.base, ctx.examId, c.rollNo, c.dob, { visitor: visitorAddress(3_000_000 + i), sockets: concurrency + 8 }), c)));
            return visitors.length;
          })();
          return await Promise.all([
            burst({ base: crowd.base, examId: ctx.examId, cands: world.cands, concurrency, untilMs: windowEnd, rng: ctx.rng, wrongDobShare: 0.01, pauseMs: thinkMs, visitorBase: 1_000_000 }, judge(tally)),
            stampede,
            sequential,
          ]);
        } finally {
          finished = true;
          await sequential;
        }
      })();
      const seqs = streamCounts.slice(0, streams).reduce((a, b) => a + b, 0);
      const edgeSent = streamCounts.slice(streams).reduce((a, b) => a + b, 0);
      const fold = (into: Tally, from: Tally[]) => {
        for (const t of from) {
          into.total += t.total;
          into.n425 += t.n425;
          into.n200 += t.n200;
          into.n404 += t.n404;
          into.throttled += t.throttled;
          into.early200.push(...t.early200);
          into.late425.push(...t.late425);
          into.wrong200.push(...t.wrong200);
          into.leaks.push(...t.leaks);
          into.unexpected.push(...t.unexpected);
          into.min200End = Math.min(into.min200End, t.min200End);
          into.max425Start = Math.max(into.max425Start, t.max425Start);
          into.last425End = Math.max(into.last425End, t.last425End);
          into.lat.push(...t.lat);
        }
      };
      fold(seq, streamTallies);
      fold(edge, edgeTallies);
      const secs = (Date.now() - startedAt) / 1000;
      const all = [tally, seq, edge];
      const sum = (f: (t: Tally) => number) => all.reduce((a, t) => a + f(t), 0);
      const lat = latencyStats([...tally.lat, ...seq.lat]);
      const edgeLat = latencyStats(edge.lat.filter((r) => r.status !== 429));
      const requests = sum((t) => t.total);
      ctx.log(`${requests} lookups (${bursts} refreshes by ${concurrency} visitors, ${stamp} in the stampede, ${seqs} sequential over ${streams} streams, ${edgeSent} through the public gateway) in ${round1(secs)} s (${Math.round(requests / secs)}/s): ${sum((t) => t.n425)} x 425, ${sum((t) => t.n200)} x 200, ${sum((t) => t.n404)} x 404 (wrong DOB), ${edge.throttled} throttled by the edge; crowd latency p50 ${lat.p50} / p95 ${lat.p95} / p99 ${lat.p99} ms, gateway p50 ${edgeLat.p50} / p99 ${edgeLat.p99} ms; transport retries ${transport.retried}, failed ${transport.failed}`);
      checkAll(ctx, 'ZERO early answers: nobody got a result (or an identity answer) before the minute', all.flatMap((t) => t.early200), requests);
      checkAll(ctx, 'ZERO wrong answers: every document equals the independent oracle, and no wrong date of birth got data', all.flatMap((t) => t.wrong200), sum((t) => t.n200));
      checkAll(ctx, 'ZERO data in any 425 (body, headers, validators)', all.flatMap((t) => t.leaks), sum((t) => t.n425));
      checkAll(ctx, `ZERO late answers: after the minute nobody is still told "not yet" (clock skew tolerance ${tolMs} ms)`, all.flatMap((t) => t.late425), sum((t) => t.n425));
      checkAll(ctx, 'every request was answered 200 / 425 / 404-for-wrong-DOB (no 5xx; the edge\'s own 429 only on the gateway streams; connection errors only after retries)', all.flatMap((t) => t.unexpected), requests);
      ctx.check('connection-level failures stayed negligible (under 0.5% of the lookups, after two retries each)', transport.failed <= Math.max(1, Math.floor(0.005 * requests)), { failed: transport.failed, retried: transport.retried, requests });
      ctx.check('the burst really straddled the minute (both 425 and 200 answers)', tally.n425 > 0 && tally.n200 > 0, { n425: tally.n425, n200: tally.n200 });
      ctx.check('the public gateway streams straddled it too (at least 10 answers, both "not yet" and results)', edge.n425 >= 3 && edge.n200 >= 3 && edge.n425 + edge.n200 + edge.n404 >= 10, { n425: edge.n425, n200: edge.n200, n404: edge.n404, throttled: edge.throttled });
      const lastClosed = Math.max(...all.map((t) => t.max425Start));
      const firstOpen = Math.min(...all.map((t) => t.min200End));
      ctx.check('everyone at once: no request started after somebody had already received a result got "not yet" (no flapping at the minute)', lastClosed <= firstOpen + 5, { lastClosedStart: lastClosed - localT, firstOpenEnd: firstOpen - localT });
      ctx.log(`first result completed ${round1(firstOpen - localT)} ms after the minute, last "not yet" response completed ${round1(Math.max(...all.map((t) => t.last425End)) - localT)} ms after it`);
      const sequentialTallies = [...streamTallies, ...edgeTallies];
      ctx.check(`each of the ${streams + edgeStreams} sequential streams is monotone: "not yet" answers, then results, never back`, sequentialTallies.every((t) => t.n425 > 0 && t.n200 > 0 && !t.returnedToClosed), sequentialTallies.map(({ n425, n200, returnedToClosed }) => ({ n425, n200, returnedToClosed })));
      ctx.check(`${seq.total} sequential lookups were answered (a quarter of the ${seqTarget} the scale aims for is the floor on a loaded machine)`, seq.total >= Math.round(seqTarget * 0.25), seq.total);
    });

    /* ---------------------------------------------------------------- after the minute, services STILL stopped */
    await ctx.step('after the minute, scoring and results still stopped: every candidate gets exactly the oracle document', async () => {
      const everyone = world.cands.length <= 30_000 ? world.cands : ctx.rng.shuffle([...world.cands]).slice(0, 30_000);
      const t0 = Date.now();
      const rs = await sweep(crowd.base, ctx.examId, everyone, 64, 7_000_000);
      const bad: string[] = [];
      rs.forEach((r, i) => {
        if (r.status !== 200) bad.push(`${everyone[i]!.rollNo}: status ${r.status}`);
        else bad.push(...lookupProblems(r.body as LookupBody, everyone[i]!, exp.byRoll.get(everyone[i]!.rollNo)!, { revision: 1, publishAt, keyVersion: 1, specVersion: 1 }));
      });
      checkAll(ctx, 'every candidate is served the correct published result (rank, marks, selection) from the read model alone', bad, rs.length);
      ctx.log(`${rs.length} lookups in ${secondsSince(t0)} s`);
      const sameDoc = await Promise.all([1, 2, 3].map((k) => lookupOnce(crowd.base, ctx.examId, sampleIds[0]!.rollNo, sampleIds[0]!.dob, { visitor: visitorAddress(8_000_000 + k) })));
      ctx.check('identical for everyone: the same candidate gets a byte-identical document from different visitors', new Set(sameDoc.map((r) => JSON.stringify(r.body))).size === 1, sameDoc.map((r) => r.status));
      const tokens = await stack.candidateTokens(sampleIds.map((c) => c.candidateId));
      const mine = await Promise.all(sampleIds.map((c) => tokens.get(c.candidateId)!.get(`/api/v1/exams/${ctx.examId}/results/me`)));
      const pub = await Promise.all(sampleIds.map((c, i) => viaEdge(gateway, ctx.examId, c.rollNo, c.dob, visitorAddress(8_100_000 + i))));
      ctx.check('the candidate\'s own /results/me equals the public lookup (through the public gateway)', mine.every((r, i) => JSON.stringify(r.body) === JSON.stringify(pub[i]!.body)), mine.map((r) => r.status));
      const edgeDocs = pub.flatMap((r, i) => (r.status === 200 ? lookupProblems(r.body as LookupBody, sampleIds[i]!, exp.byRoll.get(sampleIds[i]!.rollNo)!, { revision: 1, publishAt, keyVersion: 1, specVersion: 1 }) : [`${sampleIds[i]!.rollNo}: status ${r.status}`]));
      checkAll(ctx, 'the same documents through the public gateway equal the oracle', edgeDocs, pub.length);
      const status = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/status`);
      ctx.eq('public status is LIVE with the revision and the announced minute', status.body, { state: 'LIVE', revision: 1, publishedAt: publishAt });
      const notices = await stack.anon.get<{ items: Array<{ revision: number; kind: string; publishAt: string; changedCount: number }> }>(`/api/v1/exams/${ctx.examId}/results/notifications`);
      ctx.check('the public notification list now shows the revision', notices.body.items.length === 1 && notices.body.items[0]!.revision === 1 && notices.body.items[0]!.kind === 'INITIAL' && notices.body.items[0]!.publishAt === publishAt, notices.body);
      const stats = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/stats`);
      ctx.check('public statistics are served too (and describe every candidate)', stats.body.candidates === n, { candidates: stats.body.candidates });
      const down2 = await downProbe();
      ctx.check('all of this with scoring and results STILL down: the lookup service alone served it', DOWN.includes(down2.scoring) && DOWN.includes(down2.results), down2);
      // Cache writes are asynchronous and bypassed while the Redis circuit is open. Confirm a real fill after the burst settles.
      const keys = await until('the live result cache accepts an entry after the burst', async () => {
        const observed = await redisKeys(`res:${ctx.examId}:*`, gateway);
        if (observed?.length) return observed;
        const c = sampleIds[0]!;
        const fresh = await lookupOnce(crowd.base, ctx.examId, c.rollNo, c.dob, { visitor: visitorAddress(8_200_000), timeoutMs: 2000 });
        if (fresh.status !== 200) throw new Error(`lookup returned ${fresh.status} while waiting for the live cache`);
        return false;
      }, { timeoutMs: 30_000, everyMs: 1000 });
      ctx.check('the cache is filled only now that the gate is open (res:* keys carry the visible revision)', keys.every((k) => k.endsWith(':1')), keys.slice(0, 3));
    });

    /* ---------------------------------------------------------------- restore and catch up */
    await ctx.step('restore scoring and results; the results service records the publication', async () => {
      await stopped.undo();
      const up = await until('scoring and results answer again', async () => {
        const p = await downProbe();
        return p.scoring === 200 && p.results === 200 ? p : false;
      }, { timeoutMs: 180_000, everyMs: 1000 });
      ctx.check('scoring and results answer again', up.scoring === 200 && up.results === 200, up);
      const m = await waitPublished(world, 1, 300_000);
      ctx.check('the results service recorded the publication at or after the announced minute (it only RECORDS: the minute itself needed nobody)', Date.parse(m.publishedAt!) >= T && m.status === 'PUBLISHED' && m.digest === exp.digest, { publishedAt: m.publishedAt, publishAt });
      const counts = await until(
        'result.published and one selection.revised per department are in the ledger',
        async () => {
          const c = await ledgerCounts(world);
          return (c['result.published.v1'] ?? 0) >= 1 && (c['selection.revised.v1'] ?? 0) >= world.departments.length ? c : false;
        },
        { timeoutMs: 180_000, everyMs: 500 },
      );
      ctx.eq('result.published was announced exactly once, selection.revised once per department', [counts['result.published.v1'], counts['selection.revised.v1']], [1, world.departments.length]);
    });

    await ctx.step('the notification campaign of the revision completes after the services return (invariant 9)', async () => {
      const c = await waitCampaignComplete(world, 1, Math.max(900_000, (n / 40) * 1000));
      ctx.check('every candidate of revision 1 is reached through at least one channel', c.targets.total === n && c.reached === n && c.pending === 0, { targets: c.targets, reached: c.reached, pending: c.pending });
      ctx.log(`campaign: ${c.plannedByChannel.SMS} planned on SMS, ${c.plannedByChannel.WHATSAPP} on WhatsApp, ${c.fallbacks} fallbacks, reached ${JSON.stringify(c.reachedByChannel)}`);
    });

    ctx.log(`timings (s): ${JSON.stringify(Object.fromEntries(Object.entries(world.timings).map(([k, v]) => [k, round1(v / 1000)])))} stage ${staged.stagingMs} ms`);
  },
};
