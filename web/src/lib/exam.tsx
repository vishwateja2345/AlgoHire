import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { EXAM_KEY, api } from './api';
import { asArray, isObj, num } from './extract';
import { useQuery } from './hooks';

export interface ShiftInfo {
  id: number;
  label: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM IST */
  startTime: string;
  endTime: string;
}

export interface Exam {
  id: string;
  name: string;
  shortName: string;
  year: number;
  shifts: ShiftInfo[];
  applicationOpensAt?: string;
  applicationClosesAt?: string;
  feePaise: number;
  objectionFeePaise: number;
  questionsPerShift: number;
  options: string[];
}

/** The applications service stores the exam config next to the exam row; accept both a flat and a nested shape. */
export function normaliseExam(raw: unknown): Exam | null {
  if (!isObj(raw)) return null;
  const cfg: Record<string, any> = { ...raw, ...(isObj(raw.config) ? raw.config : {}) };
  const id = String(raw.id ?? raw.examId ?? raw.exam_id ?? '');
  if (!id) return null;
  const shifts: ShiftInfo[] = asArray<any>(cfg.shifts).map((s, i) => ({
    id: num(s.id) ?? i + 1,
    label: String(s.label ?? `Shift ${i + 1}`),
    date: String(s.date ?? ''),
    startTime: String(s.startTime ?? s.start ?? ''),
    endTime: String(s.endTime ?? s.end ?? ''),
  }));
  return {
    id,
    name: String(cfg.name ?? id),
    shortName: String(cfg.shortName ?? cfg.short_name ?? cfg.name ?? id),
    year: num(cfg.year) ?? new Date().getFullYear(),
    shifts,
    applicationOpensAt: cfg.applicationOpensAt ?? cfg.application_opens_at,
    applicationClosesAt: cfg.applicationClosesAt ?? cfg.application_closes_at,
    feePaise: num(cfg.feePaise ?? cfg.fee_paise) ?? 50_000,
    objectionFeePaise: num(cfg.objectionFeePaise ?? cfg.objection_fee_paise) ?? 10_000,
    questionsPerShift: num(cfg.questionsPerShift ?? cfg.questions_per_shift) ?? 150,
    options: asArray<string>(cfg.options).length ? asArray<string>(cfg.options) : ['A', 'B', 'C', 'D'],
  };
}

interface ExamCtx {
  exams: Exam[];
  exam: Exam | null;
  examId: string | null;
  setExamId: (id: string) => void;
  loading: boolean;
  error: unknown;
  reload: () => Promise<void>;
  createExam: (body: Record<string, unknown>) => Promise<string | null>;
}

/** The examination the demo seed creates (README); it is the default choice when it exists. */
const DEMO_EXAM_ID = 'ssrb-demo';

const Ctx = createContext<ExamCtx | null>(null);

function remembered(): string | null {
  try {
    return localStorage.getItem(EXAM_KEY);
  } catch {
    return null;
  }
}

export function ExamProvider({ children }: { children: ReactNode }) {
  const q = useQuery<Exam[]>(async (signal) => asArray<unknown>(await api('/api/v1/exams?limit=100', { signal }), 'exams').map(normaliseExam).filter((e): e is Exam => !!e), []);
  const [chosen, setChosen] = useState<string | null>(remembered);
  const location = useLocation();
  const navigate = useNavigate();
  const requested = new URLSearchParams(location.search).get('exam');
  const exams = q.data ?? [];
  // A bookmark names a specific examination. Never operate on another exam if that id is unavailable.
  const preferred = requested || chosen;
  const matches = preferred && exams.some((entry) => entry.id === preferred);
  // with nothing chosen yet the demonstration examination comes first, so a visitor lands on the data the demo accounts own
  const fallback = exams.find((entry) => entry.id === DEMO_EXAM_ID) ?? exams[0];
  const examId = preferred && (matches || !q.data) ? preferred : requested ? null : fallback?.id ?? null;
  const exam = exams.find((entry) => entry.id === examId) ?? null;

  useEffect(() => {
    if (!exam) return;
    setChosen(exam.id);
    try {
      localStorage.setItem(EXAM_KEY, exam.id);
    } catch { /* selection still works without storage */ }
  }, [exam]);

  const setExamId = useCallback((id: string) => {
    const search = new URLSearchParams(location.search);
    search.set('exam', id);
    search.delete('trace');
    navigate({ pathname: location.pathname, search: search.toString(), hash: location.hash === '#trace' ? '' : location.hash }, { preventScrollReset: true });
  }, [location.pathname, location.search, location.hash, navigate]);

  const createExam = useCallback(
    async (body: Record<string, unknown>): Promise<string | null> => {
      const before = new Set(exams.map((e) => e.id));
      const r = await api('/api/v1/exams', { body });
      const id: string | null = r?.id ?? r?.examId ?? r?.exam?.id ?? (typeof body.id === 'string' ? body.id : null);
      await q.reload();
      if (id) setExamId(id);
      else {
        const list = asArray<unknown>(await api('/api/v1/exams'), 'exams').map(normaliseExam).filter((e): e is Exam => !!e);
        const fresh = list.find((e) => !before.has(e.id));
        if (fresh) setExamId(fresh.id);
        return fresh?.id ?? null;
      }
      return id;
    },
    [exams, q, setExamId],
  );

  const value = useMemo<ExamCtx>(() => ({ exams, exam, examId, setExamId, loading: q.loading, error: q.error, reload: q.reload, createExam }), [exams, exam, examId, setExamId, q.loading, q.error, q.reload, createExam]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useExam(): ExamCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useExam outside ExamProvider');
  return c;
}

/** Exam-scoped API path builder: `ex('/payments/me')` -> `/api/v1/exams/<id>/payments/me` (null until an exam is known). */
export function useExamPath(): (suffix: string) => string | null {
  const { examId } = useExam();
  return useCallback((suffix: string) => (examId ? `/api/v1/exams/${encodeURIComponent(examId)}${suffix}` : null), [examId]);
}

export function shiftOf(exam: Exam | null, id: number | undefined | null): ShiftInfo | undefined {
  return exam?.shifts.find((s) => s.id === id);
}
