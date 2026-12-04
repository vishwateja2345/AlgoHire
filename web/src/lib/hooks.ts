import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, apiBlob, serverNow } from './api';
import type { ApiOptions } from './api';

/** Run `fn` every `ms` (not while the tab is hidden, never overlapping itself); catching up as soon as the tab is visible again. */
export function usePoll(fn: () => unknown | Promise<unknown>, ms: number | null | undefined): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!ms || ms <= 0) return;
    let busy = false;
    const tick = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        await ref.current();
      } catch {
        /* the query layer records errors; polling just keeps going */
      } finally {
        busy = false;
      }
    };
    const id = window.setInterval(tick, ms);
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [ms]);
}

export interface Query<T> {
  data: T | undefined;
  error: unknown;
  /** first load, nothing to show yet */
  loading: boolean;
  /** a refetch is in flight (data may be on screen) */
  refreshing: boolean;
  updatedAt: number | null;
  reload: () => Promise<void>;
  /** optimistic local edit */
  mutate: (f: (prev: T | undefined) => T | undefined) => void;
}

export interface QueryOptions<T> {
  enabled?: boolean;
  /** poll interval; a function sees the latest data so polling can speed up, slow down or stop (null) */
  pollMs?: number | null | ((data: T | undefined, error: unknown) => number | null | undefined);
}

/**
 * Stale-while-revalidate data hook. Errors never wipe data already on screen: a panel keeps its last good
 * numbers and says it is reconnecting, so one service going down on purpose never blanks the page.
 */
export function useQuery<T>(fetcher: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[], opts: QueryOptions<T> = {}): Query<T> {
  const enabled = opts.enabled ?? true;
  const [state, setState] = useState<{ data: T | undefined; error: unknown; loading: boolean; refreshing: boolean; updatedAt: number | null }>({
    data: undefined,
    error: undefined,
    loading: enabled,
    refreshing: false,
    updatedAt: null,
  });
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;
  const seq = useRef(0);
  const ctl = useRef<AbortController | null>(null);

  const run = useCallback(async (): Promise<void> => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    const my = ++seq.current;
    setState((s) => ({ ...s, refreshing: true }));
    try {
      const data = await fetchRef.current(c.signal);
      if (my !== seq.current) return;
      setState({ data, error: undefined, loading: false, refreshing: false, updatedAt: Date.now() });
    } catch (e) {
      if (my !== seq.current || (e as { name?: string })?.name === 'AbortError') return;
      setState((s) => ({ ...s, error: e, loading: false, refreshing: false }));
    }
  }, []);

  // a different key (exam, roll number, filter...) starts from a clean slate
  const key = JSON.stringify(deps);
  useEffect(() => {
    if (!enabled) {
      ctl.current?.abort();
      seq.current++;
      setState({ data: undefined, error: undefined, loading: false, refreshing: false, updatedAt: null });
      return;
    }
    setState({ data: undefined, error: undefined, loading: true, refreshing: false, updatedAt: null });
    void run();
    return () => ctl.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  const pollMs = typeof opts.pollMs === 'function' ? opts.pollMs(state.data, state.error) : opts.pollMs;
  usePoll(run, enabled ? pollMs : null);

  const mutate = useCallback((f: (prev: T | undefined) => T | undefined) => setState((s) => ({ ...s, data: f(s.data) })), []);
  return { ...state, reload: run, mutate };
}

/** GET a JSON path (or nothing while `path` is null). */
export function useApi<T = any>(path: string | null, opts: QueryOptions<T> & Pick<ApiOptions, 'anonymous'> = {}): Query<T> {
  return useQuery<T>((signal) => api<T>(path!, { signal, anonymous: opts.anonymous }), [path], { ...opts, enabled: (opts.enabled ?? true) && path !== null });
}

/** Authenticated image/PDF as an object URL (revoked when it changes or the component goes away). */
export function useBlobUrl(path: string | null): { url: string | null; error: unknown; loading: boolean; type?: string } {
  const [s, setS] = useState<{ url: string | null; error: unknown; loading: boolean; type?: string }>({ url: null, error: undefined, loading: !!path });
  useEffect(() => {
    if (!path) {
      setS({ url: null, error: undefined, loading: false });
      return;
    }
    let url: string | null = null;
    let dead = false;
    const c = new AbortController();
    setS({ url: null, error: undefined, loading: true });
    apiBlob(path, { signal: c.signal })
      .then((r) => {
        if (dead) return;
        url = URL.createObjectURL(r.blob);
        setS({ url, error: undefined, loading: false, type: r.type });
      })
      .catch((e) => {
        if (!dead && (e as { name?: string })?.name !== 'AbortError') setS({ url: null, error: e, loading: false });
      });
    return () => {
      dead = true;
      c.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [path]);
  return s;
}

/** Server-adjusted "now" that re-renders every `ms`. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(serverNow());
  useEffect(() => {
    const id = window.setInterval(() => setNow(serverNow()), ms);
    setNow(serverNow());
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}

export function useDocTitle(title: string | null | undefined): void {
  useEffect(() => {
    const prev = document.title;
    if (title) document.title = `${title} · ParikshaHub`;
    return () => {
      document.title = prev;
    };
  }, [title]);
}

/** Persist a small UI preference. */
export function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (next: T) => {
      setV(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* private mode */
      }
    },
    [key],
  );
  return [v, set];
}

/** Stable identity for an object that is rebuilt every render. */
export function useStable<T>(x: T): T {
  const s = JSON.stringify(x);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => x, [s]);
}

/** A promise-returning action with busy/error state (button handlers). */
export function useAction<A extends unknown[], R>(fn: (...a: A) => Promise<R>): { run: (...a: A) => Promise<R | undefined>; busy: boolean; error: unknown; clear: () => void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const ref = useRef(fn);
  ref.current = fn;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const run = useCallback(async (...a: A) => {
    setBusy(true);
    setError(undefined);
    try {
      return await ref.current(...a);
    } catch (e) {
      if (alive.current) setError(e);
      return undefined;
    } finally {
      if (alive.current) setBusy(false);
    }
  }, []);
  return { run, busy, error, clear: () => setError(undefined) };
}
