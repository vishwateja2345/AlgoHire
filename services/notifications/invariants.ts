import type { Pool } from '@ph/kernel';
import type { NotifyConfig } from './config';

export interface InvariantCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}

const num = (v: unknown): number => Number(v ?? 0);

/** Structural facts: the constraints that make the invariants true must actually exist in the database. */
async function constraintsPresent(pool: Pool): Promise<{ ok: boolean; missing: string[] }> {
  const want = ['notifications_dedupe_key_uq', 'notifications_campaign_candidate_uq', 'deliveries_notification_channel_pk', 'deliveries_vendor_msg_uq'];
  const r = await pool.query<{ indexname: string }>(`select indexname from pg_indexes where schemaname = current_schema() and indexname = any($1::text[])`, [want]);
  const have = new Set(r.rows.map((x) => x.indexname));
  return { ok: want.every((w) => have.has(w)), missing: want.filter((w) => !have.has(w)) };
}

/**
 * GET /internal/exams/:examId/invariants - computed from this service's own database only.
 *  NOTIF-1 no duplicate business notification (unique dedupe keys; one notification per (campaign, candidate); no two
 *          notifications for the same candidate + revision / card version) and at most one send-attempt row per channel
 *  NOTIF-2 every COMPLETE campaign: every target has a DELIVERED vendor receipt or an INAPP delivery
 *  NOTIF-3 no notification has two deliveries on the same channel, and no vendor message id is shared
 *  NOTIF-4 SMS sends per second never exceeded the cap in any 1-second window of the sent_at log
 *  NOTIF-5 no result notification exists before its campaign was published
 *  NOTIF-6 campaign.completed was emitted at most once per campaign
 *  NOTIF-7 bookkeeping agrees with the evidence (REACHED <=> a DELIVERED delivery exists)
 */
export async function computeInvariants(pool: Pool, cfg: NotifyConfig, examId: string): Promise<InvariantCheck[]> {
  const checks: InvariantCheck[] = [];

  // NOTIF-1 --------------------------------------------------------------------------------------------------
  const structure = await constraintsPresent(pool);
  const dupKeys = num((await pool.query(`select count(*)::int as n from (select dedupe_key from notifications where exam_id = $1 group by 1 having count(*) > 1) d`, [examId])).rows[0].n);
  const dupCampaign = num(
    (await pool.query(`select count(*)::int as n from (select campaign_id, candidate_id from notifications where exam_id = $1 and campaign_id is not null group by 1, 2 having count(*) > 1) d`, [examId])).rows[0].n,
  );
  const dupBusiness = num(
    (
      await pool.query(
        `select count(*)::int as n from (
           select candidate_id, kind, coalesce(payload->>'revision', payload->>'version', payload->>'refundRef', payload->>'alertId') as ident
             from notifications where exam_id = $1 and candidate_id is not null group by 1, 2, 3 having count(*) > 1) d`,
        [examId],
      )
    ).rows[0].n,
  );
  const dupDeliveryRows = num((await pool.query(`select count(*)::int as n from (select notification_id, channel from deliveries where exam_id = $1 group by 1, 2 having count(*) > 1) d`, [examId])).rows[0].n);
  checks.push({
    id: 'NOTIF-1',
    name: 'every business notification exists once (unique dedupe key) and has at most one send row per channel',
    ok: structure.ok && dupKeys === 0 && dupCampaign === 0 && dupBusiness === 0 && dupDeliveryRows === 0,
    detail: { constraintsPresent: structure.ok, missingConstraints: structure.missing, duplicateDedupeKeys: dupKeys, duplicatePerCampaignCandidate: dupCampaign, duplicateBusinessIdentity: dupBusiness, duplicateDeliveryRows: dupDeliveryRows },
  });

  // NOTIF-2 --------------------------------------------------------------------------------------------------
  const unreached = (
    await pool.query<{ campaign_id: string; unreached: number }>(
      `select c.id as campaign_id, count(*)::int as unreached
         from campaigns c
         join campaign_targets t on t.campaign_id = c.id
         left join (select distinct n.campaign_id, n.candidate_id
                      from notifications n join deliveries d on d.notification_id = n.id and d.state = 'DELIVERED'
                     where n.exam_id = $1 and n.campaign_id is not null) r on r.campaign_id = c.id and r.candidate_id = t.candidate_id
        where c.exam_id = $1 and c.state = 'COMPLETE' and r.candidate_id is null
        group by c.id`,
      [examId],
    )
  ).rows;
  const completeCount = num((await pool.query(`select count(*)::int as n from campaigns where exam_id = $1 and state = 'COMPLETE'`, [examId])).rows[0].n);
  checks.push({
    id: 'NOTIF-2',
    name: 'every target of a COMPLETE campaign has a DELIVERED receipt or an INAPP delivery',
    ok: unreached.length === 0,
    detail: { completeCampaigns: completeCount, campaignsWithUnreachedTargets: unreached.map((u) => ({ campaignId: u.campaign_id, unreached: u.unreached })) },
  });

  // NOTIF-3 --------------------------------------------------------------------------------------------------
  const dupVendorIds = num(
    (await pool.query(`select count(*)::int as n from (select channel, vendor_msg_id from deliveries where exam_id = $1 and vendor_msg_id is not null group by 1, 2 having count(*) > 1) d`, [examId])).rows[0].n,
  );
  const acceptedPerChannel = num(
    (
      await pool.query(`select count(*)::int as n from (select notification_id, channel from deliveries where exam_id = $1 and vendor_msg_id is not null group by 1, 2 having count(*) > 1) d`, [examId])
    ).rows[0].n,
  );
  // informational: a vendor that answered two different clientRefs with the same id (it collapsed them); the second keeps a suffixed id
  const reused = num((await pool.query(`select count(*)::int as n from deliveries where exam_id = $1 and detail like 'vendor reused message id%'`, [examId])).rows[0].n);
  checks.push({
    id: 'NOTIF-3',
    name: 'no notification has two deliveries on the same channel; no vendor message id is shared',
    ok: dupDeliveryRows === 0 && dupVendorIds === 0 && acceptedPerChannel === 0,
    detail: { duplicateChannelRows: dupDeliveryRows, sharedVendorMessageIds: dupVendorIds, multipleAcceptedSendsPerChannel: acceptedPerChannel, vendorIdReuseByVendor: reused },
  });

  // NOTIF-4 --------------------------------------------------------------------------------------------------
  const capRow = (await pool.query(`select coalesce(max(sms_rate_per_sec), 0)::int as cap from campaigns where exam_id = $1`, [examId])).rows[0];
  const cap = Math.max(num(capRow.cap), cfg.capPerSec.SMS);
  const tolerance = Math.max(2, Math.ceil(cap * 0.05)); // bookkeeping timestamps jitter by a few ms around the token grant
  const peak = (
    await pool.query<{ peak: number; total: number }>(
      `select coalesce(max(c), 0)::int as peak, count(*)::int as total from (
         select count(*) over (order by sent_at range between interval '999 milliseconds' preceding and current row) as c
           from deliveries where exam_id = $1 and channel = 'SMS' and sent_at is not null) w`,
      [examId],
    )
  ).rows[0]!;
  checks.push({
    id: 'NOTIF-4',
    name: 'SMS sends per second never exceeded the vendor cap (sliding 1-second window over sent_at)',
    ok: peak.peak <= cap + tolerance,
    detail: { peakPerSecond: peak.peak, capPerSecond: cap, tolerance, smsSendsLogged: peak.total },
  });

  // NOTIF-5 --------------------------------------------------------------------------------------------------
  const early = num(
    (
      await pool.query(
        `select count(*)::int as n from notifications n join campaigns c on c.id = n.campaign_id
          where n.exam_id = $1 and (c.published_at is null or n.created_at < c.published_at)`,
        [examId],
      )
    ).rows[0].n,
  );
  checks.push({ id: 'NOTIF-5', name: 'no result notification was created before result.published', ok: early === 0, detail: { createdBeforePublication: early } });

  // NOTIF-6 --------------------------------------------------------------------------------------------------
  const emittedTwice = num(
    (
      await pool.query(
        `select count(*)::int as n from (select body->'payload'->>'campaignId' as cid from outbox where body->>'type' = 'campaign.completed' and body->>'examId' = $1 group by 1 having count(*) > 1) d`,
        [examId],
      )
    ).rows[0].n,
  );
  const completeWithoutEmit = num((await pool.query(`select count(*)::int as n from campaigns where exam_id = $1 and state = 'COMPLETE' and completion_emitted_at is null`, [examId])).rows[0].n);
  checks.push({ id: 'NOTIF-6', name: 'campaign.completed was emitted exactly once per completed campaign', ok: emittedTwice === 0 && completeWithoutEmit === 0, detail: { campaignsEmittedTwice: emittedTwice, completeWithoutEvent: completeWithoutEmit } });

  // NOTIF-7 --------------------------------------------------------------------------------------------------
  const reachedMismatch = num(
    (
      await pool.query(
        `select count(*)::int as n from notifications n
          where n.exam_id = $1 and ((n.state = 'REACHED') <> exists (select 1 from deliveries d where d.notification_id = n.id and d.state = 'DELIVERED') and n.state <> 'SUPPRESSED')`,
        [examId],
      )
    ).rows[0].n,
  );
  checks.push({ id: 'NOTIF-7', name: 'a notification is REACHED exactly when a DELIVERED / INAPP delivery exists', ok: reachedMismatch === 0, detail: { mismatches: reachedMismatch } });

  return checks;
}
