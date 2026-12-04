/**
 * Message texts. English, ASCII, short: every text fits ONE SMS (<= 160 chars) and ends with the lookup URL, which is
 * never truncated (variable parts are shortened first). The same text is used on every channel so a candidate who gets
 * a fallback on another channel reads the same words.
 */
export const SMS_MAX = 160;

export interface TextCtx {
  examShort: string;
  publicBaseUrl: string;
}

/** Keep the tail (with the URL) intact and shorten the head to fit. */
export function fitSms(head: string, tail: string, max = SMS_MAX): string {
  const room = max - tail.length;
  if (room <= 0) return tail.slice(0, max);
  const h = head.length <= room ? head : `${head.slice(0, Math.max(0, room - 3)).trimEnd()}...`;
  return `${h}${tail}`;
}

const ascii = (s: string): string => s.replace(/[^\x20-\x7e]/g, '?');
const fmt100 = (x100: number): string => `${x100 < 0 ? '-' : ''}${Math.floor(Math.abs(x100) / 100)}.${String(Math.abs(x100) % 100).padStart(2, '0')}`;
const short = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Math.max(1, n - 1))}.`);

export interface ResultFacts {
  rollNo: string;
  rank: number;
  scoreX100: number;
  selected: boolean;
  revision: number;
}
export interface ResultChangeFacts extends ResultFacts {
  prevRank: number | null;
  prevScoreX100: number | null;
  prevSelected: boolean | null;
}

export function renderResult(c: TextCtx, f: ResultFacts): string {
  const head = `${c.examShort}: Result declared. Roll ${f.rollNo}: score ${fmt100(f.scoreX100)}, rank ${f.rank}${f.selected ? ', SELECTED' : ''}. `;
  return fitSms(ascii(head), `See ${c.publicBaseUrl}/results`);
}

export function renderResultRevised(c: TextCtx, f: ResultChangeFacts): string {
  const was = f.prevScoreX100 === null ? 'new' : `was ${fmt100(f.prevScoreX100)}`;
  const sel = f.selected !== f.prevSelected ? (f.selected ? ', now SELECTED' : ', no longer selected') : '';
  const head = `${c.examShort}: Result REVISED (rev ${f.revision}). Roll ${f.rollNo}: score ${fmt100(f.scoreX100)} (${was}), rank ${f.rank}${sel}. `;
  return fitSms(ascii(head), `See ${c.publicBaseUrl}/results`);
}

export interface CardFacts {
  rollNo: string;
  version: number;
  centreName: string;
  district: string;
  shiftLabel: string;
  date: string;
  startTime: string;
  seatNo: number;
}

export function renderCardReissued(c: TextCtx, f: CardFacts): string {
  const when = (withDate: boolean): string => [withDate ? f.date : '', f.startTime].filter(Boolean).join(' ');
  const variants: Array<(centre: string) => string> = [
    (centre) => `${c.examShort}: New admit card v${f.version} for ${f.rollNo}. Centre ${centre}, ${f.shiftLabel} ${when(true)}, seat ${f.seatNo}. Your earlier card is invalid. `,
    (centre) => `${c.examShort}: New card v${f.version} ${f.rollNo}: ${centre}, ${f.shiftLabel} ${when(true)}, seat ${f.seatNo}. Your earlier card is invalid. `,
    (centre) => `${c.examShort}: New card v${f.version} ${f.rollNo}: ${centre}, ${f.shiftLabel} ${when(false)}, seat ${f.seatNo}. Your earlier card is invalid. `,
  ];
  const tail = c.publicBaseUrl;
  // most informative variant first; the centre name is shortened only when nothing else fits
  for (const n of [Infinity, 40, 28, 20, 14]) {
    for (const v of variants) {
      const t = ascii(v(short(f.centreName, n)));
      if (t.length + tail.length <= SMS_MAX) return `${t}${tail}`;
    }
  }
  return fitSms(ascii(variants[2]!(short(f.centreName, 10))), tail);
}

export function renderCardReady(c: TextCtx, f: { rollNo: string }): string {
  return fitSms(ascii(`${c.examShort}: Your admit card for ${f.rollNo} is ready. `), `Download: ${c.publicBaseUrl}`);
}

export function renderRefund(c: TextCtx, f: { rollNo?: string; amountPaise: number; reason: 'OBJECTION_UPHELD' | 'DUPLICATE_CHARGE' }): string {
  const why = f.reason === 'OBJECTION_UPHELD' ? 'your objection was upheld' : 'a duplicate charge';
  const rupees = `Rs ${fmt100(f.amountPaise)}`;
  return fitSms(ascii(`${c.examShort}: ${rupees} refunded because ${why}.${f.rollNo ? ` Roll ${f.rollNo}.` : ''} `), `Status: ${c.publicBaseUrl}`);
}

export function renderAlert(f: { severity: string; service: string; subject: string; message: string }): string {
  return fitSms(ascii(`[${f.severity.toUpperCase()}] ${f.service}: ${f.subject} - ${f.message}`), '');
}
