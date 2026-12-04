import { z } from 'zod';
import { createHash } from 'node:crypto';
import { TransientError, chunk, counter, emit, sleep, withTx } from '@ph/kernel';
import type { Envelope } from '@ph/contracts';
import type { Queryable, Tx } from '@ph/kernel';
import type { Deps } from './config';
import { lockCandidates } from './locks';
import { CardRenderError, renderCardPdf } from './pdf';
import { addDelta, settleRuns } from './runs';
import type { RunDelta } from './runs';
import { cardUrl } from './token';

/**
 * Render job: make PDFs for a chunk of QUEUED cards and flip them to ISSUED.
 *
 * Idempotent per card, so a redelivered message, a sweeper duplicate or a SIGKILL halfway are all harmless:
 *   1. claim   - mark the attempt and fix the printed timestamp (so every retry renders identical bytes). Only cards
 *                that are still QUEUED at the expected version, and not locked by someone else, are taken.
 *   2. render  - photo from S3 (the card's own photo snapshot, checked against the announced sha256) -> PDF -> S3 under
 *                the card's fixed key (same key on a retry = idempotent overwrite).
 *   3. issue   - ONE transaction: candidate locks, UPDATE ... SET status='ISSUED' WHERE status='QUEUED' RETURNING,
 *                card.issued only for rows that really transitioned, run counters, run completion.
 * A crash before step 3 commits leaves the rows QUEUED (no gap: they are rendered on redelivery or by the sweeper);
 * a crash after it leaves them ISSUED (no duplicate: the conditional UPDATE matches nothing the second time).
 */

export const RenderJob = z.object({
  runId: z.string().nullish(),
  urgent: z.boolean().optional(),
  items: z.array(z.object({ candidateId: z.string(), version: z.number().int().min(1) })).min(1).max(2000),
});
export type RenderJob = z.infer<typeof RenderJob>;

const issuedTotal = counter('ph_cards_issued_total', 'Admit cards issued');
const failedTotal = counter('ph_cards_render_failures_total', 'Admit card render failures', ['kind']);

/** A card row as the renderer needs it (the card's own snapshot: seat, photo, token, printed timestamp). */
export interface RenderableCard {
  candidate_id: string;
  version: number;
  token: string;
  roll_no: string;
  centre_id: string;
  shift: number;
  seat_no: number;
  ground: boolean;
  scribe: boolean;
  photo_key: string;
  photo_sha256: string | null;
  issue_stamp: string;
}

interface Claimed extends RenderableCard {
  object_key: string;
  run_id: string | null;
  ordinal: number | null;
  photo_version: number;
  urgent: boolean;
  fail_count: number;
}

interface ShiftRow {
  id: number;
  label: string;
  date: string;
  startTime: string;
  endTime: string;
}
interface CentreRow {
  id: string;
  name: string;
  district: string;
  address: string;
}

export interface RenderContext {
  exam: { name: string; short_name: string; year: number } | undefined;
  centres: Map<string, CentreRow>;
  cands: Map<string, { name: string; dob: string; category: string | null }>;
  shifts: Map<number, ShiftRow>;
}

/** The reference data a set of cards is rendered from (read once per chunk). */
export async function loadRenderContext(db: Queryable, examId: string, cards: Array<Pick<RenderableCard, 'candidate_id' | 'centre_id'>>): Promise<RenderContext> {
  const exam = (await db.query(`select name, short_name, year, shifts from exam_config where exam_id = $1`, [examId])).rows[0];
  const centreRows = (await db.query(`select centre_id, name, district, address from centres where exam_id = $1 and centre_id = any($2::text[])`, [examId, [...new Set(cards.map((c) => c.centre_id))]])).rows;
  const candRows = (await db.query(`select candidate_id, name, dob, category from candidates where exam_id = $1 and candidate_id = any($2::text[])`, [examId, cards.map((c) => c.candidate_id)])).rows;
  return {
    exam,
    centres: new Map(centreRows.map((r) => [r.centre_id as string, { id: r.centre_id, name: r.name, district: r.district, address: r.address }])),
    cands: new Map(candRows.map((r) => [r.candidate_id as string, { name: r.name, dob: r.dob, category: (r.category as string | null) ?? null }])),
    shifts: new Map(((exam?.shifts ?? []) as ShiftRow[]).map((s) => [s.id, s])),
  };
}

const SHA256_HEX = /^[0-9a-f]{64}$/i;

/** Build the PDF of one card from its own snapshot. Throws CardRenderError (permanent or not) when it cannot. */
export async function buildCardPdf(deps: Deps, ctx: RenderContext, card: RenderableCard): Promise<Buffer> {
  if (!ctx.exam) throw new CardRenderError('exam configuration (exam.created) not received yet', 'EXAM_UNKNOWN', false);
  const centre = ctx.centres.get(card.centre_id);
  if (!centre) throw new CardRenderError(`centre ${card.centre_id} unknown (centre.upserted not received yet)`, 'CENTRE_UNKNOWN', false);
  const shift = ctx.shifts.get(card.shift);
  if (!shift) throw new CardRenderError(`shift ${card.shift} is not in the exam timetable`, 'SHIFT_UNKNOWN', false);
  const cand = ctx.cands.get(card.candidate_id);
  if (!cand) throw new CardRenderError('candidate data missing', 'CANDIDATE_UNKNOWN', false);

  let photo: Buffer;
  try {
    photo = await deps.store.get(deps.buckets.photos, card.photo_key);
  } catch (e) {
    throw new CardRenderError(`photo ${card.photo_key} unavailable: ${e instanceof Error ? e.message : String(e)}`, 'PHOTO_MISSING', false);
  }
  // The card must carry exactly the photo it claims (version N). If applications announced a real sha256 and the
  // bytes differ, this is not that photo - never print it.
  if (deps.tuning.verifyPhotoSha && card.photo_sha256 && SHA256_HEX.test(card.photo_sha256)) {
    const actual = createHash('sha256').update(photo).digest('hex');
    if (actual !== card.photo_sha256.toLowerCase()) throw new CardRenderError(`photo ${card.photo_key} does not match its announced sha256`, 'PHOTO_MISMATCH', false);
  }
  return renderCardPdf({
    examName: ctx.exam.name,
    examShortName: ctx.exam.short_name,
    year: ctx.exam.year,
    // a candidate stored before the category column existed has none: the card then leaves the cell out
    candidate: { rollNo: card.roll_no, name: cand.name, dob: cand.dob, ...(cand.category ? { category: cand.category } : {}) },
    photo,
    centre,
    shift,
    seatNo: card.seat_no,
    accommodations: { groundFloor: card.ground, scribe: card.scribe },
    version: card.version,
    issuedAt: card.issue_stamp,
    qrUrl: cardUrl(deps.publicBaseUrl, card.token),
  });
}

export interface RenderHooks {
  /** test hook: called after a card's PDF is stored, before anything is committed (throw SimulatedCrash to emulate dying here) */
  afterStored?: (c: { candidateId: string; version: number }, index: number) => void | Promise<void>;
  /** test hook: called after every card is stored, right before the issue transaction */
  beforeIssue?: () => void | Promise<void>;
}

/** Thrown by test hooks to emulate the process dying in the middle of a chunk. */
export class SimulatedCrash extends Error {}

export interface RenderOutcome {
  claimed: number;
  issued: number;
  /** cards of the job that were no longer QUEUED / were locked: nothing to do for them */
  skipped: number;
  /** cards parked as permanently failed in this call */
  parked: number;
  /** cards that failed but will be retried */
  retryable: number;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function classify(e: unknown): { permanent: boolean; code: string; message: string } {
  if (e instanceof CardRenderError) return { permanent: e.permanent, code: e.code, message: e.message };
  return { permanent: false, code: 'RENDER_ERROR', message: e instanceof Error ? e.message : String(e) };
}

type Item = { candidateId: string; version: number };

/** Mark the attempt and fix the printed timestamp for every item that is still QUEUED and not locked by someone else right now. */
async function claimCards(deps: Deps, examId: string, items: Item[], stamp: string): Promise<Claimed[]> {
  return (
    await deps.pool.query<Claimed>(
      `with pick as (
         select k.exam_id, k.candidate_id, k.version
           from cards k join unnest($2::text[], $3::int[]) as v(candidate_id, version) on k.candidate_id = v.candidate_id and k.version = v.version
          where k.exam_id = $1 and k.status = 'QUEUED' and k.failed_at is null
          order by k.candidate_id
            for update of k skip locked)
       update cards c set attempted_at = now(), issue_stamp = coalesce(c.issue_stamp, $4)
         from pick p where c.exam_id = p.exam_id and c.candidate_id = p.candidate_id and c.version = p.version
       returning c.candidate_id, c.version, c.token, c.object_key, c.run_id, c.ordinal, c.roll_no, c.centre_id, c.shift, c.seat_no, c.ground, c.scribe,
                 c.photo_key, c.photo_sha256, c.photo_version, c.urgent, c.issue_stamp, c.fail_count`,
      [examId, items.map((i) => i.candidateId), items.map((i) => i.version), stamp],
    )
  ).rows;
}

/** Items we did not claim that are nevertheless still QUEUED: another transaction holds their row lock at this moment. */
async function stillQueued(deps: Deps, examId: string, items: Item[], claimed: Claimed[]): Promise<Item[]> {
  const got = new Set(claimed.map((c) => `${c.candidate_id}:${c.version}`));
  const rest = items.filter((i) => !got.has(`${i.candidateId}:${i.version}`));
  if (rest.length === 0) return [];
  const r = await deps.pool.query(
    `select k.candidate_id, k.version from cards k join unnest($2::text[], $3::int[]) as v(candidate_id, version) on k.candidate_id = v.candidate_id and k.version = v.version
      where k.exam_id = $1 and k.status = 'QUEUED' and k.failed_at is null`,
    [examId, rest.map((i) => i.candidateId), rest.map((i) => i.version)],
  );
  return r.rows.map((x) => ({ candidateId: x.candidate_id as string, version: x.version as number }));
}

export async function renderChunk(deps: Deps, examId: string, job: RenderJob, hooks: RenderHooks = {}): Promise<RenderOutcome> {
  const t0 = Date.now();
  const stamp = deps.clock.iso(examId);

  // 1. claim. SKIP LOCKED: never wait for (or deadlock with) a transaction that is superseding / issuing one of these cards.
  // A card we could not claim is either already done (nothing to do) or momentarily locked by such a transaction: re-claim those
  // after a short pause, and if they are still locked retry the whole message - never let the job end with a QUEUED card forgotten.
  const claimed = await claimCards(deps, examId, job.items, stamp);
  let locked = await stillQueued(deps, examId, job.items, claimed);
  for (let attempt = 0; locked.length > 0 && attempt < 3; attempt++) {
    await sleep(40 * 2 ** attempt);
    claimed.push(...(await claimCards(deps, examId, locked, stamp)));
    locked = await stillQueued(deps, examId, locked, claimed);
  }
  const stillLocked = locked.length; // retried with the whole message after the claimed ones are done
  const out: RenderOutcome = { claimed: claimed.length, issued: 0, skipped: job.items.length - claimed.length, parked: 0, retryable: 0 };
  if (claimed.length === 0) {
    if (stillLocked > 0) throw new TransientError(`${stillLocked} admit card(s) are locked by another transaction; the chunk will be retried`);
    return out;
  }
  const ctx = await loadRenderContext(deps.pool, examId, claimed);

  // 2. render + store, a few at a time; a failing card never blocks its neighbours
  const stored: Claimed[] = [];
  const failures: Array<{ card: Claimed; permanent: boolean; code: string; message: string }> = [];
  const sizes = new Map<string, number>();
  await mapLimit(claimed, deps.tuning.renderConcurrency, async (card, index) => {
    try {
      const pdf = await buildCardPdf(deps, ctx, card);
      await deps.store.put(deps.buckets.cards, card.object_key, pdf, 'application/pdf');
      sizes.set(card.candidate_id, pdf.length);
      stored.push(card);
    } catch (e) {
      failures.push({ card, ...classify(e) });
      return;
    }
    await hooks.afterStored?.({ candidateId: card.candidate_id, version: card.version }, index);
  });

  await hooks.beforeIssue?.();

  // 3. issue everything that rendered, in one transaction
  if (stored.length) {
    out.issued = await withTx(deps.pool, (tx) => issue(tx, deps, examId, stored, sizes, ctx));
    issuedTotal.inc(out.issued);
  }

  // 4. book the failures; permanent ones leave the run's pending set (and raise an alert), the rest are retried
  if (failures.length) {
    const r = await withTx(deps.pool, (tx) => bookFailures(tx, deps, examId, failures));
    out.parked = r.parked;
    out.retryable = r.retryable;
    for (const f of failures) failedTotal.inc({ kind: f.code });
    deps.log.warn({ examId, parked: r.parked, retryable: r.retryable, codes: [...new Set(failures.map((f) => f.code))] }, 'admit cards failed to render');
  }
  deps.log.debug({ examId, ...out, stillLocked, ms: Date.now() - t0 }, 'render chunk done');
  if (out.retryable + stillLocked > 0) throw new TransientError(`${out.retryable + stillLocked} admit card(s) could not be rendered yet; the chunk will be retried`);
  return out;
}

async function issue(tx: Tx, deps: Deps, examId: string, stored: Claimed[], sizes: Map<string, number>, ctx: RenderContext): Promise<number> {
  await lockCandidates(tx, examId, stored.map((c) => c.candidate_id));
  // THE conditional update: only a card that is still QUEUED (not superseded, withdrawn, parked or issued by a duplicate) transitions
  const res = await tx.query(
    `update cards k set status = 'ISSUED', issued_at = k.issue_stamp::timestamptz, size_bytes = v.size
       from unnest($2::text[], $3::int[], $4::int[]) as v(candidate_id, version, size)
      where k.exam_id = $1 and k.candidate_id = v.candidate_id and k.version = v.version and k.status = 'QUEUED' and k.failed_at is null
      returning k.candidate_id, k.version, k.token, k.object_key, k.run_id, k.ordinal, k.roll_no, k.centre_id, k.shift, k.seat_no, k.ground, k.scribe,
                k.photo_version, k.urgent, k.issued_at`,
    [examId, stored.map((c) => c.candidate_id), stored.map((c) => c.version), stored.map((c) => sizes.get(c.candidate_id) ?? 0)],
  );
  if (res.rowCount === 0) return 0;

  const items = res.rows.map((r) => {
    const centre = ctx.centres.get(r.centre_id)!;
    const shift = ctx.shifts.get(r.shift)!;
    return {
      candidateId: r.candidate_id as string,
      rollNo: r.roll_no as string,
      version: r.version as number,
      token: r.token as string,
      objectKey: r.object_key as string,
      runId: (r.run_id as string | null) ?? null,
      centre: { id: centre.id, name: centre.name, district: centre.district, address: centre.address },
      shift: { id: shift.id, label: shift.label, date: shift.date, startTime: shift.startTime, endTime: shift.endTime },
      seatNo: r.seat_no as number,
      accommodations: { groundFloor: r.ground as boolean, scribe: r.scribe as boolean },
      photoVersion: r.photo_version as number,
      urgent: r.urgent as boolean,
      issuedAt: (r.issued_at as Date).toISOString(),
    };
  });
  for (const part of chunk(items, 500)) await emit(tx, { type: 'card.issued', examId, payload: { items: part } });

  const deltas = new Map<string, RunDelta>();
  for (const r of res.rows) addDelta(deltas, r.run_id, { done: 1, issuedOrdinal: r.ordinal ?? 0 });
  await settleRuns(tx, deps, examId, deltas);
  return res.rowCount ?? 0;
}

async function bookFailures(
  tx: Tx,
  deps: Deps,
  examId: string,
  failures: Array<{ card: Claimed; permanent: boolean; code: string; message: string }>,
): Promise<{ parked: number; retryable: number }> {
  await lockCandidates(tx, examId, failures.map((f) => f.card.candidate_id));
  // A card is parked only when its failure is permanent, or it failed `maxFails` times over at least `parkAfterMs`.
  const res = await tx.query(
    `update cards k set fail_count = k.fail_count + 1, last_error = v.err, first_failed_at = coalesce(k.first_failed_at, now()),
            failed_at = case when v.permanent or (k.fail_count + 1 >= $2 and now() - coalesce(k.first_failed_at, now()) >= make_interval(secs => $7)) then now() else null end
       from unnest($3::text[], $4::int[], $5::text[], $6::bool[]) as v(candidate_id, version, err, permanent)
      where k.exam_id = $1 and k.candidate_id = v.candidate_id and k.version = v.version and k.status = 'QUEUED' and k.failed_at is null
      returning k.candidate_id, k.version, k.run_id, k.roll_no, (k.failed_at is not null) as parked, k.last_error`,
    [
      examId,
      deps.tuning.maxFails,
      failures.map((f) => f.card.candidate_id),
      failures.map((f) => f.card.version),
      failures.map((f) => `${f.code}: ${f.message}`.slice(0, 500)),
      failures.map((f) => f.permanent),
      deps.tuning.parkAfterMs / 1000,
    ],
  );
  const parked = res.rows.filter((r) => r.parked);
  const deltas = new Map<string, RunDelta>();
  for (const r of parked) addDelta(deltas, r.run_id, { failed: 1 });
  if (deltas.size) await settleRuns(tx, deps, examId, deltas);
  if (parked.length && (await mayAlert(tx, examId, 'CARD_RENDER_FAILED'))) {
    const total = (await tx.query(`select count(*)::int as n from cards where exam_id = $1 and status = 'QUEUED' and failed_at is not null`, [examId])).rows[0]!.n as number;
    await emit(tx, {
      type: 'ops.alert',
      examId,
      payload: {
        kind: 'CARD_RENDER_FAILED',
        severity: 'warning',
        service: 'admitcards',
        subject: examId,
        message: `${total} admit card(s) could not be generated and need attention (heal the run once the cause is fixed)`,
        ref: { parkedNow: parked.length, parkedTotal: total, rollNos: parked.slice(0, 20).map((r) => r.roll_no), errors: [...new Set(parked.map((r) => String(r.last_error)))].slice(0, 5) },
      },
    });
  }
  return { parked: parked.length, retryable: res.rows.length - parked.length };
}

/** At most one operator alert per (exam, kind) per minute: a systemic failure must page once, not once per chunk. */
async function mayAlert(tx: Tx, examId: string, kind: string): Promise<boolean> {
  const r = await tx.query(
    `insert into alert_throttle (exam_id, kind, at) values ($1, $2, now())
     on conflict (exam_id, kind) do update set at = now() where alert_throttle.at < now() - interval '60 seconds'
     returning exam_id`,
    [examId, kind],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function handleRender(deps: Deps, env: Envelope<unknown>, hooks?: RenderHooks): Promise<void> {
  const job = RenderJob.parse(env.payload);
  await renderChunk(deps, env.examId, job, hooks);
}

/**
 * An ISSUED card whose PDF vanished from the object store (lost volume, manual delete): rebuild it from the card's own
 * snapshot. The bytes are identical to the original (same inputs, fixed timestamp), so this is a pure repair.
 */
export async function repairIssuedCard(deps: Deps, examId: string, card: RenderableCard & { object_key: string }): Promise<Buffer> {
  const ctx = await loadRenderContext(deps.pool, examId, [card]);
  const pdf = await buildCardPdf(deps, ctx, card);
  await deps.store.put(deps.buckets.cards, card.object_key, pdf, 'application/pdf');
  return pdf;
}
