/* Formatting helpers. Everything the board shows is in IST so a candidate abroad reads the same minute as the control room. */
const TZ = 'Asia/Kolkata';

const dtf = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-IN', { timeZone: TZ, ...o });
const F = {
  day: dtf({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
  dayShort: dtf({ day: 'numeric', month: 'short' }),
  dayLong: dtf({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
  hm: dtf({ hour: '2-digit', minute: '2-digit', hour12: false }),
  hms: dtf({ hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
  full: dtf({ day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }),
  fullS: dtf({ day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
  parts: dtf({ year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
};

const toDate = (x: string | number | Date | null | undefined): Date | null => {
  if (x === null || x === undefined || x === '') return null;
  const d = x instanceof Date ? x : new Date(x);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "12 Dec 2026, 09:30 IST" */
export function fmtStamp(x: string | number | Date | null | undefined, seconds = false): string {
  const d = toDate(x);
  if (!d) return '—';
  const m: Record<string, string> = {};
  for (const p of (seconds ? F.fullS : F.full).formatToParts(d)) m[p.type] = p.value;
  return `${m.day} ${m.month} ${m.year}, ${m.hour}:${m.minute}${seconds ? `:${m.second}` : ''} IST`;
}
/** "Sat 12 Dec 2026" */
export const fmtDay = (x: string | number | Date | null | undefined): string => {
  const d = toDate(x);
  if (!d) return '—';
  const m: Record<string, string> = {};
  for (const p of F.day.formatToParts(d)) m[p.type] = p.value;
  return `${m.weekday} ${m.day} ${m.month} ${m.year}`;
};
export const fmtDayLong = (x: string | number | Date | null | undefined): string => {
  const d = toDate(x);
  return d ? F.dayLong.format(d) : '—';
};
export const fmtDayShort = (x: string | number | Date | null | undefined): string => {
  const d = toDate(x);
  return d ? F.dayShort.format(d) : '—';
};
/** "09:30" (IST, 24 h) */
export const fmtHm = (x: string | number | Date | null | undefined): string => {
  const d = toDate(x);
  return d ? F.hm.format(d) : '—';
};
export const fmtHms = (x: string | number | Date | null | undefined): string => {
  const d = toDate(x);
  return d ? F.hms.format(d) : '—';
};

/** Calendar parts of an instant in IST (for pickers and "same day" tests). */
export function istParts(x: string | number | Date): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const d = toDate(x) ?? new Date(0);
  const m: Record<string, string> = {};
  for (const p of F.parts.formatToParts(d)) m[p.type] = p.value;
  return { y: +m.year!, mo: +m.month!, d: +m.day!, h: +m.hour! % 24, mi: +m.minute!, s: +m.second! };
}
const p2 = (n: number) => String(n).padStart(2, '0');
/** value for <input type="datetime-local"> interpreted as IST */
export function toIstInput(x: string | number | Date): string {
  const p = istParts(x);
  return `${p.y}-${p2(p.mo)}-${p2(p.d)}T${p2(p.h)}:${p2(p.mi)}`;
}
/** inverse of `toIstInput`: "2026-12-24T11:00" (IST) -> ISO instant */
export function fromIstInput(v: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const t = Date.parse(`${v}:00+05:30`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Indian digit grouping: 9,00,000 */
export const fmtCount = (n: number | null | undefined): string => (n === null || n === undefined || Number.isNaN(n) ? '—' : Math.round(n).toLocaleString('en-IN'));
export const fmtPct = (f: number | null | undefined, digits = 0): string => (f === null || f === undefined || Number.isNaN(f) ? '—' : `${(f * 100).toFixed(digits)}%`);
export function ordinal(n: number): string {
  const v = n % 100;
  const suf = v >= 11 && v <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${fmtCount(n)}${suf}`;
}
/** signed marks in hundredths: +1.25 / −0.25 (true minus sign) */
export function fmtDelta(x100: number): string {
  if (x100 === 0) return '0.00';
  return `${x100 > 0 ? '+' : '−'}${(Math.abs(x100) / 100).toFixed(2)}`;
}
export const fmtMarks2 = (x100: number | null | undefined): string => (x100 === null || x100 === undefined ? '—' : (x100 / 100).toFixed(2));

/** 195 -> "3 min 15 s"; 7500 -> "2 h 5 min" */
export function fmtDur(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds)) return '—';
  const s = Math.max(0, Math.round(totalSeconds));
  if (s < 60) return `${s} s`;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} d${h ? ` ${h} h` : ''}`;
  if (h) return `${h} h${m ? ` ${m} min` : ''}`;
  return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
}
/** rough, human: "about 3 minutes" */
export function fmtEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return 'a little while';
  const s = Math.max(0, Math.round(seconds));
  if (s < 20) return 'a few seconds';
  if (s < 90) return `about ${Math.round(s / 10) * 10} seconds`;
  if (s < 3600) return `about ${Math.max(2, Math.round(s / 60))} minutes`;
  const h = s / 3600;
  return `about ${h < 10 ? h.toFixed(1).replace(/\.0$/, '') : Math.round(h)} hours`;
}
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export interface Split {
  d: number;
  h: number;
  m: number;
  s: number;
  total: number;
}
export function splitMs(ms: number): Split {
  const total = Math.max(0, Math.floor(ms / 1000));
  return { d: Math.floor(total / 86400), h: Math.floor((total % 86400) / 3600), m: Math.floor((total % 3600) / 60), s: total % 60, total };
}

export const fmtBytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
export const shortId = (s: string | null | undefined, n = 8): string => (s ? (s.length > n + 1 ? `${s.slice(0, n)}…` : s) : '—');

export function maskedName(name: string): string {
  return name
    .split(/\s+/)
    .map((w) => (w.length ? `${w[0]}${'*'.repeat(Math.min(3, Math.max(1, w.length - 1)))}` : w))
    .join(' ');
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${fmtCount(n)} ${n === 1 ? one : many}`;
