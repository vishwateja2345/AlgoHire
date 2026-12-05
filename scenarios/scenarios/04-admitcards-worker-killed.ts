/**
 * Scenario 4 - Admit card generation for the whole exam, a worker is killed halfway.
 *
 * Purpose
 *   "Admit card generation for 9 lakh candidates runs in the background. A worker is killed halfway, and the run finishes with
 *   no gaps and no duplicates." Every candidate must end with exactly ONE valid card (contiguous versions, a token that the
 *   public QR check says is VALID, a PDF that exists in object storage), however the worker died.
 *
 * Faults injected (the supervisor / docker compose restarts the process each time, nothing else is touched). The first two are armed with
 * `crash-after N` (SIGKILL after the process has handled N messages, so the kill lands after a given amount of work however fast or slow the
 * machine renders); the third is a plain `kill -9` sent by the harness while the process is busy:
 *   1. armed BEFORE the release for one message: the planner's job is executed and committed (every card QUEUED, every chunk job in the
 *      outbox) and the process dies before it acknowledges it;
 *   2. armed the moment the restarted process answers, for half of the chunks, `after-handler`: the process dies after a render chunk was
 *      committed and before it was acknowledged (the nastiest moment: effects committed, message redelivered, PDFs already uploaded are
 *      overwritten idempotently);
 *   3. when two thirds of the cards are done: `crash-now` while the process is in the middle of a chunk (PDFs half uploaded, rows half
 *      written), whatever point of its work that happens to be.
 *   A restarted worker consumes its backlog before its HTTP port even listens, so the arming is a race against it: the harness watches the
 *   process through its own chaos endpoint (one cheap call, no fan-out to every service) and arms it in a single round trip, and the exam is big
 *   enough (6,000 cards at tiny = sixty chunks: ~40 s on a quiet host, minutes on a loaded one, 1,200 were gone before the second restart
 *   answered) that a restarted process still has most of its work in front of it.
 *
 * What is checked
 *   - the three kills really happened (the worker's process instance changed each time) while the run was incomplete;
 *   - the run completes: planned = done = N, nothing failed or parked, `cards.run_completed` was announced exactly once;
 *   - the card service's own numbers: N ISSUED, 0 QUEUED, no superseded/withdrawn card, nobody holds two live cards;
 *   - from the ledger (independent history): exactly N `card.queued` items with ordinals 1..N (no gap, no repeat) and exactly
 *     N `card.issued` items, one per candidate, all version 1 (a redelivered chunk issued nothing twice);
 *   - the lookup read model agrees (N cards READY / N tokens VALID);
 *   - per candidate (a sample of 200 at tiny, up to 1,000 spread over the queue): one version, status ISSUED, a distinct token that the
 *     public verify endpoint answers VALID without personal data, and the PDF downloads as the candidate (bytes start with
 *     %PDF, size equals the recorded size, ETag is the token); another candidate's card history is refused.
 *   Afterwards the runner checks every service invariant (CARD-1..CARD-8 among them, which sample the object store).
 *
 * Scale (candidates / chunks of 100): tiny 6,000, small 12,000, medium 30,000, large 100,000, full 900,000 (the brief). The
 *   measured rate (cards per second per process) is logged; at full scale one worker needs hours, which is what `--scale cards-worker=N`
 *   is for: the scenario only needs the run to survive, however long it takes.
 */
import { sleep } from '@ph/kernel';
import type { Scenario, ScenarioCtx } from '../lib/runner';
import { until } from '../lib/http';
import {
  buildSeatedWorld,
  cardHistory,
  cardRun,
  cardSummary,
  chaosState,
  componentInstance,
  forEachHistoryEvent,
  mapPool,
  mintCandidates,
  readModelStatus,
  releaseCards,
  sampleSpread,
  verifyToken,
  waitForCards,
} from '../lib/world';

/** A card process as the harness sees it through its own chaos endpoint. */
interface Worker {
  instance: string;
  handled: number;
}

/** One cheap look at the card process; undefined while it does not answer (it is being restarted). */
async function look(ctx: ScenarioCtx): Promise<Worker | undefined> {
  const s = await chaosState(ctx, 'cards-worker').catch(() => undefined);
  return s?.instance ? { instance: s.instance, handled: s.handled } : undefined;
}

/** Arms a card process to die after `messages` more handled messages. One round trip: a restarted worker is already consuming. */
async function arm(ctx: ScenarioCtx, w: Worker, messages: number, where: 'before-handler' | 'after-handler'): Promise<void> {
  await until('the kill is armed', async () => (await ctx.stack.chaos.crashAfter('cards-worker', w.handled + messages, where), true), { timeoutMs: 60_000, everyMs: 200 });
  ctx.onCleanup(async () => void (await ctx.stack.chaos.call('cards-worker', 'disarm').catch(() => undefined)));
}

interface Landing {
  landed: boolean;
  next?: Worker;
  doneAtKill: number;
  incomplete: boolean;
}

/**
 * Waits until a NEW card process answers (the old one died). `doneAtKill` / `incomplete` are what the harness saw of the run while the OLD
 * process was still alive (the new one may already have rendered more by the time it answers: a restarted worker consumes before its HTTP
 * port listens). Gives up (landed: false) when the run has ended and nothing killed the process in the next ten seconds, or after three minutes.
 */
async function replaced(ctx: ScenarioCtx, runId: string, old: Worker): Promise<Landing> {
  const t0 = Date.now();
  let finishedAt = 0;
  let lastRunLook = 0;
  let lastSeen: { done: number; state: string } | undefined;
  for (;;) {
    const w = await look(ctx);
    if (w && w.instance !== old.instance) {
      const r = lastSeen ?? (await cardRun(ctx, runId));
      return { landed: true, next: w, doneAtKill: r.done, incomplete: r.state !== 'COMPLETED' };
    }
    if (w && Date.now() - lastRunLook > 250) {
      lastRunLook = Date.now();
      const r = await cardRun(ctx, runId).catch(() => undefined);
      if (r) lastSeen = { done: r.done, state: r.state };
      if (r?.state === 'COMPLETED') {
        finishedAt ||= Date.now();
        if (Date.now() - finishedAt > 10_000) return { landed: false, doneAtKill: r.done, incomplete: false };
      }
    }
    if (Date.now() - t0 > 180_000) return { landed: false, doneAtKill: lastSeen?.done ?? 0, incomplete: true };
    await sleep(100);
  }
}

/** `kill -9` while the process is busy: waits until `threshold` cards are done, then sends `crash-now` if the run is still going. */
async function killMidChunk(ctx: ScenarioCtx, runId: string, w: Worker, n: number, threshold: number): Promise<Landing> {
  const r = await until(
    `${threshold} of ${n} cards are done`,
    async () => {
      const x = await cardRun(ctx, runId);
      return x.done >= threshold || x.state === 'COMPLETED' ? x : false;
    },
    { timeoutMs: Math.max(600_000, n * 100), everyMs: 100 },
  );
  if (r.state === 'COMPLETED') return { landed: false, doneAtKill: r.done, incomplete: false };
  await ctx.stack.chaos.call('cards-worker', 'crash-now');
  return { ...(await replaced(ctx, runId, w)), doneAtKill: r.done };
}

export const scenario04: Scenario = {
  id: 4,
  slug: 'admitcards-worker-killed',
  title: 'Admit cards for the whole exam while a worker is SIGKILLed halfway: no gaps, no duplicates',
  invariants: [8, 10],
  level: 'minimum',
  async run(ctx) {
    const n = ctx.pick({ tiny: 6000, small: 12_000, medium: 30_000, large: 100_000, full: 900_000 });
    const chunks = Math.ceil(n / 100);
    const world = await ctx.step(`build the world: ${n} seated candidates, admit card inputs in place`, () => buildSeatedWorld(ctx, n, { forCards: true }));
    const ids = world.pop.ids();

    /* ------------------------------------------------------------------ the run, with three kills */
    const t0 = Date.now();
    const first = await until('the card process answers', () => look(ctx), { timeoutMs: 120_000, everyMs: 200 });
    await arm(ctx, first, 1, 'after-handler');
    const { runId } = await ctx.step('release the admit cards (bulk run in the background)', () => releaseCards(ctx));
    const schedule: Array<{ what: string; kill: (w: Worker) => Promise<Landing> }> = [
      { what: 'kill #1: SIGKILL after the planner committed its plan and before it acknowledged the job', kill: (w) => replaced(ctx, runId, w) },
      {
        what: 'kill #2: SIGKILL after a render chunk was committed and before it was acknowledged',
        kill: async (w) => (await arm(ctx, w, Math.max(3, Math.floor(chunks / 2)), 'after-handler'), replaced(ctx, runId, w)),
      },
      { what: 'kill #3: kill -9 in the middle of a render chunk', kill: (w) => killMidChunk(ctx, runId, w, n, Math.ceil((n * 2) / 3 / 100) * 100) },
    ];
    const kills: Array<{ what: string } & Landing> = [];
    const instances = [first.instance];
    let current: Worker | undefined = first;
    for (const k of schedule) {
      const w = current;
      const landing: Landing = w ? await ctx.step(k.what, () => k.kill(w)) : { landed: false, doneAtKill: 0, incomplete: false };
      kills.push({ what: k.what, ...landing });
      current = landing.next;
      if (current) instances.push(current.instance);
    }
    ctx.log(`kills: ${kills.map((k) => `${k.what.split(':')[0]} ${k.landed ? 'landed' : 'DID NOT LAND'} at ${k.doneAtKill}/${n} done`).join('; ')}`);
    for (const k of kills) ctx.check(`${k.what}: the worker was replaced by a new process while the run was incomplete`, k.landed && k.incomplete, k);

    const run = await ctx.step('wait for the run to finish', async () => {
      const r = await waitForCards(ctx, { runId, expected: n });
      return r!;
    });
    const wallMs = Date.now() - t0;
    ctx.log(`run ${runId}: ${run.done}/${run.planned} done in ${Math.round(wallMs / 1000)}s including three restarts (${Math.round((n / wallMs) * 1000)} cards/s overall, run avg ${run.avgRatePerSec}/s)`);
    ctx.eq('the run planned a card for every candidate', run.planned, n);
    ctx.eq('the run finished with every card done', [run.state, run.done, run.failed, run.pending], ['COMPLETED', n, 0, 0]);

    /* ------------------------------------------------------------------ the service's own numbers */
    const sum = await cardSummary(ctx);
    ctx.eq('N cards ISSUED, none queued, none replaced or withdrawn (no duplicates)', [sum.cards.ISSUED, sum.cards.QUEUED, sum.cards.SUPERSEDED, sum.cards.WITHDRAWN], [n, 0, 0, 0]);
    ctx.eq('nothing is parked as permanently failed', sum.queued.parkedFailed, 0);

    /* ------------------------------------------------------------------ independent history: the ledger */
    const audit = await ctx.step('ledger history: exactly one card.queued and one card.issued per candidate', async () => {
      const read = async () => {
        const issued = new Map<string, number>();
        let issuedItems = 0;
        let notFirstVersion = 0;
        const ordinals = new Set<number>();
        let queuedItems = 0;
        let completedEvents = 0;
        await forEachHistoryEvent(ctx, ['card.issued', 'card.queued', 'cards.run_completed'], (e) => {
          if (e.type === 'card.issued') {
            for (const it of e.payload.items as Array<{ candidateId: string; version: number }>) {
              issuedItems++;
              const k = `${it.candidateId}:${it.version}`;
              issued.set(k, (issued.get(k) ?? 0) + 1);
              if (it.version !== 1) notFirstVersion++;
            }
          } else if (e.type === 'card.queued') {
            for (const it of e.payload.items as Array<{ ordinal: number }>) {
              queuedItems++;
              ordinals.add(it.ordinal);
            }
          } else if (e.payload.runId === runId) completedEvents++;
        });
        return { issued, issuedItems, notFirstVersion, ordinals, queuedItems, completedEvents };
      };
      // the ledger consumes asynchronously: wait until it has caught up, then judge exact numbers
      return until('ledger has every card.issued item', async () => {
        const a = await read();
        return a.issuedItems >= n && a.queuedItems >= n && a.completedEvents >= 1 ? a : false;
      }, { timeoutMs: Math.max(120_000, n * 10), everyMs: 1000 });
    });
    ctx.eq('ledger: exactly N card.issued items (a redelivered chunk issued nothing twice)', audit.issuedItems, n);
    ctx.eq('ledger: N distinct (candidate, version) pairs, each issued once, all version 1', [audit.issued.size, [...audit.issued.values()].every((c) => c === 1), audit.notFirstVersion], [n, true, 0]);
    ctx.check(`ledger: card.queued ordinals are exactly 1..${n} (no gap, no repeat)`, audit.queuedItems === n && audit.ordinals.size === n && Math.min(...audit.ordinals) === 1 && Math.max(...audit.ordinals) === n, { queuedItems: audit.queuedItems, distinct: audit.ordinals.size });
    ctx.eq('ledger: cards.run_completed announced exactly once', audit.completedEvents, 1);

    /* ------------------------------------------------------------------ the read model agrees */
    await ctx.step('lookup read model: every card READY and every token VALID', async () => {
      await until(
        'lookup projects every issued card',
        async () => {
          const rm = await readModelStatus(ctx);
          return rm.projections.cardsCurrent.byState.ISSUED === n && rm.projections.cardVersions.byStatus.VALID === n ? rm : false;
        },
        { timeoutMs: Math.max(120_000, n * 10), everyMs: 1000 },
      );
    });

    /* ------------------------------------------------------------------ candidates, one by one */
    const sample = sampleSpread(ids, ctx.pick({ tiny: 200, small: 400, medium: 600, large: 800, full: 1000 }));
    const clients = await mintCandidates(ctx, sample);
    const rows = await ctx.step(`check ${sample.length} candidates: one valid card, QR verifies, the PDF downloads`, () =>
      mapPool(sample, 16, async (id) => {
        const h = await cardHistory(ctx, id);
        const v1 = h.versions[0];
        const verify = v1 ? await verifyToken(ctx, v1.token) : null;
        const dl = await clients.get(id)!.getBytes(`/api/v1/exams/${ctx.examId}/cards/me/download`);
        return {
          id,
          versions: h.versions.map((v) => `${v.version}:${v.status}`),
          liveVersion: h.liveVersion,
          token: v1?.token ?? '',
          sizeBytes: v1?.sizeBytes ?? 0,
          verify,
          dl: { status: dl.status, type: dl.headers.get('content-type') ?? '', etag: dl.headers.get('etag') ?? '', head: dl.bytes.subarray(0, 5).toString('latin1'), size: dl.bytes.length, retried: dl.retried },
        };
      }),
    );
    type Row = (typeof rows)[number];
    const bad = (pred: (r: Row) => boolean): Row[] => rows.filter((r) => !pred(r));
    const download = (r: Row) => ({ candidate: r.id.slice(0, 8), ...r.dl, expectedSize: r.sizeBytes, expectedEtag: `"${r.token}"` });
    const helped = rows.filter((r) => r.dl.retried.length > 0);
    if (helped.length > 0) ctx.log(`${helped.length} of ${rows.length} downloads needed a retry (a loaded edge answers 429/502/503/504): ${[...new Set(helped.flatMap((r) => r.dl.retried))].join(', ')}`);
    ctx.check('every sampled candidate has exactly one card: version 1, ISSUED, live', bad((r) => r.versions.length === 1 && r.versions[0] === '1:ISSUED' && r.liveVersion === 1).length === 0, bad((r) => r.versions.length === 1 && r.versions[0] === '1:ISSUED' && r.liveVersion === 1).slice(0, 3));
    ctx.check('every sampled token is distinct', new Set(rows.map((r) => r.token)).size === rows.length, rows.length);
    ctx.check('the public QR check says VALID for every sampled card (version 1)', bad((r) => r.verify?.valid === true && r.verify.status === 'VALID' && r.verify.cardVersion === 1).length === 0, bad((r) => r.verify?.valid === true).slice(0, 3));
    ctx.check('the QR check carries no personal data (no name, roll number, photo, date of birth)', rows.every((r) => !r.verify || Object.keys(r.verify).every((k) => ['valid', 'status', 'cardVersion', 'examName', 'centre', 'shift', 'issuedAt', 'invalidatedAt', 'reason'].includes(k))), rows[0]?.verify);
    const servedPdf = (r: Row): boolean => r.dl.status === 200 && r.dl.type.includes('application/pdf') && r.dl.head === '%PDF-' && r.dl.size >= 3000 && r.dl.size === r.sizeBytes;
    ctx.check('every sampled PDF exists in object storage and downloads (200, application/pdf, %PDF, recorded size)', bad(servedPdf).length === 0, bad(servedPdf).slice(0, 3).map(download));
    ctx.check("each download is the candidate's own card (ETag = the token of their card)", bad((r) => r.dl.etag === `"${r.token}"`).length === 0, bad((r) => r.dl.etag === `"${r.token}"`).slice(0, 3).map(download));

    if (sample.length >= 2) {
      const [a, b] = sample as [string, string];
      const peek = await clients.get(a)!.get(`/api/v1/exams/${ctx.examId}/cards/candidates/${b}`, { ok: [401, 403, 404] });
      ctx.check("a candidate cannot read another candidate's card history or token", peek.status === 403 || peek.status === 404 || peek.status === 401, peek.status);
    }

    ctx.check('the card worker process was replaced three times during the run (four distinct processes)', new Set(instances).size === 4, instances);
    ctx.log(`card process now: ${(await componentInstance(ctx, 'cards-worker')) ?? 'unknown'}`);
  },
};
