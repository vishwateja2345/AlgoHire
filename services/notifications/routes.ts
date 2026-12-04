import { z } from 'zod';
import { STAFF_ROLES } from '@ph/contracts';
import { badRequest, hmacHex, notFound, safeEqual, unauthorized, route, created } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { configureCampaign, loadCampaign } from './campaigns';
import { applyReceipt, ReceiptBody } from './delivery';
import type { NotifyDeps } from './delivery';
import { getExamSettings, updateExamSettings } from './inputs';
import { computeInvariants } from './invariants';
import { reconcileExam, requeueUnsent } from './reconciler';
import { receiptResults } from './metrics';
import { campaignDetail, inbox, summary } from './views';

const TAG = 'Notifications';
const Exam = z.object({ examId: z.string().describe('exam id') });
const CampaignParams = z.object({ examId: z.string(), id: z.string().uuid().describe('campaign id') });
const CAMPAIGN_VIEWERS = ['results_officer', 'helpdesk'] as const;

/** x-vendor-signature: sha256=<hex hmac of the RAW body with the shared webhook secret> */
export function verifySignature(raw: Buffer | undefined, header: string | undefined, secret: string): boolean {
  if (!raw || !Buffer.isBuffer(raw) || !header) return false;
  const m = /^sha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  return !!m && safeEqual(m[1]!.toLowerCase(), hmacHex(secret, raw));
}

export function buildRoutes(ctx: ServiceContext, deps: NotifyDeps): RouteDef[] {
  const { pool } = ctx;
  const webhook = (channel: 'SMS' | 'WHATSAPP', path: string, vendor: string): RouteDef =>
    route({
      method: 'post',
      path,
      summary: `${vendor} delivery receipt webhook (signed)`,
      description:
        `Called by the ${vendor}. The body is signed: \`x-vendor-signature: sha256=<hmac-sha256(webhookSecret, rawBody)>\`. ` +
        'Receipts are matched by `clientRef` (`<notificationId>:<channel>`), so a receipt that overtakes our own SENT bookkeeping still lands. ' +
        'Idempotent: duplicates, late/contradictory receipts and receipts for unknown references are acknowledged and ignored. `FAILED` escalates to the next channel immediately.',
      tags: [TAG, 'Webhooks'],
      auth: 'public',
      rawBody: true,
      maxBodyBytes: 64 * 1024,
      response: z.object({ ok: z.boolean(), result: z.enum(['APPLIED', 'DUPLICATE', 'IGNORED', 'UNKNOWN']) }),
      handler: async (c) => {
        if (!verifySignature(c.raw, c.req.header('x-vendor-signature'), ctx.cfg.webhookSecret)) throw unauthorized('invalid or missing x-vendor-signature');
        let json: unknown;
        try {
          json = JSON.parse(c.raw!.toString('utf8'));
        } catch {
          throw badRequest('body is not JSON');
        }
        const body = ReceiptBody.safeParse(json);
        if (!body.success) throw badRequest('invalid receipt', body.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
        const result = await applyReceipt(deps, channel, body.data);
        receiptResults.inc({ lane: channel, result: `${result.toLowerCase()}_${body.data.status.toLowerCase()}` });
        return { ok: true, result };
      },
    });

  return [
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/notifications/me',
      summary: 'My notifications (in-app inbox)',
      description:
        'Every notification addressed to the calling candidate, newest first, with the status of each channel tried (SMS / WHATSAPP / INAPP). The in-app inbox is the guaranteed last-resort channel: a message that no vendor could confirm is always readable here.',
      tags: [TAG],
      auth: ['candidate'],
      params: Exam,
      query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
      handler: async (c) => {
        const { examId } = c.params as z.infer<typeof Exam>;
        return inbox(pool, examId, c.principal!.sub, (c.query as { limit: number }).limit);
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/notifications/campaigns',
      summary: 'List notification campaigns',
      tags: [TAG],
      auth: [...CAMPAIGN_VIEWERS],
      params: Exam,
      handler: async (c) => {
        const { examId } = c.params as z.infer<typeof Exam>;
        const r = await pool.query(
          `select id, revision, kind, state, window_seconds, published_at, planned_at, planning_done_at, completed_at, rows_seen, expected_rows, plan from campaigns where exam_id = $1 order by revision desc`,
          [examId],
        );
        return {
          examId,
          campaigns: r.rows.map((x) => ({
            id: x.id,
            revision: x.revision,
            kind: x.kind,
            state: x.state,
            windowSeconds: x.window_seconds,
            publishedAt: x.published_at?.toISOString() ?? null,
            plannedAt: x.planned_at?.toISOString() ?? null,
            planningDoneAt: x.planning_done_at?.toISOString() ?? null,
            completedAt: x.completed_at?.toISOString() ?? null,
            rows: { seen: x.rows_seen, expected: x.expected_rows },
            plan: x.plan ? { targets: x.plan.targets, smsPlanned: x.plan.smsPlanned, waPlanned: x.plan.waPlanned, feasible: x.plan.feasible, finishSeconds: x.plan.finishSeconds } : null,
          })),
        };
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/notifications/campaigns/:id',
      summary: 'Campaign detail: capacity plan, planned vs actual per channel, delivered/pending, fallbacks, cost, durations, vendor rejections',
      description:
        'The plan section carries the capacity maths (SMS cap x window x 0.9 on SMS, the rest on WhatsApp, headroom for fallbacks, per-channel finishing time, estimated cost and the all-SMS / all-WhatsApp alternatives). ' +
        '`actual` counts delivery rows per channel and state; `reached` = notifications with a DELIVERED receipt or an in-app record; `fallbacks` = notifications that needed a second or third channel.',
      tags: [TAG],
      auth: [...CAMPAIGN_VIEWERS],
      params: CampaignParams,
      handler: async (c) => {
        const { examId, id } = c.params as z.infer<typeof CampaignParams>;
        const camp = await loadCampaign(pool, id);
        if (!camp || camp.exam_id !== examId) throw notFound('campaign not found');
        return campaignDetail(pool, deps.cfg, camp, ctx.clock.nowMs(examId));
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/notifications/campaigns/:id/unreached',
      summary: 'Candidates of a campaign who are not reached yet',
      description: 'The "found" list of scenario 13: pending notifications with the channels tried so far. Cursor = last notification id.',
      tags: [TAG],
      auth: [...CAMPAIGN_VIEWERS],
      params: CampaignParams,
      query: z.object({ limit: z.coerce.number().int().min(1).max(1000).default(100), cursor: z.string().uuid().optional() }),
      handler: async (c) => {
        const { examId, id } = c.params as z.infer<typeof CampaignParams>;
        const q = c.query as { limit: number; cursor?: string };
        const camp = await loadCampaign(pool, id);
        if (!camp || camp.exam_id !== examId) throw notFound('campaign not found');
        const r = await pool.query(
          `select n.id, n.candidate_id, n.planned_channel, n.created_at,
                  coalesce((select jsonb_agg(jsonb_build_object('channel', d.channel, 'state', d.state, 'attempts', d.attempts) order by d.reserved_at) from deliveries d where d.notification_id = n.id), '[]'::jsonb) as channels
             from notifications n where n.campaign_id = $1 and n.state = 'PENDING' and ($2::uuid is null or n.id > $2::uuid) order by n.id limit $3`,
          [id, q.cursor ?? null, q.limit],
        );
        return {
          campaignId: id,
          unreached: r.rows.map((x) => ({ notificationId: x.id, candidateId: x.candidate_id, plannedChannel: x.planned_channel, createdAt: x.created_at.toISOString(), channels: x.channels })),
          nextCursor: r.rows.length === q.limit ? r.rows[r.rows.length - 1].id : null,
        };
      },
    }),

    route({
      method: 'post',
      path: '/api/v1/exams/:examId/notifications/campaigns',
      summary: 'Create or configure the notification campaign of a result revision (manual trigger / override)',
      description:
        'Idempotent per (exam, revision). Creates the campaign if the revision has no campaign yet; otherwise updates it. `windowSeconds`, rates and `kind` only take effect before planning; receipt time-outs apply to the reconciler immediately ' +
        '(scenarios shrink them). **Never sends by itself**: a revision that was not announced by `result.published` stays invisible and nothing is notified. If the campaign is already published and has unplanned targets, planning is nudged forward.',
      tags: [TAG],
      auth: ['results_officer'],
      params: Exam,
      body: z.object({
        kind: z.enum(['RESULT', 'RESULT_REVISED']).optional().describe('RESULT notifies everybody, RESULT_REVISED only candidates whose outcome changed; default: decided at publication'),
        revision: z.number().int().min(1),
        windowSeconds: z.number().int().min(1).max(86_400).optional().describe('delivery window the capacity planner works inside (default 1800)'),
        smsReceiptTimeoutSec: z.number().int().min(1).max(86_400).optional().describe('no SMS receipt after this long => escalate to WhatsApp (default 120)'),
        waReceiptTimeoutSec: z.number().int().min(1).max(86_400).optional().describe('no WhatsApp receipt after this long => in-app inbox (default 600)'),
        smsRatePerSec: z.number().int().min(1).max(100_000).optional().describe("the SMS vendor's cap per second (default 100)"),
        waRatePerSec: z.number().int().min(1).max(100_000).optional().describe("the WhatsApp vendor's cap per second (default 500)"),
      }),
      handler: async (c) => {
        const { examId } = c.params as z.infer<typeof Exam>;
        const b = c.body as { revision: number } & Parameters<typeof configureCampaign>[5];
        const { revision, ...prm } = b;
        const r = await configureCampaign(pool, deps.cfg, deps.queues, examId, revision, prm);
        const detail = await campaignDetail(pool, deps.cfg, r.campaign, ctx.clock.nowMs(examId));
        const body = { created: r.created, replanned: r.replan, campaign: detail };
        return r.created ? created(body) : body;
      },
    }),

    route({
      method: 'post',
      path: '/api/v1/exams/:examId/notifications/campaigns/:id/reconcile',
      summary: 'Run the receipt reconciler now for the exam of this campaign',
      description:
        'Moves deliveries without a receipt past their time-out (exam clock) to NO_RECEIPT and escalates them to the next channel, then completes the campaign if every target is reached. ' +
        'The background loop does the same every second; this is for scenarios that move the clock. `requeueUnsent` re-creates send jobs of notifications that were planned but never attempted (operator repair for a lost job).',
      tags: [TAG],
      auth: ['results_officer'],
      params: CampaignParams,
      body: z.object({ sweep: z.boolean().default(false), requeueUnsent: z.boolean().default(false) }),
      handler: async (c) => {
        const { examId, id } = c.params as z.infer<typeof CampaignParams>;
        const b = c.body as { sweep: boolean; requeueUnsent: boolean };
        const camp = await loadCampaign(pool, id);
        if (!camp || camp.exam_id !== examId) throw notFound('campaign not found');
        const requeued = b.requeueUnsent ? await requeueUnsent(deps, id) : 0;
        const report = await reconcileExam(deps, examId, { sweep: b.sweep });
        const after = (await loadCampaign(pool, id))!;
        return { report, requeued, campaign: { id, state: after.state, completedAt: after.completed_at?.toISOString() ?? null } };
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/notifications/alerts',
      summary: 'Operator alerts ("someone is told")',
      description: 'ops.alert events stored for the control room. Critical alerts also sent one SMS to the on-call contact (`smsNotificationId`).',
      tags: [TAG, 'Alerts'],
      auth: [...STAFF_ROLES],
      params: Exam,
      query: z.object({ state: z.enum(['open', 'acked', 'all']).default('all'), limit: z.coerce.number().int().min(1).max(500).default(100) }),
      handler: async (c) => {
        const { examId } = c.params as z.infer<typeof Exam>;
        const q = c.query as { state: 'open' | 'acked' | 'all'; limit: number };
        const r = await pool.query(
          `select * from alerts where exam_id = $1 and ($2 = 'all' or ($2 = 'open' and acked_by is null) or ($2 = 'acked' and acked_by is not null)) order by created_at desc, id limit $3`,
          [examId, q.state, q.limit],
        );
        return {
          examId,
          alerts: r.rows.map((a) => ({
            id: a.id,
            kind: a.kind,
            severity: a.severity,
            service: a.service,
            subject: a.subject,
            message: a.message,
            ref: a.ref,
            createdAt: a.created_at.toISOString(),
            ackedBy: a.acked_by,
            ackedAt: a.acked_at?.toISOString() ?? null,
            smsNotificationId: a.sms_notification_id,
          })),
        };
      },
    }),

    route({
      method: 'post',
      path: '/api/v1/exams/:examId/notifications/alerts/:id/ack',
      summary: 'Acknowledge an alert',
      tags: [TAG, 'Alerts'],
      auth: ['controller', 'finance', 'scanning_ops', 'results_officer', 'key_expert'],
      params: z.object({ examId: z.string(), id: z.string() }),
      handler: async (c) => {
        const { examId, id } = c.params as { examId: string; id: string };
        const at = ctx.clock.iso(examId);
        const r = await pool.query(`update alerts set acked_by = $3, acked_at = $4::timestamptz where id = $1 and exam_id = $2 and acked_by is null returning id`, [id, examId, c.principal!.sub, at]);
        if (!r.rowCount) {
          const ex = await pool.query(`select acked_by, acked_at from alerts where id = $1 and exam_id = $2`, [id, examId]);
          if (!ex.rows[0]) throw notFound('alert not found');
          return { id, acked: true, ackedBy: ex.rows[0].acked_by, ackedAt: ex.rows[0].acked_at.toISOString(), alreadyAcked: true };
        }
        return { id, acked: true, ackedBy: c.principal!.sub, ackedAt: at, alreadyAcked: false };
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/notifications/summary',
      summary: 'Notification counts by kind / state / channel',
      description: 'Also polled by the gateway control-room overview (service token).',
      tags: [TAG],
      auth: [...CAMPAIGN_VIEWERS],
      params: Exam,
      handler: async (c) => summary(pool, (c.params as z.infer<typeof Exam>).examId),
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/notifications/settings',
      summary: 'Notification settings of the exam',
      tags: [TAG],
      auth: [...CAMPAIGN_VIEWERS],
      params: Exam,
      handler: async (c) => ({ ...(await getExamSettings(pool, (c.params as z.infer<typeof Exam>).examId)), defaults: { smsReceiptTimeoutSec: deps.cfg.receiptTimeoutSec.SMS, waReceiptTimeoutSec: deps.cfg.receiptTimeoutSec.WHATSAPP, onCallPhone: deps.cfg.onCallPhone } }),
    }),

    route({
      method: 'put',
      path: '/api/v1/exams/:examId/notifications/settings',
      summary: 'Change notification settings of the exam',
      description:
        '`notifyCardReady` (default off) also announces first-issue admit cards by message - 9 lakh extra messages, so it is opt-in. Receipt time-outs here apply to notifications that are not part of a campaign (cards, refunds, alerts). `null` clears an override.',
      tags: [TAG],
      auth: ['results_officer'],
      params: Exam,
      body: z.object({
        notifyCardReady: z.boolean().optional(),
        smsReceiptTimeoutSec: z.number().int().min(1).max(86_400).nullable().optional(),
        waReceiptTimeoutSec: z.number().int().min(1).max(86_400).nullable().optional(),
        onCallPhone: z.string().regex(/^\+?\d{10,15}$/).nullable().optional(),
      }),
      handler: async (c) => updateExamSettings(pool, (c.params as z.infer<typeof Exam>).examId, c.body as Parameters<typeof updateExamSettings>[2], ctx.clock.iso((c.params as z.infer<typeof Exam>).examId)),
    }),

    webhook('SMS', '/api/v1/webhooks/sms', 'SMS vendor'),
    webhook('WHATSAPP', '/api/v1/webhooks/whatsapp', 'WhatsApp vendor'),

    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Notifications invariants (computed from the notifications database)',
      description: 'NOTIF-1 unique notifications/channel rows, NOTIF-2 complete campaigns reached everyone, NOTIF-3 no duplicate on a channel, NOTIF-4 SMS cap never exceeded, NOTIF-5 nothing before publication, NOTIF-6 completion emitted once, NOTIF-7 bookkeeping matches evidence.',
      tags: ['Internal'],
      auth: 'service',
      params: Exam,
      handler: async (c) => ({ service: 'notifications', checks: await computeInvariants(pool, deps.cfg, (c.params as z.infer<typeof Exam>).examId) }),
    }),
  ];
}
