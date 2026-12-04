/**
 * The escalation ladder and the delivery state machine as pure data/functions.
 * The SQL in delivery.ts implements exactly these transitions (conditional UPDATEs); the property test replays random
 * action sequences against the database and checks every observed transition against `TRANSITIONS`.
 */
export const CHANNELS = ['SMS', 'WHATSAPP', 'INAPP'] as const;
export type Channel = (typeof CHANNELS)[number];
export type VendorChannel = 'SMS' | 'WHATSAPP';
export const isVendorChannel = (c: string): c is VendorChannel => c === 'SMS' || c === 'WHATSAPP';

/** Escalation order. A candidate is never re-sent on a channel already used; INAPP is the guaranteed last resort. */
export const LADDER: readonly Channel[] = ['SMS', 'WHATSAPP', 'INAPP'];

export function nextChannel(current: Channel): Channel | null {
  const i = LADDER.indexOf(current);
  return i >= 0 && i + 1 < LADDER.length ? LADDER[i + 1]! : null;
}

/** The channels a notification may still use after `used` (in order). Never contains a channel that was already used. */
export function remainingChannels(primary: VendorChannel, used: readonly Channel[]): Channel[] {
  return LADDER.slice(LADDER.indexOf(primary)).filter((c) => !used.includes(c));
}

export type DeliveryState = 'RESERVED' | 'SENT' | 'UNKNOWN' | 'REJECTED' | 'DELIVERED' | 'FAILED' | 'NO_RECEIPT';
export const DELIVERY_STATES: readonly DeliveryState[] = ['RESERVED', 'SENT', 'UNKNOWN', 'REJECTED', 'DELIVERED', 'FAILED', 'NO_RECEIPT'];

/** States in which a vendor receipt is still awaited (the reconciler's candidates). */
export const OPEN_STATES: readonly DeliveryState[] = ['RESERVED', 'SENT', 'UNKNOWN'];

export type DeliveryEvent =
  | 'vendor_accepted' // HTTP 202
  | 'vendor_rejected' // 429 / 503 / connection refused: nothing was accepted
  | 'vendor_ambiguous' // timeout / reset / other 5xx: the vendor may have accepted
  | 'vendor_failed' // other 4xx: definitive failure, nothing accepted and retrying will not help
  | 'receipt_delivered'
  | 'receipt_failed'
  | 'receipt_timeout'
  | 'retry'; // a redelivered job re-reserves after a definitive rejection

/**
 * Legal transitions. `null` target = event is ignored in that state (duplicate / late / contradictory receipt).
 * Key rules:
 *  - only REJECTED can be reserved again ("retry only when the vendor definitively did not accept")
 *  - DELIVERED and FAILED are terminal; a late DELIVERED may still upgrade NO_RECEIPT (the message did get through)
 */
export const TRANSITIONS: Record<DeliveryState, Partial<Record<DeliveryEvent, DeliveryState>>> = {
  RESERVED: {
    vendor_accepted: 'SENT',
    vendor_rejected: 'REJECTED',
    vendor_ambiguous: 'UNKNOWN',
    vendor_failed: 'FAILED',
    receipt_delivered: 'DELIVERED', // receipt overtook the SENT bookkeeping
    receipt_failed: 'FAILED',
    receipt_timeout: 'NO_RECEIPT', // crash left it RESERVED
  },
  SENT: { receipt_delivered: 'DELIVERED', receipt_failed: 'FAILED', receipt_timeout: 'NO_RECEIPT' },
  UNKNOWN: { receipt_delivered: 'DELIVERED', receipt_failed: 'FAILED', receipt_timeout: 'NO_RECEIPT' },
  REJECTED: { retry: 'RESERVED' },
  NO_RECEIPT: { receipt_delivered: 'DELIVERED' },
  DELIVERED: {},
  FAILED: {},
};

export function transition(state: DeliveryState, event: DeliveryEvent): DeliveryState | null {
  return TRANSITIONS[state][event] ?? null;
}

/** True when a send job may (re)attempt this channel: no row yet, or the previous attempt was definitively rejected. */
export const mayAttempt = (state: DeliveryState | null): boolean => state === null || state === 'REJECTED';

/** A notification is reached when it has a DELIVERED vendor receipt or an INAPP delivery (INAPP rows are DELIVERED by construction). */
export function isReached(deliveries: ReadonlyArray<{ channel: Channel; state: DeliveryState }>): boolean {
  return deliveries.some((d) => d.state === 'DELIVERED');
}

/** The escalation to schedule after `channel` failed / timed out, or null when the ladder is exhausted. */
export function escalationTarget(channel: Channel, alreadyUsed: readonly Channel[]): Channel | null {
  const n = nextChannel(channel);
  return n && !alreadyUsed.includes(n) ? n : null;
}

/** Queue priority of an escalation: never below 5 so that fallbacks overtake the bulk backlog (priority 1) of the same lane. */
export const escalationPriority = (notificationPriority: number): number => Math.max(5, notificationPriority);
