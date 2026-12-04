/* One place that polls the ops API and shares the result with every panel, so the rail, the services grid and the queues
   always show the same moment, and one failing endpoint only dims its own panel. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, api, apiFull, serverNow } from '../../../lib/api';
import type { Exam } from '../../../lib/exam';
import { useExam } from '../../../lib/exam';
import { fmtDur } from '../../../lib/format';
import { useApi, usePoll, useQuery } from '../../../lib/hooks';
import type { Query } from '../../../lib/hooks';
import { serviceLabel } from '../../../lib/labels';
import { useSession } from '../../../lib/session';
import { QUEUE_META, consumerOf } from './queues-meta';
import type { TabId } from './attention';
import type { StageId } from './stages';
import type { ClockResp, ConsumerRow, ConsumersResp, InvResp, ProbeRow, QueuesResp, ServicesResp, ThroughputResp } from './types';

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
}
export type ActionInput = Omit<ActionEntry, 'id' | 'at' | 'actor'>;

function loadActions(key: string): ActionEntry[] {
  try {
    const raw = sessionStorage.getItem(key);
    const entries = raw ? JSON.parse(raw) : [];
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ what we saw happen to each component */
export type CompState = 'up' | 'unready' | 'paused' | 'down';
/** a health check that took this long counts as "slow" */
export const SLOW_MS = 750;
/** an instance that answered a health check within this long ago is still counted as a running copy */
const COPY_WINDOW_MS = 30_000;

export interface CompView {
  name: string;
  kind: ProbeRow['kind'];
  state: CompState;
  ms: number;
  role?: string;
  instance?: string;
  /** distinct instances that answered a health check lately (a load balancer hands each probe to one copy) */
  copies: number;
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
  demoMode: boolean;
  chaosEnabled: boolean;
  setDiagnosticsOpen: (open: boolean) => void;
  actor: string;
  services: Query<ServicesResp>;
  consumers: Query<ConsumersResp>;
  queues: Query<QueuesResp>;
  overview: Query<Loose>;
  clock: Query<ClockResp>;
  throughput: Query<ThroughputResp>;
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
  refreshAll: () => Promise<void>;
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

export function ControlProvider({ children, tab }: { children: ReactNode; tab: TabId }) {
  const { examId, exam } = useExam();
  const { session } = useSession();
  const isAdmin = session?.role === 'admin';
  const actor = session?.name ?? session?.role ?? 'operator';
  const enc = examId ? encodeURIComponent(examId) : null;

  const config = useApi<{ demoMode: boolean; chaosEnabled: boolean }>('/api/v1/config', { anonymous: true });
  const demoMode = config.data?.demoMode === true;
  const chaosEnabled = config.data?.chaosEnabled === true;
  const canReadDepartments = isAdmin || session?.role === 'helpdesk' || session?.role === 'results_officer';
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  const services = useTimedApi<ServicesResp>('/api/v1/ops/services', 15_000, 12_000);
  const queues = useTimedApi<QueuesResp>('/api/v1/ops/queues', 15_000, 12_000);
  const overview = useTimedApi<Loose>(enc ? `/api/v1/ops/overview?examId=${enc}` : null, 20_000, 15_000);
  const departments = useTimedApi<Loose>(canReadDepartments && enc ? `/api/v1/exams/${enc}/departments` : null, 30_000, 12_000);
  const consumers = useTimedApi<ConsumersResp>(tab === 'components' ? '/api/v1/ops/consumers' : null, 25_000, 20_000);
  const throughput = useTimedApi<ThroughputResp>(diagnosticsOpen ? '/api/v1/ops/throughput?minutes=15' : null, 30_000, 12_000);
  // Every overview snapshot already includes the selected exam's clock.
  const clock = useMemo<Query<ClockResp>>(() => ({
    ...overview, data: overview.data?.clock, mutate: (update) => overview.mutate((current) => current && { ...current, clock: update(current.clock) }),
  }), [overview]);

  const actionsKey = `ph.ctl.actions.${JSON.stringify([session?.sub, examId])}`;
  const [actions, setActions] = useState<ActionEntry[]>(() => loadActions(actionsKey));
  const seq = useRef(actions.reduce((m, a) => Math.max(m, a.id), 0));
  const record = useCallback(
    (a: ActionInput): ActionEntry => {
      const entry: ActionEntry = { ...a, id: ++seq.current, at: Date.now(), actor };
      setActions((xs) => {
        const next = [entry, ...xs].slice(0, 60);
        try {
          sessionStorage.setItem(actionsKey, JSON.stringify(next));
        } catch {
          /* private mode */
        }
        return next;
      });
      return entry;
    },
    [actor, actionsKey],
  );

  const refreshAll = useCallback(async () => {
    const reads = [services.reload(), queues.reload()];
    if (enc) reads.push(overview.reload());
    if (enc && canReadDepartments) reads.push(departments.reload());
    if (tab === 'components') reads.push(consumers.reload());
    if (diagnosticsOpen) reads.push(throughput.reload());
    await Promise.all(reads);
  }, [services, queues, overview, departments, consumers, throughput, enc, canReadDepartments, tab, diagnosticsOpen]);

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
      });
      return r;
    },
    [record],
  );

  /* ---------------------------------------------- what happened to each component, as seen from here */
  const [comps, setComps] = useState<CompView[]>([]);
  const [health, setHealth] = useState<HealthEvent[]>([]);
  const track = useRef(new Map<string, CompView>());
  const seen = useRef(new Map<string, Map<string, number>>());
  const healthSeq = useRef(0);
  useEffect(() => {
    const rows = services.data?.services;
    if (!rows) return;
    const t = Date.now();
    const map = track.current;
    const events: HealthEvent[] = [];
    const note = (name: string, tone: HealthEvent['tone'], text: string) => events.push({ id: ++healthSeq.current, at: t, name, tone, text });
    const next = rows.filter((r) => !r.hostedBy).map((r): CompView => {
      const state: CompState = r.ok ? (r.readiness === 'not-ready' ? 'unready' : 'up') : r.status === 'paused' ? 'paused' : 'down';
      const prev = map.get(r.name);
      const inst = seen.current.get(r.name) ?? new Map<string, number>();
      seen.current.set(r.name, inst);
      // a restarted component is a new process: the old one must not be counted as a second copy
      if (state === 'down') inst.clear();
      if (r.instance && r.ok) inst.set(r.instance, t);
      for (const [k, at] of inst) if (t - at > COPY_WINDOW_MS) inst.delete(k);
      const copies = state === 'down' ? 0 : Math.max(1, inst.size);
      let v: CompView;
      if (!prev) {
        v = { name: r.name, kind: r.kind, state, ms: r.ms, role: r.role, instance: r.instance, copies, error: r.error, since: t, lastOkAt: state === 'up' ? t : null };
      } else if (prev.state === state) {
        v = { ...prev, kind: r.kind, ms: r.ms, role: r.role ?? prev.role, instance: r.instance ?? prev.instance, copies, error: r.error, lastOkAt: state === 'up' ? t : prev.lastOkAt, recovered: prev.recovered && t - prev.recovered.at < 150_000 ? prev.recovered : undefined };
      } else {
        v = { ...prev, state, ms: r.ms, role: r.role ?? prev.role, instance: r.instance ?? prev.instance, copies, error: r.error, since: t, lastOkAt: state === 'up' ? t : prev.lastOkAt, recovered: undefined };
        const label = serviceLabel(r.name);
        if (state === 'up') {
          v.recovered = { at: t, afterMs: t - prev.since };
          note(r.name, 'ok', `${label} is answering again after ${fmtDur((t - prev.since) / 1000)}.`);
        } else if (state === 'paused') note(r.name, 'warn', `${label} is paused: it refuses requests and has stopped taking work.`);
        else if (state === 'unready') note(r.name, 'bad', `${label} is running but cannot serve work.`);
        else note(r.name, 'bad', `${label} stopped answering.`);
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
  const [auto, setAuto] = useState(false);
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
      if (examRef.current !== id) return;
      setError(e);
      if (e instanceof ApiError) setTraceId(e.traceId);
    } finally {
      busy.current = false;
      setRunning(false);
    }
  }, []);
  usePoll(run, auto && examId && tab === 'checks' ? 60_000 : null);
  // turning auto-check on runs one check at once instead of after the first ten seconds
  useEffect(() => {
    if (auto && examId && tab === 'checks') void run();
  }, [auto, examId, run, tab]);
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
    () => ({ examId, exam, isAdmin, demoMode, chaosEnabled, setDiagnosticsOpen, actor, services, consumers, queues, overview, clock, throughput, departments, comps, health, actions, record, perform, focus, setFocus, selected, select, inv, refreshAll }),
    [examId, exam, isAdmin, demoMode, chaosEnabled, actor, services, consumers, queues, overview, clock, throughput, departments, comps, health, actions, record, perform, focus, selected, select, inv, refreshAll],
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

/** like `useApi`, but a request that has not been answered after `timeoutMs` becomes an error instead of hanging (the consumer registry can be slow on a big Redis) */
export function useTimedApi<T>(path: string | null, pollMs: number, timeoutMs: number): Query<T> {
  return useStableQuery(useQuery<T>(
    async (signal) => {
      const own = new AbortController();
      const stop = () => own.abort();
      const timer = window.setTimeout(stop, timeoutMs);
      signal.addEventListener('abort', stop);
      try {
        return await api<T>(path!, { signal: own.signal });
      } catch (e) {
        if ((e as { name?: string })?.name === 'AbortError' && !signal.aborted) throw new ApiError(0, 'TIMEOUT', 'The platform did not answer in time.');
        throw e;
      } finally {
        window.clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
    },
    [path],
    { enabled: path !== null, pollMs },
  ));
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
