/* What needs a person's attention, in one place: the headline under the page title, the "Needs attention" list, the stage table.
   Everything is worded in plain language (labels.ts); a problem is red, a warning amber, and a healthy system says nothing. */
import { useMemo } from 'react';
import { ApiError } from '../../../lib/api';
import { fmtCount, plural } from '../../../lib/format';
import { queueLabel, serviceLabel } from '../../../lib/labels';
import { DESKS, desksFor } from '../../../lib/reference';
import { useSession } from '../../../lib/session';
import { SLOW_MS, useControl, useTick } from './data';
import type { CompView } from './data';
import { evaluateInvariants, stageViews } from './derive';
import type { StageView, Tone } from './derive';
import { consumerOf, mainQueueOf, queueMeta } from './queues-meta';
import { stageById } from './stages';
import type { StageId } from './stages';

export type TabId = 'overview' | 'components' | 'queues' | 'checks' | 'tools';
export type Level = 'bad' | 'warn';

/** the next step: a tab of this page, or another desk */
export interface NextStep {
  label: string;
  tab?: TabId;
  to?: string;
}
export interface AttentionItem {
  id: string;
  level: Level;
  /** the thing, then what is wrong with it: "Admit card generation" + "is not responding" */
  what: string;
  why: string;
  next?: NextStep;
}

/* ------------------------------------------------------------------ stages */
export type StageRow = StageView & { note?: string };
const rank: Record<Tone, number> = { idle: 0, ok: 1, work: 2, warn: 3, bad: 4 };

/** what the stage's own data says, made worse (never better) by the health of the components that do its work */
function withHealth(v: StageView, comps: CompView[]): StageRow {
  const def = stageById(v.id);
  let out: StageRow = v;
  for (const name of def?.components ?? []) {
    const c = comps.find((x) => x.name === name);
    if (!c || c.state === 'up') continue;
    const core = c.kind !== 'simulator';
    const tone: Tone = c.state !== 'paused' && core ? 'bad' : 'warn';
    const note = `${serviceLabel(name)} ${c.state === 'down' ? 'is not responding' : c.state === 'unready' ? 'failed its readiness check' : 'is paused'}`;
    if (rank[tone] > rank[out.tone]) out = { ...out, tone, tag: c.state === 'paused' ? 'PAUSED' : c.state === 'unready' || !core ? 'DEGRADED' : 'UNREACHABLE', note };
    else if (!out.note) out = { ...out, note };
  }
  return out;
}

export function useStages(): StageRow[] {
  const { overview, departments, exam, comps, services } = useControl();
  const { session } = useSession();
  const denied = !departmentAccess(session?.role) || (departments.error instanceof ApiError && (departments.error.status === 403 || departments.error.status === 401));
  const loading = departments.data === undefined && !departments.error;
  return useMemo(() => {
    const now = Date.parse(overview.data?.clock?.now ?? '') || Date.now();
    return stageViews(overview.data, denied || loading ? { departments: [] } : departments.data, exam, now).map((v) => {
      if (v.id === 'departments' && denied) return { ...v, tone: 'idle' as Tone, tag: 'RESTRICTED', value: 'Not shown', unit: 'for your role', lines: [] };
      if (v.id === 'departments' && loading) return { ...v, tone: 'idle' as Tone, tag: '…', value: 'Reading…', unit: '', lines: [] };
      if (overview.error && !overview.data && v.id !== 'departments') return { ...v, tone: 'idle', tag: 'UNAVAILABLE', value: 'Unavailable', unit: '', lines: [] };
      return withHealth(v, services.error ? [] : comps);
    });
  }, [overview.data, overview.error, departments.data, denied, loading, exam, comps, services.error]);
}

const STATE_TEXT: Record<string, string> = {
  HEALTHY: 'Working normally',
  WORKING: 'In progress',
  COMPLETE: 'Complete',
  'NOT STARTED': 'Not started',
  'IN PROGRESS': 'In progress',
  'BETWEEN SHIFTS': 'Between shifts',
  'NO SCHEDULE': 'No schedule set',
  SENDING: 'Sending',
  SCHEDULED: 'Scheduled for publication',
  REVIEW: 'Awaiting review',
  LIVE: 'Declared',
  DEGRADED: 'Needs attention',
  DISPUTED: 'Disputes to resolve',
  BLOCKED: 'Blocked',
  FAILING: 'Failing',
  UNREACHABLE: 'Not responding',
  PAUSED: 'Paused',
  RESTRICTED: 'Not shown for your role',
  '…': 'Reading…',
};
export const stateText = (tag: string): string => STATE_TEXT[tag] ?? tag.charAt(0) + tag.slice(1).toLowerCase();
export const levelOf = (tone: Tone): Level | undefined => (tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : undefined);

/** the desk where a problem in a stage is dealt with */
export const STAGE_DESK: Partial<Record<StageId, string>> = { fees: '/console/finance', allocation: '/console/allocation', cards: '/console/cards', exam: '/console/scanning', scanning: '/console/scanning', scoring: '/console/keys', results: '/console/results', notifications: '/console/notifications' };

/* ------------------------------------------------------------------ freshness of what is on screen */
export function useFreshness(): { at: number | null; stale: boolean } {
  const { services, queues, overview, departments, examId } = useControl();
  const { session } = useSession();
  useTick();
  const sources = examId ? [services, queues, overview] : [services, queues];
  if (examId && departmentAccess(session?.role)) sources.push(departments);
  const times = sources.flatMap((s) => s.updatedAt === null ? [] : [s.updatedAt]);
  const at = times.length ? Math.min(...times) : null;
  return { at, stale: sources.some((s) => !!s.error || isOld(s.updatedAt)) };
}

/** Multiple polling intervals can elapse while a tab is suspended or a request is stalled. */
const isOld = (at: number | null) => at !== null && Date.now() - at > 60_000;
const departmentAccess = (role?: string) => ['admin', 'results_officer', 'helpdesk'].includes(role ?? '');

/* ------------------------------------------------------------------ the list and the headline */
export function useAttention(): { items: AttentionItem[]; ready: boolean; level: Level | undefined; sentence: string } {
  const { comps, services, queues, overview, departments, examId, isAdmin, demoMode, inv } = useControl();
  useTick();
  const servicesStale = !!services.error || isOld(services.updatedAt);
  const queuesStale = !!queues.error || isOld(queues.updatedAt);
  const overviewStale = !!overview.error || isOld(overview.updatedAt);
  const { session } = useSession();
  const canReadDepts = departmentAccess(session?.role);
  const deptsStale = canReadDepts && (!!departments.error || isOld(departments.updatedAt));
  const stages = useStages();

  return useMemo(() => {
    const items: AttentionItem[] = [];
    const add = (i: AttentionItem) => items.push(i);
    const toComponents: NextStep = { label: 'Review', tab: 'components' };
    const desks = desksFor(session?.role);

    // a handful of components is named one by one; when many fail at once (a broker outage, a busy machine) it is one thing to look at
    const byState: Record<'down' | 'unready' | 'paused', CompView[]> = { down: [], unready: [], paused: [] };
    const slow: CompView[] = [];
    for (const c of servicesStale ? [] : comps) {
      if (c.state === 'up') {
        if (c.ms >= SLOW_MS) slow.push(c);
      } else byState[c.state].push(c);
    }
    const WHY = { down: 'Not responding', unready: 'Readiness check failed', paused: 'Paused' } as const;
    for (const state of ['down', 'unready', 'paused'] as const) {
      const members = byState[state];
      if (members.length > 3) {
        const level: Level = state !== 'paused' && members.some((c) => c.kind !== 'simulator') ? 'bad' : 'warn';
        add({ id: state, level, what: `${members.length} components`, why: WHY[state], next: toComponents });
        continue;
      }
      for (const c of members) {
        const level: Level = state !== 'paused' && c.kind !== 'simulator' ? 'bad' : 'warn';
        add({ id: `${state}-${c.name}`, level, what: serviceLabel(c.name), why: WHY[state], next: { label: 'Review', to: `/console?tab=components&component=${encodeURIComponent(c.name)}` } });
      }
    }
    if (slow.length === 1) add({ id: 'slow', level: 'warn', what: serviceLabel(slow[0]!.name), why: `Response took ${fmtCount(slow[0]!.ms)} ms`, next: { label: 'Review', to: `/console?tab=components&component=${encodeURIComponent(slow[0]!.name)}` } });
    else if (slow.length > 1) {
      const names = slow.map((c) => serviceLabel(c.name));
      const shown = names.length <= 3 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
      add({ id: 'slow', level: 'warn', what: 'Slow components', why: `${shown} took more than ${fmtCount(SLOW_MS)} ms to answer`, next: toComponents });
    }

    // a queue nobody serves because its component is down or paused is already explained by that component's own item
    const explained = (queue: string): boolean => {
      const meta = queueMeta(queue);
      const owner = meta ? consumerOf(meta) : undefined;
      return !!owner && comps.some((c) => c.name === owner && c.state !== 'up');
    };

    const list = queuesStale ? [] : queues.data?.queues ?? [];
    const dead = new Map<string, number>();
    for (const q of list) if (q.kind === 'dead-letter') dead.set(mainQueueOf(q.name), q.ready + q.unacked);
    const failedIn: Array<{ queue: string; failed: number }> = [];
    for (const q of list.filter((x) => x.kind === 'main')) {
      const failed = dead.get(q.name) ?? 0;
      const waiting = q.ready + q.unacked;
      const to = `/console?tab=queues&queue=${encodeURIComponent(q.name)}`;
      if (failed > 0) failedIn.push({ queue: q.name, failed });
      if (waiting > 0 && q.consumers === 0 && !explained(q.name)) {
        // the older-system fixture is stopped on purpose in the event-versioning demo, so it is a warning, not a failure
        const older = demoMode && q.name === 'q.legacy.cards';
        add({ id: `idle-${q.name}`, level: older ? 'warn' : 'bad', what: queueLabel(q.name), why: `${plural(waiting, 'message')} waiting with no active consumer`, next: { label: 'Review', to } });
      }
    }

    if (failedIn.length > 3) {
      const total = failedIn.reduce((sum, f) => sum + f.failed, 0);
      add({ id: 'failed-many', level: 'bad', what: `${failedIn.length} kinds of work`, why: `${plural(total, 'failed message')} in all`, next: { label: 'Review', tab: 'queues' } });
    } else {
      for (const f of failedIn) add({ id: `failed-${f.queue}`, level: 'bad', what: queueLabel(f.queue), why: plural(f.failed, 'failed message'), next: { label: 'Review', to: `/console?tab=queues&queue=${encodeURIComponent(f.queue)}` } });
    }

    const covered = (id: StageId): boolean => (stageById(id)?.components ?? []).some((n) => comps.some((c) => c.name === n && c.state !== 'up'));
    for (const s of overviewStale ? [] : stages) {
      if (s.id === 'departments' && deptsStale) continue;
      if (s.tone !== 'bad' && s.tone !== 'warn') continue;
      if (s.unreachable && !servicesStale && covered(s.id)) continue;
      if (s.note && !s.lines.some((l) => l.tone)) continue;
      const level: Level = s.tone === 'bad' ? 'bad' : 'warn';
      const path = STAGE_DESK[s.id];
      const desk = path ? DESKS.find((d) => d.to === path) : undefined;
      const next: NextStep | undefined = desk && desks.some((d) => d.to === desk.to) ? { label: `Open ${desk.label}`, to: desk.to } : undefined;
      if (s.unreachable) add({ id: `stage-${s.id}`, level, what: s.label, why: 'Figures unavailable', next: { label: 'Review', tab: 'components' } });
      else {
        const flagged = s.lines.filter((l) => l.tone);
        if (flagged.length) for (const l of flagged) add({ id: `stage-${s.id}-${l.label}`, level: l.tone!, what: s.label, why: /^\d/.test(l.value) ? `${l.value} ${l.label.toLowerCase()}` : `${l.label} ${l.value}`, next });
        else add({ id: `stage-${s.id}`, level, what: s.label, why: stateText(s.tag), next });
      }
    }

    if (inv.result && !inv.error) {
      const ev = evaluateInvariants(inv.result);
      const see: NextStep = { label: 'Review', tab: 'checks' };
      for (const r of ev.rows) if (r.state === 'violated') add({ id: `rule-${r.def.n}`, level: 'bad', what: r.def.title, why: 'Integrity check failed', next: see });
      if (ev.supporting.state === 'violated') add({ id: 'rule-support', level: 'bad', what: 'Supporting integrity check', why: 'Check failed', next: see });
      for (const s of [...ev.summary.unreachable, ...ev.summary.noEndpoint]) add({ id: `unchecked-${s}`, level: 'warn', what: serviceLabel(s), why: 'Evidence unavailable', next: { label: 'Review', tab: 'checks' } });
      if (ev.rows.some((r) => r.state === 'unknown')) add({ id: 'missing-checks', level: 'warn', what: 'Integrity checks', why: 'Evidence incomplete', next: { label: 'Review', tab: 'checks' } });
    }

    if (servicesStale) add({ id: 'read-services', level: 'warn', what: 'Component status', why: 'Latest reading unavailable', next: toComponents });
    if (queuesStale) add({ id: 'read-queues', level: 'warn', what: 'Queue readings', why: 'Latest reading unavailable', next: { label: 'Review', tab: 'queues' } });
    if (!servicesStale && services.data?.services.length === 0) add({ id: 'empty-components', level: 'warn', what: 'The component inventory', why: 'No readings returned', next: toComponents });
    if (!queuesStale && queues.data?.queues.length === 0) add({ id: 'empty-queues', level: 'warn', what: 'Message broker', why: 'No platform queues reported', next: { label: 'Review', tab: 'queues' } });
    if (examId && overviewStale) add({ id: 'read-overview', level: 'warn', what: 'Examination progress', why: 'Latest reading unavailable' });
    if (examId && deptsStale) add({ id: 'read-departments', level: 'warn', what: 'Department deliveries', why: 'Latest reading unavailable' });
    if (inv.error) add({ id: 'read-checks', level: 'warn', what: 'Integrity checks', why: 'Latest run could not finish', next: { label: 'Review', tab: 'checks' } });

    const ready = !!(services.data || services.error) && !!(queues.data || queues.error) && (!examId || (!!(overview.data || overview.error) && (!canReadDepts || !!(departments.data || departments.error))));
    const level: Level | undefined = items.some((i) => i.level === 'bad') ? 'bad' : items.length ? 'warn' : undefined;
    const n = items.length;
    const sentence = n ? `${plural(n, 'thing')} ${n === 1 ? 'needs' : 'need'} attention.` : !ready ? 'Checking the system…' : 'Everything is working.';
    return { items, ready, level, sentence };
  }, [comps, services.data, services.error, servicesStale, queues.data, queues.error, queuesStale, overview.data, overview.error, overviewStale, departments.data, departments.error, deptsStale, canReadDepts, inv.result, inv.error, stages, session?.role, examId, isAdmin, demoMode]);
}
