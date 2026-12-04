import { useMemo } from 'react';
import type { Exam } from './exam';
import { useExam } from './exam';
import { useResultsGate } from './gate';

export type PhaseId = 'soon' | 'apply' | 'cards' | 'exam' | 'keys' | 'results';

export const JOURNEY: Array<{ id: Exclude<PhaseId, 'soon'>; label: string }> = [
  { id: 'apply', label: 'Apply & pay' },
  { id: 'cards', label: 'Admit card' },
  { id: 'exam', label: 'Examination' },
  { id: 'keys', label: 'Key & objections' },
  { id: 'results', label: 'Result' },
];

const at = (date: string, hm: string): number => Date.parse(`${date}T${hm || '00:00'}:00+05:30`);

export interface Span {
  firstStart: number | null;
  lastEnd: number | null;
  days: string[];
}
export function examSpan(exam: Exam | null): Span {
  const sh = (exam?.shifts ?? []).filter((s) => s.date);
  const starts = sh.map((s) => at(s.date, s.startTime)).filter(Number.isFinite);
  const ends = sh.map((s) => at(s.date, s.endTime || s.startTime)).filter(Number.isFinite);
  return { firstStart: starts.length ? Math.min(...starts) : null, lastEnd: ends.length ? Math.max(...ends) : null, days: [...new Set(sh.map((s) => s.date))].sort() };
}

/** Where the examination currently stands, from the exam configuration and the server clock. Used by the hero, the tiles and the date list. */
export function useJourney() {
  const { exam } = useExam();
  const { gate, now, publishMs } = useResultsGate();
  return useMemo(() => {
    const span = examSpan(exam);
    const opens = exam?.applicationOpensAt ? Date.parse(exam.applicationOpensAt) : null;
    const closes = exam?.applicationClosesAt ? Date.parse(exam.applicationClosesAt) : null;
    let phase: PhaseId = 'soon';
    if (gate?.state === 'LIVE') phase = 'results';
    else if (span.lastEnd && now > span.lastEnd) phase = 'keys';
    else if (span.firstStart && now >= span.firstStart - 3 * 3600_000) phase = 'exam';
    else if (closes && now >= closes) phase = 'cards';
    else if (opens && now >= opens) phase = 'apply';
    else if (!opens && !closes) phase = 'apply';
    const step = JOURNEY.findIndex((j) => j.id === phase);
    return { exam, gate, now, publishMs, span, opens, closes, phase, step };
  }, [exam, gate, now, publishMs]);
}
