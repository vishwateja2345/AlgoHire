/* Turns the raw ops responses into what the panels show: pipeline stage views, and the invariants table. */
import { fmtCount, fmtDayShort, fmtDur, fmtHm, fmtPct } from '../../../lib/format';
import { fmtInr } from '../../../lib/api';
import { isObj, num } from '../../../lib/extract';
import type { Exam } from '../../../lib/exam';
import type { StageId } from './stages';
import { STAGES } from './stages';
import type { InvariantDef } from './invariants-map';
import { EXPECTED_CHECKS, INVARIANTS, invariantOfCheck, ownersOf, serviceOfCheck } from './invariants-map';
import type { InvCheck, InvResp } from './types';

/* ------------------------------------------------------------------ small helpers */
type Bag = Record<string, any>;

/** the message of an `{ error }` placeholder the overview uses for a service that did not answer */
export function errorOf(x: unknown): string | null {
  if (x === undefined || x === null) return 'no answer';
  if (!isObj(x)) return null;
  const e = (x as Bag).error;
  if (e === undefined || e === null) return null;
  if (typeof e === 'string') return e;
  if (isObj(e)) return String(e.message ?? e.code ?? 'error');
  return 'error';
}
const n0 = (x: unknown): number => num(x) ?? 0;
/** money for a narrow cell: ₹44.46 cr, ₹8.2 L, ₹12,500 */
const inrShort = (paise: number): string => {
  const r = paise / 100;
  if (r >= 1e7) return `\u20b9${(r / 1e7).toFixed(2)} cr`;
  if (r >= 1e5) return `\u20b9${(r / 1e5).toFixed(2)} L`;
  return fmtInr(paise);
};
const sumValues = (x: unknown): number => (isObj(x) ? Object.values(x).reduce<number>((s, v) => s + n0(v), 0) : 0);

/* ------------------------------------------------------------------ pipeline stages */
export type Tone = 'ok' | 'work' | 'warn' | 'bad' | 'idle';

export interface StageLine {
  label: string;
  value: string;
  tone?: 'warn' | 'bad';
}
export interface StageView {
  id: StageId;
  label: string;
  tone: Tone;
  /** adjective, never a verb or a button: HEALTHY, WORKING, DEGRADED, FAILING, UNREACHABLE, NOT STARTED ... */
  tag: string;
  value: string;
  unit: string;
  lines: StageLine[];
  /** the service did not answer; the text says why */
  unreachable?: string;
}

const STAGE_LABEL = Object.fromEntries(STAGES.map((s) => [s.id, s.label])) as Record<StageId, string>;
const mk = (id: StageId, tone: Tone, tag: string, value: string, unit: string, lines: StageLine[]): StageView => ({ id, label: STAGE_LABEL[id], tone, tag, value, unit, lines });
const unreachable = (id: StageId, why: string): StageView => ({ ...mk(id, 'bad', 'UNREACHABLE', '\u2014', 'no answer', []), unreachable: why });
const loading = (id: StageId): StageView => mk(id, 'idle', '\u2026', '\u2014', 'loading', []);

function applications(a: Bag | undefined): StageView {
  const e = errorOf(a);
  if (e) return unreachable('applications', e);
  const by = (a!.byStatus ?? {}) as Bag;
  const total = n0(a!.total);
  return mk('applications', total === 0 ? 'idle' : 'ok', total === 0 ? 'NOT STARTED' : 'HEALTHY', fmtCount(n0(by.COMPLETE)), 'complete', [
    { label: 'Awaiting fee', value: fmtCount(n0(by.SUBMITTED)) },
    { label: 'Drafts', value: fmtCount(n0(by.DRAFT)) },
    { label: 'Total', value: fmtCount(total) },
  ]);
}

function fees(a: Bag | undefined): StageView {
  const e = errorOf(a);
  if (e) return unreachable('fees', e);
  const fee = (a!.intents?.byPurposeAndStatus?.EXAM_FEE ?? {}) as Bag;
  const captured = n0(fee.CAPTURED);
  const waived = n0(fee.WAIVED);
  const pending = n0(fee.PENDING) + n0(fee.CREATED);
  const disputed = n0(a!.disputes?.open);
  const none = captured + waived + pending + disputed === 0;
  const tone: Tone = disputed > 0 ? 'warn' : pending > 0 ? 'work' : none ? 'idle' : 'ok';
  const tag = disputed > 0 ? 'DISPUTED' : pending > 0 ? 'WORKING' : none ? 'NOT STARTED' : 'HEALTHY';
  return mk('fees', tone, tag, fmtCount(captured), 'fees captured', [
    { label: 'Net', value: inrShort(n0(a!.ledger?.examFee?.netPaise)) },
    { label: 'Pending', value: fmtCount(pending) },
    { label: 'Disputes', value: fmtCount(disputed), tone: disputed > 0 ? 'warn' : undefined },
  ]);
}

function allocation(a: Bag | undefined): StageView {
  const e = errorOf(a);
  if (e) return unreachable('allocation', e);
  const ap = (a!.applicants ?? {}) as Bag;
  const t = (a!.totals ?? {}) as Bag;
  const centres = n0(t.centres);
  const unallocated = n0(ap.unallocated);
  const unseated = n0(ap.unseated);
  const tone: Tone = centres === 0 ? 'idle' : unallocated > 0 ? 'warn' : unseated > 0 ? 'work' : 'ok';
  const tag = centres === 0 ? 'NOT STARTED' : unallocated > 0 ? 'DEGRADED' : unseated > 0 ? 'WORKING' : 'HEALTHY';
  return mk('allocation', tone, tag, fmtCount(n0(ap.seated)), 'seated', [
    { label: 'Seats used', value: fmtPct(n0(t.utilisation), 1) },
    { label: 'Not seated', value: fmtCount(unseated) },
    { label: 'Unallocated', value: fmtCount(unallocated), tone: unallocated > 0 ? 'bad' : undefined },
  ]);
}

function cards(a: Bag | undefined): StageView {
  const e = errorOf(a);
  if (e) return unreachable('cards', e);
  const c = (a!.cards ?? {}) as Bag;
  const waiting = n0(a!.queued?.waiting);
  const failed = n0(a!.queued?.parkedFailed);
  const live = n0(a!.live);
  const tone: Tone = failed > 0 ? 'bad' : waiting > 0 ? 'work' : live === 0 ? 'idle' : 'ok';
  const tag = failed > 0 ? 'FAILING' : waiting > 0 ? 'WORKING' : live === 0 ? 'NOT STARTED' : 'HEALTHY';
  return mk('cards', tone, tag, fmtCount(n0(c.ISSUED)), 'issued', [
    { label: 'Queued', value: fmtCount(waiting) },
    { label: 'Failed', value: fmtCount(failed), tone: failed > 0 ? 'bad' : undefined },
    { label: 'Replaced', value: fmtCount(n0(c.SUPERSEDED) + n0(c.WITHDRAWN)) },
  ]);
}

const shiftMs = (date: string, hhmm: string): number => Date.parse(`${date}T${hhmm}:00+05:30`);

function exam(scan: Bag | undefined, ex: Exam | null, nowMs: number): StageView {
  const att = errorOf(scan) ? null : ((scan!.attendance ?? {}) as Bag);
  const shifts = (ex?.shifts ?? []).map((s) => ({ s, start: shiftMs(s.date, s.startTime), end: shiftMs(s.date, s.endTime) })).filter((x) => Number.isFinite(x.start) && Number.isFinite(x.end));
  const lines: StageLine[] = [
    { label: 'Present', value: att ? fmtCount(n0(att.present)) : '\u2014' },
    { label: 'Absent', value: att ? fmtCount(n0(att.absent)) : '\u2014' },
  ];
  if (!shifts.length) return mk('exam', 'idle', 'NO SCHEDULE', '\u2014', 'shifts', lines);
  const first = shifts[0]!;
  const last = shifts[shifts.length - 1]!;
  const now = shifts.find((x) => nowMs >= x.start && nowMs < x.end);
  if (now) return mk('exam', 'work', 'IN PROGRESS', now.s.label, 'under way', [{ label: 'Ends in', value: fmtDur((now.end - nowMs) / 1000) }, ...lines]);
  if (nowMs < first.start) return mk('exam', 'idle', 'NOT STARTED', fmtDur((first.start - nowMs) / 1000), 'to the first shift', lines);
  if (nowMs >= last.end) return mk('exam', 'ok', 'COMPLETE', `${shifts.length}`, shifts.length === 1 ? 'shift held' : 'shifts held', lines);
  const next = shifts.find((x) => x.start > nowMs)!;
  return mk('exam', 'work', 'BETWEEN SHIFTS', next.s.label, 'next', [{ label: 'Starts in', value: fmtDur((next.start - nowMs) / 1000) }, ...lines]);
}

function scanning(a: Bag | undefined): StageView {
  const e = errorOf(a);
  if (e) return unreachable('scanning', e);
  const cov = (a!.coverage ?? {}) as Bag;
  const total = n0(a!.sheets?.total);
  const review = sumValues(a!.review?.openByKind);
  const pending = n0(cov.readPending);
  const corrupt = n0(cov.corruptOpen);
  const done = cov.complete === true;
  const tone: Tone = total === 0 && n0(a!.attendance?.present) === 0 ? 'idle' : corrupt > 0 ? 'warn' : review > 0 || pending > 0 ? 'work' : done ? 'ok' : 'work';
  const tag = tone === 'idle' ? 'NOT STARTED' : corrupt > 0 ? 'DEGRADED' : review > 0 || pending > 0 ? 'WORKING' : done ? 'COMPLETE' : 'WORKING';
  return mk('scanning', tone, tag, fmtCount(total), 'sheets stored', [
    { label: 'To read', value: fmtCount(pending) },
    { label: 'In review', value: fmtCount(review), tone: review > 0 ? 'warn' : undefined },
    { label: 'All accounted', value: done ? 'yes' : 'no' },
  ]);
}

function scoring(a: Bag | undefined): StageView {
  const e = errorOf(a);
  if (e) return unreachable('scoring', e);
  const eligible = n0(a!.sheets?.eligible);
  const pending = n0(a!.pendingScoring);
  const latest = num(a!.latestKeyVersion);
  const final = num(a!.finalKeyVersion);
  const tone: Tone = eligible === 0 ? 'idle' : pending > 0 ? 'work' : 'ok';
  const tag = eligible === 0 ? 'NOT STARTED' : pending > 0 ? 'WORKING' : final !== undefined && final === latest ? 'COMPLETE' : 'HEALTHY';
  return mk('scoring', tone, tag, fmtCount(Math.max(0, eligible - pending)), 'scored', [
    { label: 'To score', value: fmtCount(pending) },
    { label: 'Key', value: latest === undefined ? 'none' : `v${latest}${final !== undefined && final === latest ? ' final' : ''}` },
    { label: 'Eligible', value: fmtCount(eligible) },
  ]);
}

function results(r: Bag | undefined, look: Bag | undefined): StageView {
  const e = errorOf(r);
  const gate = (isObj(look) ? look.gate : undefined) as Bag | undefined;
  if (e && !gate) return unreachable('results', e);
  const revisions = Array.isArray(r?.revisions) ? (r!.revisions as unknown[]).length : 0;
  const blockers = Array.isArray(r?.preflight?.blockers) ? (r!.preflight.blockers as unknown[]).length : 0;
  const live = num(r?.liveRevision) ?? (gate?.state === 'LIVE' ? num(gate.revision) : undefined);
  const nothing = n0(r?.inputs?.marks) === 0 && revisions === 0;
  const lines: StageLine[] = [
    { label: 'Revisions', value: fmtCount(revisions) },
    { label: gate?.publishAt ? 'At' : 'Blockers', value: gate?.publishAt ? `${fmtDayShort(gate.publishAt)} ${fmtHm(gate.publishAt)}` : fmtCount(blockers), tone: !gate?.publishAt && blockers > 0 && !nothing ? 'warn' : undefined },
  ];
  if (e) lines.push({ label: 'Pipeline detail', value: 'unreachable', tone: 'bad' });
  if (live !== undefined) return mk('results', 'ok', 'LIVE', `r${live}`, 'live revision', lines);
  if (gate?.state === 'ANNOUNCED') return mk('results', 'work', 'SEALED', 'sealed', 'until the minute', lines);
  if (nothing) return mk('results', 'idle', 'NOT STARTED', '\u2014', 'no revision', lines);
  return mk('results', blockers > 0 ? 'warn' : 'work', blockers > 0 ? 'BLOCKED' : 'WORKING', '\u2014', 'not announced', lines);
}

function notifications(a: Bag | undefined): StageView {
  const e = errorOf(a);
  if (e) return unreachable('notifications', e);
  const by = (a!.notifications?.byState ?? {}) as Bag;
  const total = n0(a!.notifications?.total);
  const campaigns = Array.isArray(a!.campaigns) ? (a!.campaigns as Bag[]) : [];
  const active = campaigns.find((c) => c.state === 'ACTIVE');
  const critical = n0(a!.alerts?.openCritical);
  const pending = n0(by.PENDING);
  const tone: Tone = total === 0 ? 'idle' : critical > 0 ? 'bad' : active ? 'work' : pending > 0 ? 'warn' : 'ok';
  const tag = total === 0 ? 'NOT STARTED' : critical > 0 ? 'FAILING' : active ? 'SENDING' : pending > 0 ? 'DEGRADED' : 'COMPLETE';
  return mk('notifications', tone, tag, fmtCount(n0(by.REACHED)), 'candidates reached', [
    { label: 'Waiting', value: fmtCount(pending), tone: pending > 0 && !active ? 'warn' : undefined },
    { label: 'Campaign', value: active ? 'sending' : campaigns[0] ? String(campaigns[0].state).toLowerCase() : 'none' },
    { label: 'Alerts', value: fmtCount(n0(a!.alerts?.open)), tone: critical > 0 ? 'bad' : undefined },
  ]);
}

function departments(d: Bag | undefined): StageView {
  const e = errorOf(d);
  if (e) return unreachable('departments', e);
  const list = Array.isArray(d!.departments) ? (d!.departments as Bag[]) : [];
  const sum = (k: string) => list.reduce((s, x) => s + n0(x.deliveries?.[k]), 0);
  const delivered = sum('delivered');
  const pending = sum('pending');
  const dead = sum('dead');
  const tone: Tone = list.length === 0 ? 'idle' : dead > 0 ? 'bad' : pending > 0 ? 'work' : delivered > 0 ? 'ok' : 'idle';
  const tag = list.length === 0 ? 'NOT STARTED' : dead > 0 ? 'FAILING' : pending > 0 ? 'WORKING' : delivered > 0 ? 'COMPLETE' : 'NOT STARTED';
  return mk('departments', tone, tag, fmtCount(delivered), 'notifications delivered', [
    { label: 'Waiting', value: fmtCount(pending) },
    { label: 'Dead', value: fmtCount(dead), tone: dead > 0 ? 'bad' : undefined },
    { label: 'Departments', value: fmtCount(list.length) },
  ]);
}

export function stageViews(ov: Bag | undefined, depts: Bag | undefined, ex: Exam | null, nowMs: number): StageView[] {
  if (!ov) return STAGES.map((s) => loading(s.id));
  return [
    applications(ov.applications),
    fees(ov.payments),
    allocation(ov.allocation),
    cards(ov.cards),
    exam(ov.scanning, ex, nowMs),
    scanning(ov.scanning),
    scoring(ov.scoring),
    results(ov.results, ov.lookup),
    notifications(ov.notifications),
    departments(depts),
  ];
}

/* ------------------------------------------------------------------ invariants */
export type InvState = 'holding' | 'violated' | 'unreachable' | 'unknown';
export interface CheckView extends InvCheck {
  service: string;
}
export interface InvRow {
  def: InvariantDef;
  state: InvState;
  checks: CheckView[];
  failed: CheckView[];
  /** unreachable services whose checks would have been evidence for this invariant */
  blockedBy: string[];
}
export interface InvEval {
  rows: InvRow[];
  supporting: { state: InvState; checks: CheckView[]; failed: CheckView[] };
  summary: {
    ran: number;
    passed: number;
    failed: number;
    /** checks of unreachable services that did not run */
    couldNotRun: number;
    unreachable: string[];
    noEndpoint: string[];
    holding: number;
    violated: number;
    unconfirmed: number;
  };
}

export function evaluateInvariants(r: InvResp | null): InvEval {
  const all: CheckView[] = r ? r.services.flatMap((s) => s.checks.map((c) => ({ ...c, service: s.service }))) : [];
  const unreachable = r ? r.services.filter((s) => s.status === 'unreachable').map((s) => s.service) : [];
  const noEndpoint = r ? r.services.filter((s) => s.status === 'no-endpoint').map((s) => s.service) : [];
  const down = new Set([...unreachable, ...noEndpoint]);

  const rows: InvRow[] = INVARIANTS.map((def) => {
    const checks = all.filter((c) => invariantOfCheck(c.id) === def.n);
    const failed = checks.filter((c) => !c.ok);
    const blockedBy = ownersOf(def).filter((s) => down.has(s));
    let state: InvState;
    if (!r) state = 'unknown';
    else if (failed.length) state = 'violated';
    else if (blockedBy.length) state = 'unreachable';
    else if (!checks.length) state = 'unknown';
    else state = 'holding';
    return { def, state, checks, failed, blockedBy };
  });

  const supportingChecks = all.filter((c) => invariantOfCheck(c.id) === null);
  const supportingFailed = supportingChecks.filter((c) => !c.ok);
  const supporting = { checks: supportingChecks, failed: supportingFailed, state: (!r ? 'unknown' : supportingFailed.length ? 'violated' : supportingChecks.length ? 'holding' : 'unknown') as InvState };

  const failed = all.filter((c) => !c.ok).length;
  const couldNotRun = unreachable.reduce((s, svc) => s + (EXPECTED_CHECKS[svc]?.length ?? 0), 0);
  return {
    rows,
    supporting,
    summary: {
      ran: all.length,
      passed: all.length - failed,
      failed,
      couldNotRun,
      unreachable,
      noEndpoint,
      holding: rows.filter((x) => x.state === 'holding').length,
      violated: rows.filter((x) => x.state === 'violated').length,
      unconfirmed: rows.filter((x) => x.state === 'unreachable' || x.state === 'unknown').length,
    },
  };
}

export { serviceOfCheck };
