/** Small, pure calendar helpers. The board's wall clock is IST (+05:30); instants are always handled as UTC milliseconds. */
export const IST_OFFSET = '+05:30';

export function isCalendarDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1000) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Calendar arithmetic on YYYY-MM-DD strings (no time zone involved). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The instant a wall-clock date + time (HH:MM or HH:MM:SS, IST) refers to. */
export const istInstantMs = (date: string, time: string): number => Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}${IST_OFFSET}`);

/** YYYY-MM-DD of an ISO instant (UTC date). */
export const dateOfIso = (iso: string): string => iso.slice(0, 10);
