import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { hmacHex } from '@ph/kernel';
import { CONTROL_DEFAULTS } from '../../simulators/payment-gateway/control';
import { SECRET, signedCallback, startStack } from './payments-harness';
import type { Stack } from './payments-harness';

const HOOK = '/api/v1/webhooks/payment-gateway';

describe('payment gateway webhook', () => {
  let s: Stack;
  let intent: { id: string; orderId: string };
  const stored = async () => (await s.pool.query(`select count(*)::int as n, coalesce(sum(deliveries), 0)::int as deliveries from gateway_callbacks`)).rows[0] as { n: number; deliveries: number };
  const body = (over: Record<string, unknown> = {}) => ({
    eventId: `evt-${randomUUID()}`,
    type: 'payment.captured',
    orderId: intent.orderId,
    receipt: intent.id,
    amountPaise: 50_000,
    occurredAt: '2026-12-05T04:30:00Z',
    examId: s.examId,
    ...over,
  });
  const post = (raw: string, headers: Record<string, string>) => s.api('POST', HOOK, { raw, headers: { 'content-type': 'application/json', ...headers } });

  beforeAll(async () => {
    s = await startStack();
    await s.seedExam();
    await s.submitApplication('c-hook');
    const r = await s.api('POST', `/api/v1/exams/${s.examId}/payments/fee`, { token: s.token('candidate', 'c-hook'), headers: { 'idempotency-key': randomUUID() } });
    intent = r.body.intent;
  });
  beforeEach(async () => {
    await s.sim.setControl(CONTROL_DEFAULTS);
    await s.drainJobs();
  });
  afterAll(async () => {
    await s.stop();
  });

  it('401 for a missing, malformed, wrong or tampered signature; nothing is stored, nothing is queued', async () => {
    const raw = JSON.stringify(body());
    const good = hmacHex(SECRET, raw);
    const attempts: Array<[string, Record<string, string>]> = [
      ['no signature header', {}],
      ['empty signature', { 'x-gateway-signature': '' }],
      ['wrong scheme', { 'x-gateway-signature': `sha1=${good}` }],
      ['bare hex without the sha256= prefix', { 'x-gateway-signature': good }],
      ['wrong secret', { 'x-gateway-signature': `sha256=${hmacHex('not-the-secret', raw)}` }],
      ['truncated signature', { 'x-gateway-signature': `sha256=${good.slice(0, 40)}` }],
      ['uppercase hex of the right digest is still a different string', { 'x-gateway-signature': `sha256=${good.toUpperCase()}` }],
      ['signature of another body', { 'x-gateway-signature': `sha256=${hmacHex(SECRET, JSON.stringify(body()))}` }],
    ];
    for (const [name, headers] of attempts) {
      const r = await post(raw, headers);
      expect(r.status, name).toBe(401);
      expect(r.body.error.code, name).toBe('UNAUTHORIZED');
    }
    // the body changed after it was signed (amount tampered with)
    const tampered = raw.replace('50000', '1');
    expect((await post(tampered, { 'x-gateway-signature': `sha256=${good}` })).status).toBe(401);
    // an empty body cannot be signed
    expect((await post('', { 'x-gateway-signature': `sha256=${hmacHex(SECRET, '')}` })).status).toBe(401);
    expect(await stored()).toEqual({ n: 0, deliveries: 0 });
    expect(await s.jobCount()).toBe(0);
  });

  it('a valid signature is always answered 200 at once; the same callback again (and again) is stored once and queues one verification', async () => {
    const cb = signedCallback(body({ eventId: 'evt-dup' }));
    const first = await post(cb.raw, cb.headers);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ received: true, duplicate: false });
    const second = await post(cb.raw, cb.headers);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ received: true, duplicate: true });
    expect(await stored()).toEqual({ n: 1, deliveries: 2 });
    expect(await s.jobCount()).toBe(1);
  });

  it('twenty simultaneous deliveries of one callback: one row, one job, twenty 200s', async () => {
    const cb = signedCallback(body({ eventId: 'evt-storm' }));
    const before = await stored();
    const rs = await Promise.all(Array.from({ length: 20 }, () => post(cb.raw, cb.headers)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    const after = await stored();
    expect(after.n - before.n).toBe(1);
    expect(after.deliveries - before.deliveries).toBe(20);
    expect(await s.jobCount()).toBe(1);
  });

  it('valid signature but not an event we can read: 400 (and nothing stored)', async () => {
    const before = await stored();
    const notJson = signedCallback({}, SECRET);
    const raw = 'this is not json';
    expect((await post(raw, { 'x-gateway-signature': `sha256=${hmacHex(SECRET, raw)}` })).status).toBe(400);
    expect((await post(notJson.raw, notJson.headers)).status).toBe(400); // no eventId/type
    const noType = signedCallback({ eventId: 'e-1' });
    expect((await post(noType.raw, noType.headers)).status).toBe(400);
    expect(await stored()).toEqual(before);
  });

  it('events we do not act on (unknown type, unknown receipt) are accepted and recorded; an unexplained capture raises an alert', async () => {
    const unknownType = signedCallback(body({ eventId: 'evt-weird', type: 'order.paid_partially' }));
    expect((await post(unknownType.raw, unknownType.headers)).status).toBe(200);
    expect(await s.jobCount()).toBe(0);
    const orphan = signedCallback(body({ eventId: 'evt-orphan', receipt: randomUUID(), orderId: 'order_unknown' }));
    expect((await post(orphan.raw, orphan.headers)).status).toBe(200);
    expect(await s.jobCount()).toBe(0);
    const alerts = await s.events('ops.alert');
    expect(alerts.some((a) => a.kind === 'payment.orphan_callback' && a.subject === 'evt-orphan')).toBe(true);
  });

  it('the exam id may be echoed at the top level, inside notes, or not at all (the receipt identifies the payment)', async () => {
    const viaNotes = signedCallback({ ...body({ eventId: 'evt-notes' }), examId: undefined, notes: { examId: s.examId } });
    const viaNothing = signedCallback({ ...body({ eventId: 'evt-none' }), examId: undefined });
    expect((await post(viaNotes.raw, viaNotes.headers)).status).toBe(200);
    expect((await post(viaNothing.raw, viaNothing.headers)).status).toBe(200);
    const rows = (await s.pool.query(`select event_id, exam_id from gateway_callbacks where event_id in ('evt-notes','evt-none') order by 1`)).rows;
    expect(rows).toEqual([
      { event_id: 'evt-none', exam_id: s.examId },
      { event_id: 'evt-notes', exam_id: s.examId },
    ]);
  });

  it('the webhook route is public: no token needed, and a token does not replace the signature', async () => {
    const raw = JSON.stringify(body());
    const r = await s.api('POST', HOOK, { raw, token: s.token('admin', 'root'), headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(401);
  });
});
