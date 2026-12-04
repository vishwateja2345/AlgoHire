/* Admit-card helpers that are not about rendering: the calendar file, the maps link, the QR token, the card's version history, and the times and wording the card prints (kept the same as services/admitcards/pdf.ts, which draws the PDF). */
import { humanise } from '../../lib/labels';
import { districtName } from '../../lib/reference';
import { MOCK } from '../../lib/mockflag';

/** Compatibility fallback for deployments where only the PDF includes the card token. */
export function tokenFromEtag(etag: string | null | undefined): string | null {
  if (!etag) return null;
  const t = etag.replace(/^W\//, '').replace(/^"|"$/g, '').trim();
  return t || null;
}

export function verifyUrl(token: string): string {
  const url = new URL(`/v/${encodeURIComponent(token)}`, location.origin);
  if (MOCK) url.searchParams.set('mock', '1');
  return url.href;
}

export function mapsUrl(c: { name?: string; address?: string; district?: string }): string {
  const q = [c.name, c.address, c.district ? districtName(c.district) : ''].filter(Boolean).join(', ');
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

/* ------------------------------------------------------------------ .ics */
const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const utc = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/** RFC 5545 line folding: no line longer than 75 octets; continuation lines start with a space. */
function fold(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (bytes + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

export interface IcsInput {
  uid: string;
  startMs: number;
  endMs: number;
  summary: string;
  location: string;
  description: string;
  /** minutes before the start for each reminder */
  alarms?: number[];
}

/** One event at the shift's real time (IST converted to UTC), with a reminder the day before and three hours before. */
export function buildIcs(e: IcsInput): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//ParikshaHub//Admit card//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${e.uid}@parikshahub`,
    `DTSTAMP:${utc(Date.now())}`,
    `DTSTART:${utc(e.startMs)}`,
    `DTEND:${utc(e.endMs)}`,
    `SUMMARY:${esc(e.summary)}`,
    `LOCATION:${esc(e.location)}`,
    `DESCRIPTION:${esc(e.description)}`,
    'STATUS:CONFIRMED',
    'TRANSP:OPAQUE',
    ...(e.alarms ?? [24 * 60, 3 * 60]).flatMap((m) => ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(e.summary)}`, `TRIGGER:-PT${m}M`, 'END:VALARM']),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

/* ------------------------------------------------------------------ version history, from the candidate's timeline */
export interface TimelineEntry {
  at: string;
  kind: string;
  title?: string;
  detail?: Record<string, any>;
}
export interface CardVersion {
  version: number;
  issuedAt?: string;
  centre?: { id?: string; name?: string; district?: string };
  shift?: { label?: string; date?: string; startTime?: string };
  seatNo?: number;
  /** set once the version stopped being valid */
  replacedAt?: string;
  reason?: string;
}

export function versionsFromTimeline(entries: TimelineEntry[] | undefined): CardVersion[] {
  const by = new Map<number, CardVersion>();
  const get = (v: number): CardVersion => {
    let x = by.get(v);
    if (!x) by.set(v, (x = { version: v }));
    return x;
  };
  for (const e of entries ?? []) {
    const d = e.detail ?? {};
    if (e.kind === 'CARD_ISSUED' && typeof d.version === 'number') Object.assign(get(d.version), { issuedAt: e.at, centre: d.centre, shift: d.shift, seatNo: d.seatNo });
    if (e.kind === 'CARD_INVALIDATED' && typeof d.version === 'number') Object.assign(get(d.version), { replacedAt: e.at, reason: d.reason });
  }
  return [...by.values()].sort((a, b) => a.version - b.version);
}

export const REASON: Record<string, string> = {
  SEAT_CHANGED: 'your seat or centre changed',
  PHOTO_UPDATED: 'your photograph was updated',
  WITHDRAWN: 'the application was withdrawn',
  REISSUED: 'the Board reissued it',
};
export const reasonText = (r: string | undefined | null): string => (r ? (REASON[r] ?? humanise(r).toLowerCase()) : 'a newer card exists');

/* ------------------------------------------------------------------ what the card prints: the same rules and words as the PDF */
/** The Board's rule: candidates report an hour before the test starts and the gate closes a quarter of an hour before it. */
export const REPORT_LEAD_MIN = 60;
export const GATE_LEAD_MIN = 15;

const toMin = (hm: string | undefined): number | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm ?? '').trim());
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const fromMin = (n: number): string => {
  const x = ((n % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
};
/** 60 -> "1 hour", 150 -> "2 hours 30 minutes", 15 -> "15 minutes" */
export const minutesText = (n: number): string => {
  const h = Math.floor(n / 60);
  const m = n % 60;
  return [h ? `${h} hour${h === 1 ? '' : 's'}` : '', m ? `${m} minute${m === 1 ? '' : 's'}` : ''].filter(Boolean).join(' ');
};

export interface CardTimes {
  start: string;
  end: string;
  /** HH:MM, or null when the shift start is not a clock time */
  report: string | null;
  gate: string | null;
  reportLead: number | null;
  gateLead: number | null;
  duration: string | null;
}
/** Reporting, gate closing and the test itself, all IST, worked out from the shift in whole minutes (no Date, so no time-zone surprises). */
export function timesOf(s: { startTime?: string; endTime?: string; reportingTime?: string; gateClosingTime?: string }): CardTimes {
  const start = toMin(s.startTime);
  const end = toMin(s.endTime);
  const report = toMin(s.reportingTime) ?? (start === null ? null : start - REPORT_LEAD_MIN);
  const gate = toMin(s.gateClosingTime) ?? (start === null ? null : start - GATE_LEAD_MIN);
  return {
    start: s.startTime ?? '',
    end: s.endTime ?? '',
    report: report === null ? null : fromMin(report),
    gate: gate === null ? null : fromMin(gate),
    reportLead: start === null || report === null ? null : start - report,
    gateLead: start === null || gate === null ? null : start - gate,
    duration: start !== null && end !== null && end > start ? minutesText(end - start) : null,
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** 1999-07-21 -> "21 Jul 1999" */
export function fmtDate(d: string | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d ?? '');
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}` : (d ?? '');
}
/** 2026-12-12 -> "Sat 12 Dec 2026" (the weekday of the calendar date itself, whatever the device's time zone) */
export function fmtDay(d: string | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d ?? '');
  if (!m) return d ?? '';
  const dow = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return `${DAYS[dow]} ${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}
const CATEGORY_LABEL: Record<string, string> = { GEN: 'General' };
/** GEN -> "General"; OBC, SC, ST, EWS stay as they are written on every board's card */
export const categoryText = (c: string | undefined | null): string => {
  const t = (c ?? '').trim().toUpperCase();
  return CATEGORY_LABEL[t] ?? t;
};

export const ADMISSION_NOTICE = 'You will not be admitted to the examination hall without this admit card and an original photo identity proof.';
/** `{gateLead}`, `{phone}` and `{hours}` are filled in by `instructionList`. */
export const INSTRUCTIONS = [
  'Print this card on A4 paper, preferably with a laser printer, so that the photograph and the QR code are clear. Carry one original photo identity proof (Aadhaar, passport, voter ID, PAN card or driving licence).',
  'Report by the reporting time shown above. The gate closes {gateLead} before the test starts; no candidate is admitted after it.',
  'Take the examination only at the centre, on the date, in the shift and at the seat printed on this card. It is not valid for any other.',
  'Mobile phones, smart watches, calculators, notes and any other electronic or communication device are not allowed in the examination hall.',
  'Mark the OMR answer sheet with a black or blue ball-point pen only. Do not fold, tear or stain the sheet, and do not use correction fluid, a blade or an eraser on it.',
  'Sign this card only in the box provided and only in the presence of the invigilator. Do not change or damage any entry on it.',
  'If a detail on this card is wrong (name, date of birth, photograph or centre), call the helpline on {phone} ({hours}) before the examination, and still appear with this card.',
  'A card is replaced if your seat or photograph changes. Only the latest version is valid; an older printout shows as not valid when its QR code is scanned. Download the latest card before you leave home.',
];
export const DECLARATION =
  'I have read the instructions on this admit card. The particulars and the photograph printed on it are mine and are correct. I will follow the directions of the invigilator and will not use unfair means or help anyone else to use them. I understand that this card is valid only for the centre, date, shift and seat printed on it.';

export function instructionList(t: CardTimes, help: { phone: string; hours: string }): string[] {
  return INSTRUCTIONS.map((s) =>
    s
      .replace('{gateLead}', t.gateLead === null ? `${GATE_LEAD_MIN} minutes` : minutesText(t.gateLead))
      .replace('{phone}', help.phone)
      .replace('{hours}', help.hours),
  );
}

/** The address anyone can open to check a card by typing its code: the part of the QR address before `/v/<code>`. */
export const verifyPage = (): string => `${location.origin}/verify`;
