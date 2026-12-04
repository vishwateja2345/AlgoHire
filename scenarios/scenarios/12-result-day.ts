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
 *           * the exam clock is set to 4 s before the minute, so the minute arrives in the middle of a burst of hundreds of parallel
 *             lookups plus a sequential stream; wrong-date-of-birth lookups are mixed in.
 * Checks    before the minute: every lookup (right or wrong DOB) is 425 and carries no result data, no marks/name in headers, no cacheable
 *           validators, no cache entry exists in Redis, the public notice list is empty, results/stats/helpdesk/staff views show nothing;
 *           across the minute: zero early answers, zero wrong answers (every 200 equals the oracle for that candidate), zero late 425s,
 *           no flapping back to 425 once somebody saw a result, every request answered 200/425/404 as it must be;
 *           after: every candidate gets exactly the oracle's document, public lookup == candidate /me, the notice list shows the revision,
 *           with scoring and results STILL stopped; then the services are restored, the results service records the publication, and the
 *           notification campaign of the revision completes (invariant 9 sees it).
 * Invariants 6 (nobody sees any result before the announced minute; a result is published only after the gate), 10 (no personal data in
 *           answers), 9 (notifications still go out after publication) plus every platform invariant at the end (LOOK-1..., RES-*, NOTIF-*).
 * Scale     tiny 200 candidates (about a minute), small 1,500 (all of them looked up several times; 3,000 sequential), medium 6,000,
 *           large 24,000, full = 9 lakh candidates and the brief's 20 lakh lookups in the first hour (average 556/s; the burst concurrency
 *           2,000 models the peak): the same code, the same checks, run against a multi-replica lookup tier. Only tiny..medium are run in CI.
 */
import { checkAll, closeLookupAgents, closedGateProblems, createWorld, defineDepartments, examNowMs, expectation, finaliseKey, finalNormalisation, lookupOnce, lookupProblems, latencyStats, burst, ledgerCounts, redisKeys, round1, secondsSince, stageRevision, statusOf, stopServices, sweep, visitorAddress, waitCampaignComplete, waitPublished, windowFor, configureCampaign, getRevision, transport } from '../lib/pubworld';
import type { LookupBody, RawLookup } from '../lib/pubworld';
import type { Scenario } from '../lib/runner';
import { sleep } from '@ph/kernel';
import { until } from '../lib/http';

const STOP = ['scoring', 'scoring-worker', 'results', 'results-worker'];

interface Tally {
  total: number;
  n425: number;
  n200: number;
  n404: number;
  other: Record<string, number>;
  early200: string[];
  late425: string[];
  wrong200: string[];
  leaks: string[];
  unexpected: string[];
  /** earliest completion of a 200, latest start of a 425 (local wall clock) */
  min200End: number;
  max425Start: number;
  first200Start: number;
  last425End: number;
  lat: RawLookup[];
}

const newTally = (): Tally => ({ total: 0, n425: 0, n200: 0, n404: 0, other: {}, early200: [], late425: [], wrong200: [], leaks: [], unexpected: [], min200End: Infinity, max425Start: -Infinity, first200Start: Infinity, last425End: -Infinity, lat: [] });

export const scenario12: Scenario = {
  id: 12,
  slug: 'result-day',
  title: 'Results go live at the announced minute for everyone at once; lookups survive with scoring and results stopped',
  invariants: [6, 9, 10],
  level: 'strong',
  async run(ctx) {
    const { stack } = ctx;
    const n = ctx.pick({ tiny: 200, small: 1500, medium: 6000, large: 24000, full: 900_000 });
    // visitors refreshing the page: `concurrency` independent clients, each asking again every `thinkMs` (a closed loop at full speed would only
    // measure how fast the edge can queue); `streams` strictly sequential clients add `seqTarget` requests spread over the window
    const concurrency = ctx.pick({ tiny: 150, small: 300, medium: 500, large: 800, full: 2000 });
    const thinkMs = ctx.pick({ tiny: 300, small: 600, medium: 1000, large: 1500, full: 1000 });
    const streams = ctx.pick({ tiny: 4, small: 8, medium: 12, large: 16, full: 32 });
    const seqTarget = ctx.pick({ tiny: 400, small: 3000, medium: 4000, large: 6000, full: 20_000 });
    const leadMs = ctx.pick({ tiny: 4, small: 5, medium: 6, large: 8, full: 10 }) * 1000;
    const postMs = 3000;
    const base = stack.base;

    const world = await createWorld(ctx, { n });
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
    await ctx.step('before the minute: every lookup is 425 and carries no result data', async () => {
      const everyone = world.cands.length <= 30_000 ? world.cands : ctx.rng.shuffle([...world.cands]).slice(0, 30_000);
      const rs = await sweep(base, ctx.examId, everyone, 48);
      const bad: string[] = [];
      rs.forEach((r, i) => bad.push(...closedGateProblems(r, everyone[i]!, publishAt)));
      checkAll(ctx, 'every lookup before the minute is a bare 425 (no data, no cacheable header)', bad, rs.length);
      const wrongDob = ctx.rng.shuffle([...world.cands]).slice(0, Math.min(60, n));
      const wr = await Promise.all(wrongDob.map((c, i) => lookupOnce(base, ctx.examId, c.rollNo, c.dob.slice(0, 4) === '1990' ? `1991${c.dob.slice(4)}` : `1990${c.dob.slice(4)}`, { visitor: visitorAddress(900_000 + i), wrongDob: true })));
      checkAll(ctx, 'a WRONG date of birth before the minute is the same bare 425 (the gate answers before identity is even looked at)', wr.flatMap((r, i) => closedGateProblems(r, wrongDob[i]!, publishAt)), wr.length);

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
      const keys = await redisKeys(`res:${ctx.examId}:*`);
      if (keys === null) ctx.log('Redis is not reachable from the runner: the cache-emptiness check relies on LOOK-1 only');
      else ctx.check('no result is cached anywhere while the gate is closed (no res:* key in Redis)', keys.length === 0, keys.slice(0, 5));
    });

    /* ---------------------------------------------------------------- stop the services behind the read model */
    const stopped = await ctx.step('stop the scoring and results services (and their workers)', async () => stopServices(ctx, STOP));
    ctx.log(`stop mode: ${stopped.mode}`);
    const downProbe = async () => ({
      scoring: await statusOf(world.roles.resultsOfficer, `/api/v1/exams/${ctx.examId}/scoring/summary`),
      results: await statusOf(world.roles.resultsOfficer, `/api/v1/exams/${ctx.examId}/results/revisions`),
    });
    const down1 = await downProbe();
    ctx.check('scoring and results really are down (the results desk gets no answer from them)', [502, 503, 0].includes(down1.scoring) && [502, 503, 0].includes(down1.results), down1);
    const svc = await stack.admin.get<{ services: Array<{ name: string; ok: boolean }> }>('/api/v1/ops/services');
    ctx.check('the control room lists scoring and results as down', ['scoring', 'results'].every((s) => svc.body.services.find((x) => x.name === s)?.ok === false), svc.body.services.filter((s) => !s.ok).map((s) => s.name));

    /* ---------------------------------------------------------------- the minute, in the middle of a burst */
    const tally = newTally();
    const seq = newTally();
    await ctx.step(`the minute arrives during ${concurrency} parallel lookups and a sequential stream`, async () => {
      transport.retried = 0;
      transport.failed = 0;
      const set = await stack.clock.setTo(ctx.examId, new Date(T - leadMs).toISOString());
      const offsetMs: number = set.offsetMs;
      const localT = T - offsetMs; // the local wall-clock instant at which the exam clock reaches the announced minute
      const startedAt = Date.now();
      ctx.log(`exam clock set ${leadMs / 1000} s before the minute; the minute is ${round1((localT - Date.now()) / 1000)} s away`);
      const judge = (t: Tally) => (r: RawLookup, c: (typeof world.cands)[number]) => {
        const e = exp.byRoll.get(c.rollNo)!;
        t.total++;
        if (t.lat.length < 4000 || t.total % 10 === 0) t.lat.push(r);
        if (r.error) return void t.unexpected.push(`${c.rollNo}: ${r.error}`);
        if (r.status === 425) {
          t.n425++;
          t.max425Start = Math.max(t.max425Start, r.startMs);
          t.last425End = Math.max(t.last425End, r.endMs);
          if (r.startMs > localT + 500) t.late425.push(`${c.rollNo}: 425 started ${r.startMs - localT} ms after the minute`);
          const p = closedGateProblems(r, c, publishAt);
          if (p.length) t.leaks.push(...p.slice(0, 2));
        } else if (r.status === 200) {
          t.n200++;
          t.min200End = Math.min(t.min200End, r.endMs);
          t.first200Start = Math.min(t.first200Start, r.startMs);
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
          t.other[String(r.status)] = (t.other[String(r.status)] ?? 0) + 1;
          t.unexpected.push(`${c.rollNo}: status ${r.status} (wrongDob=${r.wrongDob})`);
        }
      };
      const windowEnd = localT + postMs;
      const perStream = Math.ceil(seqTarget / streams);
      const spanMs = windowEnd - Date.now() - 300;
      const streamTallies = Array.from({ length: streams }, () => newTally());
      // at the minute itself every visitor presses refresh at once: `concurrency` requests released in the same instant
      const stampede = (async () => {
        await sleep(Math.max(0, localT - 20 - Date.now()));
        const crowd = ctx.rng.shuffle([...world.cands]).slice(0, concurrency);
        let k = 0;
        await Promise.all(crowd.map(async (c) => judge(tally)(await lookupOnce(base, ctx.examId, c.rollNo, c.dob, { visitor: visitorAddress(3_000_000 + k++), sockets: concurrency + 8 }), c)));
        return crowd.length;
      })();
      const [bursts, stamp, ...seqCounts] = await Promise.all([
        burst({ base, examId: ctx.examId, cands: world.cands, concurrency, untilMs: windowEnd, rng: ctx.rng, wrongDobShare: 0.01, pauseMs: thinkMs, visitorBase: 1_000_000 }, judge(tally)),
        stampede,
        ...streamTallies.map((t, k) =>
          burst({ base, examId: ctx.examId, cands: world.cands, concurrency: 1, untilMs: windowEnd + 500, rng: ctx.rng, maxRequests: perStream, pauseMs: Math.max(0, Math.floor(spanMs / perStream) - 15), visitorBase: 5_000_000 + k * 100_000 }, judge(t)),
        ),
      ]);
      const seqs = seqCounts.reduce((a, b) => a + b, 0);
      for (const t of streamTallies) {
        seq.total += t.total;
        seq.n425 += t.n425;
        seq.n200 += t.n200;
        seq.n404 += t.n404;
        seq.early200.push(...t.early200);
        seq.late425.push(...t.late425);
        seq.wrong200.push(...t.wrong200);
        seq.leaks.push(...t.leaks);
        seq.unexpected.push(...t.unexpected);
        seq.min200End = Math.min(seq.min200End, t.min200End);
        seq.max425Start = Math.max(seq.max425Start, t.max425Start);
        seq.first200Start = Math.min(seq.first200Start, t.first200Start);
        seq.last425End = Math.max(seq.last425End, t.last425End);
        seq.lat.push(...t.lat);
      }
      const monotone = streamTallies.every((t) => {
        const ordered = t.lat.slice().sort((a, b) => a.startMs - b.startMs);
        let seen200 = false;
        for (const r of ordered) {
          if (r.status === 200) seen200 = true;
          else if (r.status === 425 && seen200) return false;
        }
        return true;
      });
      tally.total += 0;
      const secs = (Date.now() - startedAt) / 1000;
      const all = [tally, seq];
      const sum = (f: (t: Tally) => number) => all.reduce((a, t) => a + f(t), 0);
      const lat = latencyStats([...tally.lat, ...seq.lat]);
      const requests = tally.total + seq.total;
      ctx.log(`${requests} lookups (${bursts} refreshes by ${concurrency} visitors, ${stamp} in the stampede, ${seqs} sequential over ${streams} streams) in ${round1(secs)} s (${Math.round(requests / secs)}/s): ${sum((t) => t.n425)} x 425, ${sum((t) => t.n200)} x 200, ${sum((t) => t.n404)} x 404 (wrong DOB); latency p50 ${lat.p50} / p95 ${lat.p95} / p99 ${lat.p99} ms; transport retries ${transport.retried}, failed ${transport.failed}`);
      checkAll(ctx, 'ZERO early answers: nobody got a result (or an identity answer) before the minute', all.flatMap((t) => t.early200), requests);
      checkAll(ctx, 'ZERO wrong answers: every document equals the independent oracle, and no wrong date of birth got data', all.flatMap((t) => t.wrong200), sum((t) => t.n200));
      checkAll(ctx, 'ZERO data in any 425 (body, headers, validators)', all.flatMap((t) => t.leaks), sum((t) => t.n425));
      checkAll(ctx, 'ZERO late answers: after the minute nobody is still told "not yet" (clock skew tolerance 500 ms)', all.flatMap((t) => t.late425), sum((t) => t.n425));
      checkAll(ctx, 'every request was answered 200 / 425 / 404-for-wrong-DOB (no 429, 5xx; connection errors only after retries)', all.flatMap((t) => t.unexpected), requests);
      ctx.check('the burst really straddled the minute (both 425 and 200 answers)', sum((t) => t.n425) > 0 && sum((t) => t.n200) > 0, { n425: sum((t) => t.n425), n200: sum((t) => t.n200) });
      const lastClosed = Math.max(...all.map((t) => t.max425Start));
      const firstOpen = Math.min(...all.map((t) => t.min200End));
      ctx.check('everyone at once: no request started after somebody had already received a result got "not yet" (no flapping at the minute)', lastClosed <= firstOpen + 5, { lastClosedStart: lastClosed - localT, firstOpenEnd: firstOpen - localT });
      const firstOpenStart = Math.min(...all.map((t) => t.first200Start));
      ctx.log(`first result served ${round1(firstOpenStart - localT)} ms after the minute (started), last "not yet" ${round1(Math.max(...all.map((t) => t.last425End)) - localT)} ms after it`);
      ctx.check(`each of the ${streams} sequential streams is monotone: "not yet" answers, then results, never back`, monotone && seq.n200 > 0 && seq.n425 > 0, { n200: seq.n200, n425: seq.n425 });
      ctx.check(`${seq.total} sequential lookups were answered (target ${seqTarget})`, seq.total >= Math.round(seqTarget * 0.5), seq.total);
    });

    /* ---------------------------------------------------------------- after the minute, services STILL stopped */
    await ctx.step('after the minute, scoring and results still stopped: every candidate gets exactly the oracle document', async () => {
      const everyone = world.cands.length <= 30_000 ? world.cands : ctx.rng.shuffle([...world.cands]).slice(0, 30_000);
      const t0 = Date.now();
      const rs = await sweep(base, ctx.examId, everyone, 64, 7_000_000);
      const bad: string[] = [];
      rs.forEach((r, i) => {
        if (r.status !== 200) bad.push(`${everyone[i]!.rollNo}: status ${r.status}`);
        else bad.push(...lookupProblems(r.body as LookupBody, everyone[i]!, exp.byRoll.get(everyone[i]!.rollNo)!, { revision: 1, publishAt, keyVersion: 1, specVersion: 1 }));
      });
      checkAll(ctx, 'every candidate is served the correct published result (rank, marks, selection) from the read model alone', bad, rs.length);
      ctx.log(`${rs.length} lookups in ${secondsSince(t0)} s`);
      const sameDoc = await Promise.all([1, 2, 3].map((k) => lookupOnce(base, ctx.examId, sampleIds[0]!.rollNo, sampleIds[0]!.dob, { visitor: visitorAddress(8_000_000 + k) })));
      ctx.check('identical for everyone: the same candidate gets a byte-identical document from different visitors', new Set(sameDoc.map((r) => JSON.stringify(r.body))).size === 1, sameDoc.map((r) => r.status));
      const tokens = await stack.candidateTokens(sampleIds.map((c) => c.candidateId));
      const mine = await Promise.all(sampleIds.map((c) => tokens.get(c.candidateId)!.get(`/api/v1/exams/${ctx.examId}/results/me`)));
      const pub = await Promise.all(sampleIds.map((c) => lookupOnce(base, ctx.examId, c.rollNo, c.dob, { visitor: visitorAddress(8_100_000) })));
      ctx.check('the candidate\'s own /results/me equals the public lookup', mine.every((r, i) => JSON.stringify(r.body) === JSON.stringify(pub[i]!.body)), mine.map((r) => r.status));
      const status = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/status`);
      ctx.eq('public status is LIVE with the revision and the announced minute', status.body, { state: 'LIVE', revision: 1, publishedAt: publishAt });
      const notices = await stack.anon.get<{ items: Array<{ revision: number; kind: string; publishAt: string; changedCount: number }> }>(`/api/v1/exams/${ctx.examId}/results/notifications`);
      ctx.check('the public notification list now shows the revision', notices.body.items.length === 1 && notices.body.items[0]!.revision === 1 && notices.body.items[0]!.kind === 'INITIAL' && notices.body.items[0]!.publishAt === publishAt, notices.body);
      const stats = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/stats`);
      ctx.check('public statistics are served too (and describe every candidate)', stats.body.candidates === n, { candidates: stats.body.candidates });
      const down2 = await downProbe();
      ctx.check('all of this with scoring and results STILL down: the lookup service alone served it', [502, 503, 0].includes(down2.scoring) && [502, 503, 0].includes(down2.results), down2);
      const keys = await redisKeys(`res:${ctx.examId}:*`);
      if (keys !== null) ctx.check('the cache is filled only now that the gate is open (res:* keys carry the visible revision)', keys.length > 0 && keys.every((k) => k.endsWith(':1')), keys.slice(0, 3));
    });

    /* ---------------------------------------------------------------- restore and catch up */
    await ctx.step('restore scoring and results; the results service records the publication', async () => {
      await stopped.undo();
      const up = await downProbe();
      ctx.check('scoring and results answer again', up.scoring === 200 && up.results === 200, up);
      const m = await waitPublished(world, 1);
      ctx.check('the results service recorded the publication at or after the announced minute (it only RECORDS: the minute itself needed nobody)', Date.parse(m.publishedAt!) >= T && m.status === 'PUBLISHED' && m.digest === exp.digest, { publishedAt: m.publishedAt, publishAt });
      const counts = await until(
        'result.published and one selection.revised per department are in the ledger',
        async () => {
          const c = await ledgerCounts(world);
          return (c['result.published.v1'] ?? 0) >= 1 && (c['selection.revised.v1'] ?? 0) >= world.departments.length ? c : false;
        },
        { timeoutMs: 60_000, everyMs: 500 },
      );
      ctx.eq('result.published was announced exactly once, selection.revised once per department', [counts['result.published.v1'], counts['selection.revised.v1']], [1, world.departments.length]);
    });

    await ctx.step('the notification campaign of the revision completes after the services return (invariant 9)', async () => {
      const c = await waitCampaignComplete(world, 1, Math.max(180_000, (n / 40) * 1000));
      ctx.check('every candidate of revision 1 is reached through at least one channel', c.targets.total === n && c.reached === n && c.pending === 0, { targets: c.targets, reached: c.reached, pending: c.pending });
      ctx.log(`campaign: ${c.plannedByChannel.SMS} planned on SMS, ${c.plannedByChannel.WHATSAPP} on WhatsApp, ${c.fallbacks} fallbacks, reached ${JSON.stringify(c.reachedByChannel)}`);
    });

    ctx.log(`timings (s): ${JSON.stringify(Object.fromEntries(Object.entries(world.timings).map(([k, v]) => [k, round1(v / 1000)])))} stage ${staged.stagingMs} ms`);
    closeLookupAgents();
    ctx.onCleanup(async () => closeLookupAgents());
  },
};
