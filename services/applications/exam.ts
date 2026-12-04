import { z } from 'zod';
import { EXAM_FACTS } from '@ph/contracts';
import { addDays, isCalendarDate, istInstantMs } from './dates';

export const EXAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
export const DEFAULT_EXAM_DATE = '2026-12-12';
const DAY_MS = 86_400_000;

export interface Issue {
  path: string;
  message: string;
}

export interface ShiftInfo {
  id: number;
  label: string;
  date: string;
  startTime: string;
  endTime: string;
}

export interface ExamConfig {
  examDate: string;
  shifts: ShiftInfo[];
  applicationOpensAt: string;
  applicationClosesAt: string;
  feePaise: number;
  objectionFeePaise: number;
  questionsPerShift: number;
  options: string[];
  marking: { correct: number; wrong: number; blank: number };
}

export interface BuiltExam {
  id: string;
  name: string;
  shortName: string;
  year: number;
  config: ExamConfig;
}

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');
const TimeStr = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24 h, IST)');

export const ShiftInputSchema = z.object({
  id: z.number().int().min(1).max(9),
  label: z.string().min(1).max(40).optional().describe('Defaults to "Shift <id>"'),
  date: DateStr,
  startTime: TimeStr,
  endTime: TimeStr,
});

export const CreateExamBody = z.object({
  id: z.string().regex(EXAM_ID_RE, 'letters, digits, - and _ (max 63 characters)').optional().describe('Defaults to a slug of shortName plus a random suffix'),
  name: z.string().min(2).max(200),
  shortName: z.string().min(2).max(60),
  year: z.number().int().min(2000).max(2100).optional().describe('Defaults to the year of examDate'),
  examDate: DateStr.optional().describe('First exam day, default 2026-12-12'),
  shifts: z.array(ShiftInputSchema).min(1).max(9).optional().describe('Default: S1 examDate 09:30-12:30, S2 examDate 14:30-17:30, S3 examDate+1 09:30-12:30 (IST)'),
  applicationOpensAt: z.string().min(8).max(40).optional().describe('ISO-8601 instant. Default: now on the exam clock'),
  applicationClosesAt: z.string().min(8).max(40).optional().describe('ISO-8601 instant. Default: end of the day (IST) 30 days before examDate'),
  feePaise: z.number().int().min(0).max(100_000_000).optional().describe('Exam fee in paise, default 50000'),
  objectionFeePaise: z.number().int().min(0).max(100_000_000).optional().describe('Fee per answer-key objection in paise, default 10000'),
});
export type CreateExamInput = z.infer<typeof CreateExamBody>;

/* ---------------------------------------------------------------- dates (pure; IST is the board's wall clock) */

export function defaultShifts(examDate: string): ShiftInfo[] {
  return [
    { id: 1, label: 'Shift 1', date: examDate, startTime: '09:30', endTime: '12:30' },
    { id: 2, label: 'Shift 2', date: examDate, startTime: '14:30', endTime: '17:30' },
    { id: 3, label: 'Shift 3', date: addDays(examDate, 1), startTime: '09:30', endTime: '12:30' },
  ];
}

/** Applications close at the end of the day (IST) thirty days before the exam. */
export const defaultClosesAtMs = (examDate: string): number => istInstantMs(addDays(examDate, -30), '23:59:59');

export const firstShiftStartMs = (config: Pick<ExamConfig, 'shifts'>): number => Math.min(...config.shifts.map((s) => istInstantMs(s.date, s.startTime)));

export type WindowState = 'NOT_OPEN' | 'OPEN' | 'CLOSED';
export function windowState(config: Pick<ExamConfig, 'applicationOpensAt' | 'applicationClosesAt'>, nowMs: number): WindowState {
  if (nowMs >= Date.parse(config.applicationClosesAt)) return 'CLOSED';
  if (nowMs < Date.parse(config.applicationOpensAt)) return 'NOT_OPEN';
  return 'OPEN';
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

/**
 * Applies the documented defaults and validates the result. Only an explicit pair of window instants can be rejected as
 * inverted: a defaulted window is accepted as it is (with the brief's default dates it can already be closed today, and a
 * scenario runner moves the exam clock instead of rewriting the dates).
 */
export function buildExam(input: CreateExamInput, nowIso: string, randomSuffix: string): { ok: true; exam: BuiltExam } | { ok: false; issues: Issue[] } {
  const issues: Issue[] = [];
  const examDate = input.examDate ?? (input.shifts ? [...input.shifts].map((s) => s.date).sort()[0]! : DEFAULT_EXAM_DATE);
  if (!isCalendarDate(examDate)) issues.push({ path: 'examDate', message: 'must be a real calendar date' });

  let shifts: ShiftInfo[] = [];
  if (input.shifts) {
    const ids = new Set<number>();
    input.shifts.forEach((s, i) => {
      if (ids.has(s.id)) issues.push({ path: `shifts.${i}.id`, message: 'shift ids must be unique' });
      ids.add(s.id);
      if (!isCalendarDate(s.date)) issues.push({ path: `shifts.${i}.date`, message: 'must be a real calendar date' });
      if (s.endTime <= s.startTime) issues.push({ path: `shifts.${i}.endTime`, message: 'must be after startTime' });
    });
    shifts = [...input.shifts].sort((a, b) => a.id - b.id).map((s) => ({ id: s.id, label: s.label ?? `Shift ${s.id}`, date: s.date, startTime: s.startTime, endTime: s.endTime }));
  } else if (isCalendarDate(examDate)) {
    shifts = defaultShifts(examDate);
  }

  const parseInstant = (path: string, v: string | undefined): number | undefined => {
    if (v === undefined) return undefined;
    const ms = Date.parse(v);
    if (Number.isNaN(ms)) {
      issues.push({ path, message: 'must be an ISO-8601 instant, e.g. 2026-11-12T18:29:59Z' });
      return undefined;
    }
    return ms;
  };
  const opensGiven = parseInstant('applicationOpensAt', input.applicationOpensAt);
  const closesGiven = parseInstant('applicationClosesAt', input.applicationClosesAt);
  if (opensGiven !== undefined && closesGiven !== undefined && closesGiven <= opensGiven) {
    issues.push({ path: 'applicationClosesAt', message: 'must be after applicationOpensAt' });
  }
  if (issues.length > 0) return { ok: false, issues };

  const closesMs = closesGiven ?? defaultClosesAtMs(examDate);
  // "open now-ish": the exam clock's now, but never later than a day before the close so the pair stays well-formed
  const opensMs = opensGiven ?? Math.min(Date.parse(nowIso), closesMs - DAY_MS);
  const id = input.id ?? `${slugify(input.shortName) || 'exam'}-${randomSuffix}`;
  return {
    ok: true,
    exam: {
      id,
      name: input.name.trim(),
      shortName: input.shortName.trim(),
      year: input.year ?? Number(examDate.slice(0, 4)),
      config: {
        examDate,
        shifts,
        applicationOpensAt: new Date(opensMs).toISOString(),
        applicationClosesAt: new Date(closesMs).toISOString(),
        feePaise: input.feePaise ?? EXAM_FACTS.feePaise,
        objectionFeePaise: input.objectionFeePaise ?? EXAM_FACTS.objectionFeePaise,
        questionsPerShift: EXAM_FACTS.questionsPerShift,
        options: [...EXAM_FACTS.options],
        marking: { ...EXAM_FACTS.marking },
      },
    },
  };
}

/** The exact payload `exam.created` carries (the contract schema is the authority; this just selects the fields). */
export function examCreatedPayload(e: BuiltExam) {
  const c = e.config;
  return {
    name: e.name,
    shortName: e.shortName,
    year: e.year,
    shifts: c.shifts,
    applicationOpensAt: c.applicationOpensAt,
    applicationClosesAt: c.applicationClosesAt,
    feePaise: c.feePaise,
    objectionFeePaise: c.objectionFeePaise,
    questionsPerShift: c.questionsPerShift,
    options: c.options,
    marking: c.marking,
  };
}
