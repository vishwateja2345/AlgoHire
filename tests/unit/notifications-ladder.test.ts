import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DELIVERY_STATES,
  LADDER,
  OPEN_STATES,
  TRANSITIONS,
  escalationPriority,
  escalationTarget,
  isReached,
  mayAttempt,
  nextChannel,
  remainingChannels,
  transition,
} from '../../services/notifications/ladder';
import type { Channel, DeliveryEvent, DeliveryState } from '../../services/notifications/ladder';
import { classifyError, classifyStatus } from '../../services/notifications/vendor';
import { clientRefOf, normalisePhone, parseClientRef, sendJobId } from '../../services/notifications/delivery';
import { retryTier } from '../../services/notifications/handlers';
import { verifySignature } from '../../services/notifications/routes';
import { hmacHex } from '@ph/kernel';

describe('escalation ladder', () => {
  it('SMS -> WHATSAPP -> INAPP and nothing after the in-app inbox', () => {
    expect(LADDER).toEqual(['SMS', 'WHATSAPP', 'INAPP']);
    expect(nextChannel('SMS')).toBe('WHATSAPP');
    expect(nextChannel('WHATSAPP')).toBe('INAPP');
    expect(nextChannel('INAPP')).toBeNull();
  });

  it('never offers a channel that was already used, and never goes back up the ladder', () => {
    expect(remainingChannels('SMS', [])).toEqual(['SMS', 'WHATSAPP', 'INAPP']);
    expect(remainingChannels('SMS', ['SMS'])).toEqual(['WHATSAPP', 'INAPP']);
    expect(remainingChannels('WHATSAPP', ['WHATSAPP'])).toEqual(['INAPP']);
    expect(escalationTarget('SMS', ['SMS'])).toBe('WHATSAPP');
    expect(escalationTarget('SMS', ['SMS', 'WHATSAPP'])).toBeNull();
    expect(escalationTarget('INAPP', ['INAPP'])).toBeNull();
    fc.assert(
      fc.property(fc.subarray<Channel>(['SMS', 'WHATSAPP', 'INAPP']), fc.constantFrom<'SMS' | 'WHATSAPP'>('SMS', 'WHATSAPP'), (used, primary) => {
        for (const c of remainingChannels(primary, used)) expect(used).not.toContain(c);
      }),
    );
  });

  it('fallbacks overtake the bulk backlog', () => {
    expect(escalationPriority(1)).toBe(5);
    expect(escalationPriority(9)).toBe(9);
  });

  it('reached = a DELIVERED vendor receipt or an INAPP delivery (INAPP rows are DELIVERED)', () => {
    expect(isReached([])).toBe(false);
    expect(isReached([{ channel: 'SMS', state: 'SENT' }])).toBe(false);
    expect(isReached([{ channel: 'SMS', state: 'NO_RECEIPT' }, { channel: 'WHATSAPP', state: 'UNKNOWN' }])).toBe(false);
    expect(isReached([{ channel: 'SMS', state: 'DELIVERED' }])).toBe(true);
    expect(isReached([{ channel: 'SMS', state: 'FAILED' }, { channel: 'INAPP', state: 'DELIVERED' }])).toBe(true);
  });
});

describe('delivery state machine', () => {
  it('only a definitively REJECTED row may be attempted again on the same channel', () => {
    expect(mayAttempt(null)).toBe(true);
    expect(mayAttempt('REJECTED')).toBe(true);
    for (const s of DELIVERY_STATES.filter((x) => x !== 'REJECTED')) expect(mayAttempt(s)).toBe(false);
    for (const s of DELIVERY_STATES) expect(transition(s, 'retry')).toBe(s === 'REJECTED' ? 'RESERVED' : null);
  });

  it('an ambiguous outcome never returns to a retryable state', () => {
    expect(transition('RESERVED', 'vendor_ambiguous')).toBe('UNKNOWN');
    expect(Object.keys(TRANSITIONS.UNKNOWN)).not.toContain('retry');
    expect(Object.values(TRANSITIONS.UNKNOWN)).not.toContain('REJECTED');
    expect(Object.values(TRANSITIONS.UNKNOWN)).not.toContain('RESERVED');
  });

  it('DELIVERED and FAILED are terminal; a late DELIVERED may still rescue NO_RECEIPT; receipts can overtake bookkeeping', () => {
    expect(TRANSITIONS.DELIVERED).toEqual({});
    expect(TRANSITIONS.FAILED).toEqual({});
    expect(transition('NO_RECEIPT', 'receipt_delivered')).toBe('DELIVERED');
    expect(transition('NO_RECEIPT', 'receipt_failed')).toBeNull();
    expect(transition('RESERVED', 'receipt_delivered')).toBe('DELIVERED');
    expect(transition('DELIVERED', 'receipt_failed')).toBeNull();
    expect(transition('FAILED', 'receipt_delivered')).toBeNull();
  });

  it('the reconciler only ever times out rows that still await a receipt', () => {
    for (const s of DELIVERY_STATES) expect(transition(s, 'receipt_timeout') !== null).toBe((OPEN_STATES as readonly DeliveryState[]).includes(s));
  });

  it('over any event sequence a channel yields at most one accepted send (model of the reserve-first protocol)', () => {
    const events: DeliveryEvent[] = ['vendor_accepted', 'vendor_rejected', 'vendor_ambiguous', 'vendor_failed', 'receipt_delivered', 'receipt_failed', 'receipt_timeout', 'retry'];
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...events), { maxLength: 40 }), (seq) => {
        let state: DeliveryState | null = null; // no row yet
        let reservations = 0;
        let accepted = 0;
        for (const e of seq) {
          if (state === null || (state === 'REJECTED' && e === 'retry')) {
            // a send job runs only when the channel may be attempted
            state = 'RESERVED';
            reservations++;
            continue;
          }
          const next = transition(state, e);
          if (next === null) continue;
          if (e === 'vendor_accepted') accepted++;
          state = next;
        }
        expect(accepted).toBeLessThanOrEqual(1);
        // a vendor call (accepted or ambiguous) is only possible from a fresh reservation
        expect(accepted).toBeLessThanOrEqual(reservations);
      }),
      { numRuns: 400 },
    );
  });
});

describe('vendor outcome classification: retry ONLY when the vendor definitively did not accept', () => {
  const h = (o: Record<string, string> = {}) => ({ get: (k: string) => o[k.toLowerCase()] ?? null });
  it('202 with an id is accepted; 202 without an id cannot be booked as SENT', () => {
    expect(classifyStatus(202, h(), { id: 'm1' })).toEqual({ kind: 'ACCEPTED', vendorMsgId: 'm1' });
    expect(classifyStatus(202, h(), {}).kind).toBe('AMBIGUOUS');
    expect(classifyStatus(202, h(), null).kind).toBe('AMBIGUOUS');
  });
  it('429 / 503 are definitive rejections (safe to retry) and honour Retry-After', () => {
    expect(classifyStatus(429, h({ 'retry-after-ms': '250' }), null)).toMatchObject({ kind: 'REJECTED', reason: 'RATE_LIMIT', retryAfterMs: 250 });
    expect(classifyStatus(429, h({ 'retry-after': '2' }), null)).toMatchObject({ kind: 'REJECTED', retryAfterMs: 2000 });
    expect(classifyStatus(503, h(), null)).toMatchObject({ kind: 'REJECTED', reason: 'UNAVAILABLE' });
  });
  it('other 4xx are definitive failures (escalate); other 5xx are ambiguous (never retried on the channel)', () => {
    expect(classifyStatus(400, h(), null).kind).toBe('FAILED');
    expect(classifyStatus(422, h(), null).kind).toBe('FAILED');
    for (const s of [500, 502, 504]) expect(classifyStatus(s, h(), null).kind).toBe('AMBIGUOUS');
  });
  it('connection refused proves nothing was sent; timeouts and resets prove nothing', () => {
    expect(classifyError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })).kind).toBe('REJECTED');
    expect(classifyError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })).kind).toBe('REJECTED');
    expect(classifyError(Object.assign(new Error('x'), { name: 'TimeoutError' })).kind).toBe('AMBIGUOUS');
    expect(classifyError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })).kind).toBe('AMBIGUOUS');
    expect(classifyError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } })).kind).toBe('AMBIGUOUS');
    expect(classifyError(new Error('boom')).kind).toBe('AMBIGUOUS');
  });
});

describe('small helpers', () => {
  it('clientRef round-trips and rejects garbage', () => {
    const id = '0a1b2c3d-0000-4000-8000-123456789abc';
    expect(parseClientRef(clientRefOf(id, 'SMS'))).toEqual({ notificationId: id, channel: 'SMS' });
    expect(parseClientRef(clientRefOf(id, 'WHATSAPP'))?.channel).toBe('WHATSAPP');
    expect(parseClientRef(`${id}:INAPP`)).toBeNull();
    expect(parseClientRef('nonsense')).toBeNull();
  });
  it('job ids are deterministic per (notification, channel) and differ per generation', () => {
    const id = '0a1b2c3d-0000-4000-8000-123456789abc';
    expect(sendJobId(id, 'SMS')).toBe(sendJobId(id, 'SMS'));
    expect(sendJobId(id, 'SMS')).not.toBe(sendJobId(id, 'WHATSAPP'));
    expect(sendJobId(id, 'SMS', 1)).not.toBe(sendJobId(id, 'SMS'));
    expect(sendJobId(id, 'SMS')).toMatch(/^[0-9a-f-]{36}$/);
  });
  it('phone numbers: 10-15 digits with optional +', () => {
    expect(normalisePhone('98765 43210')).toBe('9876543210');
    expect(normalisePhone('+91-98765-43210')).toBe('+919876543210');
    for (const bad of ['', null, undefined, '12345', 'abcdefghij', '98765432101234567']) expect(normalisePhone(bad as string)).toBeNull();
  });
  it('requeue delays map to the kernel retry tiers (1s, 5s, 20s, 60s, 300s)', () => {
    expect(retryTier(1)).toBe(1);
    expect(retryTier(1000)).toBe(1);
    expect(retryTier(1001)).toBe(2);
    expect(retryTier(5000)).toBe(2);
    expect(retryTier(30_000)).toBe(4);
    expect(retryTier(10_000_000)).toBe(5);
  });
  it('webhook signature: sha256=<hmac of the raw body>; tampering or a missing header is rejected', () => {
    const raw = Buffer.from(JSON.stringify({ messageId: 'm', clientRef: 'c', status: 'DELIVERED' }));
    const good = `sha256=${hmacHex('secret', raw)}`;
    expect(verifySignature(raw, good, 'secret')).toBe(true);
    expect(verifySignature(raw, good.toUpperCase().replace('SHA256=', 'sha256='), 'secret')).toBe(true);
    expect(verifySignature(Buffer.from(`${raw.toString()} `), good, 'secret')).toBe(false);
    expect(verifySignature(raw, good, 'other')).toBe(false);
    expect(verifySignature(raw, undefined, 'secret')).toBe(false);
    expect(verifySignature(undefined, good, 'secret')).toBe(false);
    expect(verifySignature(raw, 'sha256=zz', 'secret')).toBe(false);
  });
});
