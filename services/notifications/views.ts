import type { Pool } from '@ph/kernel';
import type { CampaignRow } from './campaigns';
import type { NotifyConfig } from './config';

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

type ByState = Record<string, number>;

/** GET /campaigns/:id: the plan (capacity maths), what actually happened per channel, cost, durations, vendor rejections. */
export async function campaignDetail(pool: Pool, cfg: NotifyConfig, c: CampaignRow, nowMs: number) {
  const [targets, planned, deliveries, reached, pending] = await Promise.all([
    pool.query<{ total: number; planned: number }>(`select count(*)::int as total, (count(*) filter (where planned))::int as planned from campaign_targets where campaign_id = $1`, [c.id]),
    pool.query<{ planned_channel: string; n: number }>(`select planned_channel, count(*)::int as n from notifications where campaign_id = $1 group by 1`, [c.id]),
    pool.query<{ channel: string; state: string; n: number; accepted: number; rejections: number; first_sent: Date | null; last_sent: Date | null }>(
      `select channel, state, count(*)::int as n, (count(*) filter (where vendor_msg_id is not null))::int as accepted, coalesce(sum(rejections), 0)::int as rejections,
              min(sent_at) as first_sent, max(sent_at) as last_sent
         from deliveries where campaign_id = $1 group by 1, 2`,
      [c.id],
    ),
    pool.query<{ ch: string; n: number }>(`select reached_channel as ch, count(*)::int as n from notifications where campaign_id = $1 and state = 'REACHED' group by 1`, [c.id]),
    pool.query<{ n: number }>(`select count(*)::int as n from notifications where campaign_id = $1 and state = 'PENDING'`, [c.id]),
  ]);

  const actual: Record<string, { byState: ByState; accepted: number; rejections: number }> = {};
  let firstSend: Date | null = null;
  let lastSend: Date | null = null;
  for (const r of deliveries.rows) {
    const a = (actual[r.channel] ??= { byState: {}, accepted: 0, rejections: 0 });
    a.byState[r.state] = r.n;
    a.accepted += r.accepted;
    a.rejections += r.rejections;
    if (r.first_sent && (!firstSend || r.first_sent < firstSend)) firstSend = r.first_sent;
    if (r.last_sent && (!lastSend || r.last_sent > lastSend)) lastSend = r.last_sent;
  }
  const reachedByChannel: Record<string, number> = {};
  for (const r of reached.rows) reachedByChannel[r.ch] = r.n;
  const plannedBy: Record<string, number> = { SMS: 0, WHATSAPP: 0 };
  for (const r of planned.rows) plannedBy[r.planned_channel] = r.n;
  const fallbacks = (await pool.query<{ n: number }>(`select count(distinct notification_id)::int as n from deliveries where campaign_id = $1 and fallback`, [c.id])).rows[0]!.n;

  const price = cfg.pricePaise;
  const actualCost = {
    SMS: (actual.SMS?.accepted ?? 0) * price.SMS,
    WHATSAPP: (actual.WHATSAPP?.accepted ?? 0) * price.WHATSAPP,
  };
  const totalTargets = targets.rows[0]!.total;
  const endMs = c.completed_at ? c.completed_at.getTime() : nowMs;
  const durationMs = c.published_at ? Math.max(0, endMs - c.published_at.getTime()) : null;
  const phase =
    c.state === 'COLLECTING' ? 'COLLECTING' : c.state === 'WITHDRAWN' ? 'WITHDRAWN' : c.state === 'COMPLETE' ? 'COMPLETE' : c.planning_done_at ? 'SENDING' : 'PLANNING';

  return {
    id: c.id,
    examId: c.exam_id,
    revision: c.revision,
    kind: c.kind,
    state: c.state,
    phase,
    params: {
      windowSeconds: c.window_seconds,
      smsRatePerSec: c.sms_rate_per_sec,
      waRatePerSec: c.wa_rate_per_sec,
      smsReceiptTimeoutSec: c.sms_receipt_timeout_sec ?? cfg.receiptTimeoutSec.SMS,
      waReceiptTimeoutSec: c.wa_receipt_timeout_sec ?? cfg.receiptTimeoutSec.WHATSAPP,
    },
    rows: { expected: c.expected_rows, seen: c.rows_seen },
    targets: { total: totalTargets, planned: targets.rows[0]!.planned, unplanned: totalTargets - targets.rows[0]!.planned },
    plan: c.plan,
    plannedByChannel: plannedBy,
    actual,
    delivered: (reachedByChannel.SMS ?? 0) + (reachedByChannel.WHATSAPP ?? 0),
    reached: Object.values(reachedByChannel).reduce((a, b) => a + b, 0),
    reachedByChannel,
    pending: pending.rows[0]!.n,
    fallbacks,
    vendorRejections: { SMS: actual.SMS?.rejections ?? 0, WHATSAPP: actual.WHATSAPP?.rejections ?? 0 },
    cost: {
      pricePaise: price,
      estimatedPaise: c.plan?.cost.totalPaise ?? null,
      actualPaise: actualCost.SMS + actualCost.WHATSAPP,
      actualByChannelPaise: actualCost,
      note: 'actual = messages the vendor accepted (202) x price; ambiguous (UNKNOWN) sends are not counted',
    },
    durations: {
      publishedAt: iso(c.published_at),
      plannedAt: iso(c.planned_at),
      planningDoneAt: iso(c.planning_done_at),
      firstSendAt: iso(firstSend),
      lastSendAt: iso(lastSend),
      completedAt: iso(c.completed_at),
      elapsedMs: durationMs,
      windowMs: c.window_seconds * 1000,
      withinWindow: c.state === 'COMPLETE' && durationMs !== null ? durationMs <= c.window_seconds * 1000 : null,
    },
  };
}

/** GET /summary: counts by kind/state/channel plus campaign headlines (also polled by the gateway's ops overview). */
export async function summary(pool: Pool, examId: string) {
  const [notifs, dels, camps, alerts] = await Promise.all([
    pool.query<{ kind: string; state: string; n: number }>(`select kind, state, count(*)::int as n from notifications where exam_id = $1 group by 1, 2`, [examId]),
    pool.query<{ channel: string; state: string; n: number }>(`select channel, state, count(*)::int as n from deliveries where exam_id = $1 group by 1, 2`, [examId]),
    pool.query(
      `select id, revision, kind, state, window_seconds, published_at, planned_at, planning_done_at, completed_at, rows_seen, expected_rows,
              (plan->>'targets')::int as targets, (plan->>'smsPlanned')::int as sms_planned, (plan->>'waPlanned')::int as wa_planned
         from campaigns where exam_id = $1 order by revision desc limit 20`,
      [examId],
    ),
    pool.query<{ open: number; critical: number }>(`select (count(*) filter (where acked_by is null))::int as open, (count(*) filter (where acked_by is null and severity = 'critical'))::int as critical from alerts where exam_id = $1`, [examId]),
  ]);
  const byKind: Record<string, Record<string, number>> = {};
  const byState: Record<string, number> = {};
  let total = 0;
  for (const r of notifs.rows) {
    (byKind[r.kind] ??= {})[r.state] = r.n;
    byState[r.state] = (byState[r.state] ?? 0) + r.n;
    total += r.n;
  }
  const byChannel: Record<string, Record<string, number>> = {};
  for (const r of dels.rows) (byChannel[r.channel] ??= {})[r.state] = r.n;
  return {
    examId,
    notifications: { total, byKind, byState },
    deliveries: { byChannel },
    campaigns: camps.rows.map((c) => ({
      id: c.id,
      revision: c.revision,
      kind: c.kind,
      state: c.state,
      targets: c.targets,
      plannedSms: c.sms_planned,
      plannedWhatsapp: c.wa_planned,
      rows: { seen: c.rows_seen, expected: c.expected_rows },
      publishedAt: iso(c.published_at),
      completedAt: iso(c.completed_at),
    })),
    alerts: { open: alerts.rows[0]!.open, openCritical: alerts.rows[0]!.critical },
  };
}

/** GET /me: the candidate's in-app inbox, newest first, with the status of every channel tried. */
export async function inbox(pool: Pool, examId: string, candidateId: string, limit: number) {
  const r = await pool.query(
    `select n.id, n.kind, n.payload->>'text' as text, n.state, n.created_at, n.reached_at, n.reached_channel,
            coalesce(jsonb_agg(jsonb_build_object('channel', d.channel, 'state', d.state, 'sentAt', d.sent_at, 'receiptAt', d.receipt_at) order by d.reserved_at) filter (where d.channel is not null), '[]'::jsonb) as channels
       from notifications n left join deliveries d on d.notification_id = n.id
      where n.exam_id = $1 and n.candidate_id = $2
      group by n.id order by n.created_at desc limit $3`,
    [examId, candidateId, limit],
  );
  return {
    examId,
    candidateId,
    notifications: r.rows.map((x) => ({ id: x.id, kind: x.kind, text: x.text, state: x.state, createdAt: iso(x.created_at), reachedAt: iso(x.reached_at), reachedChannel: x.reached_channel, channels: x.channels })),
  };
}
