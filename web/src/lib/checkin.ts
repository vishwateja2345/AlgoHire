/* Exam-day check-in without any screen: how an entry is read, what a decision means in plain words, which shift the desk opens on,
   the exam clock, and the queue that keeps check-ins on the device while the connection is gone. Pure functions only (no React, no
   storage of its own), so the desk and the unit tests use exactly the same code. */
import { tokenFrom } from '../pages/public/card-token';
import { fmtDay, fmtDayShort, fmtHm } from './format';
import { districtName } from './reference';

/* ------------------------------------------------------------------ what the services answer */

export type Decision = 'ADMIT' | 'WRONG_CENTRE' | 'WRONG_SHIFT' | 'REPLACED' | 'WITHDRAWN' | 'NOT_RECOGNISED';
export type CardReason = 'SEAT_CHANGED' | 'PHOTO_UPDATED' | 'WITHDRAWN' | 'REISSUED';

export interface ShiftFacts {
  id: number;
  label: string;
  date: string;
  startTime: string;
  endTime: string;
}

export interface VerifyBody {
  decision: Decision;
  admit: boolean;
  message?: string;
  rollNo?: string;
  seatNo?: number | string;
  cardVersion?: number;
  centre?: { id?: string; name: string; district?: string };
  shift?: ShiftFacts;
  reason?: CardReason;
  invalidatedAt?: string;
}

export interface CentreBody {
  examId?: string;
  centre: { id: string; name: string; district: string; address?: string };
  exam: { name: string; shifts: ShiftFacts[] };
}

export type Mark = 'PRESENT' | 'ABSENT';
export interface RollRow {
  rollNo: string;
  seatNo: number | string;
  shift: number;
  status: Mark | null;
  recordedAt: string | null;
}
export interface ShiftTotals {
  shift: number;
  seats: number;
  present: number;
  absent: number;
  notMarked: number;
}
export interface RollCall {
  examId?: string;
  centreId: string;
  shifts: ShiftTotals[];
  rows: RollRow[];
}

export interface AttendanceEntry {
  rollNo: string;
  status: Mark;
  recordedAt: string;
}
export type EntryResult = 'APPLIED' | 'UPDATED' | 'STALE' | 'REJECTED';
export interface AttendanceAnswer {
  results: Array<{ rollNo: string; result: EntryResult; reason?: string }>;
}

/* ------------------------------------------------------------------ reading what was typed or scanned */

/** A card (its QR code or link) or a roll number typed in. A card is never shown on screen: only the roll number the answer carries is. */
export type Entry = { kind: 'card'; token: string } | { kind: 'roll'; rollNo: string };
export type Parsed = { ok: true; entry: Entry } | { ok: false; empty: boolean; message: string };

const ROLL = /^[0-9A-Z-]{3,32}$/;

/** A pasted card link or code goes through `tokenFrom`; anything else is a roll number (any case, spaces ignored). */
export function parseEntry(input: string, allowDemo = false): Parsed {
  const text = input.trim();
  if (!text) return { ok: false, empty: true, message: 'Enter a roll number or paste the admit card link.' };
  const token = tokenFrom(text, allowDemo);
  if (token) return { ok: true, entry: { kind: 'card', token } };
  if (/^https?:\/\//i.test(text) || text.startsWith('/')) return { ok: false, empty: false, message: 'This link is not an admit card link. Scan the QR code on the card or enter the roll number.' };
  const rollNo = text.replace(/\s+/g, '').toUpperCase();
  if (ROLL.test(rollNo)) return { ok: true, entry: { kind: 'roll', rollNo } };
  return { ok: false, empty: false, message: 'Enter the roll number printed on the admit card, or paste the card link.' };
}

/* ------------------------------------------------------------------ the exam clock */

/** `offset = exam clock - device clock`, taken at the middle of the request that answered. */
export function measureOffset(serverIso: unknown, sentAtMs: number, receivedAtMs: number): number | null {
  const t = typeof serverIso === 'string' ? Date.parse(serverIso) : Number.NaN;
  if (!Number.isFinite(t)) return null;
  return t - Math.round((sentAtMs + receivedAtMs) / 2);
}
export const examTime = (offsetMs: number, deviceMs: number = Date.now()): number => deviceMs + offsetMs;

/* ------------------------------------------------------------------ shifts */

const istMs = (date: string, hhmm: string): number => Date.parse(`${date}T${hhmm}:00+05:30`);

export type ShiftPhase = 'upcoming' | 'running' | 'ended';

export function shiftWindow(s: ShiftFacts): { start: number; end: number } | null {
  const start = istMs(s.date, s.startTime);
  const end = istMs(s.date, s.endTime);
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : null;
}

export function shiftPhase(s: ShiftFacts, nowMs: number): ShiftPhase | null {
  const w = shiftWindow(s);
  if (!w) return null;
  return nowMs < w.start ? 'upcoming' : nowMs < w.end ? 'running' : 'ended';
}

/** The shift running on the exam clock, else the next one, else the last one. `only` limits the choice to shifts the centre has seats in. */
export function pickShift(shifts: readonly ShiftFacts[], nowMs: number, only?: readonly number[]): number | null {
  const limited = only?.length ? shifts.filter((s) => only.includes(s.id)) : [];
  const pool = limited.length ? limited : shifts;
  const timed = pool
    .map((s) => ({ s, w: shiftWindow(s) }))
    .filter((x): x is { s: ShiftFacts; w: { start: number; end: number } } => x.w !== null)
    .sort((a, b) => a.w.start - b.w.start);
  const pick = timed.find((x) => x.w.start <= nowMs && nowMs < x.w.end) ?? timed.find((x) => x.w.start > nowMs) ?? timed[timed.length - 1];
  return pick?.s.id ?? pool[0]?.id ?? null;
}

const dayOf = (s: ShiftFacts): string => fmtDay(`${s.date}T00:00:00+05:30`);

/** Two short lines for a button: "Shift 2" and "2 Feb, 14:30 to 17:30". */
export function shiftWhen(s: ShiftFacts): string {
  return `${fmtDayShort(`${s.date}T00:00:00+05:30`)}, ${s.startTime} to ${s.endTime}`;
}

/** One sentence about where the exam clock stands against the chosen shift. */
export function shiftSentence(s: ShiftFacts, nowMs: number): string {
  const phase = shiftPhase(s, nowMs);
  if (phase === 'running') return `${s.label} is running now. It ends at ${s.endTime} on the exam clock.`;
  if (phase === 'upcoming') return `${s.label} has not started. It starts at ${s.startTime} on ${dayOf(s)}.`;
  if (phase === 'ended') return `${s.label} ended at ${s.endTime} on ${dayOf(s)}.`;
  return `${s.label}.`;
}

/* ------------------------------------------------------------------ the roll of the centre */

export function totalsFor(call: RollCall | undefined, shift: number | null): ShiftTotals | null {
  if (!call || shift === null) return null;
  const given = call.shifts.find((s) => s.shift === shift);
  if (given) return given;
  const rows = call.rows.filter((r) => r.shift === shift);
  if (!rows.length) return null;
  const present = rows.filter((r) => r.status === 'PRESENT').length;
  const absent = rows.filter((r) => r.status === 'ABSENT').length;
  return { shift, seats: rows.length, present, absent, notMarked: rows.length - present - absent };
}

export const notMarkedRows = (call: RollCall | undefined, shift: number | null): RollRow[] =>
  call && shift !== null ? call.rows.filter((r) => r.shift === shift && r.status === null) : [];

export const findRow = (call: RollCall | undefined, rollNo: string): RollRow | undefined => call?.rows.find((r) => r.rollNo.toUpperCase() === rollNo.toUpperCase());

/** Rows whose roll number contains what was typed (spaces and case ignored), or whose seat number starts with it. */
export function searchRows(rows: readonly RollRow[], query: string): RollRow[] {
  const q = query.replace(/\s+/g, '').toUpperCase();
  if (!q) return [...rows];
  return rows.filter((r) => r.rollNo.toUpperCase().includes(q) || String(r.seatNo) === q || String(r.seatNo).startsWith(q));
}

/* ------------------------------------------------------------------ what a decision says, in words */

export interface Verdict {
  admit: boolean;
  /** `plain` for an admission; `warn` when the holder is right but the card, shift or time is not; `bad` when the card cannot be used */
  tone: 'plain' | 'warn' | 'bad';
  headline: string;
  reason: string;
  /** what the invigilator does next */
  next: string;
  rollNo?: string;
  /** seat, shift and centre of an admission, in the order they are read out */
  where: string[];
  /** one line for the list of recent check-ins */
  short: string;
}

const BECAUSE: Record<CardReason, string> = {
  SEAT_CHANGED: 'because the seat or centre changed',
  PHOTO_UPDATED: 'because the photograph was updated',
  REISSUED: 'because a new card was issued',
  WITHDRAWN: 'because the application was withdrawn',
};

const centreWords = (c: { name: string; district?: string }): string => {
  const d = c.district ? districtName(c.district) : '';
  return d && d !== '—' && !c.name.includes(d) ? `${c.name}, ${d}` : c.name;
};

/** Never throws and never returns a raw code: an answer the desk does not know is a refusal with a generic sentence. */
export function verdictOf(body: VerifyBody, entry: Entry, ctx: { shiftLabel?: string } = {}): Verdict {
  const seat = body.seatNo === undefined || body.seatNo === null || body.seatNo === '' ? undefined : String(body.seatNo);
  const base = { rollNo: body.rollNo, where: [] as string[] };
  const stop = 'Do not admit';

  if (body.decision === 'ADMIT' && body.admit === true) {
    return {
      admit: true,
      tone: 'plain',
      headline: 'Admit',
      reason: 'The admit card is genuine and current for this centre and shift.',
      next: 'Compare the roll number with the printed card.',
      rollNo: body.rollNo,
      where: [seat ? `Seat ${seat}` : '', body.shift?.label ?? '', body.centre?.name ?? ''].filter(Boolean),
      short: 'Valid card',
    };
  }
  switch (body.decision) {
    case 'WRONG_CENTRE':
      return {
        ...base,
        rollNo: undefined,
        admit: false,
        tone: 'bad',
        headline: stop,
        reason: body.centre ? `This admit card is for ${centreWords(body.centre)}, not for this centre.` : 'This admit card is for another centre.',
        next: 'Send the candidate to the centre named on the card. Nothing was recorded.',
        short: 'Not accepted: card for another centre',
      };
    case 'WRONG_SHIFT': {
      const s = body.shift;
      return {
        ...base,
        admit: false,
        tone: 'warn',
        headline: stop,
        reason: s ? `This admit card is for ${s.label} (${dayOf(s)}, ${s.startTime}), not for ${ctx.shiftLabel ?? 'the shift being checked in'}.` : 'This admit card is for another shift.',
        next: s ? `Ask the candidate to report for ${s.label}. If that shift is the one being checked in, choose it above. Nothing was recorded.` : 'Check the shift chosen above. Nothing was recorded.',
        where: seat ? [`Seat ${seat}`] : [],
        short: s ? `Not accepted: card is for ${s.label}` : 'Not accepted: card is for another shift',
      };
    }
    case 'REPLACED': {
      const because = body.reason ? BECAUSE[body.reason] : undefined;
      return {
        ...base,
        admit: false,
        tone: 'warn',
        headline: stop,
        reason: `This admit card was replaced${because ? ` ${because}` : ''} and is no longer valid.`,
        next: 'Ask the candidate for the newer admit card, or enter the roll number to check the current one. Nothing was recorded.',
        where: seat ? [`Seat ${seat}`] : [],
        short: 'Not accepted: this card was replaced',
      };
    }
    case 'WITHDRAWN':
      return {
        ...base,
        admit: false,
        tone: 'bad',
        headline: stop,
        reason: 'This admit card is cancelled because the application was withdrawn.',
        next: 'Do not admit the candidate on this card. Nothing was recorded.',
        where: seat ? [`Seat ${seat}`] : [],
        short: 'Not accepted: this card was cancelled',
      };
    case 'NOT_RECOGNISED':
    default:
      return entry.kind === 'roll'
        ? {
            ...base,
            rollNo: undefined,
            admit: false,
            tone: 'bad',
            headline: stop,
            reason: 'This roll number is not seated at this centre.',
            next: 'Check the roll number against the printed card and enter it again. Nothing was recorded.',
            short: 'Not accepted: not seated at this centre',
          }
        : {
            ...base,
            rollNo: undefined,
            admit: false,
            tone: 'bad',
            headline: stop,
            reason: 'This code is not a recognised admit card for this examination.',
            next: 'Ask to see the printed admit card and scan it again. Nothing was recorded.',
            short: 'Not accepted: card not recognised',
          };
  }
}

/** Why the attendance record of a roll number was refused, for the invigilator. */
export function attendanceReason(reason: string | undefined): string {
  switch (reason) {
    case 'NOT_SEATED_AT_THIS_CENTRE':
      return 'This roll number is not seated at this centre.';
    case 'UNKNOWN_ROLL':
      return 'This roll number is not on the roll of this examination.';
    case 'SEAT_RELEASED':
      return 'The seat of this roll number was released.';
    case 'INVALID_RECORDED_AT':
      return 'The time of the check-in could not be read.';
    case 'OLDER_THAN_STORED':
    case 'SUPERSEDED_IN_BATCH':
      return 'A newer record for this candidate is already stored.';
    default:
      return 'The attendance record was not accepted.';
  }
}

/** What happened when attendance was sent for one candidate. `done` is false when nothing was recorded. */
export function markWords(result: EntryResult, status: Mark, atMs: number, reason?: string): { text: string; done: boolean } {
  const word = status === 'PRESENT' ? 'present' : 'absent';
  if (result === 'APPLIED') return { text: `Marked ${word} at ${fmtHm(atMs)}.`, done: true };
  if (result === 'UPDATED') return { text: `Already marked ${word}.`, done: true };
  if (result === 'STALE') return { text: 'A newer record for this candidate is already stored, so nothing was changed.', done: false };
  return { text: `Not recorded. ${attendanceReason(reason)}`, done: false };
}

/* ------------------------------------------------------------------ when a request did not reach the service */

/** The network is gone, the service is restarting or busy: the check-in is kept on the device and sent later. */
export function isUnavailable(error: unknown, onLine = true): boolean {
  if (!onLine) return true;
  if (typeof TypeError !== 'undefined' && error instanceof TypeError) return true;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && (status === 0 || status === 408 || status === 429 || status === 502 || status === 503 || status === 504);
}

/* ------------------------------------------------------------------ the device log: saved check-ins, rows that need attention, recent check-ins */

/** A check-in waiting to be sent. `at` is the exam clock when it was made: it travels with the entry whenever it is finally sent. */
export interface Pending {
  id: string;
  kind: 'card' | 'roll';
  token?: string;
  rollNo?: string;
  at: number;
  shift?: number;
}
export interface Attention {
  id: string;
  at: number;
  rollNo?: string;
  reason: string;
}
export interface Recent {
  id: string;
  at: number;
  rollNo?: string;
  seat?: string;
  text: string;
  /** `bad`/`warn` only for an entry that was not accepted */
  tone?: 'warn' | 'bad';
  /** the queued entry this line belongs to, so that sending it can update the line */
  entryId?: string;
}
export interface DeskLog {
  pending: Pending[];
  attention: Attention[];
  recent: Recent[];
}

export const MAX_RECENT = 15;
const MAX_ATTENTION = 100;
const MAX_PENDING = 5000;

export const emptyLog = (): DeskLog => ({ pending: [], attention: [], recent: [] });
export const pendingKey = (p: Pick<Pending, 'kind' | 'token' | 'rollNo'>): string => (p.kind === 'card' ? `card:${p.token}` : `roll:${p.rollNo}`);
export const entryOf = (p: Pending): Entry => (p.kind === 'card' ? { kind: 'card', token: p.token ?? '' } : { kind: 'roll', rollNo: p.rollNo ?? '' });

/** Saves a check-in. The same card or roll number twice is one entry carrying the later time. Returns the id the entry has in the queue. */
export function enqueue(log: DeskLog, entry: Pending): { log: DeskLog; id: string } {
  const key = pendingKey(entry);
  const same = log.pending.find((p) => pendingKey(p) === key);
  if (same) {
    const merged = log.pending.map((p) => (p.id === same.id ? { ...p, at: Math.max(p.at, entry.at), shift: entry.at >= p.at ? entry.shift : p.shift } : p));
    return { log: { ...log, pending: merged }, id: same.id };
  }
  return { log: { ...log, pending: [...log.pending, entry].slice(-MAX_PENDING) }, id: entry.id };
}

export const addRecent = (log: DeskLog, item: Recent): DeskLog => ({ ...log, recent: [item, ...log.recent.filter((r) => r.id !== item.id)].slice(0, MAX_RECENT) });

export function patchRecent(log: DeskLog, entryId: string, patch: Partial<Omit<Recent, 'id' | 'entryId'>>): DeskLog {
  if (!log.recent.some((r) => r.entryId === entryId)) return log;
  return { ...log, recent: log.recent.map((r) => (r.entryId === entryId ? { ...r, ...patch } : r)) };
}

export const dismissAttention = (log: DeskLog, id: string): DeskLog => ({ ...log, attention: log.attention.filter((a) => a.id !== id) });

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** A log read back from storage is checked entry by entry: a damaged one yields what is readable, never an error. */
export function parseLog(raw: string | null | undefined): DeskLog {
  if (!raw) return emptyLog();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return emptyLog();
  }
  if (!isObj(data)) return emptyLog();
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const pending: Pending[] = [];
  for (const x of list(data.pending)) {
    if (!isObj(x)) continue;
    const id = str(x.id);
    const at = num(x.at);
    const kind = x.kind === 'card' || x.kind === 'roll' ? x.kind : undefined;
    const token = str(x.token);
    const rollNo = str(x.rollNo);
    if (!id || at === undefined || !kind || (kind === 'card' ? !token : !rollNo)) continue;
    pending.push({ id, kind, at, ...(token && kind === 'card' ? { token } : {}), ...(rollNo && kind === 'roll' ? { rollNo } : {}), ...(num(x.shift) !== undefined ? { shift: num(x.shift) } : {}) });
  }
  const attention: Attention[] = [];
  for (const x of list(data.attention)) {
    if (!isObj(x)) continue;
    const id = str(x.id);
    const at = num(x.at);
    const reason = str(x.reason);
    if (id && at !== undefined && reason) attention.push({ id, at, reason, ...(str(x.rollNo) ? { rollNo: str(x.rollNo) } : {}) });
  }
  const recent: Recent[] = [];
  for (const x of list(data.recent)) {
    if (!isObj(x)) continue;
    const id = str(x.id);
    const at = num(x.at);
    const text = str(x.text);
    if (!id || at === undefined || !text) continue;
    recent.push({
      id,
      at,
      text,
      ...(str(x.rollNo) ? { rollNo: str(x.rollNo) } : {}),
      ...(str(x.seat) ? { seat: str(x.seat) } : {}),
      ...(x.tone === 'warn' || x.tone === 'bad' ? { tone: x.tone } : {}),
      ...(str(x.entryId) ? { entryId: str(x.entryId) } : {}),
    });
  }
  return { pending, attention: attention.slice(0, MAX_ATTENTION), recent: recent.slice(0, MAX_RECENT) };
}

/* ------------------------------------------------------------------ sending what was saved */

export interface SyncDeps {
  /** the check at the door, repeated for a saved entry: same centre, same shift as when it was made */
  verify: (p: Pending) => Promise<VerifyBody>;
  post: (entries: AttendanceEntry[]) => Promise<AttendanceAnswer>;
  unavailable: (error: unknown) => boolean;
  /** a plain sentence for a request that was refused for another reason */
  describe?: (error: unknown) => string;
  concurrency?: number;
  chunk?: number;
}

/** What sending did. It is applied to the CURRENT log (`applyPatch`), so check-ins made while it ran are untouched. */
export interface SyncPatch {
  done: string[];
  attention: Attention[];
  updates: Array<{ entryId: string; patch: Partial<Omit<Recent, 'id' | 'entryId'>> }>;
  /** candidates the attendance service recorded present (or already had) */
  sent: number;
  /** the connection failed before everything was sent: what is left stays saved */
  stopped: boolean;
}

async function inPool<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++] as T;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
}

/**
 * Sends the saved check-ins, oldest first. A card or roll number is checked again first and recorded present only when it is
 * admitted; it is recorded with the time it was ORIGINALLY made. One candidate saved twice is sent once, with the later time.
 * Anything that is not admitted, or that attendance refuses, becomes a row that needs attention. A lost connection stops the run
 * and leaves what has not been answered saved. Sending the same thing again changes nothing: the service keeps the latest time.
 */
export async function syncPending(entries: readonly Pending[], deps: SyncDeps): Promise<SyncPatch> {
  const patch: SyncPatch = { done: [], attention: [], updates: [], sent: 0, stopped: false };
  const queue = [...entries].sort((a, b) => a.at - b.at);
  const admitted: Array<{ p: Pending; rollNo: string; seat?: string }> = [];
  const describe = (e: unknown): string => deps.describe?.(e) ?? 'This check-in could not be completed.';

  const refuse = (p: Pending, rollNo: string | undefined, reason: string, short: string, tone: 'warn' | 'bad'): void => {
    patch.done.push(p.id);
    patch.attention.push({ id: `${p.id}:${patch.attention.length}`, at: p.at, reason, ...(rollNo ? { rollNo } : {}) });
    patch.updates.push({ entryId: p.id, patch: { text: short, tone, ...(rollNo ? { rollNo } : {}) } });
  };

  let stop = false;
  await inPool(queue, deps.concurrency ?? 4, async (p) => {
    if (stop) return;
    try {
      const body = await deps.verify(p);
      const v = verdictOf(body, entryOf(p));
      if (v.admit && body.rollNo) admitted.push({ p, rollNo: body.rollNo, seat: body.seatNo === undefined ? undefined : String(body.seatNo) });
      else refuse(p, v.rollNo ?? p.rollNo, `${v.reason} Not marked present.`, v.short, v.tone === 'warn' ? 'warn' : 'bad');
    } catch (e) {
      if (deps.unavailable(e)) stop = true;
      else refuse(p, p.rollNo, `${describe(e)} Not marked present.`, 'Not accepted: could not be checked', 'bad');
    }
  });
  if (stop) patch.stopped = true;

  const byRoll = new Map<string, { at: number; ids: string[]; seat?: string }>();
  for (const a of admitted) {
    const g = byRoll.get(a.rollNo);
    if (!g) byRoll.set(a.rollNo, { at: a.p.at, ids: [a.p.id], seat: a.seat });
    else {
      g.at = Math.max(g.at, a.p.at);
      g.ids.push(a.p.id);
    }
  }
  const rolls = [...byRoll.entries()].sort((x, y) => x[1].at - y[1].at);
  const size = Math.max(1, deps.chunk ?? 200);
  for (let i = 0; i < rolls.length; i += size) {
    const part = rolls.slice(i, i + size);
    let answer: AttendanceAnswer;
    try {
      answer = await deps.post(part.map(([rollNo, g]) => ({ rollNo, status: 'PRESENT' as const, recordedAt: new Date(g.at).toISOString() })));
    } catch (e) {
      if (deps.unavailable(e)) {
        patch.stopped = true;
        break;
      }
      for (const [rollNo, g] of part) for (const id of g.ids) refuse({ id, kind: 'roll', rollNo, at: g.at }, rollNo, `${describe(e)} Not marked present.`, 'Not accepted: could not be recorded', 'bad');
      continue;
    }
    part.forEach(([rollNo, g], index) => {
      const r = answer.results[index]?.rollNo === rollNo ? answer.results[index] : answer.results.find((x) => x.rollNo === rollNo);
      if (!r) return;
      const seat = g.seat ? { seat: g.seat } : {};
      for (const id of g.ids) {
        if (r.result === 'APPLIED' || r.result === 'UPDATED') {
          patch.done.push(id);
          patch.updates.push({ entryId: id, patch: { text: 'Marked present', tone: undefined, rollNo, ...seat } });
        } else if (r.result === 'STALE') {
          patch.done.push(id);
          patch.updates.push({ entryId: id, patch: { text: 'Not changed: a newer record was already stored', tone: undefined, rollNo, ...seat } });
        } else {
          refuse({ id, kind: 'roll', rollNo, at: g.at }, rollNo, `${attendanceReason(r.reason)} Not marked present.`, 'Not accepted: attendance refused', 'bad');
        }
      }
      if (r.result === 'APPLIED' || r.result === 'UPDATED') patch.sent += 1;
    });
  }
  return patch;
}

export function applyPatch(log: DeskLog, patch: SyncPatch): DeskLog {
  const done = new Set(patch.done);
  let next: DeskLog = { ...log, pending: log.pending.filter((p) => !done.has(p.id)), attention: [...patch.attention, ...log.attention].slice(0, MAX_ATTENTION) };
  for (const u of patch.updates) next = patchRecent(next, u.entryId, u.patch);
  return next;
}
