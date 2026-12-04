import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { GATEWAY_ROUTES } from '@ph/contracts';
import { hmacHex } from '@ph/kernel';
import type { RouteDef } from '@ph/kernel';
import { simRoutes } from '../../simulators/payment-gateway/routes';
import { CONTROL_DEFAULTS, ControlPatchSchema, ControlSchema } from '../../simulators/payment-gateway/control';
import { verifySignature } from '../../services/payments/callbacks';
import { backoff, defaultConfig, webhookUrl } from '../../services/payments/config';
import { INTENT_STATUSES, LEGAL_TRANSITIONS, LIVE_STATUSES, canTransition, chargeRef, duplicateRefundRef, netPaid, objectionRefundRef, refundLedgerRef, waiverRef } from '../../services/payments/domain';
import { MESSAGE_DISPUTED, MESSAGE_PENDING_UNKNOWN, intentView } from '../../services/payments/types';
import type { IntentRow } from '../../services/payments/types';
import { makeRoutes } from '../../services/payments/routes';

describe('webhook signature', () => {
  const body = Buffer.from('{"eventId":"e1","type":"payment.captured"}');
  const good = `sha256=${hmacHex('s3cret', body)}`;

  it('accepts exactly sha256=<hex hmac of the raw bytes>', () => {
    expect(verifySignature(body, good, 's3cret')).toBe(true);
  });

  it.each([
    ['no header', undefined],
    ['empty', ''],
    ['wrong scheme', good.replace('sha256=', 'sha1=')],
    ['no prefix', good.slice(7)],
    ['other secret', `sha256=${hmacHex('nope', body)}`],
    ['truncated', good.slice(0, 30)],
    ['trailing space', `${good} `],
    ['uppercase', good.toUpperCase().replace('SHA256=', 'sha256=')],
  ])('rejects %s', (_name, header) => {
    expect(verifySignature(body, header as string | undefined, 's3cret')).toBe(false);
  });

  it('rejects an empty or non-binary body (it cannot have been signed)', () => {
    expect(verifySignature(Buffer.alloc(0), `sha256=${hmacHex('s3cret', '')}`, 's3cret')).toBe(false);
    expect(verifySignature(undefined, good, 's3cret')).toBe(false);
    expect(verifySignature({} as never, good, 's3cret')).toBe(false);
    expect(verifySignature('{"eventId":"e1"}' as never, good, 's3cret')).toBe(false);
  });

  it('signs the BYTES: whitespace changes the signature, so the receiver must hash the raw body, not re-serialised JSON', () => {
    const pretty = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
    expect(verifySignature(pretty, good, 's3cret')).toBe(false);
  });
});

describe('configuration', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('the webhook URL: PAYMENTS_WEBHOOK_URL wins, then PAYMENTS_PUBLIC_URL, then the payments service address', () => {
    delete process.env.PAYMENTS_WEBHOOK_URL;
    delete process.env.PAYMENTS_PUBLIC_URL;
    delete process.env.SERVICE_URL_PAYMENTS;
    delete process.env.SERVICE_HOST_MODE;
    expect(webhookUrl()).toBe('http://payments:8103/api/v1/webhooks/payment-gateway');
    process.env.SERVICE_HOST_MODE = 'localhost';
    expect(webhookUrl()).toBe('http://localhost:8103/api/v1/webhooks/payment-gateway');
    process.env.PAYMENTS_PUBLIC_URL = 'https://pay.example.org/';
    expect(webhookUrl()).toBe('https://pay.example.org/api/v1/webhooks/payment-gateway');
    process.env.PAYMENTS_WEBHOOK_URL = 'http://elsewhere/hook';
    expect(webhookUrl()).toBe('http://elsewhere/hook');
  });

  it('the documented defaults: 4 s gateway timeout, ~3 s obligation wait, 20 s staleness', () => {
    const c = defaultConfig();
    expect(c).toMatchObject({ gatewayTimeoutMs: 4_000, obligationWaitMs: 3_000, staleAfterSec: 20 });
    expect(defaultConfig({ staleAfterSec: 1 }).staleAfterSec).toBe(1);
  });

  it('back-off grows and then stays at its last step', () => {
    const steps = [5, 10, 20, 40, 60];
    expect([0, 1, 2, 3, 4, 5, 50].map((n) => backoff(steps, n))).toEqual([5, 10, 20, 40, 60, 60, 60]);
    expect(backoff(steps, -3)).toBe(5);
  });

  it('verification back-off is tight for the first minutes (a lost callback is found within seconds) and stretches for long-unpaid orders', () => {
    const steps = defaultConfig().verifyBackoffSec;
    expect(steps.slice(0, 5)).toEqual([5, 10, 20, 40, 60]);
    expect(steps[steps.length - 1]).toBeGreaterThanOrEqual(600);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps); // never speeds up
  });
});

describe('state machine tables and references', () => {
  it('CAPTURED, WAIVED and DUPLICATE can never be left; FAILED/EXPIRED can only be superseded by a (late) money state', () => {
    for (const s of ['CAPTURED', 'WAIVED', 'DUPLICATE'] as const) expect(LEGAL_TRANSITIONS[s]).toEqual([]);
    expect(LEGAL_TRANSITIONS.FAILED).toEqual(['CAPTURED', 'DUPLICATE']);
    expect(LEGAL_TRANSITIONS.EXPIRED).toEqual(['CAPTURED', 'DUPLICATE']);
    expect(canTransition('CAPTURED', 'CAPTURED')).toBe(true); // staying put is not a transition
    expect(canTransition('CAPTURED', 'FAILED')).toBe(false);
    expect(canTransition('PENDING', 'CREATED')).toBe(false);
  });

  it('the live set (the partial unique index) is exactly the non-terminal states plus CAPTURED and WAIVED', () => {
    expect([...LIVE_STATUSES].sort()).toEqual(['CAPTURED', 'CREATED', 'DISPUTED', 'PENDING', 'WAIVED']);
    expect(INTENT_STATUSES.filter((s) => !LIVE_STATUSES.includes(s)).sort()).toEqual(['DUPLICATE', 'EXPIRED', 'FAILED']);
  });

  it('ledger and refund references follow the Finance convention', () => {
    expect(chargeRef('i1')).toBe('charge:i1');
    expect(refundLedgerRef('objection:o1')).toBe('refund:objection:o1');
    expect(refundLedgerRef(duplicateRefundRef('i1'))).toBe('refund:dup:i1');
    expect(objectionRefundRef('o9')).toBe('objection:o9');
    expect(waiverRef('exam-1', 'c-1')).toBe('waiver:exam-1:c-1');
  });

  it('net paid counts charges and refunds with their signs; a waiver moves no cash', () => {
    expect(netPaid([{ kind: 'CHARGE', amountPaise: 50_000, ref: 'a' }, { kind: 'CHARGE', amountPaise: 50_000, ref: 'b' }, { kind: 'REFUND', amountPaise: -50_000, ref: 'c' }])).toBe(50_000);
    expect(netPaid([{ kind: 'WAIVER', amountPaise: 0, ref: 'w' }])).toBe(0);
  });

  it('candidates are told to wait ("do not pay again") exactly while the outcome is unknown or under review', () => {
    const row = (o: Partial<IntentRow>): IntentRow =>
      ({ id: 'i', purpose: 'EXAM_FEE', refId: '', status: 'PENDING', amountPaise: 50_000, attempt: 1, orderId: null, checkoutUrl: null, capturedAmountPaise: null, failReason: null, createdAt: new Date(0), capturedAt: null, ...o }) as IntentRow;
    expect(intentView(row({})).message).toBe(MESSAGE_PENDING_UNKNOWN);
    expect(MESSAGE_PENDING_UNKNOWN).toContain('do not pay again');
    expect(intentView(row({ orderId: 'order_1', checkoutUrl: 'http://x' })).message).toBeUndefined(); // there is a checkout to continue at
    expect(intentView(row({ status: 'DISPUTED', orderId: 'order_1' })).message).toBe(MESSAGE_DISPUTED);
    expect(intentView(row({ status: 'CAPTURED', orderId: 'order_1' })).message).toBeUndefined();
    expect(intentView(row({ refId: 'batch-1', purpose: 'OBJECTION_FEE' })).refId).toBe('batch-1');
    expect(intentView(row({ refId: '' })).refId).toBeNull();
  });
});

describe('API documentation (docs/openapi.yaml is generated from the route table)', () => {
  const payments = makeRoutes(
    () => {
      throw new Error('building the route table must not touch the service');
    },
    () => {
      throw new Error('nor the secret');
    },
  );
  const sim = simRoutes(undefined as never);
  const all: Array<[string, RouteDef]> = [...payments.map((r) => ['payments', r] as [string, RouteDef]), ...sim.map((r) => ['gateway-sim', r] as [string, RouteDef])];

  it('every route is summarised, tagged and has a zod schema for every path parameter it declares', () => {
    for (const [svc, r] of all) {
      expect(r.summary.length, `${svc} ${r.method} ${r.path}`).toBeGreaterThan(10);
      expect(r.tags?.length, `${svc} ${r.method} ${r.path} tags`).toBeGreaterThan(0);
      const names = [...r.path.matchAll(/:(\w+)/g)].map((m) => m[1]!);
      if (names.length) {
        const shape = (r.params as z.ZodObject<z.ZodRawShape> | undefined)?.shape ?? {};
        for (const n of names) expect(Object.keys(shape), `${svc} ${r.method} ${r.path} documents :${n}`).toContain(n);
      }
    }
  });

  it('every schema converts to JSON Schema (the OpenAPI generator will not choke)', () => {
    for (const [svc, r] of all) {
      for (const [what, schema] of [['params', r.params], ['query', r.query], ['body', r.body], ['response', typeof r.response === 'string' ? undefined : r.response]] as const) {
        if (!schema) continue;
        expect(() => z.toJSONSchema(schema as z.ZodType, { io: 'input', unrepresentable: 'any' }), `${svc} ${r.method} ${r.path} ${what}`).not.toThrow();
      }
    }
  });

  it('public payments paths are the ones the gateway routes to the payments service, and nothing internal is exposed', () => {
    for (const r of payments) {
      if (r.path.startsWith('/internal/')) {
        expect(r.auth, r.path).toBe('service');
        expect(GATEWAY_ROUTES.some((g) => g.match.test(r.path.replace(/:\w+/g, 'x')))).toBe(false);
        continue;
      }
      const hit = GATEWAY_ROUTES.find((g) => g.match.test(r.path.replace(/:\w+/g, 'x')));
      expect(hit?.service, `${r.method} ${r.path} must be routed to payments`).toBe('payments');
    }
  });

  it('exactly the routes of the brief exist, with the roles of the brief', () => {
    const table = payments.map((r) => `${r.method.toUpperCase()} ${r.path} ${Array.isArray(r.auth) ? r.auth.join('|') : r.auth}${r.idempotent ? ' idempotent' : ''}`);
    for (const expected of [
      'POST /api/v1/exams/:examId/payments/fee candidate idempotent',
      'POST /api/v1/exams/:examId/payments/objection-fee candidate idempotent',
      'GET /api/v1/exams/:examId/payments/me candidate',
      'GET /api/v1/exams/:examId/payments/intents/:intentId candidate|finance',
      'GET /api/v1/exams/:examId/payments/ledger finance',
      'GET /api/v1/exams/:examId/payments/summary finance',
      'POST /api/v1/exams/:examId/payments/reconcile finance',
      'GET /api/v1/exams/:examId/payments/disputes finance',
      'POST /api/v1/exams/:examId/payments/disputes/:intentId/resolve finance',
      'POST /api/v1/webhooks/payment-gateway public',
      'GET /internal/exams/:examId/invariants service',
    ]) {
      expect(table, expected).toContain(expected);
    }
    // the webhook is the only public, unauthenticated route and it reads the raw body for the signature
    expect(payments.filter((r) => r.auth === 'public').map((r) => r.path)).toEqual(['/api/v1/webhooks/payment-gateway']);
    expect(payments.find((r) => r.path === '/api/v1/webhooks/payment-gateway')!.rawBody).toBe(true);
  });
});

describe('gateway simulator control surface', () => {
  it('has the switches of the brief with the documented defaults', () => {
    expect(CONTROL_DEFAULTS).toMatchObject({
      createTimeoutCount: 0,
      createTimeoutMs: 8_000,
      createFailCount: 0,
      callbacksPerCapture: 1,
      duplicateDelaySec: 3_600,
      dropFirstCallback: false,
      statusLagSec: 0,
      statusDisagree: 'none',
      doubleCapture: false,
      refundTimeoutCount: 0,
      refundFailCount: 0,
      latencyMs: 0,
    });
    expect(ControlSchema.safeParse(CONTROL_DEFAULTS).success).toBe(true);
  });

  it('is strict: a typo in a switch name is an error, not a silently ignored fault', () => {
    expect(ControlPatchSchema.safeParse({ createTimeoutCount: 2 }).success).toBe(true);
    expect(ControlPatchSchema.safeParse({ createTimeoutCnt: 2 }).success).toBe(false);
    expect(ControlPatchSchema.safeParse({ statusDisagree: 'sometimes' }).success).toBe(false);
    expect(ControlPatchSchema.safeParse({ callbacksPerCapture: 99 }).success).toBe(false);
    expect(ControlPatchSchema.safeParse({ duplicateDelaySec: -1 }).success).toBe(false);
  });
});
