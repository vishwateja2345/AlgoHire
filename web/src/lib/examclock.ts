import { useEffect } from 'react';
import { api, noteExamNow } from './api';
import { useExamPath } from './exam';
import { useApi, useNow } from './hooks';

/**
 * "Now" on the examination's own clock. Deadlines (application window, objection window, shift start, the announced minute of a result)
 * are judged by the servers against that clock, which an operator can move in a rehearsal, so a countdown that used this device's clock
 * (or even the web server's wall clock) could disagree with what the servers will do. The exam answers with `now`;
 * we keep the difference to this device and tick locally. Falls back to the server-adjusted wall clock when an answer carries no `now`.
 */
export function useExamClock(tickMs = 1000): number {
  const ex = useExamPath();
  const q = useApi<{ now?: string }>(ex(''), { anonymous: true, pollMs: 60_000 });
  const wall = useNow(tickMs);
  const offset = q.data?.now && q.updatedAt ? Date.parse(q.data.now) - q.updatedAt : Number.NaN;
  return Number.isFinite(offset) ? Date.now() + offset : wall;
}

/**
 * Keep the console's relative times ("4 min ago", countdowns) on the examination's own clock: ask the exam for `now` once and then every 30 s.
 * The exam answers it to anyone, so this works for every desk (the ops clock is for the operator only).
 */
export function useExamClockSync(examId: string | null): void {
  useEffect(() => {
    if (!examId) return;
    let dead = false;
    const read = () =>
      api<{ now?: string }>(`/api/v1/exams/${encodeURIComponent(examId)}`, { anonymous: true })
        .then((r) => {
          if (!dead) noteExamNow(r?.now);
        })
        .catch(() => undefined);
    void read();
    const id = window.setInterval(() => {
      if (!document.hidden) void read();
    }, 30_000);
    return () => {
      dead = true;
      window.clearInterval(id);
    };
  }, [examId]);
}
