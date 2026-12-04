import { emit, uuidv5, withTx } from '@ph/kernel';
import type { PayloadOf } from '@ph/contracts';
import type { Pool, Queryable } from '@ph/kernel';
import { planCapacity } from './capacity';
import type { CapacityPlan } from './capacity';
import type { NotifyConfig } from './config';
import { sendJobId } from './delivery';
import type { NotifyDeps, NotifyQueues } from './delivery';
import { enqueueMany } from './outbox-bulk';
import { renderResult, renderResultRevised } from './templates';

export interface CampaignRow {
  id: string;
  exam_id: string;
  revision: number;
  kind: 'RESULT' | 'RESULT_REVISED' | null;
  state: 'COLLECTING' | 'ACTIVE' | 'COMPLETE' | 'WITHDRAWN';
  window_seconds: number;
  sms_rate_per_sec: number;
  wa_rate_per_sec: number;
  sms_receipt_timeout_sec: number | null;
  wa_receipt_timeout_sec: number | null;
  expected_rows: number | null;
  rows_seen: number;
  published_at: Date | null;
  plan: CapacityPlan | null;
  sms_cutoff: string | null;
  planned_at: Date | null;
  planning_done_at: Date | null;
  completed_at: Date | null;
  completion_emitted_at: Date | null;
  withdrawn_at: Date | null;
  created_at: Date;
}

/**
 * The campaign row exists from the first result page (or from POST /campaigns) so targets have a home before publication.
 * Rows alone are INVISIBLE: no notification exists, and no job, until result.published flips the campaign to ACTIVE.
 */
export async function ensureCampaign(db: Queryable, cfg: NotifyConfig, examId: string, revision: number): Promise<CampaignRow> {
  await db.query(
    `insert into campaigns (exam_id, revision, window_seconds, sms_rate_per_sec, wa_rate_per_sec) values ($1, $2, $3, $4, $5) on conflict (exam_id, revision) do nothing`,
    [examId, revision, cfg.windowSeconds, cfg.capPerSec.SMS, cfg.capPerSec.WHATSAPP],
  );
  return (await db.query<CampaignRow>(`select * from campaigns where exam_id = $1 and revision = $2`, [examId, revision])).rows[0]!;
}

const earlierPublished = async (db: Queryable, examId: string, revision: number): Promise<boolean> =>
  ((await db.query(`select 1 from campaigns where exam_id = $1 and revision <> $2 and published_at is not null and state <> 'WITHDRAWN' limit 1`, [examId, revision])).rowCount ?? 0) > 0;

export type IngestResult = { applied: boolean; reason?: 'withdrawn' | 'duplicate_page'; inserted: number; topUp: boolean };

/**
 * result.rows page -> campaign targets. Idempotent per (exam, revision, page).
 * Revision 1 (nobody has been told yet): every row is a target. A later revision: only rows whose outcome changed.
 * "Told already" is decided from published campaigns, not from the revision number, so a withdrawn first revision
 * followed by a re-staged one still notifies everybody.
 *
 * If the campaign is already published this is a LATE page: the tail UPDATE (under the campaign row lock) re-opens
 * planning and a plan job is enqueued in the same transaction, so no row is ever stranded unplanned.
 */
export async function ingestResultRows(db: Queryable, cfg: NotifyConfig, queues: NotifyQueues, examId: string, p: PayloadOf<'result.rows'>): Promise<IngestResult> {
  const camp = await ensureCampaign(db, cfg, examId, p.revision);
  if (camp.state === 'WITHDRAWN') return { applied: false, reason: 'withdrawn', inserted: 0, topUp: false };
  const page = await db.query(`insert into result_pages (exam_id, revision, page, rows) values ($1, $2, $3, $4) on conflict do nothing`, [examId, p.revision, p.page, p.items.length]);
  if ((page.rowCount ?? 0) === 0) return { applied: false, reason: 'duplicate_page', inserted: 0, topUp: false };

  const onlyChanged = camp.kind === 'RESULT_REVISED' || (camp.kind === null && (await earlierPublished(db, examId, p.revision)));
  const items = p.items.filter((i) => !onlyChanged || i.change !== null);
  let inserted = 0;
  if (items.length) {
    const r = await db.query(
      `insert into campaign_targets (campaign_id, candidate_id, exam_id, roll_no, sort_key, rank, score_x100, selected, prev_rank, prev_score_x100, prev_selected, changed)
       select $1, u.cid, $2, u.roll, md5(u.cid), u.rank, u.score, u.sel, u.prank, u.pscore, u.psel, u.changed
         from unnest($3::text[], $4::text[], $5::int[], $6::int[], $7::bool[], $8::int[], $9::int[], $10::bool[], $11::bool[]) as u(cid, roll, rank, score, sel, prank, pscore, psel, changed)
       on conflict (campaign_id, candidate_id) do nothing`,
      [
        camp.id,
        examId,
        items.map((i) => i.candidateId),
        items.map((i) => i.rollNo),
        items.map((i) => i.rank),
        items.map((i) => i.normalisedX100),
        items.map((i) => i.selection !== null),
        items.map((i) => i.change?.prevRank ?? null),
        items.map((i) => i.change?.prevNormalisedX100 ?? null),
        items.map((i) => (i.change ? i.change.prevSelection !== null : null)),
        items.map((i) => i.change !== null),
      ],
    );
    inserted = r.rowCount ?? 0;
  }
  // tail: the row lock here decides, race-free, whether this page is early (campaign still collecting) or late (published)
  const tail = (
    await db.query<{ state: string; published_at: Date | null }>(
      `update campaigns set rows_seen = rows_seen + $2,
              planning_done_at = case when published_at is not null and $3 > 0 then null else planning_done_at end,
              completed_at = case when state = 'COMPLETE' and $3 > 0 then null else completed_at end,
              state = case when state = 'COMPLETE' and $3 > 0 then 'ACTIVE' else state end
        where id = $1 returning state, published_at`,
      [camp.id, p.items.length, inserted],
    )
  ).rows[0]!;
  const topUp = tail.published_at !== null && inserted > 0;
  if (topUp) await enqueueMany(db, queues.jobsNotifyPlan, examId, [{ payload: { campaignId: camp.id, seq: 0 } }]);
  return { applied: true, inserted, topUp };
}

export type PublishResult = 'planning' | 'duplicate' | 'withdrawn';

/** result.published: the ONLY thing that turns collected targets into notifications (by enqueueing the planner). */
export async function onResultPublished(db: Queryable, cfg: NotifyConfig, queues: NotifyQueues, examId: string, p: PayloadOf<'result.published'>): Promise<PublishResult> {
  const camp = await ensureCampaign(db, cfg, examId, p.revision);
  if (camp.state === 'WITHDRAWN') return 'withdrawn';
  if (camp.published_at !== null) return 'duplicate';
  const kind = camp.kind ?? ((await earlierPublished(db, examId, p.revision)) ? 'RESULT_REVISED' : 'RESULT');
  const upd = await db.query(
    `update campaigns set state = 'ACTIVE', published_at = $2::timestamptz, kind = $3, expected_rows = $4 where id = $1 and published_at is null and state = 'COLLECTING' returning id`,
    [camp.id, p.publishedAt, kind, p.count],
  );
  if ((upd.rowCount ?? 0) === 0) return 'duplicate';
  if (kind === 'RESULT_REVISED') await db.query(`delete from campaign_targets where campaign_id = $1 and not changed`, [camp.id]);
  await enqueueMany(db, queues.jobsNotifyPlan, examId, [{ id: uuidv5(`plan:${camp.id}:publish`), payload: { campaignId: camp.id, seq: 0 } }]);
  return 'planning';
}

/** result.revision_withdrawn: a never-published revision must never notify anybody; its pending targets are dropped. */
export async function onRevisionWithdrawn(db: Queryable, cfg: NotifyConfig, examId: string, p: PayloadOf<'result.revision_withdrawn'>, atIso: string): Promise<'withdrawn' | 'ignored_published'> {
  const camp = await ensureCampaign(db, cfg, examId, p.revision);
  if (camp.published_at !== null) {
    // cannot un-tell people: keep the campaign, shout about the contradiction
    await emit(db, {
      type: 'ops.alert',
      examId,
      payload: { kind: 'NOTIFY_WITHDRAWAL_AFTER_PUBLISH', severity: 'warning', service: 'notifications', subject: `revision ${p.revision}`, message: 'result.revision_withdrawn arrived for a revision that was already published; notifications continue', ref: { campaignId: camp.id, reason: p.reason } },
    });
    return 'ignored_published';
  }
  await db.query(`update campaigns set state = 'WITHDRAWN', withdrawn_at = $2::timestamptz where id = $1 and published_at is null`, [camp.id, atIso]);
  await db.query(`delete from campaign_targets where campaign_id = $1`, [camp.id]);
  return 'withdrawn';
}

export interface CampaignParams {
  kind?: 'RESULT' | 'RESULT_REVISED';
  windowSeconds?: number;
  smsRatePerSec?: number;
  waRatePerSec?: number;
  smsReceiptTimeoutSec?: number;
  waReceiptTimeoutSec?: number;
}

/**
 * POST /campaigns: create-or-update the campaign of a revision. Parameters that matter for planning (window, rates, kind)
 * only take effect while the campaign has not been planned; receipt time-outs apply to the reconciler immediately.
 * Never sends anything by itself: a revision that has not been published stays invisible.
 */
export async function configureCampaign(db: Queryable, cfg: NotifyConfig, queues: NotifyQueues, examId: string, revision: number, prm: CampaignParams): Promise<{ campaign: CampaignRow; created: boolean; replan: boolean }> {
  const before = (await db.query<CampaignRow>(`select * from campaigns where exam_id = $1 and revision = $2`, [examId, revision])).rows[0];
  const camp = await ensureCampaign(db, cfg, examId, revision);
  const r = await db.query<CampaignRow>(
    `update campaigns set
        kind = case when $2::text is not null and published_at is null then $2::text else kind end,
        window_seconds = case when $3::int is not null and planned_at is null then $3::int else window_seconds end,
        sms_rate_per_sec = case when $4::int is not null and planned_at is null then $4::int else sms_rate_per_sec end,
        wa_rate_per_sec = case when $5::int is not null and planned_at is null then $5::int else wa_rate_per_sec end,
        sms_receipt_timeout_sec = coalesce($6::int, sms_receipt_timeout_sec),
        wa_receipt_timeout_sec = coalesce($7::int, wa_receipt_timeout_sec)
      where id = $1 returning *`,
    [camp.id, prm.kind ?? null, prm.windowSeconds ?? null, prm.smsRatePerSec ?? null, prm.waRatePerSec ?? null, prm.smsReceiptTimeoutSec ?? null, prm.waReceiptTimeoutSec ?? null],
  );
  const campaign = r.rows[0]!;
  // a published campaign with unplanned targets (e.g. a lost plan job) is nudged forward; planning is idempotent
  let replan = false;
  if (campaign.state === 'ACTIVE' || campaign.state === 'COMPLETE') {
    const unplanned = ((await db.query(`select 1 from campaign_targets where campaign_id = $1 and not planned limit 1`, [campaign.id])).rowCount ?? 0) > 0;
    if (unplanned) {
      await db.query(`update campaigns set planning_done_at = null where id = $1`, [campaign.id]);
      await enqueueMany(db, queues.jobsNotifyPlan, examId, [{ payload: { campaignId: campaign.id, seq: 0 } }]);
      replan = true;
    }
  }
  return { campaign, created: before === undefined, replan };
}

/* ----------------------------------------------------------------------------------------------- the planner job */

export interface PlanChunkResult {
  planned: number;
  done: boolean;
  skipped?: string;
}

/**
 * jobs.notify.plan: expands ONE chunk of a published campaign's unplanned targets into notifications + send jobs, in one
 * transaction (notifications, the "planned" flags, the send jobs and the continuation job commit together), so a crash
 * anywhere re-runs the chunk from scratch without duplicating or losing anything:
 *   - notifications.dedupe_key (result:<revision>:<candidateId>) is UNIQUE: re-expansion is ON CONFLICT DO NOTHING
 *   - send jobs have deterministic ids and the send protocol reserves before it sends
 *   - the SMS/WhatsApp split is a pure function of one cutoff stored on the campaign, so chunking, resuming and parallel
 *     chains all agree with capacity.ts::assignChannels.
 * Never plans an unpublished campaign: "never send a result notification before result.published".
 */
export async function planChunk(deps: NotifyDeps, campaignId: string): Promise<PlanChunkResult> {
  const { pool, clock, cfg } = deps;
  return withTx(pool, async (tx) => {
    const camp = (await tx.query<CampaignRow>(`select * from campaigns where id = $1 for no key update`, [campaignId])).rows[0];
    if (!camp) return { planned: 0, done: true, skipped: 'missing' };
    if (camp.state !== 'ACTIVE' || camp.published_at === null) return { planned: 0, done: true, skipped: camp.state === 'COMPLETE' ? 'complete' : 'not_published' };
    // never earlier than the publication instant (per-process clock caches can lag a clock jump by a few ms)
    const at = new Date(Math.max(clock.nowMs(camp.exam_id), camp.published_at.getTime())).toISOString();

    let cutoff = camp.sms_cutoff;
    if (camp.planned_at === null) {
      const total = (await tx.query<{ n: number }>(`select count(*)::int as n from campaign_targets where campaign_id = $1`, [campaignId])).rows[0]!.n;
      const plan = planCapacity({
        targets: total,
        windowSeconds: camp.window_seconds,
        smsRatePerSec: camp.sms_rate_per_sec,
        waRatePerSec: camp.wa_rate_per_sec,
        smsPricePaise: cfg.pricePaise.SMS,
        waPricePaise: cfg.pricePaise.WHATSAPP,
      });
      cutoff =
        plan.smsPlanned >= total ? null : ((await tx.query<{ sort_key: string }>(`select sort_key from campaign_targets where campaign_id = $1 order by sort_key offset $2 limit 1`, [campaignId, plan.smsPlanned])).rows[0]?.sort_key ?? null);
      await tx.query(`update campaigns set plan = $2::jsonb, sms_cutoff = $3, planned_at = $4::timestamptz where id = $1`, [campaignId, JSON.stringify(plan), cutoff, at]);
      if (!plan.feasible)
        await emit(tx, {
          type: 'ops.alert',
          examId: camp.exam_id,
          payload: {
            kind: 'NOTIFY_CAPACITY_SHORTFALL',
            severity: 'warning',
            service: 'notifications',
            subject: `result revision ${camp.revision}`,
            message: `${total} targets cannot be notified inside ${camp.window_seconds}s even with SMS and WhatsApp both full; needs >= ${plan.minimumWindowSeconds}s`,
            ref: { campaignId, targets: total, windowSeconds: camp.window_seconds, minimumWindowSeconds: plan.minimumWindowSeconds },
          },
        });
    }

    const chunk = (
      await tx.query<{ candidate_id: string; roll_no: string; rank: number; score_x100: number; selected: boolean; prev_rank: number | null; prev_score_x100: number | null; prev_selected: boolean | null; is_sms: boolean }>(
        `select candidate_id, roll_no, rank, score_x100, selected, prev_rank, prev_score_x100, prev_selected, coalesce(sort_key < $3::text, true) as is_sms
           from campaign_targets where campaign_id = $1 and not planned order by sort_key limit $2 for update skip locked`,
        [campaignId, cfg.planChunk, cutoff],
      )
    ).rows;

    let planned = 0;
    if (chunk.length > 0) {
      const examShort = (await tx.query<{ short_name: string }>(`select short_name from exams where exam_id = $1`, [camp.exam_id])).rows[0]?.short_name ?? camp.exam_id.toUpperCase();
      const ctx = { examShort, publicBaseUrl: cfg.publicBaseUrl };
      const revised = camp.kind === 'RESULT_REVISED';
      const kind = revised ? 'RESULT_REVISED' : 'RESULT';
      // a correction is small and urgent: it overtakes the initial bulk backlog (priority 1) of the same lane; fallbacks (5) and cards (9) overtake both
      const priority = revised ? 3 : 1;
      const rows = chunk.map((t) => {
        const dedupe = `result:${camp.revision}:${t.candidate_id}`;
        const facts = { rollNo: t.roll_no, rank: t.rank, scoreX100: t.score_x100, selected: t.selected, revision: camp.revision };
        const text = revised ? renderResultRevised(ctx, { ...facts, prevRank: t.prev_rank, prevScoreX100: t.prev_score_x100, prevSelected: t.prev_selected }) : renderResult(ctx, facts);
        return {
          id: uuidv5(`notif:${dedupe}`),
          cid: t.candidate_id,
          dedupe,
          channel: t.is_sms ? 'SMS' : 'WHATSAPP',
          payload: JSON.stringify({ text, revision: camp.revision, rollNo: t.roll_no, rank: t.rank, scoreX100: t.score_x100, selected: t.selected }),
        };
      });
      const ins = await tx.query<{ id: string; planned_channel: 'SMS' | 'WHATSAPP' }>(
        `insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, campaign_id, planned_channel, priority, payload, created_at)
         select u.id, $1, u.cid, $2, u.dedupe, $3, u.ch, $10::smallint, u.payload::jsonb, $4::timestamptz
           from unnest($5::uuid[], $6::text[], $7::text[], $8::text[], $9::text[]) as u(id, cid, dedupe, ch, payload)
         on conflict (dedupe_key) do nothing
         returning id, planned_channel`,
        [camp.exam_id, kind, campaignId, at, rows.map((r) => r.id), rows.map((r) => r.cid), rows.map((r) => r.dedupe), rows.map((r) => r.channel), rows.map((r) => r.payload), priority],
      );
      await tx.query(`update campaign_targets set planned = true where campaign_id = $1 and candidate_id = any($2::text[])`, [campaignId, chunk.map((c) => c.candidate_id)]);
      for (const lane of ['SMS', 'WHATSAPP'] as const) {
        const ids = ins.rows.filter((r) => r.planned_channel === lane).map((r) => r.id);
        await enqueueMany(tx, lane === 'SMS' ? deps.queues.jobsNotifySms : deps.queues.jobsNotifyWhatsapp, camp.exam_id, ids.map((id) => ({ id: sendJobId(id, lane), payload: { notificationId: id, channel: lane, attempt: 0 }, priority })));
      }
      planned = chunk.length;
    }

    const more = ((await tx.query(`select 1 from campaign_targets where campaign_id = $1 and not planned limit 1`, [campaignId])).rowCount ?? 0) > 0;
    if (more) await enqueueMany(tx, deps.queues.jobsNotifyPlan, camp.exam_id, [{ payload: { campaignId, seq: 1 } }]);
    else await tx.query(`update campaigns set planning_done_at = coalesce(planning_done_at, $2::timestamptz) where id = $1`, [campaignId, at]);
    return { planned, done: !more };
  });
}

export async function loadCampaign(pool: Pool | Queryable, id: string): Promise<CampaignRow | undefined> {
  return (await pool.query<CampaignRow>(`select * from campaigns where id = $1`, [id])).rows[0];
}
