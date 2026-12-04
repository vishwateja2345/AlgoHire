/* Failure switches of the five simulators, in plain English. Keys and defaults mirror the simulators' own control schemas
   (payment-gateway/control.ts, sms-vendor/vendor-sim.ts, department-endpoint/sim.ts); the live values and the ground-truth counters come from the API. */
import { fmtInr } from '../../../lib/api';
import { fmtCount } from '../../../lib/format';
import { statusLabel } from '../../../lib/labels';

export type SimId = 'payment-gateway' | 'sms-vendor' | 'whatsapp-vendor' | 'scan-hub' | 'department-endpoint';

export type SwitchDef =
  | { kind: 'count'; key: string; label: string; effect: string; unit?: string; min?: number; max?: number; step?: number; def: number }
  | { kind: 'percent'; key: string; label: string; effect: string; def: number }
  | { kind: 'bool'; key: string; label: string; effect: string; def: boolean }
  | { kind: 'enum'; key: string; label: string; effect: string; options: Array<{ value: string; label: string }>; def: string }
  | { kind: 'text'; key: string; label: string; effect: string; def: string };

export interface SwitchGroup {
  title: string;
  open?: boolean;
  switches: SwitchDef[];
}

export interface SimDef {
  id: SimId;
  label: string;
  plays: string;
  groups: SwitchGroup[];
}

const GATEWAY_GROUPS: SwitchGroup[] = [
  {
    title: 'Creating orders',
    open: true,
    switches: [
      { kind: 'count', key: 'createTimeoutCount', label: 'Answer the next orders too late', unit: 'orders', min: 0, max: 100000, def: 0, effect: 'The order is created at the bank, but the answer arrives after the delay below. The platform sees a timeout and must not create a second order.' },
      { kind: 'count', key: 'createTimeoutMs', label: 'How late those answers are', unit: 'ms', min: 0, max: 120000, step: 1000, def: 8000, effect: 'Longer than the platform waits: it gives up and asks again with the same idempotency key.' },
      { kind: 'count', key: 'createFailCount', label: 'Refuse the next orders as unavailable', unit: 'orders', min: 0, max: 100000, def: 0, effect: 'Nothing is created. The platform retries with the same idempotency key.' },
      { kind: 'bool', key: 'doubleCapture', label: 'Charge twice when the candidate pays twice', def: false, effect: 'A second payment on the same receipt captures again under a new order. The platform must refund the duplicate exactly once.' },
    ],
  },
  {
    title: 'Callbacks and status',
    open: true,
    switches: [
      { kind: 'count', key: 'callbacksPerCapture', label: 'Send each success callback this many times', unit: 'times', min: 0, max: 10, def: 1, effect: '2 sends a duplicate with the same event id; 0 sends none, so only the status query can find the payment.' },
      { kind: 'count', key: 'duplicateDelaySec', label: 'Delay each extra copy by', unit: 's of exam time', min: 0, max: 31536000, step: 600, def: 3600, effect: '3600 is an hour late. The copy arrives when the exam clock passes it, so advance the clock to deliver it.' },
      { kind: 'bool', key: 'dropFirstCallback', label: 'Lose the first callback of every payment', def: false, effect: 'The platform must still find the payment by asking the gateway.' },
      { kind: 'count', key: 'statusLagSec', label: 'Say PENDING for this long after a capture', unit: 's of exam time', min: 0, max: 31536000, step: 10, def: 0, effect: 'The status query lags behind the money; the platform must not call it failed.' },
      {
        kind: 'enum',
        key: 'statusDisagree',
        label: 'Callback and status query disagree',
        def: 'none',
        options: [
          { value: 'none', label: 'Never' },
          { value: 'callback_success_status_failed', label: 'Callback says paid, status says failed' },
          { value: 'callback_failed_status_success', label: 'Callback says failed, status says paid' },
        ],
        effect: 'The status query is the authority. A disagreement the platform cannot settle becomes a dispute for finance.',
      },
    ],
  },
  {
    title: 'Refunds',
    switches: [
      { kind: 'count', key: 'refundTimeoutCount', label: 'Answer the next refunds too late', unit: 'refunds', min: 0, max: 100000, def: 0, effect: 'The refund happens, but the platform times out and repeats it with the same reference.' },
      { kind: 'count', key: 'refundFailCount', label: 'Refuse the next refunds as unavailable', unit: 'refunds', min: 0, max: 100000, def: 0, effect: 'Nothing is refunded until the platform tries again.' },
      { kind: 'count', key: 'refundPendingSec', label: 'Keep refunds pending for', unit: 's of exam time', min: 0, max: 31536000, step: 10, def: 0, effect: 'The refund completes later and a callback tells the platform.' },
    ],
  },
  {
    title: 'Whole gateway',
    switches: [
      { kind: 'count', key: 'latencyMs', label: 'Add latency to every call', unit: 'ms', min: 0, max: 60000, step: 100, def: 0, effect: 'Every gateway answer is delayed by this much.' },
      { kind: 'count', key: 'orderTtlSec', label: 'Unpaid orders expire after', unit: 's of exam time', min: 1, max: 31536000, step: 3600, def: 86400, effect: 'After this the order can no longer be paid.' },
    ],
  },
];

const vendorGroups = (d: { drop: number; cap: number; receiptMs: number; jitterMs: number; cost: number }): SwitchGroup[] => [
  {
    title: 'Accepting messages',
    open: true,
    switches: [
      { kind: 'percent', key: 'dropRate', label: 'Silently drop this share of accepted messages', def: d.drop, effect: 'The vendor says accepted but never delivers and never sends a receipt. The platform must notice and reach those candidates another way.' },
      { kind: 'count', key: 'rateLimitPerSec', label: 'Accept at most this many messages per second', unit: 'per second', min: 0, max: 1000000, step: 10, def: d.cap, effect: 'Above the cap the vendor refuses the message as "too many requests" and the platform waits and retries. 0 means no cap.' },
      { kind: 'bool', key: 'outage', label: 'Vendor outage', def: false, effect: 'Every request fails as "unavailable" until you switch it off.' },
    ],
  },
  {
    title: 'Misbehaving requests',
    switches: [
      { kind: 'count', key: 'timeoutAfterAcceptCount', label: 'Accept, then hang on the next requests', unit: 'requests', min: 0, def: 0, effect: 'The message is accepted but the answer comes after 15 s. The platform cannot know whether it was sent, so it must not resend on this channel.' },
      { kind: 'count', key: 'failNextCount', label: 'Fail the next requests', unit: 'requests', min: 0, def: 0, effect: 'They fail with the status below and nothing is accepted.' },
      { kind: 'count', key: 'failStatus', label: 'Status code of those failures', min: 400, max: 599, def: 503, effect: 'Codes 429 ("too many requests") and 503 ("unavailable") are retried on the same channel; any other code is treated as a rejection.' },
      { kind: 'count', key: 'latencyMs', label: 'Add latency to every request', unit: 'ms', min: 0, max: 60000, step: 100, def: 0, effect: 'Every answer is delayed by this much.' },
    ],
  },
  {
    title: 'Delivery receipts',
    switches: [
      { kind: 'bool', key: 'dlrEnabled', label: 'Send delivery receipts', def: true, effect: 'Off: no receipts at all, so every message looks unreached after the receipt timeout.' },
      { kind: 'count', key: 'dlrDelayMs', label: 'Receipt arrives after', unit: 'ms', min: 0, max: 3600000, step: 500, def: d.receiptMs, effect: 'Late receipts must not be mistaken for failures.' },
      { kind: 'count', key: 'dlrDelayJitterMs', label: 'plus a random delay of up to', unit: 'ms', min: 0, max: 3600000, step: 500, def: d.jitterMs, effect: 'Spreads receipts out so they arrive in a different order than the sends.' },
      { kind: 'percent', key: 'failReceiptRate', label: 'Report this share as failed', def: 0, effect: 'An explicit FAILED receipt instead of silence.' },
    ],
  },
  {
    title: 'Cost and repeatability',
    switches: [
      { kind: 'count', key: 'costPerMessagePaise', label: 'Cost of each accepted message', unit: 'paise', min: 0, def: d.cost, effect: 'Adds up in the ground-truth cost shown above.' },
      { kind: 'text', key: 'seed', label: 'Drop seed', def: '', effect: 'The same seed drops the same messages on every run.' },
    ],
  },
];

const DEPT_GROUPS: SwitchGroup[] = [
  {
    title: 'The department\u2019s server',
    open: true,
    switches: [
      { kind: 'bool', key: 'down', label: 'Endpoint down', def: false, effect: 'Answers "unavailable" to everything. The platform keeps retrying for days of exam time, and the department can pull the feed to catch up.' },
      { kind: 'count', key: 'failNext', label: 'Fail the next requests with a server error', unit: 'requests', min: 0, max: 100000, def: 0, effect: 'The platform retries with back-off; the notification is not lost.' },
      { kind: 'count', key: 'slowMs', label: 'Reply late by', unit: 'ms', min: 0, max: 120000, step: 500, def: 0, effect: 'The notification is recorded, then the reply is delayed. The platform may time out and send it again; the department must tolerate the duplicate.' },
      { kind: 'bool', key: 'badSignatureCheck', label: 'Signature check is broken', def: false, effect: 'Rejects every request as unauthorised even when the signature is right.' },
    ],
  },
];

export const SIMS: SimDef[] = [
  { id: 'payment-gateway', label: 'Payment gateway', plays: 'The bank: orders, callbacks, status queries and refunds.', groups: GATEWAY_GROUPS },
  { id: 'sms-vendor', label: 'SMS vendor', plays: 'Accepts 100 messages a second and silently drops about 2%.', groups: vendorGroups({ drop: 0.02, cap: 100, receiptMs: 300, jitterMs: 1700, cost: 18 }) },
  { id: 'whatsapp-vendor', label: 'WhatsApp vendor', plays: 'Dearer and more reliable than SMS; its receipts arrive late.', groups: vendorGroups({ drop: 0.001, cap: 500, receiptMs: 3000, jitterMs: 17000, cost: 55 }) },
  { id: 'scan-hub', label: 'Scanning hub', plays: 'Uploads generated answer sheets the way a real hub does.', groups: [] },
  { id: 'department-endpoint', label: 'Department server', plays: 'A recruiting department\u2019s server that verifies signed notifications.', groups: DEPT_GROUPS },
];

export const simDef = (id: SimId): SimDef => SIMS.find((s) => s.id === id)!;

/* ------------------------------------------------------------------ ground truth, as sentences */
export interface StatLine {
  text: string;
  /** a counter that shows something the rules forbid */
  level?: 'bad' | 'warn';
}

type Bag = Record<string, any>;
const n = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const times = (k: number, one: string, many = `${one}s`): string => `${fmtCount(k)} ${k === 1 ? one : many}`;

export function statSentences(sim: SimId, s: Bag): StatLine[] {
  switch (sim) {
    case 'payment-gateway': {
      const cb = (s.callbacks ?? {}) as Bag;
      const by = Object.entries((s.orders?.byStatus ?? {}) as Bag)
        .map(([k, v]) => `${fmtCount(n(v))} ${statusLabel(k).toLowerCase()}`)
        .join(', ');
      return [
        { text: `${times(n(s.orders?.total), 'order')} created at the bank${by ? `: ${by}` : ''}.` },
        { text: `${fmtInr(n(s.totals?.capturedPaise))} received in ${times(n(s.totals?.captures), 'payment')}; ${fmtInr(n(s.totals?.refundedPaise))} refunded; ${fmtInr(n(s.totals?.netPaise))} held by the bank.` },
        { text: `${fmtCount(n(cb.sent))} callbacks sent to the platform, ${fmtCount(n(cb.delivered))} delivered, ${fmtCount(n(cb.pending))} waiting for the exam time to reach them, ${fmtCount(n(cb.dropped))} lost on purpose.` },
      ];
    }
    case 'sms-vendor':
    case 'whatsapp-vendor':
      return [
        { text: `${times(n(s.accepted), 'message')} accepted, ${fmtCount(n(s.delivered))} delivered, ${fmtCount(n(s.dropped))} silently dropped (never delivered, no receipt).` },
        { text: `${fmtCount(n(s.rejected429))} refused for going over the rate limit and ${fmtCount(n(s.rejected503))} refused while it was out. The busiest second carried ${times(n(s.perSecondMax), 'message')}.` },
        n(s.duplicatesByRecipientAndKey) > 0 ? { text: `${times(n(s.duplicatesByRecipientAndKey), 'message')} reached the same number twice for the same notification.`, level: 'bad' } : { text: 'No number received the same notification twice.' },
        { text: `Cost so far: ${fmtInr(n(s.costPaise))}.` },
      ];
    case 'scan-hub': {
      const j = (s.jobs ?? {}) as Bag;
      return [
        { text: `${times(n(j.total), 'upload job')}: ${fmtCount(n(j.running))} running, ${fmtCount(n(j.done))} finished, ${fmtCount(n(j.failed))} failed.` },
        { text: `${fmtCount(n(s.uploaded))} of ${times(n(s.sheetsPlanned), 'planned sheet')} uploaded; ${times(n(s.duplicates), 'duplicate upload')} and ${times(n(s.conflicts), 'conflicting upload')}.` },
        { text: `The connection dropped ${times(n(s.drops), 'time')} and restarted ${times(n(s.restarts), 'time')}; ${times(n(s.retries), 'retry', 'retries')} and ${times(n(s.resumed), 'resumed upload')}.` },
      ];
    }
    case 'department-endpoint':
      return [
        { text: `${times(n(s.requests), 'request')}: ${fmtCount(n(s.accepted))} accepted, ${fmtCount(n(s.rejected))} rejected.` },
        { text: `${times(n(s.events), 'distinct notification')} across ${times(n(s.departments), 'department')}; ${times(n(s.duplicates), 'duplicate')} received; ${fmtCount(n(s.outOfOrder))} out of order.` },
        n(s.signatureFailures) > 0 ? { text: `${times(n(s.signatureFailures), 'request')} failed the signature check.`, level: 'warn' } : { text: 'Every signature checked out.' },
        { text: `${fmtCount(n(s.rejectedWhileDown))} refused while it was down and ${fmtCount(n(s.injectedFailures))} failed on purpose.` },
      ];
  }
}
