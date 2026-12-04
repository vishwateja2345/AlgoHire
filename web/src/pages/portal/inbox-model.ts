/* The message history in the candidate's words: what each message is, how it travelled, whether it reached them. */
import { fmtDay, fmtHm } from '../../lib/format';
import { humanise } from '../../lib/labels';
import { NOTICE_TITLES } from '../../lib/portal';
import type { Notice } from '../../lib/portal';

type Channel = NonNullable<Notice['channels']>[number];

export const kindTitle = (n: Pick<Notice, 'kind' | 'title'>): string => n.title || NOTICE_TITLES[n.kind] || humanise(n.kind);

export type KindGroup = 'card' | 'result' | 'refund' | 'other';
export const GROUP_OF: Record<string, KindGroup> = { CARD_READY: 'card', CARD_REISSUED: 'card', RESULT: 'result', RESULT_REVISED: 'result', REFUND_ISSUED: 'refund' };
export const GROUP_LABEL: Record<KindGroup, string> = { card: 'Admit card', result: 'Result', refund: 'Refunds', other: 'Other' };
export const groupOf = (n: Pick<Notice, 'kind'>): KindGroup => GROUP_OF[n.kind] ?? 'other';

/** Where the message points the candidate next. */
export function linkFor(n: Pick<Notice, 'kind'>): { to: string; label: string } | null {
  switch (n.kind) {
    case 'RESULT':
    case 'RESULT_REVISED':
      return { to: '/portal/result', label: 'View your result' };
    case 'CARD_READY':
    case 'CARD_REISSUED':
      return { to: '/portal/admit-card', label: 'View your admit card' };
    case 'REFUND_ISSUED':
      return { to: '/portal/fee', label: 'View your payments' };
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ channels, in plain words */
export const CHANNEL_NAME: Record<string, string> = { SMS: 'SMS', WHATSAPP: 'WhatsApp', INAPP: 'This inbox' };
const channelName = (c: string): string => CHANNEL_NAME[c] ?? humanise(c);

export interface ChannelLine {
  name: string;
  /** one sentence: what happened on this channel */
  text: string;
  /** a problem worth a second look (not delivered, no receipt) */
  attention: boolean;
}

export function channelLine(c: Channel): ChannelLine {
  const name = channelName(c.channel);
  const at = (iso?: string | null): string => (iso ? ` at ${fmtHm(iso)} IST` : '');
  if (c.channel === 'INAPP') return { name, text: 'Recorded here. Every message is kept in this inbox.', attention: false };
  switch (c.state) {
    case 'DELIVERED':
      return { name, text: `Delivered to your phone${at(c.receiptAt)}.`, attention: false };
    case 'SENT':
      return { name, text: `Sent${at(c.sentAt)}. The delivery receipt has not come back yet.`, attention: false };
    case 'RESERVED':
      return { name, text: 'Being sent.', attention: false };
    case 'UNKNOWN':
      return { name, text: `Sent${at(c.sentAt)}, but the carrier did not confirm it. We are checking.`, attention: true };
    case 'REJECTED':
      return { name, text: 'The carrier refused it for now. The Board tries again.', attention: true };
    case 'FAILED':
      return { name, text: 'The carrier reported that it could not be delivered.', attention: true };
    case 'NO_RECEIPT':
      return { name, text: `Sent${at(c.sentAt)}, but no delivery receipt came back in time.`, attention: true };
    default:
      return { name, text: humanise(c.state), attention: false };
  }
}

/** "SMS was not confirmed, so the message was also sent by WhatsApp." Each channel is tried once, in order; the next only when the last did not get through. */
export function fallbackNote(n: Pick<Notice, 'channels'>): string | null {
  const ch = n.channels ?? [];
  const out: string[] = [];
  ch.forEach((c, k) => {
    const next = ch[k + 1];
    if (!next || !['FAILED', 'NO_RECEIPT', 'UNKNOWN', 'REJECTED'].includes(c.state)) return;
    const first = out.length === 0;
    out.push(
      next.channel === 'INAPP'
        ? `${channelName(c.channel)} was not confirmed${first ? '' : ' either'}, so the message was kept in this inbox.`
        : `${channelName(c.channel)} was not confirmed${first ? '' : ' either'}, so the message was also sent by ${channelName(next.channel)}.`,
    );
  });
  return out.length ? out.join(' ') : null;
}

/** The one line that answers "did this reach me?" */
export function reachedLine(n: Pick<Notice, 'state' | 'reachedAt' | 'reachedChannel' | 'channels'>): { text: string; attention: boolean } {
  if (n.state === 'REACHED' && n.reachedChannel) {
    const at = n.reachedAt ? ` at ${fmtHm(n.reachedAt)} IST` : '';
    return { text: n.reachedChannel === 'INAPP' ? `Reached you in this inbox${at}.` : `Reached you by ${channelName(n.reachedChannel)}${at}.`, attention: false };
  }
  const ch = n.channels ?? [];
  if (ch.some((c) => c.channel === 'INAPP')) return { text: 'Kept in this inbox.', attention: false };
  if (!ch.length) return { text: 'Not sent yet.', attention: false };
  return { text: 'No channel has confirmed delivery yet. The message stays in this inbox.', attention: ch.some((c) => ['FAILED', 'NO_RECEIPT'].includes(c.state)) };
}

/* ------------------------------------------------------------------ grouping */
const istDay = (iso: string): string => new Date(Date.parse(iso) + 5.5 * 3_600_000).toISOString().slice(0, 10);
export interface Day {
  day: string;
  label: string;
  items: Notice[];
}
export function groupByDay(items: Notice[]): Day[] {
  const sorted = [...items].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const out: Day[] = [];
  for (const n of sorted) {
    const day = Number.isNaN(Date.parse(n.createdAt)) ? 'unknown' : istDay(n.createdAt);
    let g = out.find((d) => d.day === day);
    if (!g) {
      g = { day, label: day === 'unknown' ? 'Date unknown' : fmtDay(n.createdAt), items: [] };
      out.push(g);
    }
    g.items.push(n);
  }
  return out;
}
