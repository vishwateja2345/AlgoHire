import { z } from 'zod';
import { accepted, badRequest, created, notFound, route, unauthorized, withTx } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { CallbackBody, ingestCallback, verifySignature } from './callbacks';
import { depsOf } from './deps';
import { resolveDispute } from './disputes';
import { initiatePayment } from './initiate';
import { DEFAULT_WAIVER_CATEGORIES, latestPolicy } from './inputs';
import { invariants } from './invariants';
import { candidateView, disputeList, intentDetail, ledgerPage, refundList, summary } from './queries';
import { sweepExam } from './sweep';
import type { Deps } from './types';

const ExamParams = z.object({ examId: z.string().min(1).describe('exam id') });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAG = 'Payments';

const PaymentIntent = z.object({ id: z.string(), purpose: z.enum(['EXAM_FEE', 'OBJECTION_FEE']), status: z.string(), amountPaise: z.number().int(), orderId: z.string().nullable(), checkoutUrl: z.string().nullable() }).passthrough();

/**
 * `getDeps` / `getSecret` are resolved per request so building the route table has no side effects (the OpenAPI generator
 * builds it without a running service).
 */
export function makeRoutes(getDeps: () => Deps, getSecret: () => string): RouteDef[] {
  return [
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/payments/fee',
      summary: 'Pay the exam fee: create (or return) the live payment of the signed-in candidate',
      description:
        'Needs an exam-fee obligation (opened when the application is submitted), else 404 NO_OBLIGATION (the obligation event may arrive a moment after the candidate acts: we look for up to ~3 s first). ' +
        'There is at most ONE live payment per candidate and fee: calling this again (any Idempotency-Key, any number of times, concurrently) returns the same intent. A new attempt is only possible after the previous one FAILED or EXPIRED. ' +
        '201 = order created, continue at checkoutUrl. 200 = existing intent / already CAPTURED / WAIVED. ' +
        '202 = the gateway timed out creating the order: the outcome is unknown, the intent stays PENDING, "payment pending verification - do not pay again"; poll GET .../payments/me for the checkoutUrl.',
      tags: [TAG, 'Candidate'],
      auth: ['candidate'],
      params: ExamParams,
      idempotent: true,
      response: z.object({ intent: PaymentIntent, message: z.string().optional() }),
      handler: async (c) => {
        const r = await initiatePayment(getDeps(), { examId: c.params.examId, candidateId: c.principal!.sub, purpose: 'EXAM_FEE', refId: '' });
        const body = { intent: r.intent, ...(r.message ? { message: r.message } : {}) };
        return r.httpStatus === 201 ? created(body) : r.httpStatus === 202 ? accepted(body) : body;
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/payments/objection-fee',
      summary: 'Pay the fee of an objection batch (N questions = N x objection fee, one payment)',
      description: 'Same mechanics as the exam fee, for the obligation opened when the batch was submitted. A batch of another candidate is 404 NO_OBLIGATION (never 403).',
      tags: [TAG, 'Candidate'],
      auth: ['candidate'],
      params: ExamParams,
      body: z.object({ batchId: z.string().min(1).max(200).describe('objection batch id announced by the keys service') }),
      idempotent: true,
      response: z.object({ intent: PaymentIntent, message: z.string().optional() }),
      handler: async (c) => {
        const r = await initiatePayment(getDeps(), { examId: c.params.examId, candidateId: c.principal!.sub, purpose: 'OBJECTION_FEE', refId: c.body.batchId });
        const body = { intent: r.intent, ...(r.message ? { message: r.message } : {}) };
        return r.httpStatus === 201 ? created(body) : r.httpStatus === 202 ? accepted(body) : body;
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/payments/me',
      summary: 'My payments: obligations, intents, ledger lines and refunds',
      tags: [TAG, 'Candidate'],
      auth: ['candidate'],
      params: ExamParams,
      handler: async (c) => candidateView(getDeps(), c.params.examId, c.principal!.sub),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/payments/policy',
      summary: 'The current fee policy (fee, objection fee, waiver categories)',
      tags: [TAG],
      auth: ['candidate', 'finance', 'helpdesk'],
      params: ExamParams,
      handler: async (c) => {
        const p = await latestPolicy(getDeps().pool, c.params.examId);
        if (!p) throw notFound('no fee policy for this exam yet', 'NO_POLICY');
        return { examId: p.examId, version: p.version, amountPaise: p.amountPaise, objectionFeePaise: p.objectionFeePaise, waiverCategories: p.waiverCategories, source: p.source, createdAt: p.createdAt.toISOString() };
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/payments/policy',
      summary: 'Publish a new version of the fee policy (applies to obligations opened from now on)',
      description: 'Policy versions are immutable rows; existing obligations keep the amount they were opened with. Omitted fields are copied from the current version.',
      tags: [TAG, 'Finance'],
      auth: ['finance'],
      params: ExamParams,
      body: z.object({ amountPaise: z.number().int().min(0).optional(), objectionFeePaise: z.number().int().min(0).optional(), waiverCategories: z.array(z.string().min(1)).optional() }),
      handler: async (c) => {
        const d = getDeps();
        const p = await withTx(d.pool, async (tx) => {
          await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`fee_policy:${c.params.examId}`]);
          const cur = await latestPolicy(tx, c.params.examId);
          if (!cur) throw notFound('no fee policy for this exam yet', 'NO_POLICY');
          const next = { amountPaise: c.body.amountPaise ?? cur.amountPaise, objectionFeePaise: c.body.objectionFeePaise ?? cur.objectionFeePaise, waiverCategories: c.body.waiverCategories ?? cur.waiverCategories ?? DEFAULT_WAIVER_CATEGORIES };
          await tx.query(`insert into fee_policy (exam_id, version, amount_paise, objection_fee_paise, waiver_categories, source, created_at) values ($1,$2,$3,$4,$5,$6,$7)`, [
            c.params.examId,
            cur.version + 1,
            next.amountPaise,
            next.objectionFeePaise,
            next.waiverCategories,
            `finance:${c.principal!.sub}`,
            d.clock.now(c.params.examId),
          ]);
          return { examId: c.params.examId, version: cur.version + 1, ...next };
        });
        return created(p);
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/payments/intents/:intentId',
      summary: 'One payment with its ledger lines and refunds (owner, finance, admin)',
      description: "Another candidate's payment is 404. Finance also sees the gateway callbacks received for it.",
      tags: [TAG],
      auth: ['candidate', 'finance'],
      params: z.object({ examId: z.string().min(1), intentId: z.string().min(1) }),
      handler: async (c) => {
        if (!UUID.test(c.params.intentId)) throw notFound('no such payment', 'INTENT_NOT_FOUND');
        const p = c.principal!;
        return intentDetail(getDeps(), c.params.examId, c.params.intentId, p.role === 'candidate' ? { candidateId: p.sub } : { staff: true });
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/payments/ledger',
      summary: 'The money ledger (append-only): charges, refunds, waivers',
      description: 'Signed amounts: CHARGE > 0, REFUND < 0, WAIVER = 0. Ordered by seq; pass the returned nextCursor to continue.',
      tags: [TAG, 'Finance'],
      auth: ['finance'],
      params: ExamParams,
      query: z.object({
        candidateId: z.string().optional(),
        kind: z.enum(['CHARGE', 'REFUND', 'WAIVER']).optional(),
        limit: z.coerce.number().int().min(1).max(1000).default(100),
        cursor: z.coerce.number().int().min(0).optional(),
      }),
      handler: async (c) => ledgerPage(getDeps(), c.params.examId, c.query),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/payments/summary',
      summary: 'Counts and sums by status and kind, refunds, disputes, callbacks',
      tags: [TAG, 'Finance'],
      auth: ['finance'],
      params: ExamParams,
      handler: async (c) => summary(getDeps(), c.params.examId),
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/payments/reconcile',
      summary: 'Force a reconcile sweep now',
      description: 'Queues a verification for every payment waiting for the gateway, every unresolved success callback and every pending refund of this exam, ignoring the 20-second age and the in-flight leases.',
      tags: [TAG, 'Finance'],
      auth: ['finance'],
      params: ExamParams,
      handler: async (c) => accepted(await sweepExam(getDeps(), c.params.examId, { force: true })),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/payments/disputes',
      summary: 'Payments the callback and the status query disagree about (finance reviews them)',
      tags: [TAG, 'Finance'],
      auth: ['finance'],
      params: ExamParams,
      handler: async (c) => disputeList(getDeps(), c.params.examId),
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/payments/disputes/:intentId/resolve',
      summary: 'Resolve a disputed payment: CAPTURE (only if the gateway status query confirms it) or FAIL',
      description:
        'CAPTURE re-asks the gateway; it is refused with 409 NOT_CONFIRMED unless the order is CAPTURED for exactly the intent amount and receipt. FAIL declares the payment invalid; if the gateway nevertheless holds money for it, that money is recorded and refunded automatically.',
      tags: [TAG, 'Finance'],
      auth: ['finance'],
      params: z.object({ examId: z.string().min(1), intentId: z.string().min(1) }),
      body: z.object({ decision: z.enum(['CAPTURE', 'FAIL']), note: z.string().min(1).max(1000) }),
      handler: async (c) => {
        if (!UUID.test(c.params.intentId)) throw notFound('no such payment', 'INTENT_NOT_FOUND');
        return resolveDispute(getDeps(), { examId: c.params.examId, intentId: c.params.intentId, decision: c.body.decision, note: c.body.note, actor: c.principal!.sub });
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/payments/refunds',
      summary: 'Refund requests (upheld objections and duplicate charges) and their state',
      tags: [TAG, 'Finance'],
      auth: ['finance'],
      params: ExamParams,
      query: z.object({ status: z.enum(['PENDING', 'PROCESSED', 'REJECTED']).optional() }),
      handler: async (c) => refundList(getDeps(), c.params.examId, c.query.status),
    }),
    route({
      method: 'post',
      path: '/api/v1/webhooks/payment-gateway',
      summary: 'Payment gateway callback (signed). A trigger to verify, never proof of payment',
      description:
        'Header `x-gateway-signature: sha256=<hex hmac-sha256 of the raw body>`. Valid signature: always 200 and quickly, also for a callback we already have (deduplicated by eventId). Bad or missing signature: 401. ' +
        'Types: payment.captured, payment.failed, refund.processed. The money only moves when the status query (GET /v1/orders/:id) confirms it.',
      tags: ['Webhooks'],
      auth: 'public',
      rawBody: true,
      maxBodyBytes: 64 * 1024,
      handler: async (c) => {
        if (!verifySignature(c.raw, c.req.header('x-gateway-signature'), getSecret())) throw unauthorized('invalid webhook signature');
        let json: unknown;
        try {
          json = JSON.parse(c.raw!.toString('utf8'));
        } catch {
          throw badRequest('webhook body is not JSON');
        }
        const parsed = CallbackBody.safeParse(json);
        if (!parsed.success) throw badRequest('webhook body does not look like a gateway event', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
        const r = await ingestCallback(getDeps(), parsed.data);
        return { received: true, duplicate: r.duplicate };
      },
    }),
    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Payments self-check (PAY-1..PAY-5), computed from the payments database',
      tags: ['Internal'],
      auth: 'service',
      params: ExamParams,
      handler: async (c) => invariants(getDeps(), c.params.examId),
    }),
  ];
}

export const routes = (ctx: ServiceContext): RouteDef[] => makeRoutes(() => depsOf(ctx), () => ctx.cfg.webhookSecret);
