/* One place that polls the ops API and shares the result with every panel, so the rail, the services grid and the queues
   always show the same moment, and one failing endpoint only dims its own panel. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, apiFull, serverNow } from '../../../lib/api';
import type { Exam } from '../../../lib/exam';
import { useExam } from '../../../lib/exam';
import { fmtDur } from '../../../lib/format';
import { useApi, usePoll, useStored } from '../../../lib/hooks';
import type { Query } from '../../../lib/hooks';
import { useSession } from '../../../lib/session';
import { QUEUE_META, consumerOf } from './queues-meta';
import type { StageId } from './stages';
import type { ClockResp, ConsumerRow, ConsumersResp, InvResp, ProbeRow, QueuesResp, ServicesResp } from './types';

type Loose = Record<string, any>;

/* ------------------------------------------------------------------ calling the ops API without throwing */
export interface OpsResult<T = unknown> {
  ok: boolean;
  status: number;
  traceId?: string;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

export async function ops<T = unknown>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<OpsResult<T>> {
  try {
    const r = await apiFull<T>(path, { method, body: method === 'GET' ? undefined : (body ?? {}) });
    return { ok: true, status: r.status, traceId: r.traceId, data: r.data };
  } catch (e) {
    if (e instanceof ApiError) return { ok: false, status: e.status, traceId: e.traceId, error: { code: e.code, message: e.message, details: e.details } };
    return { ok: false, status: 0, error: { code: 'ERROR', message: e instanceof Error ? e.message : String(e) } };
  }
}

/* ------------------------------------------------------------------ audit trail of what this console did */
export interface ActionEntry {
  id: number;
  at: number;
  actor: string;
  target: string;
  action: string;
  reason?: string;
  ok: boolean;
  status: number;
  summary: string;
  traceId?: string;
  body?: unknown;
}
export type ActionInput = Omit<ActionEntry, 'id' | 'at' | 'actor'>;

const ACTIONS_KEY = 'ph.ctl.actions';
function loadActions(): ActionEntry[] {
  try {
    const raw = sessionStorage.getItem(ACTIONS_KEY);
    return raw ? (JSON.parse(raw) as ActionEntry[]) : [];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ what we saw happen to each component */
export type CompState = 'up' | 'paused' | 'down';
export interface CompView {
  name: string;
  kind: ProbeRow['kind'];
  state: CompState;
  ms: number;
  role?: string;
  instance?: string;
  error?: string;
  /** when this page first saw the component in its present state */
  since: number;
  lastOkAt: number | null;
  /** it was red or paused and is answering again */
  recovered?: { at: number; afterMs: number };
}
export interface HealthEvent {
  id: number;
  at: number;
  name: string;
  tone: 'ok' | 'warn' | 'bad';
  text: string;
}

/* ------------------------------------------------------------------ invariants run */
export interface InvRun {
  result: InvResp | null;
  at: number | null;
  ms: number | null;
  running: boolean;
  error: unknown;
  traceId?: string;
  auto: boolean;
  setAuto: (b: boolean) => void;
  run: () => Promise<void>;
}

export interface Ctl {
  examId: string | null;
  exam: Exam | null;
  isAdmin: boolean;
  actor: string;
  services: Query<ServicesResp>;
  consumers: Query<ConsumersResp>;
  queues: Query<QueuesResp>;
  overview: Query<Loose>;
  clock: Query<ClockResp>;
  departments: Query<Loose>;
  comps: CompView[];
  health: HealthEvent[];
  actions: ActionEntry[];
  record: (a: ActionInput) => ActionEntry;
  perform: <T>(spec: { target: string; action: string; reason?: string; method: 'GET' | 'POST' | 'PUT'; path: string; body?: unknown; summary?: (d: T) => string }) => Promise<OpsResult<T>>;
  focus: StageId | null;
  setFocus: (s: StageId | null) => void;
  selected: string | null;
  select: (name: string | null) => void;
  inv: InvRun;
  /** refetch everything now (after an action that changes the world) */
  refreshAll: () => void;
}

const CtlContext = createContext<Ctl | null>(null);
const TickContext = createContext<number>(0);

export const useControl = (): Ctl => {
  const c = useContext(CtlContext);
  if (!c) throw new Error('useControl outside ControlProvider');
  return c;
};
/** server-adjusted "now", re-rendered every second (only the components that call it re-render) */
export const useTick = (): number => useContext(TickContext);

/* a replica that has not announced itself for this long is gone (it announces every 10 s) */
export const LIVE_WITHIN_MS = 25_000;

export function ControlProvider({ children }: { children: ReactNode }) {
  const { examId, exam } = useExam();
  const { session } = useSession();
  const isAdmin = session?.role === 'admin';
  const actor = session?.name ?? session?.role ?? 'operator';
  const enc = examId ? encodeURIComponent(examId) : null;

  const services = useStableQuery(useApi<ServicesResp>('/api/v1/ops/services', { pollMs: 3000 }));
  const consumers = useStableQuery(useApi<ConsumersResp>('/api/v1/ops/consumers', { pollMs: 5000 }));
  const queues = useStableQuery(useApi<QueuesResp>('/api/v1/ops/queues', { pollMs: 3000 }));
  const overview = useStableQuery(useApi<Loose>(enc ? `/api/v1/ops/overview?examId=${enc}` : null, { pollMs: 6000 }));
  const clock = useStableQuery(useApi<ClockResp>(enc ? `/api/v1/ops/clock?examId=${enc}` : null, { pollMs: 2000 }));
  const departments = useStableQuery(useApi<Loose>(enc ? `/api/v1/exams/${enc}/departments` : null, { pollMs: 10_000 }));

  /* ---------------------------------------------- action log */
  const [actions, setActions] = useState<ActionEntry[]>(loadActions);
  const seq = useRef(actions.reduce((m, a) => Math.max(m, a.id), 0));
  const record = useCallback(
    (a: ActionInput): ActionEntry => {
      const entry: ActionEntry = { ...a, id: ++seq.current, at: Date.now(), actor };
      setActions((xs) => {
        const next = [entry, ...xs].slice(0, 60);
        try {
          sessionStorage.setItem(ACTIONS_KEY, JSON.stringify(next));
        } catch {
          /* private mode */
        }
        return next;
      });
      return entry;
    },
    [actor],
  );

  const refreshAll = useCallback(() => {
    void services.reload();
    void consumers.reload();
    void queues.reload();
    void overview.reload();
    void clock.reload();
    void departments.reload();
  }, [services, consumers, queues, overview, clock, departments]);
  const refreshRef = useRef(refreshAll);
  refreshRef.current = refreshAll;

  const perform = useCallback<Ctl['perform']>(
    async (spec) => {
      const r = await ops<any>(spec.method, spec.path, spec.body);
      record({
        target: spec.target,
        action: spec.action,
        reason: spec.reason,
        ok: r.ok,
        status: r.status,
        traceId: r.traceId,
        summary: r.ok ? (spec.summary ? spec.summary(r.data) : `${r.status} OK`) : `${r.status} ${r.error?.code ?? ''}: ${r.error?.message ?? ''}`.trim(),
        body: r.ok ? r.data : r.error,
      });
      return r;
    },
    [record],
  );

  /* ---------------------------------------------- what happened to each component, as seen from here */
  const [comps, setComps] = useState<CompView[]>([]);
  const [health, setHealth] = useState<HealthEvent[]>([]);
  const track = useRef(new Map<string, CompView>());
  const healthSeq = useRef(0);
  useEffect(() => {
    const rows = services.data?.services;
    if (!rows) return;
    const t = Date.now();
    const map = track.current;
    const events: HealthEvent[] = [];
    const note = (name: string, tone: HealthEvent['tone'], text: string) => events.push({ id: ++healthSeq.current, at: t, name, tone, text });
    const next = rows.map((r): CompView => {
      const state: CompState = r.ok ? 'up' : r.status === 'paused' ? 'paused' : 'down';
      const prev = map.get(r.name);
      let v: CompView;
      if (!prev) {
        v = { name: r.name, kind: r.kind, state, ms: r.ms, role: r.role, instance: r.instance, error: r.error, since: t, lastOkAt: r.ok ? t : null };
      } else if (prev.state === state) {
        v = { ...prev, kind: r.kind, ms: r.ms, role: r.role ?? prev.role, instance: r.instance ?? prev.instance, error: r.error, lastOkAt: r.ok ? t : prev.lastOkAt, recovered: prev.recovered && t - prev.recovered.at < 150_000 ? prev.recovered : undefined };
      } else {
        v = { ...prev, state, ms: r.ms, role: r.role ?? prev.role, instance: r.instance ?? prev.instance, error: r.error, since: t, lastOkAt: r.ok ? t : prev.lastOkAt, recovered: undefined };
        if (state === 'up') {
          v.recovered = { at: t, afterMs: t - prev.since };
          note(r.name, 'ok', `${r.name} is answering again after ${fmtDur((t - prev.since) / 1000)}`);
        } else if (state === 'paused') note(r.name, 'warn', `${r.name} is paused: it answers 503 and has stopped consuming`);
        else note(r.name, 'bad', `${r.name} stopped answering${r.error ? ` (${r.error})` : ''}`);
      }
      map.set(r.name, v);
      return v;
    });
    setComps(next);
    if (events.length) setHealth((h) => [...events, ...h].slice(0, 40));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [services.updatedAt]);

  /* ---------------------------------------------- shared selection */
  const [focus, setFocus] = useState<StageId | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const select = useCallback((name: string | null) => setSelected(name), []);

  /* ---------------------------------------------- invariants */
  const [auto, setAuto] = useStored<boolean>('ph.ctl.autoinv', false);
  const [result, setResult] = useState<InvResp | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const [ms, setMs] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const [traceId, setTraceId] = useState<string | undefined>(undefined);
  const busy = useRef(false);
  const examRef = useRef(examId);
  examRef.current = examId;
  const run = useCallback(async () => {
    const id = examRef.current;
    if (!id || busy.current) return;
    busy.current = true;
    setRunning(true);
    const t0 = performance.now();
    try {
      const r = await apiFull<InvResp>(`/api/v1/ops/invariants?examId=${encodeURIComponent(id)}`);
      if (examRef.current !== id) return;
      setResult(r.data);
      setAt(Date.now());
      setMs(Math.round(performance.now() - t0));
      setError(undefined);
      setTraceId(r.traceId);
    } catch (e) {
      setError(e);
      if (e instanceof ApiError) setTraceId(e.traceId);
    } finally {
      busy.current = false;
      setRunning(false);
    }
  }, []);
  usePoll(run, auto && examId ? 10_000 : null);
  // turning auto-check on runs one check at once instead of after the first ten seconds
  useEffect(() => {
    if (auto && examId) void run();
  }, [auto, examId, run]);
  useEffect(() => {
    // a different exam is a different set of checks
    setResult(null);
    setAt(null);
    setMs(null);
    setError(undefined);
    setFocus(null);
  }, [examId]);
  const inv = useMemo<InvRun>(() => ({ result, at, ms, running, error, traceId, auto, setAuto, run }), [result, at, ms, running, error, traceId, auto, setAuto, run]);

  const value = useMemo<Ctl>(
    () => ({ examId, exam, isAdmin, actor, services, consumers, queues, overview, clock, departments, comps, health, actions, record, perform, focus, setFocus, selected, select, inv, refreshAll }),
    [examId, exam, isAdmin, actor, services, consumers, queues, overview, clock, departments, comps, health, actions, record, perform, focus, selected, select, inv, refreshAll],
  );
  return (
    <CtlContext.Provider value={value}>
      <Ticker>{children}</Ticker>
    </CtlContext.Provider>
  );
}

/** the one-second heartbeat for clocks and "12 s ago" labels; its state lives here so the provider itself does not re-render */
function Ticker({ children }: { children: ReactNode }) {
  const [tick, setTick] = useState(serverNow());
  useEffect(() => {
    const id = window.setInterval(() => setTick(serverNow()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return <TickContext.Provider value={tick}>{children}</TickContext.Provider>;
}

/** a poll that did not change keeps the same object, so panels that read it do not re-render */
function useStableQuery<T>(q: Query<T>): Query<T> {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => q, [q.data, q.error, q.loading, q.refreshing, q.updatedAt, q.reload]);
}

/* ------------------------------------------------------------------ derived lookups shared by panels */
export interface ReplicaInfo {
  /** consumers announcing themselves right now, by instance */
  live: ConsumerRow[];
  /** announced once, not for a while: a process that was killed, still listed until its entry expires */
  stale: ConsumerRow[];
  instances: string[];
}

/**
 * The consumers a component runs (by the queues it owns), split into live replicas and ghosts of dead ones.
 * RabbitMQ knows at once how many consumers a queue really has; the presence registry (which also names them) keeps a killed
 * process for 45 s. So per queue the newest `consumers` announcements are live and older ones are stale. Without queue
 * statistics, an announcement older than 25 s counts as stale.
 */
export function consumersOf(name: string, rows: ConsumerRow[] | undefined, now: number, attached?: Map<string, number>): ReplicaInfo {
  const queues = QUEUE_META.filter((m) => consumerOf(m) === name).map((m) => m.name);
  const live: ConsumerRow[] = [];
  const stale: ConsumerRow[] = [];
  for (const q of queues) {
    const list = (rows ?? []).filter((r) => r.queue === q).sort((a, b) => b.at - a.at);
    const n = attached?.get(q);
    if (n !== undefined) {
      live.push(...list.slice(0, n));
      stale.push(...list.slice(n));
    } else {
      live.push(...list.filter((r) => now - r.at <= LIVE_WITHIN_MS));
      stale.push(...list.filter((r) => now - r.at > LIVE_WITHIN_MS));
    }
  }
  return { live, stale, instances: [...new Set(live.map((r) => r.instance))] };
}

/** queue name -> consumers attached, from the queue statistics */
export function attachedOf(queues: QueuesResp | undefined): Map<string, number> | undefined {
  if (!queues) return undefined;
  return new Map(queues.queues.filter((q) => q.kind === 'main').map((q) => [q.name, q.consumers]));
}
