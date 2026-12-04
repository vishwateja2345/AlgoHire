/**
 * Scenario 4 - Admit card generation for the whole exam, a worker is killed halfway.
 *
 * Purpose
 *   "Admit card generation for 9 lakh candidates runs in the background. A worker is killed halfway, and the run finishes with
 *   no gaps and no duplicates." Every candidate must end with exactly ONE valid card (contiguous versions, a token that the
 *   public QR check says is VALID, a PDF that exists in object storage), however the worker died.
 *
 * Faults injected
 *   1. at ~35% of the run the card worker is armed with `crash-after`: it is SIGKILLed after it executed a render chunk and
 *      before it acknowledged it (the nastiest moment: effects committed, message redelivered);
 *   2. at ~60% the (restarted) worker is killed with `crash-now` while chunks are being rendered (uncommitted work rolls back;
 *      PDFs already uploaded are overwritten idempotently).
 *   The supervisor (docker compose / the dev stack) restarts the process each time; nothing else is touched.
 *
 * What is checked
 *   - both kills really happened (the worker's process instance changed) while the run was incomplete;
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
 * Scale (candidates / chunks of 100): tiny 600, small 3,000, medium 20,000, large 100,000, full 900,000 (the brief). The
 *   measured rate (cards per second per process) is logged; at full scale one worker needs hours, which is what `--scale cards-worker=N`
 *   is for: the scenario only needs the run to survive, however long it takes.
 */
import type { Scenario, ScenarioCtx } from '../lib/runner';
import { until } from '../lib/http';
import {
  buildSeatedWorld,
  cardHistory,
  cardRun,
  cardSummary,
  componentInstance,
  crashAfterMessages,
  forEachHistoryEvent,
  mapPool,
  mintCandidates,
  readModelStatus,
  releaseCards,
  sampleSpread,
  verifyToken,
  waitForCards,
  waitRestarted,
} from '../lib/world';
import type { CardRunView } from '../lib/world';

type Kill = { landed: boolean; atDone: number; mode: string };

/** Waits for the run to reach `fraction` of `n`, then kills the card worker; returns whether the kill landed before the run finished. */
async function killCardWorker(ctx: ScenarioCtx, runId: string, n: number, fraction: number, mode: 'crash-after' | 'crash-now'): Promise<Kill> {
  const snap = await until<CardRunView>(
    `card run reaches ${Math.round(fraction * 100)}%`,
    async () => {
      const r = await cardRun(ctx, runId);
      return r.state === 'COMPLETED' || r.done >= Math.floor(fraction * n) ? r : false;
    },
    { everyMs: 100, timeoutMs: Math.max(120_000, n * 40) },
  );
  if (snap.state === 'COMPLETED' || snap.pending < 100) return { landed: false, atDone: snap.done, mode };
  const before = await componentInstance(ctx, 'cards-worker');
  if (mode === 'crash-after') await crashAfterMessages(ctx, 'cards-worker', 1, 'after-handler');
  else await ctx.stack.chaos.call('cards-worker', 'crash-now');
  const landed = await waitRestarted(ctx, 'cards-worker', before, { unless: async () => (await cardRun(ctx, runId)).state === 'COMPLETED' });
  return { landed, atDone: snap.done, mode };
}

export const scenario04: Scenario = {
  id: 4,
  slug: 'admitcards-worker-killed',
  title: 'Admit cards for the whole exam while a worker is SIGKILLed halfway: no gaps, no duplicates',
  invariants: [8, 10],
  level: 'minimum',
  async run(ctx) {
    const n = ctx.pick({ tiny: 600, small: 3000, medium: 20_000, large: 100_000, full: 900_000 });
    const world = await ctx.step(`build the world: ${n} seated candidates, admit card inputs in place`, () => buildSeatedWorld(ctx, n, { forCards: true }));
    const ids = world.pop.ids();

    /* ------------------------------------------------------------------ the run, with two kills */
    const t0 = Date.now();
    const instanceBefore = await componentInstance(ctx, 'cards-worker');
    const { runId } = await ctx.step('release the admit cards (bulk run in the background)', () => releaseCards(ctx));
    const kills: Kill[] = [];
    kills.push(await ctx.step('kill #1: SIGKILL after a chunk was rendered and before it was acknowledged', () => killCardWorker(ctx, runId, n, 0.35, 'crash-after')));
    kills.push(await ctx.step('kill #2: SIGKILL while chunks are being rendered', () => killCardWorker(ctx, runId, n, 0.6, 'crash-now')));
    ctx.log(`kills: ${kills.map((k) => `${k.mode} ${k.landed ? 'landed' : 'did not land'} at ${k.atDone}/${n} done`).join('; ')}`);
    ctx.check('kill #1 landed while the run was incomplete (worker replaced by a new process)', kills[0]!.landed, kills[0]);
    ctx.check('kill #2 landed while the run was incomplete (worker replaced by a new process)', kills[1]!.landed, kills[1]);

    const run = await ctx.step('wait for the run to finish', async () => {
      const r = await waitForCards(ctx, { runId, expected: n });
      return r!;
    });
    const wallMs = Date.now() - t0;
    ctx.log(`run ${runId}: ${run.done}/${run.planned} done in ${Math.round(wallMs / 1000)}s including two restarts (${Math.round((n / wallMs) * 1000)} cards/s overall, run avg ${run.avgRatePerSec}/s)`);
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
          dl: { status: dl.status, type: dl.headers.get('content-type') ?? '', etag: dl.headers.get('etag') ?? '', head: dl.bytes.subarray(0, 5).toString('latin1'), size: dl.bytes.length },
        };
      }),
    );
    type Row = (typeof rows)[number];
    const bad = (pred: (r: Row) => boolean): Row[] => rows.filter((r) => !pred(r));
    ctx.check('every sampled candidate has exactly one card: version 1, ISSUED, live', bad((r) => r.versions.length === 1 && r.versions[0] === '1:ISSUED' && r.liveVersion === 1).length === 0, bad((r) => r.versions.length === 1 && r.versions[0] === '1:ISSUED' && r.liveVersion === 1).slice(0, 3));
    ctx.check('every sampled token is distinct', new Set(rows.map((r) => r.token)).size === rows.length, rows.length);
    ctx.check('the public QR check says VALID for every sampled card (version 1)', bad((r) => r.verify?.valid === true && r.verify.status === 'VALID' && r.verify.cardVersion === 1).length === 0, bad((r) => r.verify?.valid === true).slice(0, 3));
    ctx.check('the QR check carries no personal data (no name, roll number, photo, date of birth)', rows.every((r) => !r.verify || Object.keys(r.verify).every((k) => ['valid', 'status', 'cardVersion', 'examName', 'centre', 'shift', 'issuedAt', 'invalidatedAt', 'reason'].includes(k))), rows[0]?.verify);
    ctx.check('every sampled PDF exists in object storage and downloads (200, application/pdf, %PDF, recorded size)', bad((r) => r.dl.status === 200 && r.dl.type.includes('application/pdf') && r.dl.head === '%PDF-' && r.dl.size >= 3000 && r.dl.size === r.sizeBytes).length === 0, bad((r) => r.dl.status === 200 && r.dl.head === '%PDF-').slice(0, 3));
    ctx.check("each download is the candidate's own card (ETag = the token of their card)", bad((r) => r.dl.etag === `"${r.token}"`).length === 0, bad((r) => r.dl.etag === `"${r.token}"`).slice(0, 3));

    if (sample.length >= 2) {
      const [a, b] = sample as [string, string];
      const peek = await clients.get(a)!.get(`/api/v1/exams/${ctx.examId}/cards/candidates/${b}`, { ok: [401, 403, 404] });
      ctx.check("a candidate cannot read another candidate's card history or token", peek.status === 403 || peek.status === 404 || peek.status === 401, peek.status);
    }

    ctx.check('the card worker process was replaced during the run', (await componentInstance(ctx, 'cards-worker')) !== instanceBefore, { before: instanceBefore });
  },
};
