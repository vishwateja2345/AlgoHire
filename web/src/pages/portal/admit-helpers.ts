/* Admit-card helpers that are not about rendering: the calendar file, the maps link, the QR token, and the card's version history. */
import { districtName } from '../../lib/reference';

/** The token the QR carries. The lookup service does not put it in the status yet; the PDF download carries it as its ETag ("<token>"). */
export function tokenFromEtag(etag: string | null | undefined): string | null {
  if (!etag) return null;
  const t = etag.replace(/^W\//, '').replace(/^"|"$/g, '').trim();
  return t || null;
}

export const verifyUrl = (token: string): string => `${location.origin}/v/${token}`;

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
export const reasonText = (r: string | undefined | null): string => (r ? (REASON[r] ?? r.toLowerCase().replace(/_/g, ' ')) : 'a newer card exists');

/** The five instructions printed on the PDF, with the times worked out for this shift. */
export function instructions(o: { report?: string; gates?: string }): string[] {
  return [
    'Bring this admit card (printed) and an original photo identity proof to the examination hall.',
    o.report && o.gates ? `Reach the centre by ${o.report} (at least 60 minutes before your shift starts). Entry closes at ${o.gates} (15 minutes before the start time).` : 'Reach the centre at least 60 minutes before your shift starts. Entry closes 15 minutes before the start time.',
    'Mobile phones, smart watches, calculators and any electronic devices are not allowed inside the hall.',
    'Mark the OMR answer sheet with a black or blue ball-point pen only. Do not fold, tear or stain the sheet.',
    'This card is valid only for the seat and shift printed on it. If the QR code does not verify, contact the helpdesk.',
  ];
}
