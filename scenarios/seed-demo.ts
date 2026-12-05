/**
 * Demo data for a running ParikshaHub: a believable exam (id `ssrb-demo`, override: SEED_EXAM_ID; named "Combined Recruitment Examination 2026",
 * short name "CRE 2026", exactly like the web mock, because the UI shows names and never ids) with people in every state of the journey.
 * Run by the compose `seed` service (`docker compose up -d --build && docker compose wait seed`), or by hand:
 *   node dist/scenarios/seed-demo.js        (after `node scripts/build.mjs`)        npm run seed        (tsx, from a checkout)
 *
 * What it leaves behind (every step goes through the PUBLIC gateway API, as an operator or a candidate would; nothing touches a database)
 *   1. the exam: three shifts over two days, ₹500 fee, application window OPEN (so a visitor can still apply), exam in 60 days. The exam is only
 *      created when it does not exist: nothing renames an exam afterwards (every service keeps its own copy of the name from `exam.created`), so a
 *      stack seeded by an older version of this file keeps its old name until its data is recreated;
 *   2. the demo candidate `candidate@ssrb.demo` ("Asha Rao", born 1999-07-21, category OBC, needs a ground-floor seat) with a
 *      COMPLETE journey: profile + photo -> submitted (roll SG26000001) -> fee paid at the simulated bank -> seat allocated -> admit card
 *      ISSUED (what /portal/admit-card shows, with the ground-floor arrangement). The account applies FIRST so that its roll number is the
 *      first and its card the first one rendered;
 *   3. SEED_CANDIDATES (default 1,500) applications: the demo candidate plus SEED_CANDIDATES - 1 synthetic COMPLETE candidates with
 *      generated names, 30 districts, ~3% with accessibility needs, ~8% fee-waived (the documented demo back door: they skip payment);
 *   4. sixteen MORE real walk-in applicants (their own flow: draft, photo, submit, pay at the bank) so the finance desk has a believable
 *      ledger: twelve paid, two waived (fee-waiver claim), one whose payment FAILED at the bank, one who has not paid yet;
 *   5. 30 centres (one per district) with seats sized for the applicants (about 1.06 x), ground-floor seats and scribe units;
 *   6. one FULL seat allocation (a TOPUP when seats already exist) - nobody is over capacity, the accessibility need of the demo candidate is met;
 *   7. the provisional answer key v1 (all three shifts, deterministic from the exam id);
 *   8. the admit cards released: the run keeps rendering the other cards in the background after this script has ended;
 *   9. the 40 recruiting departments (dept-01 .. dept-40, two posts each, about SEED_CANDIDATES / 5 vacancies, the posts the candidates' preferences
 *      name) registered for the exam, so that the department portal (`dept01@ssrb.demo`, `dept02@ssrb.demo`) and the results desk have departments;
 *      their selection lists fill in when results are published.
 *
 * Idempotent: every step first looks at what is already there and does only what is missing, so running it twice (or after a crash half way,
 * or with the stack already used) changes nothing and takes seconds. Fast: about a minute on a fresh stack for the default 1,500 (the
 * allocation of 900,000 takes minutes; waits scale with SEED_CANDIDATES).
 *
 * Environment: BASE_URL (default http://localhost:8080), SEED_CANDIDATES (1..900000, default 1500), SEED_EXAM_ID (default ssrb-demo),
 * DEMO_MODE (default true; with false the script does nothing). Exit code 0 when the demo candidate's card is ready, 1 otherwise.
 */
import { PNG } from 'pngjs';
import { DEPARTMENT_COUNT, DISTRICTS, POSTS_PER_DEPT, SIM_PORTS } from '@ph/contracts';
import { envBool, uuid, uuidv5 } from '@ph/kernel';
import { Http, HttpError, Stack, until } from './lib/http';
import { simUrlForPlatform } from './lib/pubworld';

const EXAM_ID = process.env.SEED_EXAM_ID ?? 'ssrb-demo';
const DAY_MS = 86_400_000;
const DEMO_CANDIDATE = { email: 'candidate@ssrb.demo', password: 'demo-candidate-2026' };

const bootedAt = Date.now();
const say = (message: string): void => console.log(`[seed +${Math.round((Date.now() - bootedAt) / 1000)}s] ${message}`);

/* ------------------------------------------------------------------------------------------------------------ departments */

/**
 * dept-01 and dept-02 have demo logins, so the department portal must show a working delivery path: each gets the address of the department
 * simulator (one unique endpoint per department and exam) and the simulator is told the department's signing secret, exactly as a real
 * department would configure its own server. A department that already has an address is left alone, so a re-run changes nothing.
 * The secret of a department created earlier is not readable (it is shown once), so it is rotated before the address is set.
 */
async function wireDemoDepartments(stack: Stack, admin: Http, root: string, registered: Array<{ deptId: string; name: string; created: boolean; secret?: string }>): Promise<string[]> {
  const listed = (await admin.get(`${root}/departments`)).body.departments as Array<{ deptId: string; name: string; webhookUrl: string | null }>;
  const simUrl = await simUrlForPlatform('department-endpoint', SIM_PORTS['department-endpoint']);
  const wired: string[] = [];
  for (const deptId of ['dept-01', 'dept-02']) {
    const dept = listed.find((d) => d.deptId === deptId);
    if (!dept || dept.webhookUrl) continue;
    const alias = `${EXAM_ID}.${deptId}`;
    const secret = registered.find((d) => d.deptId === deptId)?.secret ?? ((await admin.post(`${root}/departments/${deptId}/rotate-secret`, {})).body.secret as string);
    await stack.sim('department-endpoint').configure({ secrets: { [alias]: secret } });
    await admin.put(`${root}/departments/${deptId}`, { name: dept.name, webhookUrl: `${simUrl}/hook/${alias}`, posts: [] });
    say(`${deptId}: signing secret for the "Verify a notification" tab: ${secret}`);
    wired.push(deptId);
  }
  return wired;
}

/* ------------------------------------------------------------------------------------------------------------ people */

interface Applicant {
  name: string;
  dob: string;
  category: 'GEN' | 'OBC' | 'SC' | 'ST' | 'EWS';
  phone: string;
  email: string;
  needs: { groundFloor: boolean; scribe: boolean };
  districtPrefs: [string, string, string];
  postPrefs: string[];
  waiverClaim?: { category: 'BPL' | 'PWD' | 'EX_SERVICEMAN'; certificateNo: string };
}

/** The account the demo is presented with. Numbers starting +915 can never reach a real person. */
const DEMO_PROFILE: Applicant = {
  name: 'Asha Rao',
  dob: '1999-07-21',
  category: 'OBC',
  phone: '+915000000121',
  email: DEMO_CANDIDATE.email,
  needs: { groundFloor: true, scribe: false },
  districtPrefs: ['D01', 'D02', 'D03'],
  postPrefs: ['dept-01-P1', 'dept-02-P1'],
};

type Outcome = 'PAID' | 'WAIVED' | 'FAILED' | 'UNPAID';
const WALK_INS: Array<Applicant & { outcome: Outcome }> = (
  [
    ['Ananya Reddy', '1999-03-14', 'GEN', 'PAID', 'D01'],
    ['Karthik Naidu', '1996-11-02', 'OBC', 'PAID', 'D04'],
    ['Sravani Chowdary', '2000-01-27', 'GEN', 'PAID', 'D12'],
    ['Mohammed Irfan', '1997-05-09', 'OBC', 'PAID', 'D05'],
    ['Lakshmi Prasanna', '2001-08-30', 'SC', 'PAID', 'D18'],
    ['Ravi Teja Varma', '1995-12-12', 'GEN', 'PAID', 'D21'],
    ['Divya Bharathi', '1998-02-19', 'EWS', 'PAID', 'D02'],
    ['Suresh Kumar Yadav', '1994-09-05', 'OBC', 'PAID', 'D08'],
    ['Pooja Kondapalli', '2002-06-23', 'GEN', 'PAID', 'D14'],
    ['Harsha Vardhan', '1999-10-16', 'ST', 'PAID', 'D25'],
    ['Meghana Pillai', '2000-04-04', 'GEN', 'PAID', 'D03'],
    ['Imran Basha', '1997-07-31', 'OBC', 'PAID', 'D10'],
    ['Nagamani Devi', '1993-02-11', 'SC', 'WAIVED', 'D09'],
    ['Rajesh Gunturu', '1996-06-06', 'ST', 'WAIVED', 'D13'],
    ['Padmaja Rao', '2001-12-01', 'GEN', 'FAILED', 'D06'],
    ['Venkata Subbarao', '1998-01-18', 'OBC', 'UNPAID', 'D20'],
  ] as const
).map(([name, dob, category, outcome, home], i) => {
  const pref = (offset: number): string => DISTRICTS[(DISTRICTS.findIndex((d) => d.code === home) + offset) % DISTRICTS.length]!.code;
  return {
    name,
    dob,
    category,
    outcome,
    phone: `+915${String(100_000_001 + i * 7_919).padStart(9, '0')}`,
    email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.test`,
    needs: { groundFloor: false, scribe: i === 4 }, // one of them needs a scribe
    districtPrefs: [pref(0), pref(1), pref(2)] as [string, string, string],
    postPrefs: [`dept-0${(i % 6) + 1}-P1`],
    ...(outcome === 'WAIVED' ? { waiverClaim: { category: i % 2 === 0 ? ('BPL' as const) : ('PWD' as const), certificateNo: `CERT-${String(410_000 + i * 37)}` } } : {}),
  };
});

/* ---------------------------------------------------------------------------------------------------------- portraits */

type Rgb = [number, number, number];

/** A small drawn passport-style portrait (PNG, 192 x 256): different faces from different numbers, the demo candidate is face 0. */
function portrait(face: number): Buffer {
  const k = 2;
  const W = 96 * k;
  const H = 128 * k;
  const png = new PNG({ width: W, height: H });
  const skins: Rgb[] = [[198, 146, 108], [233, 190, 156], [214, 160, 120], [176, 120, 84], [132, 88, 60]];
  const hairs: Rgb[] = [[24, 20, 18], [52, 38, 30], [82, 62, 46], [112, 112, 118]];
  const shirts: Rgb[] = [[38, 52, 98], [120, 38, 38], [44, 92, 74], [150, 124, 54], [64, 64, 70], [92, 54, 112], [30, 96, 120]];
  const backs: Rgb[] = [[214, 226, 238], [233, 226, 210], [220, 232, 222], [236, 220, 220], [226, 222, 238]];
  const skin = skins[face === 0 ? 0 : 1 + (face % 4)]!;
  const hair = hairs[face === 0 ? 0 : face % 4]!;
  const shirt = shirts[face === 0 ? 0 : (face * 3) % shirts.length]!;
  const back = backs[face % backs.length]!;
  const paint = (x: number, y: number, c: Rgb): void => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    png.data[i] = c[0];
    png.data[i + 1] = c[1];
    png.data[i + 2] = c[2];
    png.data[i + 3] = 255;
  };
  const rect = (x0: number, y0: number, x1: number, y1: number, c: Rgb): void => {
    for (let y = Math.floor(y0 * k); y < y1 * k; y++) for (let x = Math.floor(x0 * k); x < x1 * k; x++) paint(x, y, c);
  };
  const oval = (cx: number, cy: number, rx: number, ry: number, c: Rgb): void => {
    for (let y = Math.floor((cy - ry) * k); y <= Math.ceil((cy + ry) * k); y++) {
      for (let x = Math.floor((cx - rx) * k); x <= Math.ceil((cx + rx) * k); x++) {
        const dx = (x / k - cx) / rx;
        const dy = (y / k - cy) / ry;
        if (dx * dx + dy * dy <= 1) paint(x, y, c);
      }
    }
  };
  const shade = (c: Rgb, d: number): Rgb => [Math.max(0, c[0] - d), Math.max(0, c[1] - d), Math.max(0, c[2] - d)];
  rect(0, 0, 96, 128, back);
  oval(48, 142, 50, 46, shirt); // shoulders
  rect(40, 76, 56, 98, shade(skin, 18)); // neck
  oval(48, 96, 8, 4, [240, 240, 236]); // collar
  oval(25, 54, 4, 8, shade(skin, 10)); // ears
  oval(71, 54, 4, 8, shade(skin, 10));
  oval(48, 52, 23, 30, skin); // head
  oval(48, 33 - (face % 3), 25, 17 + (face % 4), hair); // hair
  rect(23, 34, 28, 52 + (face % 5) * 2, hair); // sideburns
  rect(68, 34, 73, 52 + (face % 5) * 2, hair);
  rect(36, 45, 45, 47, hair); // eyebrows
  rect(51, 45, 60, 47, hair);
  oval(40, 52, 2.6, 2.6, [34, 28, 26]); // eyes
  oval(56, 52, 2.6, 2.6, [34, 28, 26]);
  rect(47, 56, 49, 63, shade(skin, 24)); // nose
  rect(42, 69, 54, 71, [122, 62, 56]); // mouth
  return PNG.sync.write(png, { colorType: 2, inputColorType: 6, deflateLevel: 9 });
}

/* ------------------------------------------------------------------------------------------------------------ steps */

const subjectOf = (who: Http): string => (JSON.parse(Buffer.from(who.token!.split('.')[1]!, 'base64url').toString()) as { sub: string }).sub;

/** The signed-in candidate's application is saved, photographed and submitted. Returns its roll number; does nothing twice. */
async function submitApplication(who: Http, profile: Applicant, face: number): Promise<{ rollNo: string; status: string }> {
  const mine = `/api/v1/exams/${EXAM_ID}/applications/me`;
  const current = (await who.get(mine)).body;
  if (current.status === 'WITHDRAWN') throw new Error(`the application of ${profile.name} was withdrawn; the demo expects an active one`);
  if (current.status === 'DRAFT') {
    await who.put(mine, profile);
    await who.put(`${mine}/photo`, undefined, { raw: portrait(face), headers: { 'content-type': 'image/png' } });
  }
  return (await who.post(`${mine}/submit`, {})).body; // idempotent: the same roll number however often it is called
}

/** Click "pay" (the platform recovers an order the gateway was too slow to answer), then pay or fail at the simulated bank. */
async function payFee(stack: Stack, who: Http, outcome: 'success' | 'fail' | 'none'): Promise<void> {
  const root = `/api/v1/exams/${EXAM_ID}`;
  const intent = await until<{ id: string; status: string; orderId: string | null }>(
    'a payment with a bank order',
    async () => {
      const r = await who.post(`${root}/payments/fee`, {}, { headers: { 'idempotency-key': uuid() }, ok: [404, 502, 503] });
      if (r.status === 404 || r.status >= 502) return false; // the obligation is opened by an event that may still be on its way
      const i = r.body.intent as { id: string; status: string; orderId: string | null };
      if (['CAPTURED', 'WAIVED', 'DISPUTED'].includes(i.status) || i.orderId) return i;
      const me = (await who.get(`${root}/payments/me`)).body.intents as Array<{ id: string; status: string; orderId: string | null }>;
      return me.find((x) => x.id === i.id && x.orderId) ?? false;
    },
    { timeoutMs: 180_000, everyMs: 1000 },
  );
  if (['CAPTURED', 'WAIVED'].includes(intent.status) || outcome === 'none') return;
  if (intent.status === 'CREATED' || intent.status === 'PENDING') await stack.anon.post(`/api/v1/demo/pay/${encodeURIComponent(intent.orderId!)}`, { outcome }, { ok: [409] });
}

const isComplete = async (who: Http): Promise<boolean> => (await who.get(`/api/v1/exams/${EXAM_ID}/applications/me`)).body.status === 'COMPLETE';

async function main(): Promise<void> {
  if (!envBool('DEMO_MODE', true)) return;
  const t0 = Date.now();
  const count = Number(process.env.SEED_CANDIDATES ?? 1500);
  if (!Number.isSafeInteger(count) || count < 1 || count > 900_000) throw new Error('SEED_CANDIDATES must be an integer between 1 and 900000');
  const wait = Math.max(180_000, count * 6); // allocation and card planning scale with the exam

  const base = (process.env.BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
  const stack = new Stack(base);
  await until('the demo administrator can log in', async () => {
    await stack.connect();
    return true;
  }, { timeoutMs: 300_000, everyMs: 2000 });
  const admin = stack.admin;
  const root = `/api/v1/exams/${EXAM_ID}`;

  /* ---------------------------------------------------------------- 1. the exam */
  if ((await stack.anon.get(root, { ok: [404] })).status === 404) {
    const now = Date.parse((await stack.clock.get(EXAM_ID)).now);
    await admin
      .post('/api/v1/exams', {
        id: EXAM_ID,
        name: 'Combined Recruitment Examination 2026',
        shortName: 'CRE 2026',
        year: 2026, // the cycle the name says: the default (year of examDate) would be 2027 and a card title would read "... 2026 2027"
        examDate: new Date(now + 60 * DAY_MS).toISOString().slice(0, 10),
        applicationOpensAt: new Date(now - DAY_MS).toISOString(),
        applicationClosesAt: new Date(now + 30 * DAY_MS).toISOString(),
      })
      .catch((error: unknown) => {
        if (!(error instanceof HttpError) || error.code !== 'EXAM_EXISTS') throw error;
      });
    say(`exam ${EXAM_ID} created`);
  } else say(`exam ${EXAM_ID} exists`);
  await until(
    'every service knows the exam',
    async () => {
      const alloc = (await admin.get(`${root}/allocation/summary`, { query: { centres: 'false' } })).body;
      const fees = await admin.get(`${root}/payments/policy`, { ok: [404] });
      return Boolean(alloc.shifts?.length) && fees.status === 200;
    },
    { timeoutMs: 180_000, everyMs: 1000 },
  );

  /* ---------------------------------------------------------------- 1b. the recruiting departments and their posts (dept-01 and dept-02 have demo logins) */
  const vacancies = Math.max(DEPARTMENT_COUNT * POSTS_PER_DEPT, Math.round(count / 5));
  const registered = await until(
    'the departments service registers the departments and their posts',
    async () => {
      try {
        // idempotent by design: a repeat announces nothing and creates no second secret
        return (await admin.post(`${root}/departments/generate`, { seed: EXAM_ID, totalVacancies: vacancies }, { timeoutMs: 120_000 })).body as { departments: Array<{ deptId: string; name: string; created: boolean; secret?: string }>; postsAnnounced: number };
      } catch (error) {
        if (error instanceof HttpError && [404, 409, 500, 502, 503].includes(error.status)) return false; // the service has not seen `exam.created` yet, or is restarting
        throw error;
      }
    },
    { timeoutMs: 180_000, everyMs: 1000 },
  );
  const newDepartments = registered.departments.filter((d) => d.created).length;
  say(newDepartments > 0 ? `${newDepartments} departments (dept-01 ..) registered with ${registered.postsAnnounced} posts and ${vacancies} vacancies` : `${registered.departments.length} departments already registered`);

  /* ---------------------------------------------------------------- 1c. the two demo departments get the address of their (simulated) server */
  const wired = await wireDemoDepartments(stack, admin, root, registered.departments);
  say(wired.length ? `${wired.join(' and ')} now deliver to the department simulator` : 'the demo departments already have a server address');

  /* ---------------------------------------------------------------- 2. the demo candidate applies first (roll number 1) */
  const demo = await stack.login(DEMO_CANDIDATE.email, DEMO_CANDIDATE.password, 'candidate');
  const demoId = subjectOf(demo);
  const applied = await submitApplication(demo, DEMO_PROFILE, 0);
  say(`${DEMO_PROFILE.name} applied: roll ${applied.rollNo}`);
  if (!(await isComplete(demo))) {
    await payFee(stack, demo, 'success');
    await until('the demo candidate\'s application is complete (fee paid)', () => isComplete(demo), { timeoutMs: 180_000, everyMs: 1000 });
    say(`${DEMO_PROFILE.name}: fee paid at the simulated bank, application complete`);
  }

  /* ---------------------------------------------------------------- 3. the synthetic crowd (indices 1.., right after roll 1) */
  const synthetic = count - 1;
  const before = (await admin.get(`${root}/applications/summary`)).body as { total: number; seeded: number };
  if (synthetic > 0 && before.seeded < synthetic) {
    try {
      for (let offset = 0; offset < synthetic; offset += 10_000) {
        await admin.post(`${root}/applications/seed`, {
          count: Math.min(10_000, synthetic - offset),
          seed: EXAM_ID,
          startIndex: 1 + offset,
          districts: DISTRICTS.map(({ code }) => code),
        }, { timeoutMs: 600_000 });
      }
      say(`${synthetic} synthetic applications seeded`);
    } catch (error) {
      if (!(error instanceof HttpError) || !['ROLL_RANGE_IN_USE', 'ROLL_GAP'].includes(error.code ?? '')) throw error;
      say(`the exam already has real applications in that roll range (${error.code}); keeping what is there`);
    }
  } else say(`${before.seeded} synthetic applications already there`);

  /* ---------------------------------------------------------------- 4. real walk-in applicants: paid, waived, failed, unpaid */
  const walkIds = WALK_INS.map((_, i) => uuidv5(`${EXAM_ID}:walk-in:${i}`));
  const walkers = await stack.candidateTokens(walkIds);
  const ledger = { PAID: 0, WAIVED: 0, FAILED: 0, UNPAID: 0 };
  const queue = WALK_INS.map((w, i) => ({ w, who: walkers.get(walkIds[i]!)!, i }));
  const next = { i: 0 };
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (;;) {
        const job = queue[next.i++];
        if (!job) return;
        const { w, who, i } = job;
        const { outcome, ...profile } = w;
        await submitApplication(who, profile, i + 1);
        if (outcome === 'PAID') {
          if (!(await isComplete(who))) await payFee(stack, who, 'success');
          await until(`${w.name}'s application is complete`, () => isComplete(who), { timeoutMs: 180_000, everyMs: 1000 });
        } else if (outcome === 'WAIVED') {
          await until(`${w.name}'s fee is waived`, () => isComplete(who), { timeoutMs: 180_000, everyMs: 1000 });
        } else {
          const intents = (await who.get(`${root}/payments/me`)).body.intents as Array<{ status: string }>;
          if (!intents.some((x) => ['FAILED', 'CREATED', 'PENDING'].includes(x.status))) await payFee(stack, who, outcome === 'FAILED' ? 'fail' : 'none');
        }
        ledger[outcome]++;
      }
    }),
  );
  say(`walk-in applicants: ${ledger.PAID} paid, ${ledger.WAIVED} waived, ${ledger.FAILED} payment failed, ${ledger.UNPAID} not paid yet`);

  /* ---------------------------------------------------------------- 5. centres sized for everybody who is complete */
  const summary = (await admin.get(`${root}/applications/summary`)).body as { byStatus: { COMPLETE: number } };
  const complete = summary.byStatus.COMPLETE;
  const centres = (await admin.get(`${root}/allocation/centres`, { query: { limit: 1 } })).body.items as unknown[];
  if (centres.length === 0) {
    const made = (await admin.post(`${root}/allocation/centres/generate`, { seed: EXAM_ID, centres: 30, districts: 30, targetCandidates: complete })).body;
    say(`${made.centres} centres in ${made.districts} districts, capacity ${made.totalCapacity} for ${complete} applicants`);
  } else say('centres exist');

  /* ---------------------------------------------------------------- 6. the allocation run */
  await until(`allocation has all ${complete} applicants`, async () => ((await admin.get(`${root}/allocation/summary`, { query: { centres: 'false' } })).body.applicants.active as number) >= complete, { timeoutMs: wait, everyMs: 1000 });
  const seated = (await admin.get(`${root}/allocation/summary`, { query: { centres: 'false' } })).body.applicants.seated as number;
  const started = (await admin.post(`${root}/allocation/runs`, { kind: seated === 0 ? 'FULL' : 'TOPUP', seed: 'ssrb', replace: false })).body as { runId: string };
  const run = await until<{ state: string; outcome: string | null; stats: { assigned?: number; unallocated?: number }; error: unknown }>(
    'the allocation run finishes',
    async () => {
      const r = (await admin.get(`${root}/allocation/runs/${started.runId}`)).body;
      return r.state === 'COMPLETED' || r.state === 'FAILED' ? r : false;
    },
    { timeoutMs: wait, everyMs: 1000 },
  );
  if (run.state !== 'COMPLETED') throw new Error(`the allocation run failed: ${JSON.stringify(run.error)}`);
  const after = (await admin.get(`${root}/allocation/summary`, { query: { centres: 'false' } })).body;
  say(`allocation ${run.outcome}: ${after.applicants.seated} of ${after.applicants.active} applicants seated, ${after.totals.free} seats free`);

  /* ---------------------------------------------------------------- 7. the provisional answer key */
  const key = await admin.post(`${root}/keys/versions/generate-demo`, { seed: EXAM_ID }, { ok: [409] });
  say(key.status === 409 ? 'the provisional key is already published' : `provisional answer key v${key.body.version ?? 1} published`);

  /* ---------------------------------------------------------------- 8. admit cards: the demo candidate's card first */
  const status = async (): Promise<{ state: string; version?: number; centre?: { name: string }; seatNo?: number }> => (await demo.get(`${root}/cards/me/status`)).body;
  const live = ((await admin.get(`${root}/cards/summary`, { ok: [404] })).body?.live as number | undefined) ?? 0;
  let background = 'the admit cards were already released';
  if ((await status()).state !== 'READY' || live < after.applicants.seated) {
    await until(
      'the admit card service knows the demo candidate\'s seat',
      async () => {
        const r = await admin.get(`${root}/cards/candidates/${demoId}`, { ok: [404] });
        return r.status === 200 && r.body.seat !== null && r.body.candidate?.status === 'ACTIVE';
      },
      { timeoutMs: wait, everyMs: 1000 },
    );
    const released = await until<{ runId: string }>('the admit cards are released', async () => {
      const r = await admin.post(`${root}/cards/release`, {}, { ok: [409, 502, 503] });
      return r.status === 202 ? (r.body as { runId: string }) : false;
    }, { timeoutMs: 180_000, everyMs: 1000 });
    background = `card run ${released.runId} keeps rendering the others in the background`;
  }
  const card = await until('the demo candidate\'s admit card is ready', async () => {
    const r = await status();
    return r.state === 'READY' ? r : false;
  }, { timeoutMs: Math.max(300_000, wait), everyMs: 1000 });
  say(`admit card v${card.version} ready for ${DEMO_PROFILE.name}: ${card.centre?.name}, seat ${card.seatNo} (${background})`);

  say(`done in ${Math.round((Date.now() - t0) / 1000)} s. Open ${base}/?exam=${EXAM_ID}; sign in as ${DEMO_CANDIDATE.email} / ${DEMO_CANDIDATE.password} (candidate) or admin@ssrb.demo / demo-admin-2026.`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
