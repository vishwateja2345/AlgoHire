/**
 * #21  RANDOMISED CHAOS SOAK  (extra scenario: random action sequences + random faults, then every invariant and the independent oracles)
 *
 * !! Like #20 this scenario DISTURBS THE SHARED STACK: it pauses and (when a supervisor restarts what dies) kills components for a few
 * !! seconds at random moments, flips switches of the payment-gateway and SMS-vendor simulators for a few seconds, and moves the clock of
 * !! its own exam forward. Every fault has a duration and an undo; every barrier heals everything first; the runner cleans up again.
 *
 * Purpose
 *   The invariants must hold "under any concurrency, retry, restart or reordering". Hand-picked scenarios prove them for the cases somebody
 *   thought of. This one lets a seed decide: it generates a schedule of operations (applicants editing, submitting twice at once, clicking
 *   "pay" three times in parallel, paying twice at the bank, callbacks duplicated / dropped / an hour late, photo updates after the
 *   card was made, a centre closing, attendance arriving hours late and out of order, the same batch uploaded twice and uploads cut in
 *   half, a revised key mid-scoring ...) interleaved with random faults (a random service paused or killed, a simulator misbehaving, the
 *   clock jumping), runs it concurrently with bounded parallelism, waits for quiescence and then checks EVERYTHING:
 *     * the platform's own invariants (every service, via the control room),
 *     * and, independently of every service, an oracle per money / seats / sheets:
 *         money   per candidate: the ledger's net charge equals the bank's own ground truth (captures minus refunds) and is exactly one fee
 *                 (or a waiver) for everybody who paid, nothing for everybody who did not; one payment.captured per payer;
 *         seats   capacity never exceeded, one seat each, accessibility needs met, nobody seated who did not complete, a centre
 *                 cancellation moved exactly its own candidates and nobody else, runs on identical input have identical output;
 *         cards   every seated candidate holds exactly one valid card for the seat they hold, every older version is invalid in its QR;
 *         sheets  every present candidate has exactly one stored sheet (duplicates and resumed uploads included), scored exactly once per
 *                 key version, and the marks at the final key equal the oracle's (+1 / -0.25 / dropped / multi-answer), traced to the image;
 *         objections every paid objection is decided once, UPHELD exactly where my own diff of the two keys says the answer changed, and the
 *                 money of each batch (one fee per question in, one fee back per upheld objection) equals the bank's captures and refunds;
 *         results the published results equal the oracle's marks, merit order and selection for every candidate, every candidate reached.
 *
 * Epochs (each ends with a barrier: heal every fault, wait for quiescence, run that epoch's oracles)
 *   1 applications and money   organic candidates apply, fix their form, replace photos, submit (twice at once), click pay (three in parallel),
 *                              pay at the bank (sometimes fail first, sometimes twice), claim waivers, abandon; faults: payments / applications /
 *                              ledger paused or killed, bank callbacks duplicated, dropped, late, status lag, order timeouts, latency, double capture.
 *   2 seats and cards          late applicants complete while a FULL run and a TOP-UP run, a centre cancellation and the card release race; photo
 *                              updates reissue cards; faults: allocation / admitcards / lookup / payments paused or killed.
 *   3 sheets and scoring       attendance (out of order, duplicated, hours late, no-shows), three hubs upload (one cut in half and resumed, one uploads
 *                              the same batch twice as another hub), candidates file objections to two questions of their own paper and pay for
 *                              them at the bank, then a revised key (the first contested answer of every objection changed, plus 3 random changes
 *                              and 1 dropped question) is published mid-flight and decides them; faults: scanning / scoring / keys paused or killed.
 *   4 results                  final key, final normalisation, staged revision, the announced minute, every lookup against the oracle, every
 *                              candidate notified once per channel; faults: results / lookup / notifications paused, the SMS vendor drops.
 *
 * Reproducibility
 *   The schedule (every operation and every fault, in order) is a pure function of the seed, the scale and SOAK_FAULTS / SOAK_PUBLISH: it is
 *   PRINTED at the start (one line per step; "!" marks a fault, "|" a barrier), and `--seed N` replays it exactly (the exam id differs, nothing
 *   the schedule decides depends on it: names, answers, no-shows, key changes and the random streams inside an operation are derived from the
 *   seed; what concurrency decides, such as which request wins a race, is of course not replayable and is what the oracles are for). Steps that
 *   depend on the seats the platform chose (attendance) address "the n-th centre in use". On failure the scenario BISECTS: it replays prefixes
 *   of the schedule on fresh exams (`<exam>-b<k>`, at most SOAK_BISECT_BUDGET_S seconds, default 1800) and reports the SHORTEST PREFIX that
 *   still violates an oracle or an invariant (a prefix stops after k steps, still healing and running the oracles of the epoch it stopped in).
 *   Knobs (environment): SOAK_PREFIX=k (run only the first k steps), SOAK_PARALLEL=n (default 6), SOAK_FAULTS=0|1|2 (none / default / double),
 *   SOAK_BISECT=0 (never bisect), SOAK_PUBLISH=0 (stop after epoch 3), SOAK_INJECT_AT=n (a self-test of the bisection: a synthetic failure for
 *   every run that contains step #n; the bisection must answer n+1).
 *
 * Invariants covered   1, 2, 3, 4, 5 (marks trace to image, key version), 6, 8 (replaced card invalid), 9, and 10 in passing.
 * Scale mapping        ctx.pick: seeded applicants tiny 16 / small 60 / medium 240; organic candidates 9 / 24 / 80 (a quarter of them late); the
 *                      schedule has about 12 steps per organic candidate plus faults. Full scale (900,000) is the same engine with the oracles
 *                      sampling (money / cards / sheets are checked exhaustively up to 600 candidates, then on a spread sample; seats are always audited
 *                      in full); only tiny..medium are run in CI.
 */
import { Rng, errMsg, sha256, sleep, uuid } from '@ph/kernel';
import { buildSheetBatch, renderSheet, sha256Hex } from '../../simulators/scan-hub/generate';
import type { SheetSpec } from '../../simulators/scan-hub/generate';
import { auditAllocation, auditCancellation } from '../lib/oracle-allocation';
import type { OracleApplicant, OracleCentre, OracleSeat } from '../lib/oracle-allocation';
import { until } from '../lib/http';
import type { Stack } from '../lib/http';
import {
  ComponentCtl,
  T,
  awaitHubJob,
  bisectPrefix,
  createExam,
  dlqOfExam,
  expectedResults,
  finaliseAndStage,
  genCentres,
  genDepartments,
  genKey,
  interleave,
  ledgerHistory,
  ledgerMoney,
  mapLimit,
  patient,
  pngOf,
  registerPerson,
  renderStep,
  resilient,
  resultDocProblems,
  runLanes,
  seedApplicants,
  staffClients,
  startHubJob,
  vendorTruth,
  settled,
  waitQuiet,
} from '../lib/hardening';
import type { OracleCand, Person, Step } from '../lib/hardening';
import type { Scenario, ScenarioCtx } from '../lib/runner';

const FEE = 50_000;
const DISTRICTS = ['D01', 'D02', 'D03'];
const SAMPLE = 600;

interface Cfg {
  seeded: number;
  organic: number;
  late: number;
  centres: number;
  parallel: number;
  faultRate: number;
  publish: boolean;
}

interface Verdict {
  name: string;
  ok: boolean;
  detail?: unknown;
}

interface Cand {
  idx: number;
  p: Person;
  late: boolean;
  variant: string;
  submitted: boolean;
  waiver: boolean;
  /** every payment intent this candidate caused (platform ids) */
  intents: Set<string>;
  lastKey: string;
  order: string | null;
  /** ground truth read from the bank at a barrier: captures, and money kept (captured minus refunded) */
  bankCaptures: number;
  bankNet: number;
  /** the application is expected to be COMPLETE at the barrier: the bank captured the fee, or the fee is waived */
  expectComplete: boolean;
}

const spread = <X>(xs: readonly X[], k: number): X[] => (xs.length <= k ? [...xs] : Array.from({ length: k }, (_, i) => xs[Math.floor((i * xs.length) / k)]!));

/* ============================================================================================================== the generator */

const PAY_VARIANTS = ['pay', 'pay', 'pay', 'retry', 'retry', 'triple', 'triple', 'waiver', 'waiver', 'abandon', 'photo'] as const;

function candidateScript(rng: Rng): Array<[string, Record<string, unknown>]> {
  const variant = rng.pick(PAY_VARIANTS);
  const ops: Array<[string, Record<string, unknown>]> = [];
  const color = () => rng.int(0, 255);
  if (variant === 'waiver') ops.push(['form', { waiver: true, districts: rng.shuffle([...DISTRICTS]), ground: false }]);
  else if (rng.chance(0.6)) ops.push(['form', { waiver: false, districts: rng.shuffle([...DISTRICTS]), ground: rng.chance(0.12) }]);
  if (rng.chance(0.4)) ops.push(['photo', { r: color(), g: color(), b: color() }]);
  ops.push(['submit', {}]);
  if (rng.chance(0.4)) ops.push(['submit2', {}]);
  switch (variant) {
    case 'pay':
      ops.push(['click', { mode: 'new' }], ['bank', { outcome: 'success' }]);
      break;
    case 'retry':
      ops.push(['click', { mode: 'new' }], ['bank', { outcome: 'fail' }], ['click', { mode: 'new' }], ['bank', { outcome: 'success' }]);
      break;
    case 'triple':
      ops.push(['click', { mode: 'triple' }], ['bank', { outcome: 'success' }], ['bank', { outcome: 'success' }]);
      break;
    case 'photo':
      ops.push(['click', { mode: 'new' }], ['photo', { r: color(), g: color(), b: color() }], ['bank', { outcome: 'success' }], ['photo', { r: color(), g: color(), b: color() }]);
      break;
    case 'abandon':
      ops.push(['click', { mode: rng.pick(['new', 'triple']) }]);
      break;
    default:
      break; // waiver: nothing to pay
  }
  return ops.map(([n, a]) => [n, { ...a, variant }]);
}

type FaultSpec = Record<string, unknown>;

function faultFor(rng: Rng, epoch: number): FaultSpec {
  const pause = (svc: string) => ({ kind: 'pause', svc, ms: rng.int(1200, 3500) });
  const crash = (svc: string) => ({ kind: 'crash', svc }); // a real kill when a supervisor revives it, else a pause (see runFault)
  const sim = (name: string, patch: Record<string, unknown>) => ({ kind: 'sim', sim: name, patch, ms: rng.int(1500, 4000) });
  const clock = (lo: number, hi: number) => ({ kind: 'clock', sec: rng.int(lo, hi) });
  const table: Record<number, FaultSpec[]> = {
    1: [
      pause('payments'),
      pause('payments'),
      pause('applications'),
      pause('ledger'),
      pause('lookup'),
      crash('payments'),
      sim('payment-gateway', { callbacksPerCapture: 3 }),
      sim('payment-gateway', { callbacksPerCapture: 2, duplicateDelaySec: 3600 }),
      sim('payment-gateway', { dropFirstCallback: true }),
      sim('payment-gateway', { statusLagSec: 20 }),
      sim('payment-gateway', { createTimeoutCount: 1, createTimeoutMs: 6000 }),
      sim('payment-gateway', { latencyMs: 1200 }),
      sim('payment-gateway', { doubleCapture: true }),
      clock(100, 900),
      clock(3601, 3900),
    ],
    2: [pause('allocation'), pause('admitcards'), pause('admitcards'), pause('lookup'), pause('payments'), crash('admitcards'), crash('allocation'), clock(60, 600)],
    3: [pause('scanning'), pause('scoring'), pause('scoring'), pause('keys'), pause('lookup'), crash('scoring'), crash('scanning'), clock(60, 600)],
    4: [pause('results'), pause('scoring'), pause('lookup'), pause('notifications'), pause('departments'), sim('sms-vendor', { dropRate: 0.15 }), sim('sms-vendor', { latencyMs: 800 })],
  };
  return rng.pick(table[epoch]!);
}

function generate(rng: Rng, cfg: Cfg): Step[] {
  const mk = (epoch: number, kind: Step['kind'], name: string, lane: string, args: Record<string, unknown> = {}): Step => ({ i: -1, epoch, kind, name, lane, args });
  const out: Step[] = [];
  // the weather: faults are placed between the operations ("after the first `at` operations of the epoch finished"), so that a prefix of the
  // schedule keeps the faults that came before its cut
  const withWeather = (epoch: number, ops: Step[], per: number, from = 0): Step[] => {
    const n = cfg.faultRate === 0 ? 0 : Math.max(1, Math.round((ops.length / per) * cfg.faultRate));
    const at = Array.from({ length: n }, () => rng.int(from, ops.length)).sort((x, y) => x - y);
    const merged: Step[] = [];
    let k = 0;
    for (let i = 0; i <= ops.length; i++) {
      while (k < at.length && at[k] === i) {
        merged.push(mk(epoch, 'fault', 'fault', 'fault', { ...faultFor(rng, epoch), at: i }));
        k++;
      }
      if (i < ops.length) merged.push(ops[i]!);
    }
    return merged;
  };

  /* ---- epoch 1: the early candidates */
  const early = cfg.organic - cfg.late;
  const scripts: Step[][] = [];
  for (let c = 0; c < early; c++) scripts.push(candidateScript(rng).map(([n, a]) => mk(1, 'op', n, `cand:${c}`, a)));
  out.push(...withWeather(1, interleave(rng, scripts), 6), mk(1, 'barrier', 'money', 'barrier'));

  /* ---- epoch 2: late candidates complete while allocation, top-up, a cancellation, card release and photo updates race */
  const late: Step[][] = [];
  for (let c = early; c < cfg.organic; c++) late.push(candidateScript(rng).map(([n, a]) => mk(2, 'op', n, `cand:${c}`, { ...a, late: true })));
  const alloc = [mk(2, 'op', 'alloc:full', 'alloc'), mk(2, 'op', 'alloc:full', 'alloc', { again: true }), mk(2, 'op', 'alloc:topup', 'alloc'), mk(2, 'op', 'alloc:cancel', 'alloc', { slot: rng.int(0, 99) })];
  const cards = [mk(2, 'op', 'cards:release', 'cards'), mk(2, 'op', 'cards:release', 'cards', { again: true })];
  const photos = Array.from({ length: Math.max(1, Math.round(early / 3)) }, (_, k) => mk(2, 'op', 'photo2', `reissue:${k}`, { pick: rng.int(0, 999), r: rng.int(0, 255), g: rng.int(0, 255), b: rng.int(0, 255) }));
  out.push(...withWeather(2, interleave(rng, [...late, alloc, cards, ...photos.map((p) => [p])]), 5), mk(2, 'barrier', 'seats', 'barrier'));

  /* ---- epoch 3: attendance (the n-th centre in use: the seats are not known yet), three hubs, objections, a revised key that decides them */
  const atts = Array.from({ length: cfg.centres }, (_, k) => [mk(3, 'op', 'attendance', `centre:${k}`, { slot: k, posts: rng.int(1, 3), dupShare: rng.int(0, 40) })]);
  const ups = (['plain', 'cut', 'twice'] as const).map((mode, k) => [mk(3, 'op', 'upload', `hub:${k + 1}`, { batch: k + 1, mode })]);
  const objs = Array.from({ length: Math.max(2, Math.round(cfg.organic / 3)) }, (_, k) => [mk(3, 'op', 'objection', `obj:${k}`, { k })]);
  out.push(...withWeather(3, interleave(rng, [...atts, ...ups, ...objs, [mk(3, 'op', 'keyrev', 'keys', { changes: 3, drop: 1 })]]), 4), mk(3, 'barrier', 'sheets', 'barrier'));

  /* ---- epoch 4: the result goes live and the notification campaign runs; the weather starts after the staging (it is not idempotent) */
  if (cfg.publish) {
    const results = [mk(4, 'op', 'results:stage', 'results'), mk(4, 'op', 'results:golive', 'results'), mk(4, 'op', 'results:campaign', 'results')];
    const lookups = [0, 1, 2].map((k) => [mk(4, 'op', 'results:lookups', `look:${k}`, { k })]);
    out.push(...withWeather(4, interleave(rng, [results, ...lookups]), 3, 1), mk(4, 'barrier', 'results', 'barrier'));
  }
  return out;
}

/* ============================================================================================================== one soak */

interface Env {
  stack: Stack;
  /** the controller that took components away (the scenario's cleanup gives back whatever is still outstanding) */
  ctl: ComponentCtl;
  examId: string;
  seed: string;
  log: (m: string) => void;
  /** records a verdict (and prints it for the primary run) */
  verdict: (name: string, ok: boolean, detail?: unknown) => void;
  cfg: Cfg;
}

interface SoakOutcome {
  verdicts: Verdict[];
  anomalies: string[];
  violated: boolean;
  invariants: { ok: boolean; failed: unknown[] };
}

const toOracle = {
  applicant: (a: any): OracleApplicant => ({ candidateId: a.candidateId, rollNo: a.rollNo, submittedAt: a.submittedAt ?? '', prefs: a.districtPrefs ?? [], groundFloor: Boolean(a.needs?.groundFloor), scribe: Boolean(a.needs?.scribe) }),
  centre: (c: any): OracleCentre => ({ centreId: c.centreId, district: c.district, status: c.status, seatsPerShift: c.seatsPerShift, groundSeats: c.groundSeats, scribeSlots: c.scribeSlots }),
  seat: (s: any): OracleSeat => ({ candidateId: s.candidateId, centreId: s.centreId, shift: s.shift, seatNo: s.seatNo, ground: Boolean(s.ground), scribe: Boolean(s.scribe), fallback: Boolean(s.fallback) }),
};

async function soakOnce(env: Env, steps: Step[], prefix: number): Promise<SoakOutcome> {
  const { stack, examId, cfg } = env;
  const verdicts: Verdict[] = [];
  const anomalies: string[] = [];
  const verdict = (name: string, ok: boolean, detail?: unknown) => {
    verdicts.push({ name, ok, detail: ok ? undefined : detail });
    env.verdict(name, ok, detail);
  };
  const E = `/api/v1/exams/${examId}`;
  const base = stack.base;
  const staff = await staffClients(stack);
  const ctl = env.ctl;
  const supervised = (await ctl.mechanism()) !== 'chaos';
  // everything the schedule decides is a pure function of the seed (not of the exam id, which differs between a run and its replay)
  const tag = env.seed;
  const salt = `${env.seed.replace(/[^a-z0-9]/gi, '').slice(0, 4)}${examId.slice(-6)}`.toLowerCase();
  const simSaved = new Map<string, Record<string, unknown>>();
  /** components killed and not yet seen healthy again, with the instance id they had (a new one proves the process was really replaced) */
  const crashed = new Map<string, string | null>();
  const weather = { applied: 0, failed: [] as string[], replaced: [] as string[] };
  const heal = async () => {
    await ctl.giveAll();
    for (const [name, saved] of simSaved) await stack.sim(name as never).configure(saved).catch(() => undefined);
    simSaved.clear();
    for (const [svc, before] of crashed) {
      const t0 = Date.now();
      await ctl.healthy(svc).catch(() => undefined);
      const after = await ctl.instanceOf(svc).catch(() => null);
      if (before && after && before !== after) weather.replaced.push(`${svc} (new process after ${Math.round((Date.now() - t0) / 100) / 10} s of waiting)`);
    }
    crashed.clear();
  };

  /* ------------------------------------------------------------------ the world, before the first step */
  await createExam(stack, examId, { closesInDays: 5 });
  await genDepartments(stack, examId, 3, Math.max(12, Math.round((cfg.seeded + cfg.organic) * 0.4)));
  await genKey(stack, examId, `${tag}-key`);
  const total = cfg.seeded + cfg.organic;
  // twice the capacity the candidates need: a cancelled centre's candidates can all be placed elsewhere (what is tested is that they are, and that nobody else moves)
  await genCentres(stack, examId, { centres: cfg.centres, districts: 3, target: total * 2, seed: `${tag}-centres` });
  await seedApplicants(stack, examId, { count: cfg.seeded, startIndex: 0, seed: `${tag}-people`, districts: DISTRICTS });
  const deps = (await patient(() => staff.results_officer.get(`${E}/departments`))).body.departments as Array<{ posts: Array<{ postId: string; vacancies: number }> }>;
  const posts = deps.flatMap((d) => d.posts.map((p) => ({ postId: p.postId, vacancies: p.vacancies })));
  const keyV1 = Object.fromEntries(Object.entries((await patient(() => staff.key_expert.get(`${E}/keys/versions/1`))).body.shifts as Record<string, string[]>).map(([s, v]) => [Number(s), v])) as Record<number, string[]>;
  const cands: Cand[] = await mapLimit(Array.from({ length: cfg.organic }, (_, i) => i), 3, async (i) => {
    const p = await registerPerson(stack, examId, { label: String.fromCharCode(65 + (i % 26)), name: `Soak${i}x${salt} Zzyzx`, districtPrefs: DISTRICTS, postPrefs: ['dept-01-P1', 'dept-02-P1'] }, `${salt}${i}`);
    return { idx: i, p, late: i >= cfg.organic - cfg.late, variant: '', submitted: false, waiver: false, intents: new Set<string>(), lastKey: '', order: null, bankCaptures: 0, bankNet: 0, expectComplete: false };
  });

  const note = (s: Step, what: string) => anomalies.push(`#${s.i} ${s.name}: ${what}`);
  const expectOk = (s: Step, r: { status: number; text: string }, ok: number[], what: string) => {
    if (!(ok.includes(r.status) || (ok.length === 0 && r.status >= 200 && r.status < 300))) note(s, `${what} -> ${r.status} ${r.text.slice(0, 160)}`);
  };

  /* ------------------------------------------------------------------ operations */
  // "pay" right after "submit": the fee obligation is opened by an event the payments consumer may not have handled yet (it waits ~3 s,
  // then answers 404 NO_OBLIGATION by design); a candidate's screen asks again, with a new click (a new Idempotency-Key)
  let obligationRetries = 0;
  const clickBody = async (c: Cand, key: string) => {
    const t0 = Date.now();
    for (let k = 0; ; k++) {
      const r = await resilient(base, 'POST', `${E}/payments/fee`, { token: c.p.token, headers: { 'idempotency-key': k === 0 ? key : uuid() }, body: {} });
      if (!(r.status === 404 && r.json?.error?.code === 'NO_OBLIGATION') || Date.now() - t0 > T(60_000)) return r;
      obligationRetries++;
      await sleep(1500);
    }
  };
  const orderOf = async (c: Cand): Promise<string | null> => {
    const r = await until(`${c.p.label}${c.idx}: the live intent has a bank order`, async () => {
      const me = await resilient(base, 'GET', `${E}/payments/me`, { token: c.p.token });
      const fees = (me.json?.intents as Array<{ id: string; status: string; orderId: string | null; purpose: string }> | undefined)?.filter((i) => i.purpose === 'EXAM_FEE') ?? [];
      const live = fees.filter((i) => i.status === 'PENDING' || i.status === 'CREATED').find((i) => i.orderId);
      return live ?? (fees.some((i) => ['CAPTURED', 'WAIVED'].includes(i.status)) ? { id: '', orderId: null } : null);
    }, { timeoutMs: T(90_000), everyMs: 700 }).catch(() => null);
    return r?.orderId ?? null;
  };
  const record = (c: Cand, r: { json?: any }) => {
    const id = r.json?.intent?.id as string | undefined;
    if (id) c.intents.add(id);
    if (r.json?.intent?.orderId) c.order = r.json.intent.orderId as string;
  };

  const runOp = async (s: Step): Promise<void> => {
    const a = s.args as Record<string, any>;
    const c = s.lane.startsWith('cand:') ? cands[Number(s.lane.slice(5))] : undefined;
    switch (s.name) {
      case 'form': {
        c!.waiver = Boolean(a.waiver);
        const r = await resilient(base, 'PUT', `${E}/applications/me`, { token: c!.p.token, body: { name: c!.p.name, dob: c!.p.dob, phone: c!.p.phone, email: c!.p.email, category: 'GEN', needs: { groundFloor: Boolean(a.ground), scribe: false }, districtPrefs: a.districts, postPrefs: ['dept-01-P1', 'dept-02-P1'], ...(a.waiver ? { waiverClaim: { category: 'BPL', certificateNo: `BPL-${salt}-${c!.idx}` } } : { waiverClaim: null }) } });
        expectOk(s, r, [200], 'save the form');
        return;
      }
      case 'photo':
      case 'photo2': {
        const target = s.name === 'photo2' ? (() => { const done = cands.filter((x) => x.submitted && !x.late); return done.length ? done[a.pick % done.length] : undefined; })() : c;
        if (!target) return;
        const r = await resilient(base, 'PUT', `${E}/applications/me/photo`, { token: target.p.token, raw: pngOf(a.r, a.g, a.b), headers: { 'content-type': 'image/png' } });
        expectOk(s, r, [200], 'replace the photo');
        return;
      }
      case 'submit': {
        const r = await resilient(base, 'POST', `${E}/applications/me/submit`, { token: c!.p.token, body: {} });
        expectOk(s, r, [200], 'submit');
        if (r.status === 200) {
          c!.submitted = true;
          c!.p.roll = r.json?.rollNo ?? c!.p.roll;
          c!.variant = String(a.variant);
        }
        return;
      }
      case 'submit2': {
        const rs = await Promise.all([0, 1].map(() => resilient(base, 'POST', `${E}/applications/me/submit`, { token: c!.p.token, body: {} })));
        if (!rs.every((r) => r.status === 200 && r.json?.rollNo === rs[0]!.json?.rollNo)) note(s, `two simultaneous submits answered ${rs.map((r) => r.status)} with rolls ${rs.map((r) => r.json?.rollNo)}`);
        return;
      }
      case 'click': {
        if (c!.intents.size > 0 && c!.order === null) {
          // the first attempt failed at the bank and the platform hears of it by callback: a click before that would only return the dead intent
          await until('the failed attempt is closed', async () => {
            const me = await resilient(base, 'GET', `${E}/payments/me`, { token: c!.p.token });
            return (me.json?.intents as Array<{ status: string }> | undefined)?.some((i) => i.status === 'PENDING' || i.status === 'CREATED') ? null : true;
          }, { timeoutMs: T(45_000), everyMs: 800 }).catch(() => undefined);
        }
        const keys = a.mode === 'triple' ? [uuid(), uuid()] : [uuid()];
        c!.lastKey = keys[0]!;
        const rs = await Promise.all(a.mode === 'triple' ? [clickBody(c!, keys[0]!), clickBody(c!, keys[0]!), clickBody(c!, keys[1]!)] : [clickBody(c!, keys[0]!)]);
        for (const r of rs) if (![200, 201, 202].includes(r.status)) note(s, `click pay -> ${r.status} ${r.text.slice(0, 140)}`);
        const ids = new Set(rs.filter((r) => r.json?.intent?.id).map((r) => r.json.intent.id));
        if (ids.size > 1) note(s, `${rs.length} parallel clicks made ${ids.size} intents: ${[...ids]}`);
        for (const r of rs) record(c!, r);
        return;
      }
      case 'bank': {
        if (!c!.submitted) return;
        const order = c!.order ?? (await orderOf(c!));
        if (!order) return void note(s, 'no bank order to pay');
        const r = await resilient(base, 'POST', `/api/v1/demo/pay/${encodeURIComponent(order)}`, { body: { outcome: a.outcome }, budgetMs: T(60_000) });
        if (a.outcome === 'fail') c!.order = null;
        if (![200, 404, 409].includes(r.status)) note(s, `pay at the bank -> ${r.status} ${r.text.slice(0, 120)}`);
        return;
      }
      case 'alloc:full':
      case 'alloc:topup': {
        const kind = s.name === 'alloc:full' ? 'FULL' : 'TOPUP';
        if (kind === 'TOPUP') await until('every late applicant is known to allocation', async () => ((await staff.controller.get(`${E}/allocation/summary`, { query: { centres: 'false' } })).body.applicants?.active ?? 0) >= completeCount(), { timeoutMs: T(240_000), everyMs: 800 }).catch(() => undefined);
        else await until('the early applicants are known to allocation', async () => ((await staff.controller.get(`${E}/allocation/summary`, { query: { centres: 'false' } })).body.applicants?.active ?? 0) >= cfg.seeded + cands.filter((x) => !x.late && x.expectComplete).length, { timeoutMs: T(240_000), everyMs: 800 }).catch(() => undefined);
        const r = await resilient(base, 'POST', `${E}/allocation/runs`, { token: staff.controller.token, body: { kind, seed: `${tag}-alloc` } });
        const runId = r.json?.runId ?? r.json?.error?.details?.runId;
        if (![202, 409].includes(r.status) || !runId) return void note(s, `${kind} run -> ${r.status} ${r.text.slice(0, 140)}`);
        const run = await until(`${kind} run completes`, async () => {
          const x = await resilient(base, 'GET', `${E}/allocation/runs/${runId}`, { token: staff.controller.token });
          return ['COMPLETED', 'UNCHANGED', 'FAILED'].includes(x.json?.state) ? x.json : null;
        }, { timeoutMs: T(240_000), everyMs: 700 }).catch(() => null);
        if (run?.state === 'FAILED' && kind === 'FULL' && run.error?.code === 'ALLOCATION_WOULD_CHANGE') env.log(`#${s.i} the repeated FULL run was refused as designed (409 ALLOCATION_WOULD_CHANGE): applicants joined since the first one; seats are not rewritten`);
        else if (!run || run.state === 'FAILED') note(s, `${kind} run ${runId} ${run?.state ?? 'did not finish'}: ${JSON.stringify(run?.error ?? '').slice(0, 160)}`);
        else if (kind === 'FULL') fullRuns.push({ runId, inputDigest: run.inputDigest, outputDigest: run.outputDigest });
        return;
      }
      case 'alloc:cancel': {
        await until('a full run exists', async () => fullRuns.length > 0, { timeoutMs: T(300_000), everyMs: 500 }).catch(() => undefined);
        const seatsBefore = await listAll(`${E}/allocation/assignments`, staff.controller.token);
        const byCentre = new Map<string, number>();
        for (const x of seatsBefore) byCentre.set(x.centreId, (byCentre.get(x.centreId) ?? 0) + 1);
        const centreIds = [...byCentre.keys()].sort();
        if (centreIds.length < 3) return void note(s, `not enough centres in use to cancel one (${centreIds.length})`);
        const centreId = centreIds[a.slot % centreIds.length]!;
        const r = await resilient(base, 'POST', `${E}/allocation/centres/${encodeURIComponent(centreId)}/cancel`, { token: staff.controller.token, body: { reason: `soak: centre ${centreId} unusable` } });
        if (![200, 201, 202].includes(r.status) || !r.json?.operationId) return void note(s, `cancel ${centreId} -> ${r.status} ${r.text.slice(0, 140)}`);
        const op = await until('the cancellation completes', async () => {
          const x = await resilient(base, 'GET', `${E}/allocation/operations/${r.json.operationId}`, { token: staff.controller.token });
          return ['COMPLETED', 'FAILED'].includes(x.json?.state) ? x.json : null;
        }, { timeoutMs: T(240_000), everyMs: 700 }).catch(() => null);
        if (!op || op.state !== 'COMPLETED') note(s, `cancel ${centreId}: ${op?.state ?? 'unfinished'}`);
        const seatsAfter = await listAll(`${E}/allocation/assignments`, staff.controller.token);
        cancellation = { centreId, before: seatsBefore, after: seatsAfter, op };
        return;
      }
      case 'cards:release': {
        const r = await resilient(base, 'POST', `${E}/cards/release`, { token: staff.controller.token, body: {} });
        if (![200, 202, 409].includes(r.status)) note(s, `card release -> ${r.status} ${r.text.slice(0, 140)}`);
        return;
      }
      default:
        throw new Error(`no such operation ${s.name}`);
    }
  };

  const fullRuns: Array<{ runId: string; inputDigest?: string; outputDigest?: string }> = [];
  let cancellation: { centreId: string; before: any[]; after: any[]; op: any } | null = null;
  const completeCount = () => cfg.seeded + cands.filter((x) => x.expectComplete).length;
  /** Every page of a cursor-paged list; a page that is not a 200 is an error (a silently short list would make an oracle pass or fail for the wrong reason). */
  const listAll = async (path: string, token: string | undefined, o: { limit?: number } = {}): Promise<any[]> => {
    const out: any[] = [];
    let cursor: string | undefined;
    for (;;) {
      const r = await resilient(base, 'GET', path, { token, query: { limit: o.limit ?? 1000, cursor }, budgetMs: T(120_000) });
      if (r.status !== 200) throw new Error(`GET ${path} -> ${r.status || r.error} ${r.text.slice(0, 120)}`);
      out.push(...((r.json?.items as any[]) ?? []));
      if (!r.json?.nextCursor) return out;
      cursor = r.json.nextCursor;
    }
  };

  const runFault = async (s: Step): Promise<void> => {
    const a = s.args as Record<string, any>;
    try {
      if (a.kind === 'pause' || (a.kind === 'crash' && !supervised)) {
        await ctl.take(a.svc, 'pause');
        await sleep(a.kind === 'crash' ? 1500 : a.ms);
        await ctl.give(a.svc);
      } else if (a.kind === 'crash') {
        crashed.set(a.svc, await ctl.instanceOf(a.svc).catch(() => null));
        await ctl.take(a.svc, 'crash');
      } else if (a.kind === 'sim') {
        const sim = stack.sim(a.sim);
        const saved = await sim.control();
        const restore: Record<string, unknown> = {};
        for (const k of Object.keys(a.patch)) restore[k] = (saved as Record<string, unknown>)[k];
        const keep = simSaved.get(a.sim) ?? {};
        for (const [k, v] of Object.entries(restore)) if (!(k in keep)) keep[k] = v;
        simSaved.set(a.sim, keep);
        await sim.configure(a.patch);
        await sleep(a.ms);
        await sim.configure(restore);
      } else if (a.kind === 'clock') {
        await stack.clock.advance(examId, a.sec);
      }
      weather.applied++;
    } catch (e) {
      weather.failed.push(`#${s.i} ${a.kind} ${a.svc ?? a.sim ?? ''}: ${errMsg(e).slice(0, 100)}`);
      env.log(`fault ${renderStep(s)} could not be applied: ${errMsg(e).slice(0, 120)}`);
    }
  };

  /** One epoch: its operations run concurrently (bounded), its faults wait for their place in the schedule, then everything is healed. */
  const runEpoch = async (list: Step[], op: (s: Step) => Promise<void>) => {
    const ops = list.filter((s) => s.kind === 'op');
    const progress = { done: 0 };
    const running = new Map<number, { s: Step; since: number }>();
    const t0 = Date.now();
    env.log(`epoch ${list[0]?.epoch ?? '?'}: ${ops.length} operations and ${list.length - ops.length} faults, at most ${cfg.parallel} operations at once`);
    // a heartbeat: where a long epoch is, and what it is waiting for
    const beat = setInterval(() => {
      const waiting = [...running.values()].map((r) => `#${r.s.i} ${r.s.name} (${Math.round((Date.now() - r.since) / 1000)} s)`).join(', ');
      env.log(`  ... ${Math.round((Date.now() - t0) / 1000)} s: ${progress.done}/${ops.length} operations done; running: ${waiting || 'only faults'}`);
    }, 45_000);
    try {
      await runLanes(
        list.filter((s) => s.kind !== 'barrier'),
        cfg.parallel,
        async (s) => {
          if (s.kind === 'fault') {
            const at = Math.min(Number(s.args.at), ops.length);
            await until(`fault #${s.i} waits for ${at} operations`, async () => progress.done >= at, { timeoutMs: T(600_000), everyMs: 200 }).catch(() => undefined);
            await runFault(s);
          } else {
            running.set(s.i, { s, since: Date.now() });
            try {
              await op(s);
            } catch (e) {
              note(s, `threw ${errMsg(e).slice(0, 200)}`);
            }
            running.delete(s.i);
            progress.done++;
          }
        },
      );
    } finally {
      clearInterval(beat);
    }
    await heal();
  };

  /* ------------------------------------------------------------------ barrier helpers */
  const settleApplications = async (label: string, expected: Cand[]) => {
    // time-driven recovery (sweeps, late callbacks) needs the exam clock to move: nudge it while waiting
    let nudge = 0;
    const done = await until(`${label}: every paying applicant is COMPLETE`, async () => {
      const states = await mapLimit(expected, 6, async (c) => (await resilient(base, 'GET', `${E}/applications/me`, { token: c.p.token })).json?.status);
      if (states.every((x) => x === 'COMPLETE')) return true;
      if (++nudge % 8 === 0) await stack.clock.advance(examId, 70);
      return null;
    }, { timeoutMs: T(420_000), everyMs: 1500 }).catch(() => false);
    return done === true;
  };

  /** What really happened to each candidate's money, read from the bank (one read for everybody) and from the platform's list of their intents. */
  const learnTruth = async (list: Cand[]) => {
    const receipts = ((await stack.sim('payment-gateway').stats()).receipts ?? {}) as Record<string, { captures: number; capturedPaise: number; refundedPaise: number }>;
    await mapLimit(list, 6, async (c) => {
      const me = (await resilient(base, 'GET', `${E}/payments/me`, { token: c.p.token })).json;
      const ids = [...new Set<string>([...c.intents, ...((me?.intents as Array<{ id: string; purpose: string }> | undefined) ?? []).filter((i) => i.purpose === 'EXAM_FEE').map((i) => i.id)])];
      c.bankCaptures = ids.reduce((n, id) => n + (receipts[id]?.captures ?? 0), 0);
      c.bankNet = ids.reduce((n, id) => n + (receipts[id]?.capturedPaise ?? 0) - (receipts[id]?.refundedPaise ?? 0), 0);
      c.expectComplete = c.submitted && (c.waiver || c.bankCaptures > 0);
    });
  };

  const moneyOracle = async () => {
    const early = cands.filter((c) => !c.late);
    await learnTruth(early);
    const payers = early.filter((c) => c.expectComplete);
    const ok = await settleApplications('epoch 1', payers);
    verdict(`money: all ${payers.length} early applicants who paid at the bank or were waived are COMPLETE`, ok, payers.length);
    await waitQuiet(stack, { only: (q) => /payments|applications|ledger/.test(q), timeoutMs: T(180_000) }).catch(() => undefined);
    await learnTruth(early);
    await verifyMoney(early, 'epoch 1');
  };

  const verifyMoney = async (list: Cand[], label: string) => {
    const bad: string[] = [];
    const captured = await ledgerHistory(stack, examId, ['payment.captured']);
    const rows = await mapLimit(spread(list, SAMPLE), 4, async (c) => {
      const money = await patient(() => ledgerMoney(staff.finance, examId, c.p.id));
      const app = (await resilient(base, 'GET', `${E}/applications/me`, { token: c.p.token })).json?.status as string;
      const events = captured.filter((e) => e.payload?.candidateId === c.p.id).length;
      return { c, money, app, events };
    });
    for (const { c, money, app, events } of rows) {
      const who = `${c.p.label}${c.idx}(${c.variant || 'no submit'})`;
      if (money.netPaise !== c.bankNet) bad.push(`${who}: ledger net ${money.netPaise} != the bank's own net ${c.bankNet} (${JSON.stringify(money)})`);
      if (c.waiver && c.submitted) {
        if (money.waivers !== 1 || money.charges !== 0 || c.bankCaptures !== 0) bad.push(`${who}: waiver claim: ${JSON.stringify(money)}, bank captures ${c.bankCaptures}`);
      } else if (c.bankCaptures > 0) {
        if (money.netPaise !== FEE) bad.push(`${who}: the bank captured ${c.bankCaptures} time(s) but the net fee is ${money.netPaise}`);
        if (events !== 1) bad.push(`${who}: ${events} payment.captured events`);
      } else if (money.netPaise !== 0 || money.charges > 0) bad.push(`${who}: never captured at the bank but the ledger shows ${JSON.stringify(money)}`);
      if (c.expectComplete !== (app === 'COMPLETE')) bad.push(`${who}: application ${app}, expected ${c.expectComplete ? 'COMPLETE' : 'not complete'}`);
    }
    verdict(`${label}: money: for ${rows.length} organic applicants the ledger's net charge equals the bank's own ground truth, is exactly one fee (or a waiver) for payers and nothing for the rest, one payment.captured per payer`, bad.length === 0, bad.slice(0, 5));
  };

  const seatsOracle = async () => {
    await learnTruth(cands);
    await settleApplications('epoch 2', cands.filter((c) => c.expectComplete));
    await waitQuiet(stack, { only: (q) => /payments|applications|ledger/.test(q), timeoutMs: T(180_000) }).catch(() => undefined);
    await learnTruth(cands);
    await verifyMoney(cands, 'epoch 2 (early and late applicants together)');
    await until('allocation knows every completed applicant', async () => ((await staff.controller.get(`${E}/allocation/summary`, { query: { centres: 'false' } })).body.applicants?.active ?? 0) >= completeCount(), { timeoutMs: T(240_000), everyMs: 1000 }).catch(() => undefined);
    // everyone who can be seated is seated: a last top-up if a late completion arrived after the scheduled one, then the cards
    const r = await resilient(base, 'POST', `${E}/allocation/runs`, { token: staff.controller.token, body: { kind: 'TOPUP', seed: `${tag}-alloc-final` } });
    const runId = r.json?.runId ?? r.json?.error?.details?.runId;
    if (runId) await until('the final top-up completes', async () => ['COMPLETED', 'UNCHANGED', 'FAILED'].includes((await resilient(base, 'GET', `${E}/allocation/runs/${runId}`, { token: staff.controller.token })).json?.state), { timeoutMs: T(240_000), everyMs: 700 }).catch(() => undefined);
    await resilient(base, 'POST', `${E}/cards/release`, { token: staff.controller.token, body: {} });
    const seats = await listAll(`${E}/allocation/assignments`, staff.controller.token);
    const centres = await listAll(`${E}/allocation/centres`, staff.controller.token);
    const unseated = ((await listAll(`${E}/allocation/unallocated`, staff.controller.token)) as Array<{ candidateId?: string } | string>).map((x) => (typeof x === 'string' ? x : x.candidateId!));
    const exported = await listAll(`${E}/applications/export`, stack.admin.token, { limit: 5000 });
    const active = exported.filter((a) => a.status === 'COMPLETE');
    const audit = auditAllocation({ applicants: active.map(toOracle.applicant), centres: centres.map(toOracle.centre), shifts: [1, 2, 3], seats: seats.map(toOracle.seat), reportedUnseated: unseated, replayGeneral: false });
    verdict(`seats: the oracle audit of ${seats.length} seats for ${active.length} completed applicants finds no violation (one seat each, capacity never exceeded, accessibility needs met, nobody unseated while a usable seat exists, nobody seated who did not complete)`, audit.ok, audit.violations.slice(0, 4));
    if (cancellation) {
      const move = auditCancellation({ cancelledCentreId: cancellation.centreId, before: cancellation.before.map(toOracle.seat), after: cancellation.after.map(toOracle.seat), applicants: active.map(toOracle.applicant), centres: centres.map(toOracle.centre), shifts: [1, 2, 3] });
      verdict(`seats: the cancellation of ${cancellation.centreId} moved exactly its own candidates (everybody else kept the identical centre, shift and seat) and nobody ended in a cancelled centre`, move.ok, move.violations.slice(0, 4));
    } else verdict('seats: a centre was cancelled during the epoch', false, 'the cancel step did not complete');
    const byInput = new Map<string, Set<string>>();
    for (const f of fullRuns) if (f.inputDigest) byInput.set(f.inputDigest, (byInput.get(f.inputDigest) ?? new Set()).add(f.outputDigest ?? '?'));
    verdict(`seats: FULL runs on identical input gave identical output (${fullRuns.length} runs, ${byInput.size} distinct inputs)`, [...byInput.values()].every((o) => o.size === 1), [...byInput]);
    // cards: one valid card per seated candidate, for the seat they hold now; older versions invalid in their QR
    const want = seats.length;
    await until(`${want} cards issued and none still queued`, async () => {
      const s = (await resilient(base, 'GET', `${E}/cards/summary`, { token: staff.controller.token })).json;
      return s?.cards?.QUEUED === 0 && (s?.cards?.ISSUED ?? 0) >= want ? true : null;
    }, { timeoutMs: T(300_000), everyMs: 1500 }).catch(() => undefined);
    await waitQuiet(stack, { only: (q) => /admitcards|cards|lookup/.test(q), timeoutMs: T(180_000) }).catch(() => undefined);
    const seatOf = new Map(seats.map((x: any) => [x.candidateId, x]));
    const cardBad: string[] = [];
    await mapLimit(spread(seats, SAMPLE), 6, async (x: any) => {
      const h = (await resilient(base, 'GET', `${E}/cards/candidates/${x.candidateId}`, { token: staff.helpdesk.token })).json as { versions: Array<{ version: number; status: string; token: string; seat?: { centreId: string; shift: number; seatNo: number } }>; seat?: { centreId: string; seatNo: number } };
      const live = h?.versions?.filter((v) => v.status === 'ISSUED') ?? [];
      const seat = seatOf.get(x.candidateId)!;
      if (live.length !== 1) return void cardBad.push(`${x.rollNo}: ${live.length} live cards (${h?.versions?.map((v) => `${v.version}:${v.status}`)})`);
      if (live[0]!.seat && (live[0]!.seat.centreId !== seat.centreId || live[0]!.seat.seatNo !== seat.seatNo || live[0]!.seat.shift !== seat.shift)) cardBad.push(`${x.rollNo}: the live card says ${JSON.stringify(live[0]!.seat)}, the seat is ${seat.centreId}/${seat.shift}/${seat.seatNo}`);
      const q = await resilient(base, 'GET', `/api/v1/verify/${encodeURIComponent(live[0]!.token)}`, {});
      if (q.json?.valid !== true) cardBad.push(`${x.rollNo}: the live card's QR says ${q.json?.status}`);
      for (const old of h.versions.filter((v) => v.status !== 'ISSUED').slice(0, 2)) {
        const o = await resilient(base, 'GET', `/api/v1/verify/${encodeURIComponent(old.token)}`, {});
        if (o.json?.valid !== false) cardBad.push(`${x.rollNo}: v${old.version} (${old.status}) still verifies as ${o.json?.status}`);
      }
    });
    verdict(`cards: ${Math.min(SAMPLE, seats.length)} sampled seated candidates hold exactly one valid card for the seat they hold now; every replaced or withdrawn version is invalid in its QR`, cardBad.length === 0, cardBad.slice(0, 5));
  };

  /* ---- epoch 3 state shared with its barrier (prepared when the epoch starts: the seats are known by then) */
  let seats3: any[] = [];
  let centres3: string[] = [];
  let present: Array<{ rollNo: string; candidateId: string; shift: number; centreId: string }> = [];
  let noShow = new Set<string>();
  let plan: ReturnType<typeof buildSheetBatch> | null = null;
  let sheets3: SheetSpec[] = [];
  let keyLatest: Record<number, string[]> = keyV1;
  let keyVersionLatest = 1;

  const prepare3 = async () => {
    seats3 = (await listAll(`${E}/allocation/assignments`, staff.controller.token)).sort((p: any, q: any) => (p.rollNo < q.rollNo ? -1 : 1));
    centres3 = [...new Set(seats3.map((x: any) => x.centreId as string))].sort();
    // 8% of the seated candidates (at least one) never turn up: the ones whose hash of (seed, roll) is smallest
    const hashOf = new Map(seats3.map((x: any) => [x.rollNo as string, sha256(`${tag}:${x.rollNo}`)]));
    const absent = seats3.length < 2 ? [] : [...seats3].sort((p: any, q: any) => (hashOf.get(p.rollNo)! < hashOf.get(q.rollNo)! ? -1 : 1)).slice(0, Math.max(1, Math.round(seats3.length * 0.08)));
    noShow = new Set(absent.map((x: any) => x.rollNo as string));
    present = seats3.filter((x: any) => !noShow.has(x.rollNo)).map((x: any) => ({ rollNo: x.rollNo, candidateId: x.candidateId, shift: x.shift, centreId: x.centreId }));
    plan = buildSheetBatch({ examId, rollNos: present.map((x) => ({ rollNo: x.rollNo, shift: x.shift })), seed: `${tag}-sheets` });
    sheets3 = new Rng(`${env.seed}:sheets`).shuffle([...plan.sheets]);
    env.log(`epoch 3: ${seats3.length} seated candidates in ${centres3.length} centres, ${noShow.size} no-shows, ${present.length} sheets to come`);
  };

  /** Attendance of one centre: several events per candidate with device times out of order, split over several posts, some posts repeated. */
  const att = async (s: Step) => {
    const a = s.args as Record<string, any>;
    const centre = centres3[a.slot];
    if (!centre) return;
    const rng = new Rng(`${env.seed}:att:${a.slot}`);
    const here = seats3.filter((x) => x.centreId === centre);
    const token = (await patient(() => stack.mint({ role: 'centre', centreId: centre, name: `centre ${centre}` }))).token;
    const nowMs = Date.parse((await stack.clock.get(examId)).now);
    const events: Array<{ rollNo: string; status: 'PRESENT' | 'ABSENT'; recordedAt: string }> = [];
    for (const x of here) {
      const n = rng.int(1, 3);
      // distinct device times; the LAST one decides (last write wins by device time, whatever the arrival order)
      const times = [...new Set(Array.from({ length: n }, () => nowMs - rng.int(60, 6 * 3600) * 1000))].sort((p, q) => p - q);
      times.forEach((t, k) => {
        const status = k === times.length - 1 ? (noShow.has(x.rollNo) ? 'ABSENT' : 'PRESENT') : rng.chance(0.5) ? 'ABSENT' : 'PRESENT';
        events.push({ rollNo: x.rollNo, status, recordedAt: new Date(t).toISOString() });
      });
    }
    const shuffled = rng.shuffle([...events]);
    const dups = shuffled.filter(() => rng.chance(a.dupShare / 100));
    const posts = Array.from({ length: a.posts }, (_, k) => shuffled.filter((_, i) => i % a.posts === k));
    posts.push(dups);
    for (const p of posts) {
      if (p.length === 0) continue;
      const r = await resilient(base, 'POST', `${E}/attendance`, { token, body: { centreId: centre, entries: p } });
      if (r.status !== 200) note(s, `attendance post for ${centre} -> ${r.status} ${r.text.slice(0, 140)}`);
      else if (JSON.stringify(r.json).includes('REJECTED')) note(s, `attendance rejected entries at ${centre}: ${JSON.stringify(r.json).slice(0, 200)}`);
      await sleep(rng.int(0, 300));
    }
  };

  const upload = async (s: Step) => {
    const a = s.args as Record<string, any>;
    const mine = sheets3.filter((_, i) => i % 3 === a.batch - 1);
    if (mine.length === 0) return;
    const other = await patient(() => stack.mint({ role: 'hub', hubId: `H-${salt}-9`, name: 'another hub' }));
    const job = await startHubJob(stack, { examId, hubId: `H-${salt}-${a.batch}`, batchId: `B${a.batch}`, sheets: mine, seed: `${tag}-sheets`, concurrency: 3, chunkBytes: 2048, maxRetries: 90, ...(a.mode === 'cut' ? { breakEverySheets: 3 } : {}), ...(a.mode === 'twice' ? { duplicateBatch: true, asHubId: `H-${salt}-9`, asToken: other.token } : {}) });
    const rep = await awaitHubJob(stack, job, T(420_000));
    if (rep.state !== 'DONE' || rep.errors.length > 0) note(s, `hub job ${a.mode}: ${rep.state} ${JSON.stringify(rep.errors).slice(0, 200)}`);
  };

  /* ---- objections: filed and paid at the bank before the revised key is published (the revision is what decides them) */
  interface Objector {
    c: Cand;
    shift: number;
    qs: number[];
    claimed: string[];
    batchId: string | null;
    intentIds: Set<string>;
  }
  const objectors: Objector[] = [];
  let objectionOps = 0;
  const objectionSteps = () => todo.filter((s) => s.name === 'objection').length;
  const bankReceipts = async () => ((await stack.sim('payment-gateway').stats()).receipts ?? {}) as Record<string, { captures: number; capturedPaise: number; refundedPaise: number }>;
  /** every payment intent of this objection batch, from the platform's list of the candidate's intents and from what the click returned */
  const objectionIntents = async (o: Objector): Promise<string[]> => {
    const me = (await resilient(base, 'GET', `${E}/payments/me`, { token: o.c.p.token })).json;
    const mine = ((me?.intents as Array<{ id: string; purpose: string; refId: string | null }> | undefined) ?? []).filter((i) => i.purpose === 'OBJECTION_FEE' && i.refId === o.batchId).map((i) => i.id);
    return [...new Set([...o.intentIds, ...mine])];
  };

  const objection = async (s: Step) => {
    const a = s.args as { k: number };
    try {
      const eligible = cands.filter((c) => c.expectComplete && seats3.some((x: any) => x.candidateId === c.p.id));
      const c = eligible[a.k];
      if (!c) return;
      const shift = seats3.find((x: any) => x.candidateId === c.p.id).shift as number;
      const rng = new Rng(`${env.seed}:obj:${a.k}`);
      const q1 = rng.int(1, 150);
      let q2 = rng.int(1, 150);
      while (q2 === q1) q2 = rng.int(1, 150);
      const qs = [q1, q2].sort((x, y) => x - y);
      const claimed = qs.map(() => 'ABCD'[rng.int(0, 3)]!);
      const o: Objector = { c, shift, qs, claimed, batchId: null, intentIds: new Set() };
      objectors.push(o);
      // the seat reaches the keys service by an event: "no seat on record" is answered by asking again, like a candidate's screen would
      const body = { expectedShift: shift, questions: qs.map((q, i) => ({ q, claimed: claimed[i], reason: `soak objection ${a.k}` })) };
      const tFile = Date.now();
      let r = await resilient(base, 'POST', `${E}/objections`, { token: c.p.token, body });
      while (r.status === 422 && r.json?.error?.code === 'NO_SEAT_ASSIGNMENT' && Date.now() - tFile < T(60_000)) {
        await sleep(1500);
        r = await resilient(base, 'POST', `${E}/objections`, { token: c.p.token, body });
      }
      if (![200, 201].includes(r.status) || !r.json?.batchId) return void note(s, `file objections -> ${r.status} ${r.text.slice(0, 160)}`);
      o.batchId = r.json.batchId as string;
      // the fee obligation of the batch is opened by an event: a 404 NO_OBLIGATION is answered by asking again, like the exam fee
      const t0 = Date.now();
      let pay = await resilient(base, 'POST', `${E}/payments/objection-fee`, { token: c.p.token, headers: { 'idempotency-key': uuid() }, body: { batchId: o.batchId } });
      while (pay.status === 404 && pay.json?.error?.code === 'NO_OBLIGATION' && Date.now() - t0 < T(60_000)) {
        obligationRetries++;
        await sleep(1500);
        pay = await resilient(base, 'POST', `${E}/payments/objection-fee`, { token: c.p.token, headers: { 'idempotency-key': uuid() }, body: { batchId: o.batchId } });
      }
      if (![200, 201, 202].includes(pay.status)) return void note(s, `pay the objection fee -> ${pay.status} ${pay.text.slice(0, 160)}`);
      if (pay.json?.intent?.id) o.intentIds.add(pay.json.intent.id as string);
      const order = (pay.json?.intent?.orderId as string | null) ?? (await until('the objection intent has a bank order', async () => {
        const me = (await resilient(base, 'GET', `${E}/payments/me`, { token: c.p.token })).json;
        return (me?.intents as Array<{ purpose: string; refId: string | null; orderId: string | null }> | undefined)?.find((i) => i.purpose === 'OBJECTION_FEE' && i.refId === o.batchId && i.orderId)?.orderId ?? null;
      }, { timeoutMs: T(90_000), everyMs: 700 }).catch(() => null));
      if (!order) return void note(s, 'the objection payment has no bank order');
      const bank = await resilient(base, 'POST', `/api/v1/demo/pay/${encodeURIComponent(order)}`, { body: { outcome: 'success' }, budgetMs: T(60_000) });
      if (![200, 404, 409].includes(bank.status)) note(s, `pay the objection at the bank -> ${bank.status} ${bank.text.slice(0, 120)}`);
    } finally {
      objectionOps++;
    }
  };

  const keyrev = async (s: Step) => {
    const a = s.args as Record<string, any>;
    const rng = new Rng(`${env.seed}:keyrev`);
    // the objections that were paid at the bank must be FILED before the revision: it is the revision that decides them
    await until('the objection operations have finished', async () => objectionOps >= objectionSteps(), { timeoutMs: T(600_000), everyMs: 700 }).catch(() => undefined);
    const receipts = await bankReceipts();
    const paid: Objector[] = [];
    for (const o of objectors) if (o.batchId && (await objectionIntents(o)).some((id) => (receipts[id]?.captures ?? 0) > 0)) paid.push(o);
    await until('every captured objection batch is PAID (its objections FILED)', async () => {
      for (const o of paid) {
        const me = (await resilient(base, 'GET', `${E}/objections/me`, { token: o.c.p.token })).json;
        if ((me?.batches as Array<{ batchId: string; status: string }> | undefined)?.find((b) => b.batchId === o.batchId)?.status !== 'PAID') return null;
      }
      return true;
    }, { timeoutMs: T(180_000), everyMs: 1500 }).catch(() => undefined);
    const v2: Record<number, string[]> = Object.fromEntries(Object.entries(keyV1).map(([k, v]) => [Number(k), [...v]]));
    const shifts = Object.keys(v2).map(Number);
    // the first question of every paid objection changes (that objection is upheld), the second does not (rejected, unless the random changes below hit it)
    for (const o of paid) {
      const cur = v2[o.shift]![o.qs[0]! - 1]!;
      v2[o.shift]![o.qs[0]! - 1] = cur === '!' ? 'A' : ('ABCD'.split('').find((ch) => !cur.includes(ch)) ?? 'A');
    }
    for (let i = 0; i < a.changes; i++) {
      const sh = rng.pick(shifts);
      const q = rng.int(0, v2[sh]!.length - 1);
      const cur = v2[sh]![q]!;
      if (cur === '!') continue;
      v2[sh]![q] = 'ABCD'.split('').filter((ch) => !cur.includes(ch))[rng.int(0, 3 - cur.length)] ?? 'A';
    }
    for (let i = 0; i < a.drop; i++) {
      const sh = rng.pick(shifts);
      v2[sh]![rng.int(0, v2[sh]!.length - 1)] = '!';
    }
    const wire = Object.fromEntries(Object.entries(v2).map(([k, v]) => [k, v]));
    for (let attempt = 0; attempt < 6; attempt++) {
      const latest = (await resilient(base, 'GET', `${E}/keys/versions`, { token: staff.key_expert.token })).json?.latestVersion as number | undefined;
      if ((latest ?? 1) >= 2) break;
      const r = await resilient(base, 'POST', `${E}/keys/versions`, { token: staff.key_expert.token, body: { shifts: wire, reason: 'soak: the revised key (3 answers changed, 1 question dropped)' } });
      if (r.status === 201 || r.status === 200) break;
      if (attempt === 5) note(s, `publish the revised key -> ${r.status} ${r.text.slice(0, 140)}`);
    }
    const got = (await resilient(base, 'GET', `${E}/keys/versions/2`, { token: staff.key_expert.token })).json?.shifts as Record<string, string[]> | undefined;
    if (got) {
      keyLatest = Object.fromEntries(Object.entries(got).map(([k, v]) => [Number(k), v]));
      keyVersionLatest = 2;
    } else note(s, 'the revised key was not stored');
  };

  const sheetsOracle = async () => {
    const latest = (await resilient(base, 'GET', `${E}/keys/versions`, { token: staff.key_expert.token })).json?.latestVersion as number;
    await patient(() => staff.key_expert.post(`${E}/keys/versions/${latest}/finalise`, {}));
    if (latest !== keyVersionLatest) {
      const got = (await resilient(base, 'GET', `${E}/keys/versions/${latest}`, { token: staff.key_expert.token })).json?.shifts as Record<string, string[]>;
      keyLatest = Object.fromEntries(Object.entries(got).map(([k, v]) => [Number(k), v]));
      keyVersionLatest = latest;
    }
    const want = present.length;
    const ok = await until('every present candidate has one stored, read and scored sheet at the final key', async () => {
      const [sc, sn] = await Promise.all([resilient(base, 'GET', `${E}/scoring/summary`, { token: staff.results_officer.token }), resilient(base, 'GET', `${E}/scanning/summary`, { token: staff.scanning_ops.token })]);
      const v = sc.json?.keyVersions?.find((k: { version: number }) => k.version === latest);
      return sn.json?.sheets?.total >= want && (sn.json?.sheets?.byStatus?.RECEIVED ?? 0) === 0 && sc.json?.finalKeyVersion === latest && sc.json?.pendingScoring === 0 && v?.scored >= want && sn.json?.coverage?.complete ? { sc: sc.json, sn: sn.json } : null;
    }, { timeoutMs: T(480_000), everyMs: 1500 }).catch(() => null);
    verdict(`sheets: all ${want} present candidates' sheets are stored, read and scored at the final key v${latest} (coverage complete)`, ok !== null, ok === null ? 'timed out' : undefined);
    if (ok) {
      verdict(`sheets: exactly ${want} sheets are stored (duplicate uploads and resumed uploads created none), and attendance totals agree with the model (${present.length} present, ${noShow.size} absent)`, ok.sn.sheets.total === want && ok.sn.attendance.present === present.length && ok.sn.attendance.absent === noShow.size, { sheets: ok.sn.sheets.total, attendance: ok.sn.attendance, want, absent: noShow.size });
    }
    const bad: string[] = [];
    await mapLimit(spread(present, SAMPLE), 6, async (x) => {
      const m = (await resilient(base, 'GET', `${E}/scoring/marks/${x.rollNo}`, { token: staff.results_officer.token })).json;
      const raws = (m?.rawHistory ?? []) as Array<{ keyVersion: number; rawX100: number; correct: number; wrong: number; trace: { imageSha256: string | null } }>;
      const perVersion = new Map<number, number>();
      for (const r of raws) perVersion.set(r.keyVersion, (perVersion.get(r.keyVersion) ?? 0) + 1);
      const mine = raws.find((r) => r.keyVersion === latest);
      const exp = expectedResults([{ candidateId: x.candidateId, rollNo: x.rollNo, name: '', dob: '1990-01-01', postPrefs: [], submittedAt: '', shift: x.shift, responses: plan!.expected[x.rollNo]!.responses }], keyLatest, []).get(x.rollNo)!;
      const spec = plan!.sheets.find((p) => p.rollNo === x.rollNo)!;
      if ([...perVersion.values()].some((n) => n > 1)) bad.push(`${x.rollNo}: scored twice for one key version ${JSON.stringify(raws.map((r) => r.keyVersion))}`);
      else if (!mine || mine.rawX100 !== exp.rawX100 || mine.correct !== exp.correct || mine.wrong !== exp.wrong) bad.push(`${x.rollNo}: v${latest} ${JSON.stringify(mine)} vs oracle ${exp.rawX100}/${exp.correct}/${exp.wrong}`);
      else if (mine.trace.imageSha256 !== sha256Hex(renderSheet(spec, `${tag}-sheets`))) bad.push(`${x.rollNo}: the mark does not trace to the image that was uploaded`);
    });
    verdict(`sheets: for ${Math.min(SAMPLE, present.length)} sampled candidates exactly one score per key version, the score at the final key equals the oracle (+1 / -0.25 / dropped / multi-answer) and traces to the uploaded image (invariants 4 and 5)`, bad.length === 0, bad.slice(0, 5));
    const absentBad = await mapLimit([...noShow].slice(0, 20), 6, async (roll) => ((await resilient(base, 'GET', `${E}/sheets/${roll}`, { token: staff.scanning_ops.token })).status === 404 ? null : roll));
    verdict(`sheets: the ${noShow.size} no-shows have no sheet and are not scored`, absentBad.every((x) => x === null), absentBad.filter(Boolean));
  };

  /** Objections: decided exactly once, UPHELD iff the contested answer changed (read from my own copies of the keys), and the money of each batch
   *  (charge, refunds of the upheld ones) equals the bank's own ground truth. */
  const objectionsOracle = async () => {
    if (objectors.length === 0) return;
    const fee = (await patient(() => staff.finance.get(`${E}/payments/policy`))).body.objectionFeePaise as number;
    let receipts = await bankReceipts();
    const filed: Array<{ o: Objector; ids: string[] }> = [];
    for (const o of objectors) {
      if (!o.batchId) continue;
      const ids = await objectionIntents(o);
      if (ids.some((id) => (receipts[id]?.captures ?? 0) > 0)) filed.push({ o, ids });
    }
    const upheldIn = (o: Objector, q: number): boolean => keyV1[o.shift]![q - 1] !== keyLatest[o.shift]![q - 1];
    const mineOf = async (o: Objector) => (((await resilient(base, 'GET', `${E}/objections/me`, { token: o.c.p.token })).json?.objections ?? []) as Array<{ batchId: string; q: number; status: string; decidedInVersion: number | null }>).filter((x) => x.batchId === o.batchId);
    const decided = await until('every captured objection is decided', async () => {
      for (const { o } of filed) {
        const mine = await mineOf(o);
        if (mine.length !== o.qs.length || mine.some((x) => x.status !== 'UPHELD' && x.status !== 'REJECTED')) return null;
      }
      return true;
    }, { timeoutMs: T(300_000), everyMs: 1500 }).catch(() => false);
    const wrong: string[] = [];
    for (const { o } of filed) {
      const mine = await mineOf(o);
      for (const q of o.qs) {
        const x = mine.find((y) => y.q === q);
        const want = upheldIn(o, q) ? 'UPHELD' : 'REJECTED';
        if (x?.status !== want) wrong.push(`${o.c.p.label}${o.c.idx} Q${q}: ${x?.status ?? 'missing'}, expected ${want} (shift ${o.shift}: ${keyV1[o.shift]![q - 1]} -> ${keyLatest[o.shift]![q - 1]})`);
        else if (x.decidedInVersion !== keyVersionLatest) wrong.push(`${o.c.p.label}${o.c.idx} Q${q}: decided in version ${x.decidedInVersion}, the deciding key is v${keyVersionLatest}`);
      }
    }
    const upheldTotal = filed.reduce((n, { o }) => n + o.qs.filter((q) => upheldIn(o, q)).length, 0);
    verdict(`objections: ${filed.length} captured objection batches (${filed.reduce((n, { o }) => n + o.qs.length, 0)} questions) are all decided once, ${upheldTotal} upheld exactly where the contested answer changed between the key they were filed against and the final one`, decided === true && wrong.length === 0, decided === true ? wrong.slice(0, 5) : 'not all decided in time');
    // the refunds of the upheld ones travel to the bank asynchronously
    await until('the refunds have reached the bank', async () => {
      receipts = await bankReceipts();
      return filed.every(({ o, ids }) => ids.reduce((n, id) => n + (receipts[id]?.refundedPaise ?? 0), 0) === o.qs.filter((q) => upheldIn(o, q)).length * fee);
    }, { timeoutMs: T(240_000), everyMs: 2000 }).catch(() => undefined);
    await waitQuiet(stack, { only: (q) => /payments|ledger|keys/.test(q), timeoutMs: T(120_000) }).catch(() => undefined);
    receipts = await bankReceipts();
    const bad: string[] = [];
    for (const { o, ids } of filed) {
      const upheld = o.qs.filter((q) => upheldIn(o, q)).length;
      const money = await patient(() => ledgerMoney(staff.finance, examId, o.c.p.id, 'OBJECTION_FEE'));
      const bankIn = ids.reduce((n, id) => n + (receipts[id]?.capturedPaise ?? 0), 0);
      const bankBack = ids.reduce((n, id) => n + (receipts[id]?.refundedPaise ?? 0), 0);
      const who = `${o.c.p.label}${o.c.idx} (${o.qs.length} questions, ${upheld} upheld)`;
      if (bankIn !== o.qs.length * fee) bad.push(`${who}: the bank captured ${bankIn}, the batch is ${o.qs.length * fee}`);
      if (bankBack !== upheld * fee) bad.push(`${who}: the bank refunded ${bankBack}, ${upheld * fee} was due`);
      if (money.chargedPaise !== bankIn || money.refundedPaise !== bankBack || money.netPaise !== bankIn - bankBack) bad.push(`${who}: the ledger says ${JSON.stringify(money)}, the bank ${bankIn} in, ${bankBack} back`);
    }
    verdict(`objections: money: for ${filed.length} batches the ledger's charge and refunds equal the bank's own captures and refunds, one fee per question in, one fee back per upheld objection`, bad.length === 0, bad.slice(0, 5));
  };

  /* ---- epoch 4: the operations make the result live; the barrier checks it against the oracle */
  const cands0 = new Map<string, OracleCand>();
  const loadCands0 = async () => {
    if (cands0.size > 0) return;
    for (const a of await listAll(`${E}/applications/export`, stack.admin.token, { limit: 5000 })) cands0.set(a.rollNo, { candidateId: a.candidateId, rollNo: a.rollNo, name: a.name, dob: a.dob, postPrefs: a.postPrefs, submittedAt: a.submittedAt, shift: 0, responses: '' });
  };
  const LEAD = 3600;
  let staged: { publishAt: string } | null = null;
  let stageDone = false;
  let expected: ReturnType<typeof expectedResults> = new Map();
  const isLive = async () => (await resilient(base, 'GET', `${E}/results/status`, {})).json?.state === 'LIVE';
  const campaignDone = () =>
    until('the notification campaign completes', async () => {
      const list = (await resilient(base, 'GET', `${E}/notifications/campaigns`, { token: staff.results_officer.token })).json?.campaigns as Array<{ id: string; revision: number }> | undefined;
      const c = list?.find((x) => x.revision === 1);
      if (!c) return null;
      const d = (await resilient(base, 'GET', `${E}/notifications/campaigns/${c.id}`, { token: staff.results_officer.token })).json;
      return d?.state === 'COMPLETE' ? d : null;
    }, { timeoutMs: T(420_000), everyMs: 1500 });
  const lookupProblems = async (rolls: Array<{ rollNo: string }>): Promise<string[]> =>
    (await mapLimit(rolls, 8, async (x) => {
      const r = await resilient(base, 'POST', `${E}/results/lookup`, { body: { rollNo: x.rollNo, dob: cands0.get(x.rollNo)!.dob } });
      return r.status === 200 ? resultDocProblems(r.json, expected.get(x.rollNo)!, staged?.publishAt) : [`${x.rollNo}: ${r.status}`];
    })).flat();

  const resultsOp = async (s: Step) => {
    if (s.name === 'results:stage') {
      try {
        await loadCands0();
        expected = expectedResults(present.map((x) => ({ ...cands0.get(x.rollNo)!, shift: x.shift, responses: plan!.expected[x.rollNo]!.responses })), keyLatest, posts);
        staged = await finaliseAndStage(stack, staff, examId, { leadSec: LEAD });
        await patient(() => staff.results_officer.post(`${E}/notifications/campaigns`, { revision: 1, windowSeconds: Math.max(2, Math.ceil(present.length / 500)), smsReceiptTimeoutSec: 5, waReceiptTimeoutSec: 15 }));
      } finally {
        stageDone = true;
      }
    } else if (s.name === 'results:golive') {
      if (!staged) return void note(s, 'nothing was staged');
      await stack.clock.advance(examId, LEAD + 5);
      await until('the result is LIVE', isLive, { timeoutMs: T(180_000), everyMs: 500 });
    } else if (s.name === 'results:campaign') {
      if (!staged) return void note(s, 'nothing was staged');
      await campaignDone();
    } else if (s.name === 'results:lookups') {
      await until('the staging has finished', async () => stageDone, { timeoutMs: T(600_000), everyMs: 700 });
      if (!staged) return void note(s, 'nothing was staged');
      await until('the result is LIVE', isLive, { timeoutMs: T(300_000), everyMs: 700 });
      const mine = spread(present, SAMPLE).filter((_, i) => i % 3 === (s.args as { k: number }).k);
      const problems = await lookupProblems(mine);
      if (problems.length > 0) note(s, `lookups while the weather was bad: ${problems.slice(0, 3).join('; ')}`);
    }
  };

  const resultsOracle = async () => {
    if (!staged) return void verdict('results: the final normalisation and a staged revision were produced', false, 'the stage operation did not complete');
    await until('the result is LIVE', isLive, { timeoutMs: T(180_000), everyMs: 700 }).catch(() => undefined);
    const problems = await lookupProblems(spread(present, SAMPLE));
    verdict(`results: ${Math.min(SAMPLE, present.length)} public lookups equal the oracle's marks, rank and selection (normalisation over the ${present.length} present candidates)`, problems.length === 0, problems.slice(0, 5));
    const camp = await campaignDone().catch(() => null);
    verdict('results: the notification campaign completed', camp !== null, 'timed out');
    const tokens = await stack.candidateTokens(spread(present, SAMPLE).map((x) => x.candidateId));
    const mineIds = new Set<string>();
    const notReached = (await mapLimit(spread(present, SAMPLE), 8, async (x) => {
      const r = await tokens.get(x.candidateId)!.get(`${E}/notifications/me`, { query: { limit: 50 } });
      const nots = (r.body.notifications as Array<{ id: string; kind: string; state: string }>).filter((n) => n.kind === 'RESULT');
      for (const n of nots) mineIds.add(n.id);
      return nots.length === 1 && nots[0]!.state === 'REACHED' ? null : x.rollNo;
    })).filter(Boolean);
    verdict('results: every sampled candidate has exactly one result notification and it was reached (invariant 9)', notReached.length === 0, notReached.slice(0, 5));
    const delivered = [...(await vendorTruth(stack, 'sms-vendor', mineIds)), ...(await vendorTruth(stack, 'whatsapp-vendor', mineIds))];
    const per = new Map<string, number>();
    for (const d of delivered) per.set(`${d.notificationId}:${d.channel}`, (per.get(`${d.notificationId}:${d.channel}`) ?? 0) + 1);
    verdict(`results: the vendors' own reports show nobody was sent the same notification twice on a channel (${delivered.length} deliveries)`, [...per.values()].every((v) => v === 1), [...per].filter(([, v]) => v > 1).slice(0, 3));
  };
  /* ------------------------------------------------------------------ execute the schedule */
  const operation = async (s: Step): Promise<void> => {
    switch (s.name) {
      case 'attendance':
        return att(s);
      case 'upload':
        return upload(s);
      case 'keyrev':
        return keyrev(s);
      case 'objection':
        return objection(s);
      default:
        return s.name.startsWith('results:') ? resultsOp(s) : runOp(s);
    }
  };
  const limit = Math.min(prefix, steps.length);
  const todo = steps.filter((s) => s.i < limit);
  const epochs = [...new Set(todo.map((s) => s.epoch))].sort();
  try {
    for (const epoch of epochs) {
      if (epoch === 3) await prepare3();
      await runEpoch(todo.filter((s) => s.epoch === epoch && s.kind !== 'barrier'), operation);
      // the barrier of the epoch: everything healed (runEpoch), then the oracles
      if (epoch === 1) await moneyOracle();
      else if (epoch === 2) await seatsOracle();
      else if (epoch === 3) {
        await sheetsOracle();
        await objectionsOracle();
      } else if (epoch === 4) await resultsOracle();
    }
  } finally {
    await heal();
  }

  const planned = todo.filter((s) => s.kind === 'fault').length;
  if (obligationRetries > 0) env.log(`${obligationRetries} click(s) on "pay" had to be repeated because the fee obligation had not been opened yet (the documented 404 NO_OBLIGATION)`);
  if (weather.replaced.length > 0) env.log(`killed and replaced by the supervisor: ${weather.replaced.join(', ')}`);
  verdict(`the weather was real: ${weather.applied} of the ${planned} planned faults were applied (a component paused or killed, a simulator misbehaving, the clock moved)`, planned === 0 || weather.applied >= Math.ceil(planned * 0.75), weather.failed.slice(0, 5));
  if (process.env.SOAK_INJECT_AT !== undefined) {
    // a self-test of the bisection: a synthetic failure for every run that contains this step
    const at = Number(process.env.SOAK_INJECT_AT);
    verdict(`self-test (SOAK_INJECT_AT=${at}): the synthetic failure at step #${at} is not part of this run`, limit <= at, `step #${at} is inside the first ${limit} steps`);
  }
  verdict(`no operation was refused, failed or threw unexpectedly (${anomalies.length} anomalies)`, anomalies.length === 0, anomalies.slice(0, 8));
  const quiet = await settled(stack);
  verdict(`the platform is settled after the last step: ${quiet.detail}`, quiet.ok, quiet.detail);
  const dlq = await dlqOfExam(stack, examId);
  verdict('no dead letters for this exam', dlq.length === 0, dlq.slice(0, 5));
  const inv = await until('the platform invariants are evaluated', async () => {
    const x = await stack.invariants(examId);
    return x.ok || x.unreachable.length === 0 ? x : null;
  }, { timeoutMs: T(120_000), everyMs: 2000 }).catch(() => ({ ok: false, failed: [{ id: 'unreachable' }], checked: 0, unreachable: [] as string[] }));
  verdict(`all ${inv.checked} platform invariants hold`, inv.ok, inv.failed);
  return { verdicts, anomalies, violated: verdicts.some((v) => !v.ok), invariants: { ok: inv.ok, failed: inv.failed } };
}

/* ============================================================================================================== the scenario */

/** The switches the faults flip: whatever they were before the scenario comes back at its end (and after every fault). */
const SWITCHES: Record<string, string[]> = {
  'payment-gateway': ['callbacksPerCapture', 'duplicateDelaySec', 'dropFirstCallback', 'statusLagSec', 'createTimeoutCount', 'createTimeoutMs', 'latencyMs', 'doubleCapture'],
  'sms-vendor': ['dropRate', 'latencyMs'],
};

async function run(ctx: ScenarioCtx): Promise<void> {
  const ctl = new ComponentCtl(ctx.stack);
  ctx.onCleanup(() => ctl.giveAll());
  for (const [name, keys] of Object.entries(SWITCHES)) {
    const sim = ctx.stack.sim(name as 'payment-gateway');
    const before = (await sim.control()) as Record<string, unknown>;
    ctx.onCleanup(async () => void (await sim.configure(Object.fromEntries(keys.map((k) => [k, before[k]])))));
  }
  const organic = ctx.pick({ tiny: 9, small: 24, medium: 80 });
  const cfg: Cfg = {
    seeded: ctx.pick({ tiny: 16, small: 60, medium: 240 }),
    organic,
    late: Math.max(2, Math.round(organic / 4)),
    centres: ctx.pick({ tiny: 4, small: 8, medium: 20 }),
    parallel: Number(process.env.SOAK_PARALLEL ?? 6),
    faultRate: Number(process.env.SOAK_FAULTS ?? 1),
    publish: process.env.SOAK_PUBLISH !== '0',
  };
  const schedule = generate(new Rng(`${ctx.seed}:schedule`), cfg);
  schedule.forEach((s, i) => (s.i = i));
  ctx.log(`schedule of seed ${ctx.seed} (replay: --seed ${ctx.seed}): ${schedule.filter((s) => s.kind === 'op').length} operations, ${schedule.filter((s) => s.kind === 'fault').length} faults, ${cfg.organic} organic + ${cfg.seeded} seeded candidates, parallelism ${cfg.parallel}; "!" a fault, "|" a barrier`);
  for (const s of schedule) ctx.log(renderStep(s));
  const prefix = process.env.SOAK_PREFIX ? Number(process.env.SOAK_PREFIX) : Number.MAX_SAFE_INTEGER;
  if (process.env.SOAK_PREFIX) ctx.log(`SOAK_PREFIX=${prefix}: only the first ${prefix} steps run`);

  const out = await soakOnce({ stack: ctx.stack, ctl, examId: ctx.examId, seed: ctx.seed, log: (m) => ctx.log(m), verdict: (n, ok, d) => void ctx.check(n, ok, d), cfg }, schedule, prefix);

  if (out.violated && process.env.SOAK_BISECT !== '0') {
    const total = Math.min(prefix, schedule.length);
    const budgetMs = Number(process.env.SOAK_BISECT_BUDGET_S ?? 1800) * 1000;
    ctx.log(`a check failed: bisecting the schedule (each probe replays a prefix of it on a fresh exam; at most ${Math.round(budgetMs / 1000)} s)`);
    const found = await bisectPrefix(
      total,
      async (k) => {
        const o = await soakOnce({ stack: ctx.stack, ctl, examId: `${ctx.examId}-b${k}`, seed: ctx.seed, log: () => undefined, verdict: () => undefined, cfg }, schedule, k).catch((e) => ({ violated: true, verdicts: [{ name: 'soak threw', ok: false, detail: errMsg(e) }] }));
        return o.violated;
      },
      (m) => ctx.log(m),
      { deadlineMs: Date.now() + budgetMs },
    );
    const last = schedule[Math.min(found.k, schedule.length) - 1]!;
    ctx.log(`${found.exact ? 'MINIMAL' : 'SMALLEST KNOWN'} FAILING PREFIX: the first ${found.k} steps after ${found.probes} probes (run with SOAK_PREFIX=${found.k} --seed ${ctx.seed} to reproduce). The last step in it: ${renderStep(last)}`);
    ctx.check(`the schedule has a ${found.exact ? 'minimal' : 'smallest known'} failing prefix of ${found.k} steps, ending with: ${renderStep(last).trim()}`, false, { prefix: found.k, exact: found.exact, probes: found.probes, replay: `--seed ${ctx.seed} with SOAK_PREFIX=${found.k}` });
  }
}

export const scenario21 = {
  id: 21,
  slug: 'chaos-soak',
  title: 'Randomised chaos soak: a seeded schedule of applicant actions and random faults, then every invariant and the independent oracles (money against the bank, seats, cards, sheets scored once, results)',
  invariants: [1, 2, 3, 4, 5, 6, 8, 9],
  level: 'outstanding',
  run,
} satisfies Scenario;

