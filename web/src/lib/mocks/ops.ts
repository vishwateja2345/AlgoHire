/* Control-room (ops) endpoints of the gateway, simulated as a LIVE system so the room can be built and filmed without the backend:
   queue depths that grow and drain, workers that die and come back, services that go red, invariants that pass or fail
   (scn.violation), and an exam clock whose jumps move the whole pipeline. Real mode never loads this file.

   Everything is derived from wall-clock time since the page loaded; nothing needs a timer. */
import { QUEUE_META, consumerOf } from '../../pages/console/control/queues-meta';
import type { QueueMeta } from '../../pages/console/control/queues-meta';
import { WORKER_OF } from '../../pages/console/control/stages';
import { HOUR, MIN, OPS, bad, clockState, err, hex, iso, ist, mockNow, notFound, reg, rng, scn, sleep } from './core';
import { gate } from './public';
import { EXAMS, SHIFT_DEFS } from './world';

const ADMIN = ['admin'] as const;
const T_START = Date.now();
const fold = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/* ================================================================== components (services, worker deployments, simulators) */
const PORTS: Record<string, number> = { identity: 8101, applications: 8102, payments: 8103, allocation: 8104, admitcards: 8105, scanning: 8106, keys: 8107, scoring: 8108, results: 8109, lookup: 8110, notifications: 8111, departments: 8112, ledger: 8113, 'payment-gateway': 8201, 'sms-vendor': 8202, 'whatsapp-vendor': 8203, 'scan-hub': 8204, 'department-endpoint': 8205, 'legacy-consumer': 8206 };
const SERVICE_NAMES = ['identity', 'applications', 'payments', 'allocation', 'admitcards', 'scanning', 'keys', 'scoring', 'results', 'lookup', 'notifications', 'departments', 'ledger'];
const SIM_NAMES = ['payment-gateway', 'sms-vendor', 'whatsapp-vendor', 'scan-hub', 'department-endpoint'];

interface Rep {
  host: string;
  pid: number;
  /** when this process started (its first announcement cannot be older) */
  startedAt: number;
  /** while in the future this replica is dead and being restarted */
  downUntil: number;
  killedAt: number;
}
interface Comp {
  name: string;
  kind: 'service' | 'worker' | 'simulator';
  /** the service whose code runs here */
  service: string;
  role: string;
  reps: Rep[];
  paused: boolean;
  baseMs: number;
  /** messages handled while a crash was armed (the kernel does not reset it either) */
  handled: number;
  armed: { messages: number; where: 'before-handler' | 'after-handler' } | null;
  /** announcements of killed processes: the presence registry keeps them for 45 s */
  ghosts: Array<{ instance: string; at: number }>;
}
const COMPS: Comp[] = [];
const BY_NAME = new Map<string, Comp>();

function addComp(name: string, kind: Comp['kind'], service: string, role: string, replicas: number, baseMs: number): void {
  const r = rng(`comp:${name}`);
  const reps: Rep[] = Array.from({ length: replicas }, () => ({ host: hex(r, 12), pid: 20 + Math.floor(r() * 900), startedAt: T_START - 60_000, downUntil: 0, killedAt: 0 }));
  const c: Comp = { name, kind, service, role, reps, paused: false, baseMs, handled: 0, armed: null, ghosts: [] };
  COMPS.push(c);
  BY_NAME.set(name, c);
}
for (const s of SERVICE_NAMES) addComp(s, 'service', s, 'api', s === 'lookup' ? 2 : 1, s === 'scoring' || s === 'results' ? 24 : s === 'ledger' ? 17 : 11);
for (const [w, s] of Object.entries(WORKER_OF)) addComp(w, 'worker', s, 'worker', w === 'scoring-worker' || w === 'scan-worker' ? 2 : 1, 12);
for (const s of SIM_NAMES) addComp(s, 'simulator', s, 'all', 1, 8);
// the fixture that plays an old build of a consumer (not probed: it is not a platform service)
const LEGACY: Rep = { host: hex(rng('legacy'), 12), pid: 311, startedAt: T_START - 60_000, downUntil: 0, killedAt: 0 };

const nowReal = (): number => Date.now();
const alive = (c: Comp): Rep[] => c.reps.filter((r) => r.downUntil <= nowReal());
const forced = (c: Comp): boolean => scn.down.includes(c.name) || ((c.kind === 'worker' || c.kind === 'service') && scn.down.includes(c.service));
type CState = 'up' | 'paused' | 'down';
function stateOf(c: Comp): CState {
  if (forced(c) || alive(c).length === 0) return 'down';
  return c.paused ? 'paused' : 'up';
}
const instanceOf = (c: Comp, r: Rep): string => `${c.service}@${r.host}:${r.pid}`;
/** replicas that are really consuming (alive and not paused) */
const consuming = (c: Comp): Rep[] => (stateOf(c) === 'up' ? alive(c) : []);

function kill(c: Comp): void {
  const live = alive(c)[0];
  if (!live) return;
  const t = nowReal();
  c.ghosts.push({ instance: instanceOf(c, live), at: t - Math.floor(Math.random() * 9000) });
  live.downUntil = t + 5500 + Math.floor(Math.random() * 3500);
  live.killedAt = t;
  c.handled = 0;
  c.armed = null;
}
function revive(): void {
  const t = nowReal();
  for (const c of COMPS) {
    c.ghosts = c.ghosts.filter((g) => t - g.at < 45_000);
    for (const r of c.reps) if (r.killedAt && r.downUntil <= t) {
      r.pid = 100 + Math.floor(Math.random() * 800); // a restarted process has a new pid
      r.startedAt = r.downUntil;
      r.killedAt = 0;
    }
  }
}

/* ================================================================== the exam's calendar */
const examOf = (id: string) => EXAMS.find((e) => e.id === id);
function examWindow(): { start: number; end: number } {
  const starts = SHIFT_DEFS.map((s) => ist(s.date, s.startTime));
  const ends = SHIFT_DEFS.map((s) => ist(s.date, s.endTime));
  return { start: Math.min(...starts), end: Math.max(...ends) };
}
const offsets = new Map<string, number>();
const offsetOf = (examId: string): number => (examId === EXAMS[0]!.id ? clockState.offsetMs : (offsets.get(examId) ?? 0));
const setOffset = (examId: string, ms: number): void => {
  if (examId === EXAMS[0]!.id) clockState.offsetMs = ms;
  else offsets.set(examId, ms);
};
const vNow = (examId: string): number => Date.now() + offsetOf(examId);

/** what the pipeline is doing at the default exam's virtual time; published results imply the exam has been sat, sheets read and papers scored */
function phase(): { postExam: boolean; sincePost: number; resultsLive: boolean; sinceLive: number } {
  const v = mockNow();
  const { end } = examWindow();
  const g = gate();
  const live = g.state === 'LIVE';
  return { postExam: live || v >= end, sincePost: live ? Math.max(v - end, 6 * HOUR) : Math.max(0, v - end), resultsLive: live, sinceLive: live ? Math.max(0, v - Date.parse(g.publishedAt ?? g.publishAt ?? iso())) : 0 };
}

/* ================================================================== queues */
interface QS {
  meta: QueueMeta;
  ready: number;
  unacked: number;
  /** messages waiting in each retry tier */
  retry: number[];
  dlq: number;
  pub: number;
  del: number;
  lambda: number;
  mu: number;
  done: number;
}
const QS_BY_NAME = new Map<string, QS>();
const QUEUES: QS[] = QUEUE_META.map((meta) => {
  const q: QS = { meta, ready: 0, unacked: 0, retry: [0, 0, 0, 0, 0], dlq: 0, pub: 0, del: 0, lambda: 0, mu: 30, done: 0 };
  QS_BY_NAME.set(meta.name, q);
  return q;
});
const Q = (name: string): QS => QS_BY_NAME.get(name)!;

/** service rate of ONE consumer, messages per second */
const MU: Record<string, number> = {
  'jobs.cards.render': 34,
  'jobs.cards.plan': 2,
  'jobs.scan.read': 28,
  'q.scoring.sheets': 46,
  'jobs.scoring.rescore': 2,
  'jobs.scoring.normalise': 1,
  'jobs.notify.sms': 58,
  'jobs.notify.whatsapp': 220,
  'jobs.payments.verify': 40,
  'jobs.payments.refund': 20,
  'jobs.allocation.run': 4,
  'jobs.results.stage': 2,
  'jobs.notify.plan': 2,
  'q.ledger.all': 420,
  'q.lookup.timeline': 90,
  'q.lookup.cards': 90,
};
for (const q of QUEUES) q.mu = MU[q.meta.name] ?? 60;

/** which deployment consumes each queue in the mock (the same rule the room uses to attribute consumers) */
function consumerComp(m: QueueMeta): Comp | undefined {
  if (m.name === 'q.legacy.cards') return undefined;
  return BY_NAME.get(consumerOf(m));
}

/** the card release run is the always-moving thing: cards still to plan feed the render queue chunk by chunk */
const WORLD = { cardsUnplanned: 48_300, runPause: 0 };
Q('jobs.cards.render').ready = 13_600;
Q('jobs.cards.render').unacked = 2;
Q('jobs.cards.plan').pub = 0.02;
Q('q.notifications.inputs').dlq = 3;
Q('jobs.scan.read').dlq = 1;

let lastStep = Date.now();
const EPS = 0.004;

function step(): void {
  revive();
  const t = Date.now();
  const dt = fold((t - lastStep) / 1000, 0, 6);
  lastStep = t;
  if (dt <= 0) return;
  const ph = phase();

  // base arrival rates for this moment
  for (const q of QUEUES) {
    const n = q.meta.name;
    let l = 0;
    if (n === 'jobs.payments.verify') l = 1.1;
    else if (n === 'q.applications.payments') l = 1.4;
    else if (n === 'q.payments.inputs') l = 0.9;
    else if (n === 'q.allocation.inputs') l = 0.4;
    else if (n === 'q.admitcards.inputs') l = 1.6;
    else if (n === 'q.keys.inputs') l = 0.2;
    else if (n === 'q.results.inputs') l = 0.4;
    else if (n === 'q.notifications.inputs') l = 0.8;
    else if (n === 'q.lookup.results') l = 0.2;
    else if (n === 'q.departments.inputs') l = 0.1;
    if (ph.postExam && !ph.resultsLive) {
      if (n === 'jobs.scan.read') l = 52;
      if (n === 'q.scoring.sheets') l = 46;
      if (n === 'q.scanning.inputs') l = 6;
    }
    if (ph.resultsLive && ph.sinceLive < 40 * MIN) {
      if (n === 'jobs.notify.sms') l = 96;
      if (n === 'jobs.notify.whatsapp') l = 390;
      if (n === 'q.notifications.results') l = 30;
      if (n === 'q.lookup.results') l = 140;
      if (n === 'q.departments.inputs') l = 2;
    }
    q.lambda = l;
  }
  // the render queue is fed by the plan job, one chunk at a time, only while it has room (back-pressure)
  const render = Q('jobs.cards.render');
  if (render.ready + render.unacked < 1500) {
    if (WORLD.cardsUnplanned > 0) {
      const chunk = Math.min(WORLD.cardsUnplanned, 4500);
      WORLD.cardsUnplanned -= chunk;
      render.ready += chunk;
      Q('jobs.cards.plan').pub = 1;
    } else {
      WORLD.runPause += dt;
      if (WORLD.runPause > 45) {
        WORLD.cardsUnplanned = 18_000; // the next release batch starts
        WORLD.runPause = 0;
      }
    }
  }
  // every event goes to the ledger and the lookup read models; derive their load from what was just delivered
  Q('q.lookup.cards').lambda = Math.max(0.6, render.del);
  Q('q.lookup.timeline').lambda = 4 + render.del * 0.6 + Q('jobs.payments.verify').del;
  Q('q.legacy.cards').lambda = 0;
  const others = QUEUES.filter((q) => q.meta.name !== 'q.ledger.all' && q.meta.kind === 'events').reduce((s, q) => s + q.pub, 0);
  Q('q.ledger.all').lambda = others * 0.7 + 1.5;

  for (const q of QUEUES) {
    const c = consumerComp(q.meta);
    const reps = c ? consuming(c).length : q.meta.name === 'q.legacy.cards' ? 1 : 0;
    const capacity = reps * q.mu * dt;
    const arrivals = q.lambda * dt;
    const backlog = q.ready + q.unacked;
    const processed = Math.min(backlog + arrivals, capacity);
    let total = backlog + arrivals - processed;
    total = Math.max(0, total);
    q.unacked = Math.min(Math.round(total), reps * q.meta.prefetch);
    q.ready = Math.max(0, Math.round(total) - q.unacked);
    q.done += processed;
    // a few messages fail once and wait in the first retry tier
    q.retry[0] = processed > 20 ? Math.round(processed * EPS) : 0;
    q.retry[1] = processed > 200 && Math.random() < 0.25 ? 1 + Math.floor(Math.random() * 3) : 0;
    const smooth = (prev: number, now: number): number => prev * 0.6 + now * 0.4;
    q.pub = smooth(q.pub, arrivals / dt);
    q.del = smooth(q.del, processed / dt);
    if (c && c.armed && processed > 0) {
      c.handled += Math.ceil(processed);
      if (c.handled >= c.armed.messages) kill(c);
    }
  }
}

/* ================================================================== GET /ops/services, /consumers, /queues */
reg('GET', '/api/v1/ops/services', OPS, () => {
  step();
  const rows = COMPS.map((c) => {
    const st = stateOf(c);
    const jitter = Math.floor(Math.random() * 9);
    if (st === 'down') return { name: c.name, ok: false, ms: 3 + jitter, error: 'fetch failed', kind: c.kind };
    if (st === 'paused') return { name: c.name, ok: false, ms: c.baseMs + jitter, status: 'paused', kind: c.kind };
    const r = alive(c)[0]!;
    return { name: c.name, ok: true, ms: c.baseMs + jitter + (c.name === 'scoring' ? Math.floor(Math.random() * 30) : 0), role: c.role, instance: instanceOf(c, r), status: 'ok', kind: c.kind };
  });
  return { services: rows };
}, { delay: 130 });

const EVENTS: Array<[string, string, number, number[], string]> = [
  ['exam.created', 'applications', 1, [1], 'admitcards.inputs allocation.inputs departments.inputs keys.inputs lookup.results notifications.inputs payments.inputs results.inputs scanning.inputs scoring.keys'],
  ['application.submitted', 'applications', 1, [1], 'lookup.timeline payments.inputs'],
  ['application.completed', 'applications', 1, [1], 'admitcards.inputs allocation.inputs lookup.results lookup.timeline notifications.inputs results.inputs'],
  ['application.photo_updated', 'applications', 1, [1], 'admitcards.inputs'],
  ['application.withdrawn', 'applications', 1, [1], 'admitcards.inputs allocation.inputs'],
  ['payment.captured', 'payments', 1, [1], 'applications.payments keys.inputs lookup.timeline'],
  ['payment.waived', 'payments', 1, [1], 'applications.payments lookup.timeline'],
  ['payment.failed', 'payments', 1, [1], ''],
  ['payment.refunded', 'payments', 1, [1], 'lookup.timeline notifications.inputs'],
  ['payment.disputed', 'payments', 1, [1], ''],
  ['centre.upserted', 'allocation', 1, [1], 'admitcards.inputs lookup.cards'],
  ['seat.assigned', 'allocation', 1, [1], 'admitcards.inputs keys.inputs lookup.timeline notifications.inputs scanning.inputs'],
  ['seat.released', 'allocation', 1, [1], 'admitcards.inputs scanning.inputs'],
  ['centre.cancelled', 'allocation', 1, [1], ''],
  ['allocation.run_completed', 'allocation', 1, [1], ''],
  ['card.queued', 'admitcards', 1, [1], 'lookup.cards'],
  ['card.issued', 'admitcards', 2, [1, 2], 'legacy.cards lookup.cards lookup.timeline notifications.inputs'],
  ['card.invalidated', 'admitcards', 1, [1], 'lookup.cards lookup.timeline'],
  ['cards.run_progress', 'admitcards', 1, [1], 'lookup.cards'],
  ['cards.run_completed', 'admitcards', 1, [1], 'lookup.cards'],
  ['batch.completed', 'scanning', 1, [1], ''],
  ['sheet.read', 'scanning', 1, [1], 'lookup.timeline scoring.sheets'],
  ['sheet.unreadable', 'scanning', 1, [1], 'lookup.timeline'],
  ['sheet.corrupt', 'scanning', 1, [1], ''],
  ['sheet.flagged', 'scanning', 1, [1], 'lookup.timeline scoring.sheets'],
  ['sheet.cleared', 'scanning', 1, [1], 'lookup.timeline scoring.sheets'],
  ['sheet.voided', 'scanning', 1, [1], 'lookup.timeline scoring.sheets'],
  ['attendance.recorded', 'scanning', 1, [1], 'lookup.timeline'],
  ['key.version_published', 'keys', 1, [1], 'results.inputs scoring.keys'],
  ['key.finalised', 'keys', 1, [1], 'results.inputs scoring.keys'],
  ['objection.batch_submitted', 'keys', 1, [1], 'payments.inputs'],
  ['objection.filed', 'keys', 1, [1], 'lookup.timeline'],
  ['objection.decided', 'keys', 1, [1], 'lookup.timeline payments.inputs'],
  ['rescore.started', 'scoring', 1, [1], ''],
  ['rescore.completed', 'scoring', 1, [1], ''],
  ['norm.completed', 'scoring', 1, [1], 'results.inputs'],
  ['marks.published', 'scoring', 1, [1], 'results.inputs'],
  ['post.defined', 'departments', 1, [1], 'results.inputs'],
  ['result.revision_staged', 'results', 1, [1], 'lookup.results scoring.results'],
  ['result.rows', 'results', 1, [1], 'lookup.results notifications.results'],
  ['result.published', 'results', 1, [1], 'lookup.results lookup.timeline notifications.results scoring.results'],
  ['result.revision_withdrawn', 'results', 1, [1], 'lookup.results notifications.results'],
  ['selection.revised', 'results', 1, [1], 'departments.inputs'],
  ['lookup.revision_ready', 'lookup', 1, [1], 'results.inputs'],
  ['campaign.completed', 'notifications', 1, [1], ''],
  ['ops.alert', 'any', 1, [1], 'notifications.inputs'],
];
/** queue -> event type -> versions it binds (a queue binds every version, except the pinned legacy fixture) */
const BINDINGS = new Map<string, Record<string, number[]>>();
for (const [type, , , versions, queues] of EVENTS) for (const short of queues.split(' ').filter(Boolean)) {
  const name = `q.${short}`;
  const b = BINDINGS.get(name) ?? {};
  b[type] = name === 'q.legacy.cards' ? [1] : versions;
  BINDINGS.set(name, b);
}

function listConsumers() {
  const t = nowReal();
  const out: Array<{ service: string; instance: string; queue: string; bindings: Record<string, number[]>; at: number }> = [];
  for (const q of QUEUES) {
    const m = q.meta;
    const b = m.kind === 'events' ? (BINDINGS.get(m.name) ?? {}) : {};
    if (m.name === 'q.legacy.cards') {
      if (!scn.down.includes('legacy-consumer')) out.push({ service: 'legacy-consumer', instance: `legacy-consumer@${LEGACY.host}:${LEGACY.pid}`, queue: m.name, bindings: b, at: t - Math.floor(Math.random() * 9000) });
      continue;
    }
    const c = consumerComp(m);
    if (!c) continue;
    for (const r of c.reps) {
      if (r.downUntil <= t && !forced(c)) out.push({ service: c.service, instance: instanceOf(c, r), queue: m.name, bindings: b, at: Math.max(r.startedAt, t - Math.floor(Math.random() * 9500)) });
    }
    // the presence key outlives a killed process by up to 45 s, exactly like the real registry
    for (const g of c.ghosts) if (t - g.at < 45_000) out.push({ service: c.service, instance: g.instance, queue: m.name, bindings: b, at: g.at });
  }
  return out.sort((a, b) => a.queue.localeCompare(b.queue) || a.instance.localeCompare(b.instance));
}
reg('GET', '/api/v1/ops/consumers', OPS, () => {
  step();
  return { consumers: listConsumers() };
}, { delay: 110 });

reg('GET', '/api/v1/ops/queues', OPS, () => {
  step();
  const rows: Array<{ name: string; kind: string; ready: number; unacked: number; consumers: number; publishRate: number; deliverRate: number }> = [];
  for (const q of QUEUES) {
    const c = consumerComp(q.meta);
    const cons = c ? consuming(c).length : q.meta.name === 'q.legacy.cards' && !scn.down.includes('legacy-consumer') ? 1 : 0;
    const r1 = (x: number): number => Math.round(x * 10) / 10;
    rows.push({ name: q.meta.name, kind: 'main', ready: q.ready, unacked: q.unacked, consumers: cons, publishRate: r1(q.pub), deliverRate: r1(q.del) });
    rows.push({ name: `${q.meta.name}.dlq`, kind: 'dead-letter', ready: q.dlq, unacked: 0, consumers: 0, publishRate: 0, deliverRate: 0 });
    q.retry.forEach((n, i) => rows.push({ name: `${q.meta.name}.retry.${i + 1}`, kind: 'retry', ready: n, unacked: 0, consumers: 0, publishRate: 0, deliverRate: 0 }));
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  const main = rows.filter((r) => r.kind === 'main');
  return {
    queues: rows,
    totals: { backlog: main.reduce((s, r) => s + r.ready + r.unacked, 0), retrying: rows.filter((r) => r.kind === 'retry').reduce((s, r) => s + r.ready, 0), deadLettered: rows.filter((r) => r.kind === 'dead-letter').reduce((s, r) => s + r.ready, 0) },
  };
}, { delay: 120 });

/* ================================================================== GET /ops/throughput (broker history for the two charts) */
interface Sample {
  t: number;
  waiting: number;
  sentPerMin: number;
  handledPerMin: number;
}
const SAMPLE_MS = 30_000;
const HISTORY: Sample[] = [];
const reading = (t: number): Sample => ({
  t,
  waiting: QUEUES.reduce((s, q) => s + q.ready + q.unacked, 0),
  sentPerMin: Math.round(QUEUES.reduce((s, q) => s + q.pub, 0) * 60),
  handledPerMin: Math.round(QUEUES.reduce((s, q) => s + q.del, 0) * 60),
});

reg('GET', '/api/v1/ops/throughput', OPS, () => {
  step();
  const slot = Math.floor(Date.now() / SAMPLE_MS) * SAMPLE_MS;
  const now = reading(slot);
  if (HISTORY.length === 0) {
    // the first look: a plausible quarter of an hour that ends at the present state (the backlog was larger and has been draining)
    for (let i = 29; i >= 1; i--) {
      const wobble = Math.sin(i * 1.3) * 0.07 + Math.sin(i * 0.45) * 0.05;
      HISTORY.push({ t: slot - i * SAMPLE_MS, waiting: Math.max(0, Math.round(now.waiting * (1 + 0.03 * i + wobble))), sentPerMin: Math.max(0, Math.round(now.sentPerMin * (0.9 + wobble * 2))), handledPerMin: Math.max(0, Math.round(now.handledPerMin * (0.95 + wobble * 2))) });
    }
  }
  // one reading per 30 seconds: readings the page missed while it was closed ease from the last one to the present
  let last = HISTORY[HISTORY.length - 1]!;
  while (last.t + SAMPLE_MS < slot) {
    const f = Math.min(1, SAMPLE_MS / Math.max(SAMPLE_MS, slot - last.t));
    last = { t: last.t + SAMPLE_MS, waiting: Math.round(last.waiting + (now.waiting - last.waiting) * f), sentPerMin: Math.round(last.sentPerMin + (now.sentPerMin - last.sentPerMin) * f), handledPerMin: Math.round(last.handledPerMin + (now.handledPerMin - last.handledPerMin) * f) };
    HISTORY.push(last);
  }
  if (HISTORY[HISTORY.length - 1]!.t === slot) HISTORY[HISTORY.length - 1] = now;
  else HISTORY.push(now);
  while (HISTORY.length > 40) HISTORY.shift();
  return { stepSeconds: 30, samples: HISTORY.slice(-29) };
}, { delay: 90 });

/* ================================================================== dead letters */
const knownQueue = (name: string): QS => {
  const q = QS_BY_NAME.get(name);
  if (!q) throw notFound('unknown queue');
  return q;
};
function deadLetter(q: QS, i: number) {
  const r = rng(`dlq:${q.meta.name}:${i}`);
  const examId = EXAMS[0]!.id;
  const traceId = hex(r, 16);
  if (q.meta.name === 'jobs.scan.read') {
    const roll = `SG26${String(41_000 + Math.floor(r() * 9_000)).padStart(6, '0')}`;
    return {
      body: { id: `job-${hex(r, 12)}`, type: 'jobs.scan.read', version: 1, examId, occurredAt: iso(mockNow() - 12 * MIN), producer: 'scanning', traceId, causationId: null, key: roll, payload: { sheetId: `${examId}:${roll}`, rollNo: roll, imageKey: `sheets/${examId}/${roll}.png`, batchId: 'hub-03-night-2' } },
      headers: { 'x-attempt': 8, 'x-error': 'image is corrupt: not a PNG (bad signature 0xFFD8FFE0)', 'x-original-queue': 'jobs.scan.read', 'x-death-reason': 'permanent' },
    };
  }
  const type = q.meta.name === 'q.notifications.inputs' ? 'application.completed' : 'card.issued';
  return {
    body: { id: `evt-${hex(r, 12)}`, type, version: 1, examId, occurredAt: iso(mockNow() - (20 + i * 3) * MIN), producer: type === 'card.issued' ? 'admitcards' : 'applications', traceId, causationId: `evt-${hex(r, 12)}`, key: `cand-${hex(r, 8)}`, payload: { candidateId: `cand-${hex(r, 8)}`, rollNo: `SG26${String(120_000 + i * 77).padStart(6, '0')}`, phone: null } },
    headers: { 'x-attempt': 8, 'x-error': 'candidate has no mobile number on record; nothing to send to', 'x-original-queue': q.meta.name },
  };
}
reg('GET', '/api/v1/ops/dlq/:queue', ADMIN, (c) => {
  step();
  const q = knownQueue(c.params.queue!);
  const limit = fold(Number(c.query.get('limit') ?? 20) || 20, 1, 100);
  return { queue: `${q.meta.name}.dlq`, messages: Array.from({ length: Math.min(limit, q.dlq) }, (_, i) => deadLetter(q, i)) };
}, { delay: 200 });
reg('POST', '/api/v1/ops/dlq/:queue/redrive', ADMIN, (c) => {
  const q = knownQueue(c.params.queue!);
  const max = fold(Number((c.body as { max?: number }).max ?? 1000) || 1000, 1, 100_000);
  const moved = Math.min(max, q.dlq);
  q.dlq -= moved;
  q.ready += moved;
  return { queue: q.meta.name, redriven: moved };
}, { delay: 260 });

/* ================================================================== exam clock */
const clockOf = (examId: string) => ({ examId, offsetMs: offsetOf(examId), now: iso(vNow(examId)) });
reg('GET', '/api/v1/ops/clock', [...OPS, 'reviewer'], (c) => {
  const examId = c.query.get('examId');
  if (!examId) throw bad('examId is required');
  return clockOf(examId);
}, { delay: 70 });
reg('POST', '/api/v1/ops/clock', ADMIN, async (c) => {
  const b = c.body as { examId?: string; setTo?: string; advanceSeconds?: number; advanceMs?: number; reset?: boolean };
  if (!b.examId) throw bad('examId is required');
  let off = offsetOf(b.examId);
  if (b.reset) off = 0;
  if (b.setTo) {
    const t = Date.parse(b.setTo);
    if (Number.isNaN(t)) throw bad('setTo must be an ISO date-time');
    off = t - Date.now();
  }
  const adv = b.advanceMs ?? (b.advanceSeconds !== undefined ? b.advanceSeconds * 1000 : 0);
  if (adv) off += adv;
  setOffset(b.examId, off);
  await sleep(400); // the real endpoint waits for every process to pick the change up
  return clockOf(b.examId);
});

/* ================================================================== chaos */
const snapshot = (c: Comp) => ({ paused: c.paused, crashAfter: c.armed?.messages ?? null, crashWhere: c.armed?.where ?? 'after-handler', handled: c.handled });
reg('POST', '/api/v1/ops/chaos/:target/:action', ADMIN, (c) => {
  step();
  const comp = BY_NAME.get(c.params.target!);
  if (!comp) throw notFound(`unknown target ${c.params.target}`);
  const action = c.params.action!;
  if (!['state', 'crash-after', 'crash-now', 'pause', 'resume', 'disarm'].includes(action)) throw bad(`unknown action ${action}`);
  if (stateOf(comp) === 'down') throw err(500, 'INTERNAL', 'fetch failed', `${comp.name} is not answering`);
  const live = alive(comp)[0]!;
  switch (action) {
    case 'state':
      return { service: comp.service, instance: instanceOf(comp, live), role: comp.role, relayLeader: comp.kind !== 'simulator', ...snapshot(comp) };
    case 'crash-after': {
      const b = c.body as { messages?: number; where?: string };
      comp.armed = { messages: Math.max(1, Math.floor(Number(b.messages ?? 1))), where: b.where === 'before-handler' ? 'before-handler' : 'after-handler' };
      return snapshot(comp);
    }
    case 'disarm':
      comp.armed = null;
      return snapshot(comp);
    case 'pause':
      comp.paused = true;
      return snapshot(comp);
    case 'resume':
      comp.paused = false;
      return snapshot(comp);
    default:
      // the process answers, then dies 50 ms later
      window.setTimeout(() => kill(comp), 50);
      return { dying: true };
  }
}, { delay: 160 });

/* ================================================================== event versions */
const dual = new Map<string, number[]>();
reg('GET', '/api/v1/ops/event-versions', OPS, () => {
  const live = listConsumers();
  return {
    events: EVENTS.map(([type, producer, current, versions]) => ({
      type,
      producer,
      current,
      versions,
      dualPublish: dual.get(type) ?? [],
      consumers: live.filter((c) => c.bindings[type]).map((c) => ({ service: c.service, queue: c.queue, instance: c.instance, versions: c.bindings[type]! })),
    })),
  };
}, { delay: 120 });
reg('POST', '/api/v1/ops/event-versions/dual-publish', ADMIN, async (c) => {
  const b = c.body as { type?: string; versions?: number[] };
  const ev = EVENTS.find((e) => e[0] === b.type);
  if (!ev) throw notFound('unknown event type');
  const versions = b.versions ?? [];
  if (versions.some((v) => v >= ev[2] || v < 1)) throw bad(`versions must be below the current version (${ev[2]})`);
  if (versions.length) dual.set(ev[0], versions);
  else dual.delete(ev[0]);
  await sleep(1200); // every relay re-reads the switch within a second
  return { type: ev[0], dualPublish: versions };
});
reg('POST', '/api/v1/ops/event-versions/retire', ADMIN, (c) => {
  const b = c.body as { type?: string; version?: number };
  const ev = EVENTS.find((e) => e[0] === b.type);
  if (!ev) throw notFound('unknown event type');
  const version = Number(b.version);
  const blockers = listConsumers().filter((x) => {
    const v = x.bindings[ev[0]];
    return v && v.includes(version) && !v.some((n) => n > version);
  });
  if (blockers.length) {
    throw err(409, 'VERSION_STILL_IN_USE', `${ev[0]} v${version} is still consumed by ${blockers.length} live consumer(s) that cannot read a newer version`, {
      blockers: blockers.map((x) => ({ service: x.service, queue: x.queue, instance: x.instance, versions: x.bindings[ev[0]] })),
    });
  }
  dual.set(ev[0], (dual.get(ev[0]) ?? []).filter((v) => v !== version));
  return { type: ev[0], retired: version };
}, { delay: 180 });

/* ================================================================== overview */
const SCALE_FOR = (examId: string): number => (examId === EXAMS[0]!.id ? 1 : 0.0012);
const k = (n: number, s: number): number => Math.round(n * s);

function overview(examId: string) {
  step();
  const exam = examOf(examId);
  const s = SCALE_FOR(examId);
  const empty = scn.empty || !exam;
  const z = empty ? 0 : s;
  const down = (service: string): string | null => {
    const c = BY_NAME.get(service);
    return c && (forced(c) || alive(c).length === 0) ? 'fetch failed' : c?.paused ? 'HTTP 503 SERVICE_PAUSED: stopped (chaos)' : null;
  };
  const wrap = <T,>(service: string, build: () => T): T | { error: string } => {
    const e = down(service);
    return e ? { error: e } : build();
  };
  const ph = examId === EXAMS[0]!.id ? phase() : { postExam: false, sincePost: 0, resultsLive: false, sinceLive: 0 };
  const total = k(912_820, z);
  const complete = k(897_330, z);
  const seated = complete;
  const render = Q('jobs.cards.render');
  const cardsQueued = examId === EXAMS[0]!.id && !empty ? render.ready + render.unacked + WORLD.cardsUnplanned : 0;
  const issued = Math.max(0, complete - cardsQueued);
  const slotsCap = k(945_000, z);

  const applications = wrap('applications', () => ({
    examId, total, byStatus: { DRAFT: k(5_204, z), SUBMITTED: k(9_874, z), COMPLETE: complete, WITHDRAWN: k(412, z) }, byFeeStatus: { PENDING: k(15_078, z), PAID: k(889_102, z), WAIVED: k(8_228, z), SEEDED: 0 }, seeded: 0, organic: total, rollNumbers: { assigned: total - k(5_204, z), next: 'SG26907617' },
  }));
  const payments = wrap('payments', () => ({
    examId, policy: { version: 1, amountPaise: 50_000, objectionFeePaise: 10_000, waiverCategories: ['BPL', 'PWD', 'EX_SERVICEMAN'] },
    intents: { byPurposeAndStatus: { EXAM_FEE: { CAPTURED: k(889_102, z), WAIVED: k(8_228, z), PENDING: k(118, z), DISPUTED: empty ? 0 : 2 } } },
    ledger: { examFee: { chargedPaise: k(889_102, z) * 50_000, refundedPaise: k(37, z) * 50_000, netPaise: (k(889_102, z) - k(37, z)) * 50_000, waivers: k(8_228, z) } },
    refunds: { byStatus: {}, byReason: [] }, disputes: { open: empty ? 0 : 2 }, callbacks: { received: k(889_102, z), deliveries: k(889_140, z), duplicateDeliveries: k(38, z), unresolvedSuccessClaims: 0 },
  }));
  const allocation = wrap('allocation', () => ({
    examId, shifts: [1, 2, 3], seed: examId,
    totals: { centres: k(450, z), activeCentres: k(450, z), cancelledCentres: 0, capacity: slotsCap, assigned: seated, free: slotsCap - seated, utilisation: slotsCap ? Math.round((seated / slotsCap) * 10_000) / 10_000 : 0 },
    applicants: { active: complete, withdrawn: k(412, z), seated, unseated: 0, unallocated: 0, unallocatedNoAccessibleSeat: 0, pendingNextRun: 0 },
    districts: [], runs: { latestFull: null, latest: [] },
  }));
  const cards = wrap('admitcards', () => ({
    examId, cards: { QUEUED: cardsQueued, ISSUED: issued, SUPERSEDED: k(3_204, z), WITHDRAWN: k(412, z) }, live: complete, queued: { waiting: cardsQueued, parkedFailed: 0, urgentWaiting: 0 }, runs: { open: cardsQueued ? 1 : 0, total: empty ? 0 : 3 },
    queueDepthHint: { renderJobsReady: render.ready, renderConsumers: consuming(BY_NAME.get('cards-worker')!).length, renderJobsInOutbox: 0 },
  }));
  const present = ph.postExam ? k(801_200, z) : 0;
  const sheetsTotal = ph.postExam ? Math.round(present * fold(ph.sincePost / (5 * HOUR), 0, 1)) : 0;
  const readRatio = fold((ph.sincePost - 10 * MIN) / (4 * HOUR), 0, 1);
  const unreadable = ph.postExam ? Math.round(3_000 * fold(ph.sincePost / (5 * HOUR), 0, 1) * (empty ? 0 : s)) : 0;
  const scanning = wrap('scanning', () => ({
    examId, asOf: iso(mockNow()), attendance: { present, absent: ph.postExam ? k(96_130, z) : 0, byStatus: {} },
    sheets: { total: sheetsTotal, byStatus: { READ: Math.max(0, Math.round(sheetsTotal * readRatio) - unreadable), RECEIVED: Math.round(sheetsTotal * (1 - readRatio)), UNREADABLE: unreadable }, voided: 0 },
    review: { openByKind: unreadable ? { UNREADABLE: ph.resultsLive ? 0 : unreadable } : {}, byKind: {} }, batches: {}, hubs: [],
    coverage: { examId, presentCount: present, sheetsStored: sheetsTotal, readPending: Math.round(sheetsTotal * (1 - readRatio)), unreadableOpen: ph.resultsLive ? 0 : unreadable, corruptOpen: 0, complete: ph.resultsLive || (!ph.postExam && present === 0), reasons: [] },
  }));
  const eligible = Math.max(0, Math.round(sheetsTotal * readRatio) - unreadable);
  const scored = Math.round(eligible * fold((ph.sincePost - 30 * MIN) / (4 * HOUR), 0, 1));
  const scoring = wrap('scoring', () => ({
    examId, sheets: { known: sheetsTotal, read: eligible, eligible, ineligible: 0, flagged: 0, voided: 0, unscorableResponses: 0 },
    keyVersions: eligible ? [{ version: 1, status: 'PROVISIONAL', final: false, scored: eligible, pending: 0 }, { version: 2, status: 'REVISED', final: ph.resultsLive, scored, pending: eligible - scored }] : [],
    latestKeyVersion: eligible ? 2 : null, finalKeyVersion: eligible && ph.resultsLive ? 2 : null, pendingScoring: eligible - scored, rescoreRuns: [], normalisationRuns: [],
  }));
  const g = gate();
  const results = wrap('results', () => ({
    examId, now: iso(vNow(examId)), keys: { latest: eligible ? 2 : null, final: ph.resultsLive ? 2 : null }, normRuns: [],
    inputs: { marks: scored, candidates: empty ? 0 : complete, posts: empty ? 0 : 80, vacancies: empty ? 0 : 4_800 },
    preflight: { ok: g.state !== 'NOT_ANNOUNCED' && !empty, normRunId: null, blockers: g.state === 'NOT_ANNOUNCED' && scored > 0 ? ['KEY_NOT_FINAL: the revised key is not final yet'] : [], blockerDetails: [], warnings: [] },
    liveRevision: g.state === 'LIVE' ? (g.revision ?? 1) : null,
    revisions: empty || g.state === 'NOT_ANNOUNCED' ? [] : Array.from({ length: g.state === 'LIVE' ? (g.revision ?? 1) : 1 }, (_, i) => ({ revision: i + 1, status: g.state === 'LIVE' ? 'PUBLISHED' : 'STAGED', count: complete })),
  }));
  const lookup = wrap('lookup', () => ({ examId, now: iso(vNow(examId)), gate: empty ? { state: 'NOT_ANNOUNCED' } : g, projections: {} }));
  const sinceLive = ph.resultsLive ? ph.sinceLive : 0;
  const reached = ph.resultsLive ? Math.round(complete * fold(sinceLive / (30 * MIN), 0, 1)) : 0;
  const notifications = wrap('notifications', () => ({
    examId, notifications: { total: ph.resultsLive ? complete : 0, byKind: {}, byState: ph.resultsLive ? { REACHED: reached, PENDING: complete - reached } : {} }, deliveries: { byChannel: {} },
    campaigns: ph.resultsLive ? [{ id: 'camp-1', revision: 1, kind: 'RESULT', state: reached >= complete ? 'COMPLETE' : 'ACTIVE', targets: complete, plannedSms: Math.floor(complete * 0.2), plannedWhatsapp: complete - Math.floor(complete * 0.2), rows: { seen: complete, expected: complete }, publishedAt: g.publishedAt ?? null, completedAt: reached >= complete ? iso() : null }] : [],
    alerts: { open: 0, openCritical: 0 },
  }));
  return { examId, clock: clockOf(examId), applications, allocation, cards, scanning, scoring, results, notifications, payments, lookup };
}
reg('GET', '/api/v1/ops/overview', OPS, (c) => {
  const examId = c.query.get('examId');
  if (!examId) throw bad('examId is required');
  return overview(examId);
}, { delay: 260 });

/* ================================================================== invariants */
const CHECKS: Array<[string, string, string]> = [
  ['identity', 'IDEN-1', 'e-mail addresses are unique (case-insensitive)'],
  ['identity', 'IDEN-2', 'department / hub / centre accounts carry their scope claim'],
  ['identity', 'IDEN-3', 'passwords are stored only as scrypt hashes'],
  ['applications', 'APPS-0', 'the exam exists in this service'],
  ['applications', 'APPS-1', 'roll numbers are unique, well-formed and gap-free (counter = highest assigned + 1)'],
  ['applications', 'APPS-2', 'every COMPLETE application has fee_status PAID / WAIVED / SEEDED (and drafts / submitted ones are still PENDING)'],
  ['applications', 'APPS-3', 'application.completed was announced exactly once per completed application (ledger reconciled with the outbox)'],
  ['applications', 'APPS-4', 'every SUBMITTED / COMPLETE application has a roll number, a submission time, a photo and a full profile'],
  ['applications', 'APPS-5', 'the database guards (status machine, immutability, no deletes) are installed'],
  ['payments', 'PAY-1', 'no applicant is charged the exam fee more than once (net of duplicate refunds)'],
  ['payments', 'PAY-2', 'every refund reference has exactly one REFUND ledger line and one payment.refunded; refunds never exceed their charge'],
  ['payments', 'PAY-3', 'every CAPTURED intent has exactly one CHARGE ledger entry (and no other intent has one)'],
  ['payments', 'PAY-4', 'payment.captured was announced at most once per intent (and once per candidate and fee)'],
  ['payments', 'PAY-5', 'at most one live intent and one settled payment per candidate and fee; waivers match the ledger and are never also paid'],
  ['allocation', 'ALLOC-1', 'no (centre, shift) holds more candidates than seats, and the slot counters equal the real counts'],
  ['allocation', 'ALLOC-2', 'each candidate holds at most one seat, nobody withdrawn is seated, and every applicant a completed run considered is seated or reported unallocated'],
  ['allocation', 'ALLOC-3', 'every candidate with a ground-floor need holds a ground-floor seat, every scribe need is counted in a scribe slot'],
  ['allocation', 'ALLOC-4', 'no seat number is given twice and every seat number lies within 1..capacity'],
  ['allocation', 'ALLOC-5', 'nobody is seated in a cancelled centre (its capacity is 0 for good)'],
  ['allocation', 'ALLOC-6', "the latest FULL run's output digest equals the digest of the assignments"],
  ['allocation', 'ALLOC-7', 'assignment versions are consistent: the live version is the highest released version + 1'],
  ['allocation', 'ALLOC-8', 'every centre has a slot per exam shift that mirrors its declared capacity'],
  ['admitcards', 'CARD-1', 'at most one live (QUEUED/ISSUED) card per candidate'],
  ['admitcards', 'CARD-2', 'no live card is stale; after a completed run every candidate with a seat has a live card matching seat and photo'],
  ['admitcards', 'CARD-3', 'every SUPERSEDED/WITHDRAWN card has invalidated_at and a reason'],
  ['admitcards', 'CARD-4', 'every ISSUED card has its PDF in object storage (sampled)'],
  ['admitcards', 'CARD-5', 'no two ISSUED cards share a token'],
  ['admitcards', 'CARD-6', 'run counters equal the card rows they count'],
  ['admitcards', 'CARD-7', 'every sampled token verifies and names its own candidate and version'],
  ['admitcards', 'CARD-8', 'no admit card is parked as permanently failed'],
  ['scanning', 'SCAN-1', 'at most one sheet per roll number and per sheet id; sheet ids derive from (exam, roll)'],
  ['scanning', 'SCAN-2', 'every stored sheet has an image object (sample of up to 200)'],
  ['scanning', 'SCAN-3', 'no READ sheet exists for a roll marked ABSENT without an open or resolved flag'],
  ['scanning', 'SCAN-4', 'every announced sheet.read corresponds to a stored READ sheet (no phantom readings)'],
  ['scanning', 'SCAN-5', 'no lost uploads: every COMPLETE upload session has a sheet row for its roll'],
  ['scanning', 'SCAN-6', 'every READ sheet has answers of the exam length and a shift'],
  ['scanning', 'SCAN-7', 'every sheet with an open flag has been announced to scoring as flagged'],
  ['scanning', 'SCAN-8', "every sheet's working image is registered as its single WORKING image"],
  ['scanning', 'SCAN-9', 'every RECEIVED sheet has its read job in the outbox'],
  ['scanning', 'SCAN-10', 'every COMPLETE batch holds at least its declared number of sheets'],
  ['scanning', 'SCAN-11', 'no object key is registered for two different images'],
  ['scanning', 'SCAN-12', 'stored objects hash to the SHA-256 they were accepted with (sample of up to 25)'],
  ['keys', 'KEYS-1', 'key versions are numbered contiguously and each holds exactly shifts x questions entries'],
  ['keys', 'KEYS-2', 'at most one decision per objection (final statuses; no objection in two objection.decided events; events <= decided objections)'],
  ['keys', 'KEYS-3', "every upheld objection's question differs between filed-against and deciding versions (and no rejected one does)"],
  ['keys', 'KEYS-4', 'a batch is PAID iff its objections are filed, and is filed (objection.filed) at most once'],
  ['keys', 'KEYS-5', "a batch's amount equals the sum of its objections' fees"],
  ['scoring', 'SCORE-1', 'no sheet is scored twice for a key version (PK) and scores <= sheets x key versions'],
  ['scoring', 'SCORE-2', 'every score and normalised mark names its sheet image (key + sha256), key version, spec version and norm run'],
  ['scoring', 'SCORE-3', 'for each finished re-score run every eligible sheet has a score at that key version'],
  ['scoring', 'SCORE-4', 'recomputing 200 sampled norm marks (raw from responses + key; normalised from stored statistics + spec) reproduces them, and stored statistics equal their marks'],
  ['scoring', 'SCORE-5', 'every marks.published item is a stored norm mark (same marks and trace) and is published once'],
  ['scoring', 'SCORE-6', 'every re-score run is bookkept consistently: chunk counters match, finished runs have no pending chunk, chunk ranges tile the sheet id space'],
  ['scoring', 'SCORE-7', 'finished normalisation runs hold one mark per eligible sheet and emitted every batch; FINAL runs are for a final key version'],
  ['results', 'RES-1', 'revision numbers are contiguous from 1 (withdrawn ones keep their number), every revision >= 2 has a reason, published revisions form one chain'],
  ['results', 'RES-2', 'every published revision still hashes to its sealed digest (rows were never changed)'],
  ['results', 'RES-3', 'merit order: normalised desc, fewer wrong, earlier dob; ties share a rank; positions strictly 1..n by submittedAt then rollNo'],
  ['results', 'RES-4', 'selected <= vacancies per post, each candidate selected at most once per revision, only into a preferred post'],
  ['results', 'RES-5', 'no revision is PUBLISHED before its announced minute; staged revisions with a future minute stay sealed (reads refuse them)'],
  ['results', 'RES-6', 'exactly one live revision at most; every published revision was acknowledged by lookup before it was recorded'],
  ['lookup', 'LOOK-1', 'no revision is served, marked published or cached before its announced minute'],
  ['lookup', 'LOOK-2', 'at most one VALID card version per candidate, and it is the newest'],
  ['lookup', 'LOOK-3', 'READY revisions hold exactly the announced number of rows (received == count)'],
  ['lookup', 'LOOK-4', 'every invalidated or superseded card token is not VALID (database and verify cache)'],
  ['lookup', 'LOOK-5', 'no WITHDRAWN revision is visible or cached'],
  ['lookup', 'LOOK-6', 'every revision counts exactly the rows it stores (received == stored rows)'],
  ['lookup', 'LOOK-7', "each candidate's current card agrees with their card versions"],
  ['lookup', 'LOOK-8', 'result statistics equal a fresh computation from their revision rows'],
  ['notifications', 'NOTIF-1', 'every business notification exists once (unique dedupe key) and has at most one send row per channel'],
  ['notifications', 'NOTIF-2', 'every target of a COMPLETE campaign has a DELIVERED receipt or an INAPP delivery'],
  ['notifications', 'NOTIF-3', 'no notification has two deliveries on the same channel; no vendor message id is shared'],
  ['notifications', 'NOTIF-4', 'SMS sends per second never exceeded the vendor cap (sliding 1-second window over sent_at)'],
  ['notifications', 'NOTIF-5', 'no result notification was created before result.published'],
  ['notifications', 'NOTIF-6', 'campaign.completed was emitted exactly once per completed campaign'],
  ['notifications', 'NOTIF-7', 'a notification is REACHED exactly when a DELIVERED / INAPP delivery exists'],
  ['departments', 'DEPT-1', "each department's seq is contiguous 1..n, one entry per revision, revisions increase with seq"],
  ['departments', 'DEPT-2', 'every feed entry has a delivery row'],
  ['departments', 'DEPT-3', 'DELIVERED implies attempts >= 1 and delivered_at set'],
  ['departments', 'DEPT-4', 'no delivery is DELIVERED twice (and a delivered one carries no error)'],
  ['ledger', 'LEDGER-1', 'history holds each (event, version) once'],
];

function detailFor(id: string, examId: string): unknown {
  const empty = scn.empty || !examOf(examId);
  if (id === 'ALLOC-1') return { slots: empty ? 0 : 1350, capacity: empty ? 0 : 945_000, assigned: empty ? 0 : 897_330, orphanAssignments: 0, violations: [] };
  if (id.startsWith('PAY-')) return { candidates: empty ? 0 : 897_330, violations: 0, examples: [] };
  if (id.startsWith('SCAN-')) return { sampled: empty ? 0 : 200, missing: [], missingCount: 0 };
  if (id.startsWith('RES-5') || id === 'LOOK-1') return { now: iso(mockNow()), visibleRevisions: [], cachedRevisionSets: [], cachedButNotVisible: [] };
  return { examId, checked: empty ? 0 : 897_330, violations: 0 };
}

reg('GET', '/api/v1/ops/invariants', OPS, async (c) => {
  const examId = c.query.get('examId');
  if (!examId) throw bad('examId is required');
  step();
  await sleep(700 + Math.floor(Math.random() * 500));
  const byService = new Map<string, Array<{ id: string; name: string; ok: boolean; detail?: unknown }>>();
  for (const [service, id, name] of CHECKS) {
    const list = byService.get(service) ?? [];
    let ok = true;
    let detail: unknown = detailFor(id, examId);
    if (scn.violation && id === 'ALLOC-1') {
      ok = false;
      detail = { slots: 1350, capacity: 945_000, assigned: 897_341, orphanAssignments: 0, violations: [{ centreId: 'C-014', name: 'Government Degree College, Chittoor', shift: 2, capacity: 800, assigned: 803, counter: 800 }, { centreId: 'C-221', name: 'Zilla Parishad High School, Guntur', shift: 1, capacity: 540, assigned: 541, counter: 540 }] };
    }
    if (id === 'APPS-0' && !examOf(examId)) {
      ok = false;
      detail = { examId };
    }
    list.push({ id, name, ok, detail });
    byService.set(service, list);
  }
  const services = SERVICE_NAMES.filter((s) => s !== 'gateway').map((service) => {
    const comp = BY_NAME.get(service)!;
    const st = stateOf(comp);
    if (st === 'down') return { service, status: 'unreachable' as const, error: 'fetch failed', checks: [] };
    if (st === 'paused') return { service, status: 'unreachable' as const, error: `HTTP 503 ${service} is stopped (chaos)`, checks: [] };
    return { service, status: 'ok' as const, checks: byService.get(service) ?? [] };
  });
  const failed = services.flatMap((s) => s.checks.filter((x) => !x.ok).map((x) => ({ service: s.service, ...x })));
  const unreachable = services.filter((s) => s.status === 'unreachable').map((s) => s.service);
  return { examId, ok: failed.length === 0 && unreachable.length === 0, checked: services.reduce((n, s) => n + s.checks.length, 0), failed, unreachable, services };
});

/* ================================================================== simulators (admin-only proxy: /api/v1/ops/sim/<simulator>/...) */
const GATEWAY_DEFAULTS = { createTimeoutCount: 0, createTimeoutMs: 8000, createFailCount: 0, callbacksPerCapture: 1, duplicateDelaySec: 3600, dropFirstCallback: false, statusLagSec: 0, statusDisagree: 'none', doubleCapture: false, refundTimeoutCount: 0, refundFailCount: 0, refundPendingSec: 0, latencyMs: 0, orderTtlSec: 86400 };
const vendorDefaults = (sms: boolean) => ({ dropRate: sms ? 0.02 : 0.001, failReceiptRate: 0, rateLimitPerSec: sms ? 100 : 500, outage: false, timeoutAfterAcceptCount: 0, failNextCount: 0, failStatus: 503, latencyMs: 0, dlrDelayMs: sms ? 300 : 3000, dlrDelayJitterMs: sms ? 1700 : 17000, dlrEnabled: true, seed: sms ? 'sms-sim' : 'wa-sim', costPerMessagePaise: sms ? 18 : 55 });
const SIMCTL: Record<string, Record<string, unknown>> = {
  'payment-gateway': { ...GATEWAY_DEFAULTS },
  'sms-vendor': vendorDefaults(true),
  'whatsapp-vendor': vendorDefaults(false),
};
const DEPT_IDS = Array.from({ length: 40 }, (_, i) => `dept-${String(i + 1).padStart(2, '0')}`);
const deptCtl: { global: Record<string, unknown>; perDept: Record<string, Record<string, unknown>> } = { global: { failNext: 0 }, perDept: {} };
const resetAt: Record<string, number> = {};
const DEFAULTS_OF: Record<string, Record<string, unknown>> = { 'payment-gateway': GATEWAY_DEFAULTS, 'sms-vendor': vendorDefaults(true), 'whatsapp-vendor': vendorDefaults(false) };

function simName(c: { params: Record<string, string> }): string {
  const s = c.params.sim!;
  if (!SIM_NAMES.includes(s)) throw notFound(`unknown simulator; one of ${SIM_NAMES.join(', ')}`);
  return s;
}
const sinceReset = (sim: string): number => Math.max(0, (Date.now() - (resetAt[sim] ?? T_START)) / 1000);

function simStats(sim: string): Record<string, unknown> {
  const t = sinceReset(sim);
  step();
  const ctl = SIMCTL[sim] ?? {};
  if (sim === 'payment-gateway') {
    const orders = Math.floor(21_340 + t * 0.35);
    const captures = Math.floor(orders * 0.94);
    const per = Number(ctl.callbacksPerCapture ?? 1);
    const amount = 50_000;
    return {
      orders: { total: orders, byStatus: { CAPTURED: captures, FAILED: Math.floor(orders * 0.03), CREATED: orders - captures - Math.floor(orders * 0.03) }, createCalls: orders + 61 },
      receipts: {},
      refunds: {},
      totals: { captures, capturedPaise: captures * amount, refundedPaise: 37 * amount, refundsProcessedPaise: 37 * amount, netPaise: (captures - 37) * amount },
      callbacks: { scheduled: captures * per, sent: captures * per, delivered: captures * per - 2, failed: 0, dropped: Number(ctl.dropFirstCallback) ? captures : 0, abandoned: 0, pending: Math.max(0, Math.floor(Math.sin(t / 7) * 3) + 3) },
    };
  }
  if (sim === 'sms-vendor' || sim === 'whatsapp-vendor') {
    const sms = sim === 'sms-vendor';
    const sent = Math.floor(Q(sms ? 'jobs.notify.sms' : 'jobs.notify.whatsapp').done) + (sms ? 4_210 : 1_130);
    const dropRate = Number(ctl.dropRate ?? 0);
    const dropped = Math.round(sent * dropRate);
    const cap = Number(ctl.rateLimitPerSec ?? 0);
    const rate = Q(sms ? 'jobs.notify.sms' : 'jobs.notify.whatsapp').pub;
    return {
      accepted: sent,
      rejected429: cap > 0 && rate > cap ? Math.floor(t * (rate - cap)) : 0,
      rejected503: ctl.outage ? Math.floor(t * 4) : 0,
      failedNext: 0,
      dropped,
      delivered: sent - dropped,
      duplicateRequests: 0,
      duplicatesByRecipientAndKey: 0,
      perSecondMax: Math.min(cap || 9999, Math.max(Math.round(rate), sms ? 12 : 9)),
      dlrSent: sent - dropped,
      dlrAcked: sent - dropped,
      dlrFailed: 0,
      costPerMessage: Number(ctl.costPerMessagePaise ?? 0),
      costPaise: sent * Number(ctl.costPerMessagePaise ?? 0),
    };
  }
  if (sim === 'scan-hub') return { clockNow: iso(mockNow()), jobs: { total: 2, running: 0, done: 2, failed: 0 }, sheetsPlanned: 4_000, uploaded: 4_000, duplicates: 1_000, conflicts: 0, retries: 7, resumed: 3, bytesSent: 612_000_000, restarts: 3, drops: 3 };
  const ph = phase();
  const events = ph.resultsLive ? Math.min(40 * 2, Math.floor(sinceReset(sim) / 20) + 6) : 0;
  return { requests: events, accepted: events, rejected: 0, events, duplicates: 0, signatureFailures: 0, staleTimestamps: 0, outOfOrder: 0, rejectedWhileDown: 0, injectedFailures: 0, departments: events ? 40 : 0 };
}

reg('GET', '/api/v1/ops/sim/:sim/_control', ADMIN, (c) => {
  const sim = simName(c);
  if (sim === 'department-endpoint') return { global: { ...deptCtl.global }, perDept: deptCtl.perDept, secretsConfigured: DEPT_IDS };
  if (sim === 'scan-hub') throw notFound('the scan hub has no control switches; start hub jobs through /_control/jobs');
  return { ...SIMCTL[sim] };
}, { delay: 150 });
reg('PUT', '/api/v1/ops/sim/:sim/_control', ADMIN, (c) => {
  const sim = simName(c);
  const patch = c.body as Record<string, unknown>;
  if (sim === 'department-endpoint') {
    deptCtl.global = { ...deptCtl.global, ...patch };
    return { global: { ...deptCtl.global }, perDept: deptCtl.perDept, secretsConfigured: DEPT_IDS };
  }
  const known = SIMCTL[sim];
  if (!known) throw notFound('the scan hub has no control switches');
  for (const key of Object.keys(patch)) if (!(key in known)) throw bad(`unrecognized key: ${key}`, { key });
  SIMCTL[sim] = { ...known, ...patch };
  return { ...SIMCTL[sim] };
}, { delay: 180 });
reg('PUT', '/api/v1/ops/sim/:sim/_control/dept/:deptId', ADMIN, (c) => {
  if (simName(c) !== 'department-endpoint') throw notFound('only the department endpoint has per-department switches');
  const id = c.params.deptId!;
  deptCtl.perDept[id] = { ...(deptCtl.perDept[id] ?? {}), ...(c.body as Record<string, unknown>) };
  return { global: { ...deptCtl.global }, perDept: deptCtl.perDept, secretsConfigured: DEPT_IDS };
}, { delay: 180 });
reg('POST', '/api/v1/ops/sim/:sim/_reset', ADMIN, (c) => {
  const sim = simName(c);
  resetAt[sim] = Date.now();
  if (DEFAULTS_OF[sim]) SIMCTL[sim] = { ...DEFAULTS_OF[sim] };
  if (sim === 'department-endpoint') {
    deptCtl.global = { failNext: 0 };
    deptCtl.perDept = {};
  }
  return sim === 'sms-vendor' || sim === 'whatsapp-vendor' ? { reset: true, keysRemoved: 14 } : sim === 'payment-gateway' ? { reset: true } : { ok: true };
}, { delay: 220 });
reg('GET', '/api/v1/ops/sim/:sim/_stats', ADMIN, (c) => simStats(simName(c)), { delay: 140 });
reg('GET', '/api/v1/ops/sim/scan-hub/_control/jobs', ADMIN, () => ({
  jobs: [
    { jobId: 'a7c1e2f4-52b0-4c1d-8a3e-0d9b6f1e7a10', state: 'DONE', sheetsPlanned: 3_000, uploaded: 3_000, duplicates: 0, conflicts: 0 },
    { jobId: 'b19d6a3c-9f2e-45b7-a0c8-3e5f72d1c4b9', state: 'DONE', sheetsPlanned: 1_000, uploaded: 1_000, duplicates: 1_000, conflicts: 0 },
  ],
}), { delay: 140 });
reg('POST', '/api/v1/ops/sim/scan-hub/_control/jobs/:jobId/cancel', ADMIN, (c) => {
  if (!['a7c1e2f4-52b0-4c1d-8a3e-0d9b6f1e7a10', 'b19d6a3c-9f2e-45b7-a0c8-3e5f72d1c4b9'].includes(c.params.jobId!)) throw notFound('no such job');
  return { cancelled: true };
});

/* ================================================================== trace explorer */
function buildTrace(id: string) {
  const r = rng(`trace:${id}`);
  const base = mockNow() - 2 * MIN - Math.floor(r() * 25 * MIN);
  const examId = EXAMS[0]!.id;
  const cand = `cand-${hex(r, 8)}`;
  const events: Array<Record<string, unknown>> = [];
  const timeline: Array<Record<string, unknown>> = [];
  const T = (ms: number): string => new Date(base + ms).toISOString();
  let seq = 4_100 + Math.floor(r() * 800);
  const ev = (ms: number, type: string, producer: string, parent: string | null, payload: unknown, version = 1): string => {
    const eid = `evt-${hex(r, 10)}`;
    events.push({ seq: seq++, id: eid, type, version, wireVersion: version, examId, occurredAt: T(ms), producer, traceId: id, causationId: parent, key: cand, payload });
    timeline.push({ at: T(ms), kind: 'event', service: producer, name: `${type} v${version}`, id: eid, parentId: parent });
    return eid;
  };
  const span = (ms: number, kind: 'http' | 'event' | 'job', service: string, name: string, dur: number, parent: string | null, outcome: string = 'ok', attempt?: number): string => {
    const sid = `${id}:${service}:${name}:${ms}`;
    timeline.push({ at: T(ms), kind, service, name, id: sid, parentId: parent, outcome, durationMs: dur, ...(attempt ? { attempt } : {}) });
    return sid;
  };
  if (r() < 0.5) {
    // scenario 1: the candidate pays, the gateway answers late, the callback comes twice, one of them an hour late
    const h = span(0, 'http', 'payments', 'POST /api/v1/exams/:examId/payments/fee', 8_040, null, 'ok');
    const cb = span(8_300, 'http', 'payments', 'POST /api/v1/webhooks/payment-gateway', 24, null, 'ok');
    const vf = span(8_340, 'job', 'payments', 'jobs.payments.verify', 71, cb, 'ok', 1);
    const captured = ev(8_430, 'payment.captured', 'payments', vf, { candidateId: cand, purpose: 'EXAM_FEE', amountPaise: 50_000, orderId: `ord_${hex(r, 8)}` });
    span(8_470, 'event', 'applications', 'payment.captured -> q.applications.payments', 19, captured);
    span(8_480, 'event', 'lookup', 'payment.captured -> q.lookup.timeline', 6, captured);
    span(8_495, 'event', 'ledger', 'payment.captured -> q.ledger.all', 3, captured);
    const done = ev(8_520, 'application.completed', 'applications', captured, { candidateId: cand, rollNo: 'SG26000123', submittedAt: T(-86_400_000) });
    span(8_560, 'event', 'allocation', 'application.completed -> q.allocation.inputs', 34, done);
    span(8_565, 'event', 'admitcards', 'application.completed -> q.admitcards.inputs', 28, done);
    span(8_570, 'event', 'notifications', 'application.completed -> q.notifications.inputs', 12, done);
    span(8_575, 'event', 'results', 'application.completed -> q.results.inputs', 4, done);
    span(HOUR + 8_300, 'http', 'payments', 'POST /api/v1/webhooks/payment-gateway', 9, h, 'duplicate');
  } else {
    // scenario 4: a card render fails twice, is retried with back-off, then succeeds; the legacy consumer only sees v1
    const rel = span(0, 'http', 'admitcards', 'POST /api/v1/exams/:examId/cards/release', 118, null, 'ok');
    const plan = span(160, 'job', 'admitcards', 'jobs.cards.plan', 342, rel, 'ok', 1);
    const q = ev(520, 'card.queued', 'admitcards', plan, { candidateId: cand, version: 3, urgent: false });
    const r1 = span(700, 'job', 'admitcards', 'jobs.cards.render', 1_260, q, 'error', 1);
    const r2 = span(2_960, 'job', 'admitcards', 'jobs.cards.render', 1_240, r1, 'retry', 2);
    const r3 = span(8_200, 'job', 'admitcards', 'jobs.cards.render', 910, r2, 'ok', 3);
    const issued = ev(9_160, 'card.issued', 'admitcards', r3, { candidateId: cand, version: 3, token: hex(r, 22), centreId: 'C-014', shift: 2 }, 2);
    span(9_200, 'event', 'lookup', 'card.issued -> q.lookup.cards', 8, issued);
    span(9_210, 'event', 'lookup', 'card.issued -> q.lookup.timeline', 5, issued);
    span(9_220, 'event', 'notifications', 'card.issued -> q.notifications.inputs', 15, issued);
    span(9_230, 'event', 'ledger', 'card.issued -> q.ledger.all', 3, issued);
    span(9_240, 'event', 'legacy-consumer', 'card.issued -> q.legacy.cards', 2, issued, 'duplicate');
  }
  timeline.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return { traceId: id, services: [...new Set(timeline.map((t) => t.service as string))], timeline, events };
}
reg('GET', '/api/v1/history/trace/:traceId', OPS, (c) => {
  const id = c.params.traceId!;
  if (id.length < 4) throw bad('traceId must be at least 4 characters');
  if (/^(none|unknown|missing)/i.test(id)) throw notFound('no events or spans for this trace id');
  return buildTrace(id);
}, { delay: 260 });

