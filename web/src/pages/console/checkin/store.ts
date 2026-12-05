/* The device side of the check-in desk: whether the connection is there, the exam's own clock, and the log of check-ins that survives a reload. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../lib/api';
import { emptyLog, measureOffset, parseLog } from '../../../lib/checkin';
import type { DeskLog } from '../../../lib/checkin';

export const newId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);
  return online;
}

const clockKey = (examId: string): string => `ph.checkin.clock.${examId}`;

/**
 * The exam's own clock as this device sees it. The difference to the device clock is measured when the desk opens and then every
 * minute; the last one keeps being used while the connection is gone and after a reload, so a check-in made offline still carries
 * exam time. `known` is false only when it has never been measured: then the device clock stands in.
 */
export function useExamClock(examId: string | null): { now: () => number; known: boolean } {
  const offset = useRef<number | null>(null);
  const [known, setKnown] = useState(false);
  useEffect(() => {
    if (!examId) return;
    let dead = false;
    try {
      const raw = localStorage.getItem(clockKey(examId));
      const saved = raw === null ? Number.NaN : Number(raw);
      if (Number.isFinite(saved)) {
        offset.current = saved;
        setKnown(true);
      }
    } catch {
      /* private mode: measured again below */
    }
    const measure = async (): Promise<void> => {
      if (document.hidden || navigator.onLine === false) return;
      const sentAt = Date.now();
      try {
        const e = await api<{ now?: string }>(`/api/v1/exams/${encodeURIComponent(examId)}`, { anonymous: true });
        const measured = measureOffset(e?.now, sentAt, Date.now());
        if (dead || measured === null) return;
        offset.current = measured;
        setKnown(true);
        try {
          localStorage.setItem(clockKey(examId), String(measured));
        } catch {
          /* private mode */
        }
      } catch {
        /* keep the last offset */
      }
    };
    void measure();
    const id = window.setInterval(() => void measure(), 60_000);
    return () => {
      dead = true;
      window.clearInterval(id);
    };
  }, [examId]);
  const now = useCallback(() => Date.now() + (offset.current ?? 0), []);
  return { now, known };
}

/** The saved check-ins of one centre on this device. `update` receives the CURRENT log (also inside a callback that ran later) and saves at once. */
export function useDeskLog(key: string): { log: DeskLog; ref: { readonly current: DeskLog }; update: (f: (l: DeskLog) => DeskLog) => void } {
  const read = useCallback((): DeskLog => {
    try {
      return parseLog(localStorage.getItem(key));
    } catch {
      return emptyLog();
    }
  }, [key]);
  const [log, setLog] = useState<DeskLog>(read);
  const ref = useRef(log);
  useEffect(() => {
    const fresh = read();
    ref.current = fresh;
    setLog(fresh);
  }, [read]);
  const update = useCallback(
    (f: (l: DeskLog) => DeskLog) => {
      const next = f(ref.current);
      ref.current = next;
      setLog(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* storage full or private mode: the log stays in memory for this visit */
      }
    },
    [key],
  );
  // a second tab of the same desk changes the same log
  useEffect(() => {
    const onStorage = (e: StorageEvent): void => {
      if (e.key !== key) return;
      const fresh = parseLog(e.newValue);
      ref.current = fresh;
      setLog(fresh);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);
  return { log, ref, update };
}
