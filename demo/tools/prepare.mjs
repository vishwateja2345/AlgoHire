/* Takes the seeded demo exam through exam day, to a result that is staged and sealed, using only the platform's own APIs
   (centre attendance, the scan hub simulator, the key / scoring / results desks). Nothing is written to a database directly.

     node prepare.mjs arrivals     exam clock to the reporting hour of Shift 2; the first 12 candidates of C-001 are marked present
     node prepare.mjs conduct      the exam is over: everyone marked, every sheet uploaded and read, key final, normalised, result staged
     node prepare.mjs countdown [seconds]   exam clock to <seconds> before the announced time (default 22), to film the seal opening
     node prepare.mjs clock <ISO>  set the exam clock
     node prepare.mjs status       what the platform reports

   Sheets carry realistic answers: each candidate has an accuracy around the shift's level (Shift 2 was the harder paper), a few blanks. */
import { EXAM, caller, mint, pmap, sleep, tokenFor, until } from './lib.mjs';

const IST = '+05:30';
const PUBLISH_AT = process.env.DEMO_PUBLISH_AT ?? '2027-02-10T10:00:00+05:30';
const DEMO_ROLL = 'SG26000001';
const log = (m) => console.log(`[prepare ${new Date().toLocaleTimeString('en-GB')}] ${m}`);
const iso = (ms) => new Date(ms).toISOString();

/* ---------------------------------------------------------------------------------------------- deterministic noise */

function rngOf(seed) {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = (Math.imul(h ^ (h >>> 16), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const normal = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

/* ---------------------------------------------------------------------------------------------- the world, read through the API */

const admin = caller(await tokenFor('admin'));
const keyExpert = caller(await tokenFor('key_expert'));
const results = caller(await tokenFor('results_officer'));
const scanning = caller(await tokenFor('scanning_ops'));

async function readWorld() {
  const exam = (await admin('GET', `/api/v1/exams/${EXAM}`)).body;
  const centres = (await admin('GET', `/api/v1/exams/${EXAM}/allocation/centres?limit=5000`)).body.items;
  const cands = [];
  let cursor;
  for (;;) {
    const r = (await admin('GET', `/api/v1/exams/${EXAM}/allocation/assignments?limit=5000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)).body;
    cands.push(...r.items);
    if (!r.nextCursor) break;
    cursor = r.nextCursor;
  }
  cands.sort((a, b) => (a.rollNo < b.rollNo ? -1 : 1));
  const shiftStart = Object.fromEntries(exam.shifts.map((s) => [s.id, Date.parse(`${s.date}T${s.startTime}:00${IST}`)]));
  const districtOf = new Map(centres.map((c) => [c.centreId, c.district]));
  return { exam, centres, cands, shiftStart, districtOf };
}

const centreCallers = new Map();
async function centreCaller(centreId) {
  if (!centreCallers.has(centreId)) centreCallers.set(centreId, caller(await mint({ role: 'centre', centreId, sub: `centre-${centreId}`, name: `centre ${centreId}` })));
  return centreCallers.get(centreId);
}

async function markAttendance(entriesByCentre) {
  let applied = 0;
  let rejected = 0;
  const jobs = Object.entries(entriesByCentre);
  await pmap(jobs, 4, async ([centreId, entries]) => {
    const call = await centreCaller(centreId);
    for (let i = 0; i < entries.length; i += 2000) {
      const r = (await call('POST', `/api/v1/exams/${EXAM}/attendance`, { centreId, entries: entries.slice(i, i + 2000) })).body;
      applied += r.applied + (r.updated ?? 0);
      rejected += r.rejected;
    }
  });
  return { applied, rejected };
}

const setClock = async (ms) => (await admin('POST', '/api/v1/ops/clock', { examId: EXAM, setTo: typeof ms === 'string' ? ms : iso(ms) })).body;

/* ---------------------------------------------------------------------------------------------- phases */

async function arrivals() {
  const w = await readWorld();
  const reporting = w.shiftStart[2] - 38 * 60_000; // 13:52 IST: inside the reporting hour of Shift 2
  await setClock(reporting);
  log(`exam clock: ${iso(reporting)} (13:52 IST, Wed 3 Feb 2027)`);
  const roster = w.cands.filter((c) => c.centreId === 'C-001' && c.shift === 2).sort((a, b) => a.seatNo - b.seatNo);
  const demo = roster.find((c) => c.rollNo === DEMO_ROLL);
  if (!demo) throw new Error(`${DEMO_ROLL} is not seated at C-001 in Shift 2`);
  const early = roster.filter((c) => c.rollNo !== DEMO_ROLL).slice(0, 12);
  const r = rngOf('arrivals');
  const entries = early.map((c) => ({ rollNo: c.rollNo, status: 'PRESENT', recordedAt: iso(w.shiftStart[2] - (62 - Math.floor(r() * 36)) * 60_000) }));
  const out = await markAttendance({ 'C-001': entries });
  log(`C-001 Shift 2: ${early.length} of ${roster.length} marked present before ${DEMO_ROLL} arrives (${JSON.stringify(out)})`);
}

/** accuracy of one candidate: the shift's level plus the candidate's own spread */
const SHIFT_LEVEL = { 1: 0.66, 2: 0.57, 3: 0.62 };
function responsesFor(c, key, questions) {
  const r = rngOf(`answers:${c.rollNo}`);
  const accuracy = c.rollNo === DEMO_ROLL ? 0.86 : Math.max(0.18, Math.min(0.93, (SHIFT_LEVEL[c.shift] ?? 0.6) + 0.13 * normal(r)));
  const entries = key[c.shift];
  let out = '';
  for (let q = 0; q < questions; q++) {
    const x = r();
    const correct = entries[q] === '!' ? 'ABCD'[Math.floor(r() * 4)] : entries[q][0];
    if (x < 0.035) out += '-';
    else if (x < 0.045) out += '*';
    else if (r() < accuracy) out += correct;
    else out += 'ABCD'.replace(correct, '')[Math.floor(r() * 3)];
  }
  return out;
}

async function conduct() {
  const w = await readWorld();
  const last = Math.max(...Object.values(w.shiftStart)) + 5 * 3600_000;
  await setClock(last);
  log(`exam clock: ${iso(last)} (all three shifts are over)`);

  const key = (await keyExpert('GET', `/api/v1/exams/${EXAM}/keys/versions/1`)).body;
  const questions = w.exam.questionsPerShift;

  // attendance: everybody who has not been marked yet
  const already = new Set();
  const roll1 = (await (await centreCaller('C-001'))('GET', `/api/v1/exams/${EXAM}/attendance/roll-call?centreId=C-001&shift=2`)).body;
  for (const row of roll1.rows) if (row.status) already.add(row.rollNo);
  const r = rngOf('conduct');
  const present = [];
  const byCentre = {};
  for (const c of w.cands) {
    if (already.has(c.rollNo)) {
      present.push(c);
      continue;
    }
    const absent = c.rollNo !== DEMO_ROLL && rngOf(`absent:${c.rollNo}`)() < 0.04;
    const status = absent ? 'ABSENT' : 'PRESENT';
    const recordedAt = iso(w.shiftStart[c.shift] - (absent ? -45 : 15 + Math.floor(r() * 55)) * 60_000);
    (byCentre[c.centreId] ??= []).push({ rollNo: c.rollNo, status, recordedAt });
    if (!absent) present.push(c);
  }
  const marked = await markAttendance(byCentre);
  log(`attendance: ${JSON.stringify(marked)}; ${present.length} present, ${w.cands.length - present.length} absent`);

  // sheets: one batch per district hub, uploaded through the scan hub simulator's resumable protocol
  const specs = present.map((c) => ({ rollNo: c.rollNo, shift: c.shift, responses: responsesFor(c, key.shifts, questions) }));
  const byRoll = new Map(w.cands.map((c) => [c.rollNo, c]));
  const byHub = new Map();
  for (const s of specs) {
    const n = Number((w.districtOf.get(byRoll.get(s.rollNo).centreId) ?? 'D01').replace(/\D/g, '')) || 1;
    const hubId = `HUB-${String(n).padStart(2, '0')}`;
    (byHub.get(hubId) ?? byHub.set(hubId, []).get(hubId)).push(s);
  }
  const jobs = [...byHub].map(([hubId, sheets]) => ({ hubId, sheets }));
  log(`sheets: ${specs.length} through ${jobs.length} hubs`);
  const hubTokens = new Map();
  const started = await pmap(jobs, 6, async (j) => {
    if (!hubTokens.has(j.hubId)) hubTokens.set(j.hubId, await mint({ role: 'hub', hubId: j.hubId, sub: `hub-${j.hubId}`, name: `scan hub ${j.hubId}` }));
    const r2 = await admin('POST', '/api/v1/ops/sim/scan-hub/_control/jobs', { examId: EXAM, token: hubTokens.get(j.hubId), chunkBytes: 4096, autoResume: true, concurrency: 4, maxRetries: 60, hubId: j.hubId, batchId: `demo-${j.hubId}-1`, sheets: j.sheets });
    return r2.body.jobId;
  });
  await until('every hub finished', async () => {
    const reps = await pmap(started, 6, async (id) => (await admin('GET', `/api/v1/ops/sim/scan-hub/_control/jobs/${id}`)).body);
    const bad = reps.filter((x) => x.done && x.state !== 'DONE');
    if (bad.length) throw new Error(`hub job ${bad[0].state}: ${JSON.stringify(bad[0].errors).slice(0, 300)}`);
    return reps.every((x) => x.done);
  }, { timeoutMs: 1_200_000, everyMs: 1000 });
  await until(`${specs.length} sheets stored and read`, async () => {
    const s = (await scanning('GET', `/api/v1/exams/${EXAM}/scanning/summary`)).body;
    log(`  sheets ${s.sheets.total}/${specs.length}, unread ${s.sheets.byStatus.RECEIVED ?? 0}, coverage complete: ${s.coverage.complete}`);
    return s.sheets.total >= specs.length && (s.sheets.byStatus.RECEIVED ?? 0) === 0 && s.coverage.complete;
  }, { timeoutMs: 900_000, everyMs: 2000 });

  // key final, scoring, normalisation, staging
  await keyExpert('POST', `/api/v1/exams/${EXAM}/keys/versions/1/finalise`, {});
  log('answer key v1 is final');
  await until('every sheet scored at the final key', async () => {
    const s = (await results('GET', `/api/v1/exams/${EXAM}/scoring/summary`)).body;
    const v = s.keyVersions.find((k) => k.version === 1);
    return v && v.pending === 0 && s.sheets.eligible > 0 && s.finalKeyVersion === 1;
  }, { timeoutMs: 600_000, everyMs: 1000 });
  const norm = (await results('POST', `/api/v1/exams/${EXAM}/scoring/normalisation/runs`, { final: true })).body;
  await until('normalisation done', async () => {
    const x = (await results('GET', `/api/v1/exams/${EXAM}/scoring/normalisation/runs/${norm.normRunId}`)).body;
    if (x.state === 'FAILED') throw new Error(`normalisation failed: ${x.failReason}`);
    return x.state === 'DONE';
  }, { timeoutMs: 600_000, everyMs: 1000 });
  log(`normalised (${norm.normRunId.slice(0, 8)})`);

  let st;
  for (let i = 0; i < 240; i++) {
    st = await results('POST', `/api/v1/exams/${EXAM}/results/revisions`, { normRunId: norm.normRunId, publishAt: PUBLISH_AT }, { ok: [409, 422] });
    const blockers = st.body?.error?.details?.blockers ?? [];
    if (st.status === 409 && st.body?.error?.code === 'PREFLIGHT_FAILED' && blockers.length && blockers.every((b) => b.startsWith('MARKS_INCOMPLETE'))) {
      await sleep(1000);
      continue;
    }
    break;
  }
  if (st.status !== 202) throw new Error(`staging refused (${st.status}): ${JSON.stringify(st.body).slice(0, 600)}`);
  const rev = st.body.revision;
  await until('revision staged and acknowledged by the lookup service', async () => {
    const m = (await results('GET', `/api/v1/exams/${EXAM}/results/revisions/${rev}`)).body;
    if (m.status === 'WITHDRAWN') throw new Error('revision withdrawn');
    return (m.status === 'STAGED' || m.status === 'PUBLISHED') && m.lookupReady && m.digest;
  }, { timeoutMs: 600_000, everyMs: 500 });
  log(`result revision ${rev} staged for ${PUBLISH_AT}; the exam clock is before that, so it stays sealed`);
}

async function countdown(seconds = 22) {
  const at = Date.parse(PUBLISH_AT) - seconds * 1000;
  await setClock(at);
  log(`exam clock: ${iso(at)} (${seconds} s before the announced time)`);
}

async function status() {
  const clock = (await admin('GET', `/api/v1/ops/clock?examId=${EXAM}`)).body;
  const scan = (await scanning('GET', `/api/v1/exams/${EXAM}/scanning/summary`)).body;
  const sc = (await results('GET', `/api/v1/exams/${EXAM}/scoring/summary`)).body;
  const rv = (await results('GET', `/api/v1/exams/${EXAM}/results/revisions`)).body;
  console.log(JSON.stringify({ clock, attendance: scan.attendance, sheets: scan.sheets, coverage: scan.coverage.complete, scoring: { sheets: sc.sheets, keys: sc.keyVersions, norm: sc.normalisationRuns }, results: { live: rv.liveRevision, revisions: rv.revisions.map((x) => ({ revision: x.revision, status: x.status, publishAt: x.publishAt })) } }, null, 1));
}

const [phase, arg] = process.argv.slice(2);
const phases = { arrivals, conduct, countdown: () => countdown(arg ? Number(arg) : 22), clock: async () => console.log(await setClock(arg)), status };
if (!phases[phase]) {
  console.log('phases: ' + Object.keys(phases).join(' | '));
  process.exit(1);
}
await phases[phase]();
