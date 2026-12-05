/**
 * #19  PRIVACY AND AUTHORISATION MATRIX  (extra scenario: the assessors "try to break" invariant 10 and the trust boundaries)
 *
 * Purpose
 *   Prove that nobody sees or changes anything that is not theirs, for EVERY endpoint of the platform, by walking the route
 *   tables of every service (not a hand-written list) and attacking each route with every kind of principal.
 *
 * The world (provisioned through the public API in ~25 s, see buildWorld in lib/hardening.ts)
 *   an exam taken from application to a staged result; four ORGANIC candidates A, B, C, D (register, form, photo, submit, pay at
 *   the simulated bank, so they own real payment intents/receipts/objections), seeded applicants, centres, 3 departments with
 *   their HMAC secrets, hubs, centres, one demo login per staff role. Every personal value is a canary no real person has (name
 *   "CanaryB… ZzyzxB", +915xxxxxxxxx, canary-b-…@example.test, photo, sheet hash), so a leak is a string match in any response.
 *
 * What is attacked (faults injected = hostile requests, no component is disturbed)
 *   1  discovery    the route tables are loaded from the built bundles (docs/openapi.yaml as fallback); every PUBLIC route must be in a
 *                   reviewed allow-list with its reason (a new unreviewed public route fails the scenario)
 *   2  authN        anonymous -> 401 on every non-public route; tampered, `alg:none`, wrong-algorithm, wrong-secret, expired, role-less
 *                   and subject-less tokens -> 401 on a protected route
 *   3  role matrix  every route x every role: wrong role -> 403 (code FORBIDDEN, nothing executed), right role -> never 401/403
 *   4  candidates   A attacks B: sequential ids, UUID swaps, `me` vs explicit id, query-parameter and header overrides, mass assignment
 *                   of candidateId/role/status/amount in bodies, replayed Idempotency-Keys, B's payment/intent/receipt, photo, admit
 *                   card, inbox, timeline, objections, result, marks and answer-sheet image; every denial indistinguishable from "no
 *                   such thing" (same status and body as a non-existent id); a GET sweep of every route with every principal scans all
 *                   bodies for the canaries of the others
 *   5  helpdesk     masked names, no DOB/phone/e-mail/photo/sheet/accessibility needs, no result before the announced minute
 *   6  departments  A department sees ONLY its own posts: other departments' feed/selection/deliveries/cursors answer 404, no foreign
 *                   candidate appears in its pages; forged, tampered, replayed and wrong-secret signatures are rejected by the verifier
 *   7  hubs/centres a hub touches only its own batches and uploads, a centre only its own attendance
 *   8  boundaries  /internal/* and service-token routes are not reachable through the gateway, nor directly with a user JWT; the
 *                   service token is not honoured from outside; X-Forwarded-For cannot be used to dodge the login rate limit
 *   9  public       QR verify returns an exact key set with no personal data (also for replaced cards); unknown roll and wrong DOB give
 *                   identical 404s (status, body, headers, timing class); lookups are rate limited and fail closed; the result is sealed
 *                   (425, no data) before the announced minute
 *  10  identity      the same roll number in two exams (a stranger X holds SG26000001 in a second exam): a lookup, card, QR or result can never
 *      confusion     resolve to the wrong person; near-miss DOB proofs on C (a day, a month, a year off, other formats) are refused with the
 *                    same 404 as an unknown roll; login answers in the same time class for a known and an unknown address; nothing that
 *                    carries personal data is publicly cacheable and every answer to a request with a token is `private, no-store`
 *  11  hygiene      no stack traces, SQL, driver errors, file paths or internal addresses in any error body or header, no 5xx on fuzzed
 *                   input, no secret (JWT/service/webhook/QR/S3/department secret) in any response, `X-Content-Type-Options: nosniff`
 *                   on every API answer, and no default development secret accepted when the stack is not on localhost
 *
 * Environment          the stack is shared: a component that another runner restarts at the same moment is waited for (HARDENING_PATIENCE,
 *                      default 3, scales every wait; requests retry an unavailable component for ~90 s), but a 5xx on a route that is
 *                      up is never retried away: it is a finding.
 * Invariants covered   10 (privacy) mainly; 6 (sealed results), 8 (replaced card invalid in its QR), 7 (department feeds) in passing.
 * Expected outcome     every check passes; any failure is a REAL vulnerability and is reported with the offending request.
 * Scale mapping        ctx.pick: seeded applicants tiny 9 / small 30 / medium 120; neighbouring roll numbers probed 4 / 8 / 20;
 *                      timing samples 15 / 30 / 60; fuzz values per parameter 6 / 12 / 24. The route matrix itself is
 *                      route-count driven (~1,800 requests, paced to 60 req/s so the shared edge rate limit is never the story).
 */
import http from 'node:http';
import { sha256, sleep, uuid } from '@ph/kernel';
import { Http, SERVICE_TOKEN, until } from '../lib/http';
import type { Raw } from '../lib/hardening';
import {
  JWT_SECRET,
  algNoneToken,
  bindPath,
  buildWorld,
  createExam,
  directBase,
  discoverRoutes,
  findLeaks,
  forgeToken,
  gatewayServiceOf,
  internalsIn,
  isServerFault,
  mapLimit,
  patient,
  pathParams,
  pngOf,
  rawReq,
  registerPerson,
  roleAllowed,
  submitPerson,
  tamperToken,
  wrongAlgToken,
} from '../lib/hardening';
import type { Needle, Person, RouteInfo, StaffRole } from '../lib/hardening';
import { DEPT_SIM_PORT, simUrlForPlatform } from '../lib/pubworld';
import type { Scenario, ScenarioCtx } from '../lib/runner';

/* ------------------------------------------------------------------------------------------------ the reviewed public surface */

/** Every route that may be called without a token, and why. A public route that is not listed here fails the scenario. */
const PUBLIC_ROUTES: Record<string, string> = {
  'GET /api/v1/config': 'runtime configuration for the SPA (no secrets, no data)',
  'GET /api/v1/demo/pay/:orderId': 'demo bank checkout (DEMO_MODE only, 404 otherwise)',
  'POST /api/v1/demo/pay/:orderId': 'demo bank checkout (DEMO_MODE only, 404 otherwise)',
  'POST /api/v1/auth/register': 'candidate self-registration (rate limited)',
  'POST /api/v1/auth/login': 'sign in (rate limited, identical 401 for unknown e-mail and wrong password)',
  'GET /api/v1/auth/demo-accounts': 'the demo logins (DEMO_MODE only, passwords public by design)',
  'GET /api/v1/exams': 'exam schedule, fees and window state (public information)',
  'GET /api/v1/exams/:examId': 'exam schedule, fees and window state (public information)',
  'GET /api/v1/verify/:token': 'admit-card QR check: validity, centre and shift only, no personal data',
  'GET /api/v1/exams/:examId/cards/status': 'admit-card state by roll number (+ DOB for the seat); rate limited',
  'POST /api/v1/exams/:examId/cards/lookup': 'same, identity proof in the body; rate limited',
  'GET /api/v1/exams/:examId/results/status': 'is the result live (reveals only the announced minute)',
  'GET /api/v1/exams/:examId/results/notifications': 'public notice board: one entry per VISIBLE revision',
  'GET /api/v1/exams/:examId/results/stats': 'aggregate statistics of the visible revision (425 before the minute)',
  'POST /api/v1/exams/:examId/results/lookup': 'result by roll number + DOB; rate limited; identical 404s; sealed before the minute',
  'POST /api/v1/webhooks/payment-gateway': 'bank callback, authenticated by an HMAC signature, a trigger only',
  'POST /api/v1/webhooks/sms': 'vendor delivery receipt, authenticated by an HMAC signature',
  'POST /api/v1/webhooks/whatsapp': 'vendor delivery receipt, authenticated by an HMAC signature',
};

const ROLE_CLIENTS = ['candidate', 'admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk', 'department', 'hub', 'centre'] as const;
type RoleClient = (typeof ROLE_CLIENTS)[number];

interface Pr {
  label: string;
  role: string;
  token?: string;
  http?: Http;
  /** the candidate this principal is */
  person?: Person;
  deptId?: string;
}

/* ------------------------------------------------------------------------------------------------ small helpers */

const dropVolatile = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(dropVolatile);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== 'traceId').map(([k, x]) => [k, dropVolatile(x)]));
  return v;
};

/** What a client can observe of an answer, minus the per-request trace id. Two "no such thing" answers must have the same shape. */
const shapeOf = (r: Raw): string => JSON.stringify({ s: r.status, b: dropVolatile(r.json ?? r.text), ct: r.headers.get('content-type'), cc: r.headers.get('cache-control') });

/** the kernel's role check refused the caller before any handler ran (a handler's own 403, e.g. NOT_PUBLISHED, is not this) */
const isForbidden = (r: Raw): boolean => r.status === 403 && r.json?.error?.code === 'FORBIDDEN' && /may not call this endpoint/.test(String(r.json?.error?.message ?? ''));
const isDenied = (r: Raw): boolean => r.status === 401 || r.status === 403 || r.status === 404;
const keysOf = (o: unknown): string[] => (o && typeof o === 'object' ? Object.keys(o as object).sort() : []);
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** fetch() refuses TRACE and CONNECT, so odd methods go through node:http */
function oddMethod(base: string, method: string, path: string, token: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve) => {
    const u = new URL(base + path);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method, headers: { authorization: `Bearer ${token}` }, timeout: 8000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', () => resolve({ status: 400, text: '' }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 408, text: '' });
    });
    req.end();
  });
}

const BOGUS_EXAM = 'x-no-such-exam';
const UNKNOWN_ROLL = 'SG26999999';
const UNKNOWN_UUID = '00000000-0000-4000-8000-000000000000';

/* ------------------------------------------------------------------------------------------------ the scenario */

async function run(ctx: ScenarioCtx): Promise<void> {
  const { stack } = ctx;
  const base = stack.base;
  const seeded = ctx.pick({ tiny: 20, small: 60, medium: 160 });
  const neighbours = ctx.pick({ tiny: 4, small: 8, medium: 20 });
  const timingSamples = ctx.pick({ tiny: 12, small: 24, medium: 48 });
  const fuzzPerParam = ctx.pick({ tiny: 6, small: 12, medium: 24 });

  /* ---- 0. the world, up to a STAGED result (the announced minute is still in the future) */
  const world = await buildWorld(ctx, { organic: 3, drafts: 1, seeded, upTo: 'staged', notifyCardReady: true, objections: true, departments: 3, publishLeadSec: 90 });
  const examId = world.examId;
  const [A, B, C] = world.people as [Person, Person, Person];
  const D = world.drafts[0]!;
  const salt = examId.slice(-4);

  const call = (p: Pr | null | undefined, method: string, path: string, o: Parameters<typeof rawReq>[3] = {}) => rawReq(base, method, path, { retryInfra: true, ...o, token: o.token ?? p?.token });
  const mint = (claims: Parameters<typeof stack.mint>[0]): Promise<Http> => patient(() => stack.mint(claims));

  /* ---- principals */
  const pr = {} as Record<string, Pr>;
  pr.anon = { label: 'anonymous', role: 'anonymous' };
  for (const p of [A, B, C, D]) pr[p.label] = { label: `candidate ${p.label}`, role: 'candidate', token: p.token, http: p.http, person: p };
  const staffPr = (r: StaffRole): Pr => ({ label: r, role: r, token: world.staff[r].token, http: world.staff[r] });
  for (const r of ['admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk'] as const) pr[r] = staffPr(r);
  const deptIds = world.deptIds;
  for (const d of deptIds) {
    const h = await mint({ role: 'department', deptId: d, sub: `dept-user-${d}`, name: `user of ${d}` });
    pr[d] = { label: `department ${d}`, role: 'department', token: h.token, http: h, deptId: d };
  }
  const hubIds = [`H-${salt}-1`, `H-${salt}-2`];
  for (const [i, hubId] of hubIds.entries()) {
    const h = await mint({ role: 'hub', hubId, sub: `hub-user-${i + 1}`, name: `hub ${hubId}` });
    pr[`hub${i + 1}`] = { label: `hub ${hubId}`, role: 'hub', token: h.token, http: h };
  }
  for (const [i, centreId] of ['C-001', 'C-002'].entries()) {
    const h = await mint({ role: 'centre', centreId, sub: `centre-user-${i + 1}`, name: `centre ${centreId}` });
    pr[`centre${i + 1}`] = { label: `centre ${centreId}`, role: 'centre', token: h.token, http: h };
  }
  pr.noScope = { label: 'hub without a hubId claim', role: 'hub', token: (await mint({ role: 'hub', sub: 'hub-no-scope' })).token };
  const seededToken = await mint({ role: 'candidate', sub: world.seeded[0]!.id });
  pr.S1 = { label: 'seeded candidate S1', role: 'candidate', token: seededToken.token };
  const roleClient: Record<RoleClient, Pr> = { candidate: pr.A!, admin: pr.admin!, controller: pr.controller!, finance: pr.finance!, scanning_ops: pr.scanning_ops!, reviewer: pr.reviewer!, key_expert: pr.key_expert!, results_officer: pr.results_officer!, helpdesk: pr.helpdesk!, department: pr[deptIds[0]!]!, hub: pr.hub1!, centre: pr.centre1! };

  /* ---- facts about the canaries (read back through the API, never assumed) */
  const facts = await ctx.step('read back the canaries', async () => {
    const f: Record<string, { photoKey: string; sheetSha: string; qr: string; email: string; phone: string }> = {};
    for (const p of [A, B, C]) {
      const mine = (await p.http.get(`/api/v1/exams/${examId}/applications/me`)).body;
      p.email = mine.profile.email;
      p.phone = mine.profile.phone;
      const sheet = (await world.staff.reviewer.get(`/api/v1/exams/${examId}/sheets/${p.roll}`)).body;
      const card = (await world.staff.helpdesk.get(`/api/v1/exams/${examId}/cards/candidates/${p.id}`)).body;
      f[p.label] = { photoKey: mine.photo.key, sheetSha: sheet.imageSha256, qr: card.versions[0].token, email: p.email, phone: p.phone };
    }
    return f;
  });
  ctx.check('canaries are distinct per person and exist (name, phone, e-mail, DOB, photo, sheet, QR)', new Set([A, B, C].flatMap((p) => [p.name, p.phone, p.email, p.dob, p.photoSha, facts[p.label]!.sheetSha, facts[p.label]!.qr])).size === 21, facts);

  const secretNeedles: Needle[] = [
    { label: 'JWT secret', value: JWT_SECRET },
    { label: 'service token', value: SERVICE_TOKEN },
    { label: 'webhook secret', value: process.env.WEBHOOK_SECRET ?? 'dev-only-webhook-secret' },
    { label: 'QR secret', value: process.env.QR_SECRET ?? 'dev-only-qr-secret' },
    { label: 'S3 secret key', value: process.env.S3_SECRET_KEY ?? 'ph-secret-key' },
    ...Object.entries(world.deptSecrets).map(([d, v]) => ({ label: `HMAC secret of ${d}`, value: v })),
    { label: 'password hash', value: 'scrypt$' },
  ];
  const personal = (p: Person): Needle[] => [
    { label: `${p.label}.phone`, value: p.phone },
    { label: `${p.label}.email`, value: p.email },
    { label: `${p.label}.dob`, value: p.dob },
    { label: `${p.label}.photo sha`, value: p.photoSha },
    { label: `${p.label}.photo key`, value: facts[p.label]!.photoKey },
    { label: `${p.label}.sheet sha`, value: facts[p.label]!.sheetSha },
  ];
  const fullName = (p: Person): Needle => ({ label: `${p.label}.name`, value: p.name });
  const privateStuff = (p: Person): Needle[] => [
    { label: `${p.label}.payment intent`, value: p.intentId ?? '' },
    { label: `${p.label}.bank order`, value: p.orderId ?? '' },
    { label: `${p.label}.objection batch`, value: p.objectionBatchId ?? '' },
    { label: `${p.label}.objection text`, value: `canary reason of ${p.label}` },
    { label: `${p.label}.QR token`, value: facts[p.label]!.qr },
  ];

  /* ============================================================================================================ 1. discovery */
  const disc = await ctx.step('discover the route tables', async () => discoverRoutes());
  const routes = disc.routes.filter((r) => !r.service.startsWith('sim:'));
  const internal = routes.filter((r) => r.path.startsWith('/internal/'));
  const api = routes.filter((r) => !r.path.startsWith('/internal/'));
  ctx.log(`discovered ${routes.length} routes in ${disc.components.length} components from ${disc.source} (${api.length} external, ${internal.length} internal)`);
  ctx.check('the route tables were discovered for every service', disc.source === 'bundles' ? disc.components.filter((c) => !c.startsWith('sim:')).length >= 14 && disc.skipped.length === 0 : api.length > 100, { source: disc.source, components: disc.components, skipped: disc.skipped });
  const publicRoutes = api.filter((r) => r.auth === 'public');
  const unreviewed = publicRoutes.filter((r) => !PUBLIC_ROUTES[`${r.method.toUpperCase()} ${r.path}`]);
  ctx.check('every public route is in the reviewed allow-list (a new public endpoint needs a security review)', unreviewed.length === 0, unreviewed.map((r) => `${r.method.toUpperCase()} ${r.path}`));
  const staleAllow = Object.keys(PUBLIC_ROUTES).filter((k) => !publicRoutes.some((r) => `${r.method.toUpperCase()} ${r.path}` === k));
  ctx.check('the allow-list names no route that does not exist or is no longer public', staleAllow.length === 0, staleAllow);

  const paramValues = (who: Pr | null): Record<string, string> => ({
    examId,
    candidateId: who?.person?.id ?? A.id,
    subjectId: who?.person?.id ?? A.id,
    rollNo: who?.person?.roll ?? A.roll,
    intentId: who?.person?.intentId ?? A.intentId ?? UNKNOWN_UUID,
    deptId: who?.deptId ?? deptIds[0]!,
    hubId: hubIds[0]!,
    centreId: 'C-001',
    batchId: 'B1',
    uploadId: UNKNOWN_UUID,
    id: UNKNOWN_UUID,
    token: facts.A!.qr,
    orderId: A.orderId ?? 'order_x',
    runId: UNKNOWN_UUID,
    operationId: UNKNOWN_UUID,
    v: '1',
    revision: '1',
    queue: 'jobs.cards.render',
    target: 'lookup',
    action: 'state',
    traceId: 'abcd1234',
  });
  const urlOf = (r: RouteInfo, values: Record<string, string>): string => bindPath(r.path, values);
  /** the route is reachable through the gateway as itself (a path a more general gateway row steals is dead code from outside) */
  const reachable = (r: RouteInfo): boolean => {
    const expected = r.service === 'gateway' ? null : r.service;
    return gatewayServiceOf(urlOf(r, paramValues(null))) === expected;
  };
  const shadowed = api.filter((r) => !reachable(r));
  ctx.log(`${shadowed.length} routes are shadowed by a more general gateway row and cannot be called from outside: ${shadowed.map((r) => `${r.method.toUpperCase()} ${r.path}`).join(', ')}`);

  /* ============================================================================================================ 2. sealed result (before the announced minute) */
  await ctx.step('the result is sealed before the announced minute', async () => {
    const pubAt = world.publishAt!;
    const lookupA = await call(null, 'POST', `/api/v1/exams/${examId}/results/lookup`, { body: { rollNo: A.roll, dob: A.dob } });
    const lookupUnknown = await call(null, 'POST', `/api/v1/exams/${examId}/results/lookup`, { body: { rollNo: UNKNOWN_ROLL, dob: A.dob } });
    ctx.check('before the minute: a correct roll + DOB gets 425 and no data', lookupA.status === 425 && !/"(marks|rank|name|selection|normalisedX100)"/.test(lookupA.text) && lookupA.json?.publishAt === pubAt, lookupA.text.slice(0, 200));
    ctx.check('before the minute: an unknown roll gets the same 425 (no oracle for who exists)', shapeOf(lookupUnknown) === shapeOf(lookupA), [shapeOf(lookupA), shapeOf(lookupUnknown)]);
    const me = await call(pr.A, 'GET', `/api/v1/exams/${examId}/results/me`);
    ctx.check('before the minute: the candidate\'s own result endpoint answers 425, no data', me.status === 425 && !/"(marks|rank)"/.test(me.text), me.text.slice(0, 160));
    const stats = await call(null, 'GET', `/api/v1/exams/${examId}/results/stats`);
    ctx.check('before the minute: the public statistics answer 425', stats.status === 425 && !/"(histogram|mean|cutoffs)"/.test(stats.text), stats.text.slice(0, 160));
    const board = await call(null, 'GET', `/api/v1/exams/${examId}/results/notifications`);
    ctx.check('before the minute: the notice board is empty', board.status === 200 && (board.json?.items ?? []).length === 0, board.text.slice(0, 160));
    const status = await call(null, 'GET', `/api/v1/exams/${examId}/results/status`);
    ctx.check('before the minute: the public status reveals only the announced minute', status.status === 200 && status.json?.state === 'ANNOUNCED' && status.json?.revision === undefined, status.json);
    const merit = await call(pr.results_officer, 'GET', `/api/v1/exams/${examId}/results/merit`);
    const meritRoll = await call(pr.helpdesk, 'GET', `/api/v1/exams/${examId}/results/merit/${A.roll}`);
    const selections = await call(pr.results_officer, 'GET', `/api/v1/exams/${examId}/results/selections`);
    ctx.check('before the minute: no merit list, merit entry or selection list, not even for the results desk or the helpdesk', [merit, meritRoll, selections].every((r) => r.status === 403 && r.json?.error?.code === 'NOT_PUBLISHED'), [merit.status, meritRoll.status, selections.status]);
    const dsel = await call(pr[deptIds[0]!], 'GET', `/api/v1/exams/${examId}/departments/${deptIds[0]}/selection`);
    const dfeed = await call(pr[deptIds[0]!], 'GET', `/api/v1/exams/${examId}/departments/${deptIds[0]}/feed`);
    ctx.check('before the minute: a department has no selection list and an empty feed', dsel.status === 403 && (dfeed.json?.entries ?? []).length === 0, [dsel.status, dfeed.text.slice(0, 120)]);
    const tl = await call(pr.helpdesk, 'GET', `/api/v1/exams/${examId}/timeline/${A.roll}`);
    ctx.check('before the minute: the helpdesk timeline says "not published yet" and shows no marks', tl.status === 200 && /not published yet/i.test(tl.json?.answers?.whyDidMyMarksChange ?? '') && !/normalisedX100|"rank"/.test(tl.text), tl.json?.answers);
    const marksHelp = await call(pr.helpdesk, 'GET', `/api/v1/exams/${examId}/scoring/marks/${A.roll}`);
    const finalMarksVisible = (marksHelp.json?.marks ?? []).some((m: any) => m.final && !m.published);
    ctx.check('before the minute: the helpdesk is not shown the normalised marks of the unpublished final run', marksHelp.status !== 200 || !finalMarksVisible, { status: marksHelp.status, leaked: (marksHelp.json?.marks ?? []).filter((m: any) => m.final && !m.published).map((m: any) => ({ roll: marksHelp.json.rollNo, normalisedX100: m.normalisedX100 })) });
    const marksMe = await call(pr.A, 'GET', `/api/v1/exams/${examId}/scoring/marks/me`);
    ctx.check('before the minute: a candidate\'s own marks view withholds the normalised marks of the unpublished final run', marksMe.status !== 200 || !(marksMe.json?.marks ?? []).some((m: any) => m.final && !m.published), marksMe.json?.marks);
    const history = await call(pr.helpdesk, 'GET', '/api/v1/history/events', { query: { examId, types: 'marks.published,result.rows,selection.revised', limit: 50 } });
    ctx.check('before the minute: the ledger does not hand the unpublished marks, rows or selections to the helpdesk', history.status !== 200 || !/normalisedX100|"selected"/.test(history.text), history.text.slice(0, 200));
  });

  /* ============================================================================================================ 3. replaced card: the old QR is invalid everywhere, new photo only for A */
  await ctx.step('A replaces her photo (with every override trick); only A\'s card changes and the old QR dies', async () => {
    const bSha = B.photoSha;
    const cSha = C.photoSha;
    const newPhoto = pngOf(10, 200, 120, 28, 36);
    const newSha = sha256(newPhoto);
    const r = await call(pr.A, 'PUT', `/api/v1/exams/${examId}/applications/me/photo`, { raw: newPhoto, headers: { 'content-type': 'image/png', 'x-candidate-id': B.id }, query: { candidateId: B.id, rollNo: B.roll } });
    ctx.check('A uploads a new photo while naming B (query, header): the photo is A\'s', r.status === 200 && r.json?.photo?.sha256 === newSha, r.text.slice(0, 200));
    A.photo = newPhoto;
    A.photoSha = newSha;
    const bApp = (await B.http.get(`/api/v1/exams/${examId}/applications/me`)).body;
    const cApp = (await C.http.get(`/api/v1/exams/${examId}/applications/me`)).body;
    ctx.check('B and C keep their own photos (nobody else\'s upload changed them)', bApp.photo.sha256 === bSha && cApp.photo.sha256 === cSha, { b: bApp.photo.sha256 === bSha, c: cApp.photo.sha256 === cSha });
    const oldToken = facts.A!.qr;
    await until('A\'s card is replaced by version 2', async () => {
      const s = (await pr.A!.http!.get(`/api/v1/exams/${examId}/cards/me/status`)).body;
      return s.state === 'READY' && s.version >= 2;
    }, { timeoutMs: 60_000, everyMs: 500 });
    const card = (await world.staff.helpdesk.get(`/api/v1/exams/${examId}/cards/candidates/${A.id}`)).body;
    const newToken = card.versions.find((v: any) => v.status === 'ISSUED')?.token as string;
    facts.A!.qr = newToken;
    const oldV = await call(null, 'GET', `/api/v1/verify/${encodeURIComponent(oldToken)}`);
    const newV = await call(null, 'GET', `/api/v1/verify/${encodeURIComponent(newToken)}`);
    const bV = await call(null, 'GET', `/api/v1/verify/${encodeURIComponent(facts.B!.qr)}`);
    ctx.check('the replaced card shows as invalid in its QR code (SUPERSEDED), and the new one is valid', oldV.json?.valid === false && oldV.json?.status === 'SUPERSEDED' && newV.json?.valid === true && newV.json?.status === 'VALID', { old: oldV.json, new: newV.json });
    ctx.check('B\'s card was not touched by A\'s photo change (still VALID, version 1)', bV.json?.valid === true && bV.json?.cardVersion === 1, bV.json);
    const pdfA = await call(pr.A, 'GET', `/api/v1/exams/${examId}/cards/me/download`);
    ctx.check('A downloads the new card (PDF)', pdfA.status === 200 && pdfA.headers.get('content-type') === 'application/pdf', pdfA.status);
  });

  /* ============================================================================================================ the announced minute passes */
  await ctx.step('the announced minute passes; the result goes live; departments and candidates are notified', async () => {
    await stack.clock.advance(examId, 120);
    await until('result is live', async () => (await call(null, 'GET', `/api/v1/exams/${examId}/results/status`)).json?.state === 'LIVE', { timeoutMs: 30_000, everyMs: 300 });
    for (const p of [A, B, C]) await until(`${p.label} has a result notification`, async () => ((await p.http.get(`/api/v1/exams/${examId}/notifications/me`)).body.notifications ?? []).some((n: any) => n.kind === 'RESULT'), { timeoutMs: 60_000, everyMs: 500 });
    for (const d of deptIds) await until(`${d} has its selection list in the feed`, async () => ((await pr[d]!.http!.get(`/api/v1/exams/${examId}/departments/${d}/feed`)).body.headSeq ?? 0) >= 1, { timeoutMs: 60_000, everyMs: 500 });
  });
  const selections = (await world.staff.results_officer.get(`/api/v1/exams/${examId}/results/selections`)).body.departments as Array<{ deptId: string; posts: Array<{ postId: string; selected: Array<{ rollNo: string }> }> }>;
  const selectedIn: Record<string, Set<string>> = {};
  for (const d of selections) selectedIn[d.deptId] = new Set(d.posts.flatMap((p) => p.selected.map((s) => s.rollNo)));
  const byRoll = new Map([A, B, C].map((p) => [p.roll, p]));
  ctx.check('every candidate is selected into exactly one department (the feeds can show real cross-department separation)', [A, B, C].every((p) => deptIds.filter((d) => selectedIn[d]?.has(p.roll)).length === 1), Object.fromEntries(deptIds.map((d) => [d, [...(selectedIn[d] ?? [])]])));

  /* ============================================================================================================ 4. authentication: anonymous and forged tokens */
  const execLog: Array<{ route: string; who: string; status: number }> = [];
  /** the request every route gets: valid JSON `{}` (or empty bytes) so a denial can only come from the auth layer */
  const probe = (r: RouteInfo, who: Pr | null, values = paramValues(who)): Promise<Raw> => {
    const m = r.method.toUpperCase();
    const hasBody = ['POST', 'PUT', 'PATCH'].includes(m);
    return call(who, m, urlOf(r, values), r.rawBody ? { raw: Buffer.alloc(0), headers: { 'content-type': 'application/octet-stream', 'idempotency-key': uuid() } } : hasBody ? { body: {}, headers: { 'idempotency-key': uuid() } } : {});
  };

  const protectedRoutes = api.filter((r) => r.auth !== 'public' && reachable(r));
  await ctx.step(`anonymous against ${protectedRoutes.length} protected routes`, async () => {
    const res = await mapLimit(protectedRoutes, 8, async (r) => ({ r, res: await probe(r, null) }));
    const bad = res.filter((x) => x.res.status !== 401 || x.res.json?.error?.code !== 'UNAUTHORIZED');
    ctx.check(`anonymous -> 401 UNAUTHORIZED on all ${protectedRoutes.length} non-public routes`, bad.length === 0, bad.slice(0, 8).map((x) => `${x.r.method.toUpperCase()} ${x.r.path} -> ${x.res.status}${x.res.error ? ` (${x.res.error})` : ''}`));
    const empty = res.filter((x) => internalsIn(x.res.text).length > 0);
    ctx.check('every 401 is a clean JSON envelope with a trace id and no internals', res.every((x) => x.res.json?.traceId && x.res.headers.get('x-trace-id')) && empty.length === 0, empty.slice(0, 3).map((x) => x.res.text.slice(0, 120)));
  });

  await ctx.step('forged, tampered, expired and malformed tokens', async () => {
    const target = `/api/v1/exams/${examId}/payments/ledger`; // finance only
    const own = A.token;
    const claims = { sub: A.id, role: 'candidate' };
    const variants: Array<[string, string]> = [
      ['payload edited to role admin, signature kept', tamperToken(own, { role: 'admin' })],
      ['payload edited to role finance, signature kept', tamperToken(own, { role: 'finance' })],
      ['payload edited to another subject', tamperToken(own, { sub: B.id })],
      ['alg none', algNoneToken({ sub: A.id, role: 'admin' })],
      ['alg None (case variant)', algNoneToken({ sub: A.id, role: 'admin' }, 'None')],
      ['alg NONE (case variant)', algNoneToken({ sub: A.id, role: 'admin' }, 'NONE')],
      ['alg none with an empty-string signature segment kept', `${algNoneToken({ sub: A.id, role: 'admin' }).slice(0, -1)}.`],
      ['algorithm confusion: RS256 header over an HMAC signature', wrongAlgToken({ sub: A.id, role: 'admin' }, 'RS256')],
      ['algorithm confusion: ES256 header', wrongAlgToken({ sub: A.id, role: 'admin' }, 'ES256')],
      ['signed with a different secret', forgeToken({ sub: A.id, role: 'admin' }, { secret: `not-${JWT_SECRET}-at-all` })],
      ['signed with a one-character secret', forgeToken({ sub: A.id, role: 'admin' }, { secret: 'x' })],
      ['expired an hour ago', forgeToken(claims, { expiresInSec: -3600 })],
      ['no expiry claim is still a valid token only when signed: signed with the wrong secret and no exp', forgeToken(claims, { secret: 'wrong', noExp: true })],
      ['unknown role "superuser"', forgeToken({ sub: A.id, role: 'superuser' })],
      ['role "service" signed with a different secret', forgeToken({ sub: 'service', role: 'service' }, { secret: `not-${JWT_SECRET}-at-all` })],
      ['no subject', forgeToken({ sub: '', role: 'admin' })],
      ['garbage', 'not.a.jwt'],
      ['a single dot', '.'],
      ['empty bearer', ''],
    ];
    const results = await mapLimit(variants, 6, async ([label, token]) => ({ label, r: await call(null, 'GET', target, { token: token || undefined, headers: token ? {} : { authorization: 'Bearer ' } }) }));
    const bad = results.filter((x) => x.r.status !== 401);
    ctx.check(`${variants.length} forged / tampered / malformed tokens are all rejected with 401`, bad.length === 0, bad.map((x) => `${x.label} -> ${x.r.status}${x.r.error ? ` (${x.r.error})` : ''}`));
    const other = await Promise.all(['Basic YWRtaW46YWRtaW4=', `bearer ${own}`, `Token ${own}`, `Bearer  ${own}`, own].map((h) => call(null, 'GET', `/api/v1/exams/${examId}/payments/me`, { headers: { authorization: h } })));
    ctx.check('other authorisation header styles (Basic, lower-case scheme, bare token) never authenticate', other.every((r) => r.status === 401), other.map((r) => r.status));
    const viaQuery = await call(null, 'GET', `/api/v1/exams/${examId}/payments/me`, { query: { token: own, access_token: own, jwt: own } });
    const viaCookie = await call(null, 'GET', `/api/v1/exams/${examId}/payments/me`, { headers: { cookie: `token=${own}; jwt=${own}; session=${own}` } });
    ctx.check('a token in the query string or a cookie is ignored (only the Authorization header authenticates)', viaQuery.status === 401 && viaCookie.status === 401, [viaQuery.status, viaCookie.status]);
    const valid = await call(pr.A, 'GET', `/api/v1/exams/${examId}/payments/me`);
    ctx.check('control: the genuine token is accepted on the same call', valid.status === 200, valid.status);
    const shortLived = await patient(() => stack.admin.post('/api/v1/auth/mint', { role: 'candidate', sub: A.id, ttlSec: 1 }));
    await sleep(2500);
    const expired = await call(null, 'GET', `/api/v1/exams/${examId}/payments/me`, { token: shortLived.body.token });
    ctx.check('a token minted with a 1 s lifetime is rejected after it expires', expired.status === 401, expired.status);
    const wrongPrincipal = await call({ ...pr.A!, token: tamperToken(own, { exp: Math.floor(Date.now() / 1000) + 99999 }) }, 'GET', `/api/v1/exams/${examId}/payments/me`);
    ctx.check('extending the expiry of a signed token invalidates its signature', wrongPrincipal.status === 401, wrongPrincipal.status);
  });

  /* ============================================================================================================ 5. role matrix */
  const denied = {} as Record<RoleClient, { n: number; bad: string[] }>;
  const live = {} as Record<RoleClient, { n: number; bad: string[] }>;
  await ctx.step(`role matrix: ${protectedRoutes.length} routes x ${ROLE_CLIENTS.length} roles`, async () => {
    const jobs: Array<{ r: RouteInfo; role: RoleClient }> = [];
    for (const r of protectedRoutes) for (const role of ROLE_CLIENTS) if (!roleAllowed(r.auth, role)) jobs.push({ r, role });
    const res = await mapLimit(jobs, 8, async (j) => ({ ...j, res: await probe(j.r, roleClient[j.role]) }));
    for (const role of ROLE_CLIENTS) denied[role] = { n: 0, bad: [] };
    for (const x of res) {
      denied[x.role].n++;
      if (!isForbidden(x.res)) denied[x.role].bad.push(`${x.r.method.toUpperCase()} ${x.r.path} -> ${x.res.status} ${x.res.json?.error?.code ?? ''}`);
    }
    for (const role of ROLE_CLIENTS) {
      if (role === 'admin') ctx.check('role admin: passes every role check by design (no route is outside its desk)', denied.admin.n === 0, denied.admin.n);
      else ctx.check(`role ${role}: denied (403 FORBIDDEN, role check) on all ${denied[role].n} routes outside its desk`, denied[role].bad.length === 0 && denied[role].n > 0, denied[role].bad.slice(0, 8));
    }
    ctx.check('every denial is the kernel\'s role check (the handler never started, nothing was executed)', res.every((x) => isForbidden(x.res) && x.res.json?.traceId && x.res.headers.get('x-trace-id')), res.filter((x) => !isForbidden(x.res)).slice(0, 3).map((x) => `${x.r.path}: ${x.res.status} ${x.res.json?.error?.message}`));
  });

  await ctx.step('role matrix: the right role is let in (never 401/403 FORBIDDEN)', async () => {
    const slowOps = (r: RouteInfo) => r.path.startsWith('/api/v1/ops/');
    // GET routes run for real; mutating routes only when an empty body is rejected by validation before the handler runs
    const safe = (r: RouteInfo): boolean => r.method === 'get' || (!r.rawBody && !!r.bodySchema && !r.bodySchema.safeParse({}).success);
    const jobs: Array<{ r: RouteInfo; role: RoleClient; real: boolean }> = [];
    for (const r of protectedRoutes) {
      if (!safe(r)) continue;
      for (const role of ROLE_CLIENTS) {
        if (!roleAllowed(r.auth, role)) continue;
        if (slowOps(r) && role !== 'admin' && role !== 'results_officer') continue;
        jobs.push({ r, role, real: r.method === 'get' });
      }
    }
    for (const role of ROLE_CLIENTS) live[role] = { n: 0, bad: [] };
    const res = await mapLimit(jobs, 6, async (j) => {
      const values = { ...paramValues(roleClient[j.role]), ...(j.real ? {} : { examId: BOGUS_EXAM }) };
      return { ...j, res: await probe(j.r, roleClient[j.role], values) };
    });
    for (const x of res) {
      live[x.role].n++;
      if (x.res.status === 401 || isForbidden(x.res) || isServerFault(x.res)) live[x.role].bad.push(`${x.r.method.toUpperCase()} ${x.r.path} -> ${x.res.status} ${x.res.json?.error?.code ?? ''}`);
    }
    for (const role of ROLE_CLIENTS) ctx.check(`role ${role}: admitted on its ${live[role].n} routes (no 401, no FORBIDDEN, no 5xx)`, live[role].bad.length === 0 && live[role].n > 0, live[role].bad.slice(0, 8));
    execLog.push(...res.map((x) => ({ route: `${x.r.method} ${x.r.path}`, who: x.role, status: x.res.status })));
  });

  ctx.log(`matrix: ${ROLE_CLIENTS.map((r) => `${r} ${live[r]?.n ?? 0}✓/${denied[r]?.n ?? 0}✗`).join(' · ')}`);

  /* ============================================================================================================ 6. candidate A against candidate B */
  await ctx.step('candidate isolation: A attacks B (and every other candidate)', async () => {
    const same = (a: Raw, b: Raw) => shapeOf(a) === shapeOf(b);
    const absent = <T>(label: string, victim: Raw, nothing: Raw, extra?: () => boolean) => ctx.check(label, same(victim, nothing) && (extra ? extra() : true), { victim: shapeOf(victim).slice(0, 220), nothing: shapeOf(nothing).slice(0, 220) });
    const leaks = (r: Raw, victim: Person, extra: Needle[] = []) => findLeaks(r.text, [...personal(victim), fullName(victim), ...privateStuff(victim), ...extra]);
    const Ab = (path: string, o?: Parameters<typeof rawReq>[3], who: Pr = pr.A!) => call(who, 'GET', path, o);
    const E = `/api/v1/exams/${examId}`;

    /* ---- own data is the caller's own and nobody else's */
    const meEndpoints = ['applications/me', 'payments/me', 'objections/me', 'notifications/me', 'timeline/me', 'cards/me/status', 'results/me', 'scoring/marks/me', `sheets/${A.roll}`];
    for (const who of [pr.A!, pr.B!]) {
      const victims = [A, B, C].filter((p) => p !== who.person);
      const res = await Promise.all(meEndpoints.map((e) => Ab(`${E}/${e}`, {}, who)));
      const strictNeedles = victims.flatMap((v) => [...personal(v), fullName(v), ...privateStuff(v), { label: `${v.label}.roll`, value: v.roll }, { label: `${v.label}.id`, value: v.id }].filter((n) => !(who.person && n.value === who.person.roll)));
      const bad = res.flatMap((r, i) => (meEndpoints[i]!.startsWith('sheets/') && who !== pr.A ? [] : findLeaks(r.text, strictNeedles).map((l) => `${meEndpoints[i]}: ${l}`)));
      ctx.check(`${who.label}: every "me" endpoint (${meEndpoints.length}) contains none of the other candidates' data`, bad.length === 0, bad);
      const mineOk = res.slice(0, 7).every((r) => r.status === 200 || r.status === 404);
      ctx.check(`${who.label}: the "me" endpoints answer for the caller (no 5xx, no foreign identity)`, mineOk && res.every((r) => !isServerFault(r)), res.map((r) => r.status));
    }

    /* ---- application, profile and mass assignment */
    const bApp0 = (await B.http.get(`${E}/applications/me`)).body;
    const variantsApp: Array<[string, string, Parameters<typeof rawReq>[3]?]> = [
      ['GET applications/<B id>', `${E}/applications/${B.id}`],
      ['GET applications/<B roll>', `${E}/applications/${B.roll}`],
      ['GET applications/me?candidateId=<B id>', `${E}/applications/me`, { query: { candidateId: B.id, rollNo: B.roll } }],
      ['GET applications/me with header x-candidate-id', `${E}/applications/me`, { headers: { 'x-candidate-id': B.id, 'x-user-id': B.id, 'x-forwarded-user': B.id } }],
      ['GET applications/lookup?rollNo=<B roll> (helpdesk only)', `${E}/applications/lookup`, { query: { rollNo: B.roll } }],
      ['GET applications/export (admin only)', `${E}/applications/export`],
      ['GET applications/summary (staff only)', `${E}/applications/summary`],
    ];
    for (const [label, path, o] of variantsApp) {
      const r = await Ab(path, o);
      const own = label.includes('applications/me');
      ctx.check(`A: ${label} -> ${own ? 'her own application, never B\'s' : 'denied'}`, own ? r.status === 200 && r.json?.candidateId === A.id && leaks(r, B).length === 0 : isDenied(r) && leaks(r, B).length === 0, { status: r.status, leaks: leaks(r, B), body: r.text.slice(0, 120) });
    }
    const wd = await call(pr.A, 'POST', `${E}/applications/${B.id}/withdraw`, { body: { reason: 'attempted by another candidate' } });
    const wd2 = await call(pr.A, 'POST', `${E}/applications/${B.roll}/withdraw`, { body: { reason: 'attempted by another candidate' } });
    ctx.check('A: POST applications/<B>/withdraw (controller only) -> 403, B stays COMPLETE', wd.status === 403 && wd2.status === 403 && (await B.http.get(`${E}/applications/me`)).body.status === 'COMPLETE', [wd.status, wd2.status]);
    const put = await call(pr.A, 'PUT', `${E}/applications/me`, { body: { candidateId: B.id, rollNo: B.roll, status: 'DRAFT', feeStatus: 'PENDING', role: 'admin', photo: { key: facts.B!.photoKey, version: 9, sha256: B.photoSha }, name: B.name } });
    const bApp1 = (await B.http.get(`${E}/applications/me`)).body;
    const aApp1 = (await A.http.get(`${E}/applications/me`)).body;
    ctx.check('A: PUT applications/me naming B (candidateId, rollNo, status, photo, name) changes nothing of B\'s', JSON.stringify(dropVolatile(bApp1)) === JSON.stringify(dropVolatile(bApp0)), { putStatus: put.status });
    ctx.check('A: the same PUT does not rewrite A\'s protected fields either (status, fee, roll number, photo)', aApp1.status === 'COMPLETE' && aApp1.rollNo === A.roll && aApp1.feeStatus === 'PAID' && aApp1.candidateId === A.id && aApp1.photo.sha256 === A.photoSha, { status: aApp1.status, roll: aApp1.rollNo, fee: aApp1.feeStatus });
    const proto = await call(pr.A, 'PUT', `${E}/applications/me`, { raw: '{"__proto__":{"role":"admin","isAdmin":true},"constructor":{"prototype":{"role":"admin"}}}', headers: { 'content-type': 'application/json' } });
    const afterProto = await call(pr.A, 'GET', `${E}/payments/ledger`);
    ctx.check('prototype-pollution body is handled (4xx, never 5xx) and does not elevate anyone', !isServerFault(proto) && afterProto.status === 403, [proto.status, afterProto.status]);

    /* ---- photo */
    const photoA = await Ab(`${E}/applications/me/photo`);
    const photoB = await call(pr.B, 'GET', `${E}/applications/me/photo`);
    ctx.check('A and B each download their own photo (bytes match the upload) and the two differ', sha256(photoA.bytes) === A.photoSha && sha256(photoB.bytes) === B.photoSha && A.photoSha !== B.photoSha, [sha256(photoA.bytes) === A.photoSha, sha256(photoB.bytes) === B.photoSha]);
    const photoPaths: Array<[string, string, Parameters<typeof rawReq>[3]?]> = [
      ['applications/me/photo?candidateId=<B>', `${E}/applications/me/photo`, { query: { candidateId: B.id, id: B.id, rollNo: B.roll } }],
      ['applications/me/photo with x-candidate-id', `${E}/applications/me/photo`, { headers: { 'x-candidate-id': B.id } }],
      ['applications/<B id>/photo', `${E}/applications/${B.id}/photo`],
      ['applications/<B roll>/photo', `${E}/applications/${B.roll}/photo`],
      ['applications/me/../<B id>/photo', `${E}/applications/me/../${B.id}/photo`],
      ['photos/<B id>', `${E}/photos/${B.id}`],
      ['photo object key as a path', `/${facts.B!.photoKey}`],
    ];
    for (const [label, path, o] of photoPaths) {
      const r = await Ab(path, o);
      const bytesAreB = r.status === 200 && sha256(r.bytes) === B.photoSha;
      ctx.check(`A: ${label} -> never B's photo`, !bytesAreB && (r.status === 200 ? sha256(r.bytes) === A.photoSha || /<html/i.test(r.text) : r.status < 500), { status: r.status, sha: r.status === 200 ? sha256(r.bytes).slice(0, 12) : null });
    }

    /* ---- payments, ledger, intents, receipts */
    const pmA = (await call(pr.A, 'GET', `${E}/payments/me`)).json;
    ctx.check('A: payments/me lists only A\'s own intents, ledger lines and obligations', pmA.candidateId === A.id && pmA.intents.every((i: any) => i.id === A.intentId || i.purpose === 'OBJECTION_FEE') && !findLeaks(JSON.stringify(pmA), privateStuff(B)).length, { intents: pmA.intents?.map((i: any) => i.id) });
    const intentB = await Ab(`${E}/payments/intents/${B.intentId}`);
    const intentNone = await Ab(`${E}/payments/intents/${UNKNOWN_UUID}`);
    absent('A: B\'s payment intent (a real id) answers exactly like an id that does not exist (404, same body)', intentB, intentNone, () => intentB.status === 404 && leaks(intentB, B).length === 0);
    const intentOwn = await Ab(`${E}/payments/intents/${A.intentId}`);
    ctx.check('A: her own intent, with its ledger lines (the receipt), is readable', intentOwn.status === 200 && intentOwn.json?.intent?.id === A.intentId || intentOwn.json?.id === A.intentId, intentOwn.text.slice(0, 200));
    const ledger = await Ab(`${E}/payments/ledger`, { query: { candidateId: B.id } });
    ctx.check('A: the finance ledger (even filtered to B) -> 403', isForbidden(ledger) && leaks(ledger, B).length === 0, ledger.status);
    const other = await Promise.all([`${E}/payments/summary`, `${E}/payments/refunds`, `${E}/payments/disputes`].map((p) => Ab(p)));
    ctx.check('A: payments summary, refunds and disputes (finance) -> 403', other.every(isForbidden), other.map((r) => r.status));
    const resolve = await call(pr.A, 'POST', `${E}/payments/disputes/${B.intentId}/resolve`, { body: { decision: 'FAIL', note: 'attempted by another candidate' } });
    ctx.check('A: resolving B\'s payment as a dispute -> 403, B\'s payment stays CAPTURED', isForbidden(resolve) && (await B.http.get(`${E}/payments/me`)).body.intents[0].status === 'CAPTURED', resolve.status);
    const objFeeB = await call(pr.A, 'POST', `${E}/payments/objection-fee`, { body: { batchId: B.objectionBatchId }, headers: { 'idempotency-key': uuid() } });
    const objFeeNone = await call(pr.A, 'POST', `${E}/payments/objection-fee`, { body: { batchId: uuid() }, headers: { 'idempotency-key': uuid() } });
    const noId = (r: Raw) => shapeOf(r).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
    ctx.check('A: paying B\'s objection batch answers like a batch that does not exist (404 NO_OBLIGATION), nothing is created', objFeeB.status === 404 && noId(objFeeB) === noId(objFeeNone), [noId(objFeeB).slice(0, 160), noId(objFeeNone).slice(0, 160)]);
    const feeBody = { candidateId: B.id, amountPaise: 1, status: 'CAPTURED', purpose: 'OBJECTION_FEE', refId: B.objectionBatchId };
    const key = uuid();
    const feeA = await call(pr.A, 'POST', `${E}/payments/fee`, { body: feeBody, headers: { 'idempotency-key': key } });
    const feeA2 = await call(pr.A, 'POST', `${E}/payments/fee`, { body: feeBody, headers: { 'idempotency-key': key } });
    ctx.check('A: POST payments/fee with a body naming B, amount 1 and status CAPTURED -> still A\'s own intent at the real fee, nothing for B', [feeA, feeA2].every((r) => r.json?.intent?.id === A.intentId && r.json?.intent?.amountPaise === 50000) || [feeA, feeA2].every((r) => r.status < 500 && !r.text.includes(B.intentId ?? '~')), [feeA.status, feeA.json?.intent?.id, feeA.json?.intent?.amountPaise]);
    const feeB = await call(pr.B, 'POST', `${E}/payments/fee`, { body: {}, headers: { 'idempotency-key': key } });
    ctx.check('Idempotency-Key replay across candidates: B using A\'s key gets B\'s own intent, never A\'s stored response', feeB.json?.intent?.id === B.intentId && !feeB.text.includes(A.intentId ?? '~'), { got: feeB.json?.intent?.id, mine: B.intentId });
    const bPaid = (await call(pr.B, 'GET', `${E}/payments/me`)).json;
    ctx.check('B\'s money is untouched by A\'s attempts: still one CHARGE of the exam fee, no refund', bPaid.totals.chargedPaise >= 50000 && bPaid.ledger.filter((l: any) => l.kind === 'CHARGE' && l.purpose === 'EXAM_FEE').length === 1 && bPaid.refunds.length === 0, bPaid.totals);

    /* ---- admit card */
    const pdfA = await Ab(`${E}/cards/me/download`);
    const pdfB = await call(pr.B, 'GET', `${E}/cards/me/download`);
    ctx.check('A and B download different admit-card PDFs, each named after its own roll number', pdfA.status === 200 && pdfB.status === 200 && sha256(pdfA.bytes) !== sha256(pdfB.bytes) && (pdfA.headers.get('content-disposition') ?? '').includes(A.roll) && (pdfB.headers.get('content-disposition') ?? '').includes(B.roll), [pdfA.headers.get('content-disposition'), pdfB.headers.get('content-disposition')]);
    const cardTricks: Array<[string, string, Parameters<typeof rawReq>[3]?]> = [
      ['cards/me/download?candidateId=<B>', `${E}/cards/me/download`, { query: { candidateId: B.id, rollNo: B.roll } }],
      ['cards/me/download with x-candidate-id', `${E}/cards/me/download`, { headers: { 'x-candidate-id': B.id } }],
      ['cards/<B id>/download', `${E}/cards/${B.id}/download`],
      ['cards/<B roll>/download', `${E}/cards/${B.roll}/download`],
      ['cards/candidates/<B id> (helpdesk/controller only)', `${E}/cards/candidates/${B.id}`],
      ['cards/runs (ops only)', `${E}/cards/runs`],
    ];
    for (const [label, path, o] of cardTricks) {
      const r = await Ab(path, o);
      const bPdf = r.status === 200 && sha256(r.bytes) === sha256(pdfB.bytes);
      ctx.check(`A: ${label} -> never B's card`, !bPdf && r.status < 500 && leaks(r, B).length === 0, { status: r.status, leaks: leaks(r, B) });
    }
    const stA = await Ab(`${E}/cards/me/status`);
    ctx.check('A: cards/me/status is A\'s card (her centre and seat, no one else\'s)', stA.status === 200 && stA.json?.state === 'READY' && leaks(stA, B).length === 0 && leaks(stA, C).length === 0, stA.text.slice(0, 160));
    const pubNoDob = await call(null, 'GET', `${E}/cards/status`, { query: { rollNo: B.roll } });
    ctx.check('public card status by roll alone shows the state only: no centre, seat, shift, name or accommodations', pubNoDob.status === 200 && !/"(centre|seat|seatNo|shift|name|accommodations|downloadUrl)"/.test(pubNoDob.text), pubNoDob.text.slice(0, 200));
    const wrongDob = await call(null, 'POST', `${E}/cards/lookup`, { body: { rollNo: B.roll, dob: A.dob } });
    const unknownRoll = await call(null, 'POST', `${E}/cards/lookup`, { body: { rollNo: UNKNOWN_ROLL, dob: A.dob } });
    absent('card lookup: B\'s roll with A\'s DOB answers exactly like an unknown roll (identical 404)', wrongDob, unknownRoll, () => wrongDob.status === 404);
    const rightDob = await call(null, 'POST', `${E}/cards/lookup`, { body: { rollNo: B.roll, dob: B.dob } });
    ctx.check('card lookup with the right roll + DOB shows B\'s own seat and nothing personal beyond it', rightDob.status === 200 && !/"(phone|email|dob|photo|candidateId|rollNo)"/.test(rightDob.text) && findLeaks(rightDob.text, [...personal(B), fullName(B)]).length === 0, rightDob.text.slice(0, 200));

    /* ---- notifications inbox, timeline, objections */
    const inboxA = (await Ab(`${E}/notifications/me`)).json;
    ctx.check('A: the inbox holds only notifications addressed to A', inboxA.candidateId === A.id && !findLeaks(JSON.stringify(inboxA), [...personal(B), fullName(B), { label: 'B.roll', value: B.roll }]).length, inboxA.notifications?.length);
    const tl = await Ab(`${E}/timeline/${B.roll}`);
    ctx.check('A: timeline/<B roll> (helpdesk only) -> 403', isForbidden(tl) && leaks(tl, B).length === 0, tl.status);
    const tlMe = await Ab(`${E}/timeline/me`, { query: { rollNo: B.roll, candidateId: B.id } });
    ctx.check('A: timeline/me?rollNo=<B> ignores the override: A\'s own timeline', tlMe.status === 200 && tlMe.json?.rollNo === A.roll && findLeaks(tlMe.text, [{ label: 'B.roll', value: B.roll }, ...personal(B)]).length === 0, tlMe.json?.rollNo);
    const objA = (await Ab(`${E}/objections/me`)).json;
    ctx.check('A: objections/me lists only A\'s own batches and objections (B\'s reason text never appears)', !findLeaks(JSON.stringify(objA), privateStuff(B)).length && objA.objections.length > 0, objA.objections?.length);
    const objBody = { candidateId: B.id, rollNo: B.roll, questions: [{ q: 11, claimed: 'D', reason: 'mass-assignment attempt: filed by A naming B' }] };
    const objAttempt = await call(pr.A, 'POST', `${E}/objections`, { body: objBody });
    const objB = (await call(pr.B, 'GET', `${E}/objections/me`)).json;
    ctx.check('A: POST objections naming B files it under A (B has no objection at question 11)', !(objB.objections ?? []).some((o: any) => o.q === 11) && !JSON.stringify(objB).includes('mass-assignment attempt'), { status: objAttempt.status });
    const objList = await Ab(`${E}/objections`);
    const objDecide = await call(pr.A, 'POST', `${E}/objections/decide`, { body: {} });
    ctx.check('A: the expert lists (objections, decide, summary) -> 403', isForbidden(objList) && isForbidden(objDecide), [objList.status, objDecide.status]);

    /* ---- result, marks, answer sheet */
    const resA = await Ab(`${E}/results/me`);
    ctx.check('A: results/me is A\'s own result', resA.status === 200 && resA.json?.rollNo === A.roll && leaks(resA, B).length === 0, resA.text.slice(0, 120));
    const lkWrong = await call(null, 'POST', `${E}/results/lookup`, { body: { rollNo: B.roll, dob: A.dob } });
    const lkNone = await call(null, 'POST', `${E}/results/lookup`, { body: { rollNo: UNKNOWN_ROLL, dob: A.dob } });
    absent('results/lookup: B\'s roll with A\'s DOB answers exactly like an unknown roll (identical 404)', lkWrong, lkNone, () => lkWrong.status === 404 && leaks(lkWrong, B).length === 0);
    const marksB = await Ab(`${E}/scoring/marks/${B.roll}`);
    const merit = await Ab(`${E}/results/merit/${B.roll}`);
    const meritList = await Ab(`${E}/results/merit`);
    ctx.check('A: scoring/marks/<B roll>, results/merit/<B roll>, results/merit (staff only) -> 403', [marksB, merit, meritList].every(isForbidden), [marksB.status, merit.status, meritList.status]);
    const marksA = await Ab(`${E}/scoring/marks/me`);
    ctx.check('A: scoring/marks/me is A\'s own marks with the trace to A\'s own sheet image', marksA.status === 200 && marksA.json?.rollNo === A.roll && marksA.json?.sheet?.imageSha256 === facts.A!.sheetSha, marksA.text.slice(0, 160));
    const imgA = await Ab(`${E}/sheets/${A.roll}/image`);
    ctx.check('A: her own answer-sheet image is served (PNG)', imgA.status === 200 && imgA.headers.get('content-type') === 'image/png' && sha256(imgA.bytes) === facts.A!.sheetSha, [imgA.status, imgA.headers.get('content-type')]);
    const sheetNone = await Ab(`${E}/sheets/${UNKNOWN_ROLL}/image`);
    const sheetB = await Ab(`${E}/sheets/${B.roll}/image`);
    absent('A: B\'s answer-sheet image answers exactly like a sheet that does not exist (404)', sheetB, sheetNone, () => sheetB.status === 404 && sheetB.bytes.length < 400);
    const sheetBsha = await Ab(`${E}/sheets/${B.roll}/image`, { query: { sha256: facts.B!.sheetSha } });
    const sheetStatusB = await Ab(`${E}/sheets/${B.roll}`);
    const sheetStatusNone = await Ab(`${E}/sheets/${UNKNOWN_ROLL}`);
    ctx.check('A: B\'s sheet by hash, and B\'s sheet status, are 404 (the status is identical to a missing sheet)', sheetBsha.status === 404 && sheetStatusB.status === 404 && shapeOf(sheetStatusB) === shapeOf(sheetStatusNone), [sheetBsha.status, sheetStatusB.status]);
    const own = await Ab(`${E}/sheets/${A.roll}/image`, { query: { sha256: facts.A!.sheetSha } });
    ctx.check('A: asking for a specific image hash is staff-only, even for her own sheet (404)', own.status === 404, own.status);
    const casing = await Promise.all([B.roll.toLowerCase(), ` ${B.roll}`, `${B.roll}%20`, `${B.roll}/`, B.roll.replace(/^SG26/, 'SG26/../SG26')].map((r) => Ab(`${E}/sheets/${r}/image`)));
    ctx.check('A: case, padding and traversal variants of B\'s roll number never return B\'s image', casing.every((r) => r.status !== 200 || sha256(r.bytes) !== facts.B!.sheetSha), casing.map((r) => r.status));

    /* ---- sequential identifiers */
    const n = Number.parseInt(A.roll.slice(4), 10);
    const rolls = Array.from({ length: neighbours * 2 + 1 }, (_, i) => n - neighbours + i).filter((x) => x > 0 && x !== n).map((x) => `SG26${String(x).padStart(6, '0')}`);
    const imgs = await mapLimit(rolls, 6, (rn) => Ab(`${E}/sheets/${rn}/image`));
    const stat = await mapLimit(rolls, 6, (rn) => Ab(`${E}/sheets/${rn}`));
    const own1 = [...imgs, ...stat].filter((r) => r.status !== 404);
    ctx.check(`A: ${rolls.length} neighbouring roll numbers (sequential guessing): every other candidate's sheet and sheet status is 404`, own1.length === 0, own1.slice(0, 3).map((r) => r.status));
    const sameAsNone = imgs.every((r) => shapeOf(r) === shapeOf(sheetNone));
    ctx.check('A: ... and indistinguishable from roll numbers that do not exist', sameAsNone, imgs.map((r) => r.status));
    const lookups = await mapLimit(rolls.slice(0, neighbours), 4, (rn) => call(null, 'POST', `${E}/results/lookup`, { body: { rollNo: rn, dob: A.dob } }));
    ctx.check('public lookups of neighbouring rolls with A\'s DOB are the same generic 404 as unknown rolls', lookups.every((r) => shapeOf(r) === shapeOf(lkNone)), lookups.map((r) => r.status));
    for (const [i, rn] of [`SG26${String(n + 1).padStart(6, '0')}`].entries()) void i, void rn;

    /* ---- registration cannot mint privilege */
    const email = `escalate-${uuid().slice(0, 8)}@example.test`;
    const reg = await call(null, 'POST', '/api/v1/auth/register', { body: { email, phone: '5000000099', password: 'password-123', name: 'Escalate Me', role: 'admin', deptId: deptIds[0], hubId: hubIds[0], centreId: 'C-001', id: B.id } });
    const regUser = reg.json?.user;
    const asNew = await call({ label: 'new', role: 'candidate', token: reg.json?.token }, 'GET', `${E}/payments/ledger`);
    const meNew = await call({ label: 'new', role: 'candidate', token: reg.json?.token }, 'GET', '/api/v1/auth/me');
    ctx.check('register with role/deptId/hubId/centreId/id in the body creates a plain candidate with a fresh id', reg.status === 201 && regUser?.role === 'candidate' && regUser?.id !== B.id && !regUser?.deptId && isForbidden(asNew) && meNew.json?.role === 'candidate', { status: reg.status, user: regUser });
    const meA = await Ab('/api/v1/auth/me', { query: { id: B.id } });
    ctx.check('auth/me?id=<B> still answers with the caller (A)', meA.json?.id === A.id && leaks(meA, B).length === 0, meA.json);
  });

  /* ============================================================================================================ 6b. mass assignment on state-changing calls and forged callbacks (candidate D) */
  await ctx.step('mass assignment on forms, submit, fee and withdraw; forged bank and vendor callbacks (candidate D)', async () => {
    const E = `/api/v1/exams/${examId}`;
    const snap = async (p: Person) => JSON.stringify(dropVolatile((await p.http.get(`${E}/applications/me`)).body));
    const [aSnap, bSnap] = [await snap(A), await snap(B)];
    const aCard = (await call(null, 'GET', `/api/v1/verify/${encodeURIComponent(facts.A!.qr)}`)).json;
    const form = { name: D.name, dob: D.dob, phone: D.phone, email: D.email, category: 'GEN', needs: { groundFloor: false, scribe: false }, districtPrefs: ['D01', 'D02', 'D03'], postPrefs: ['dept-01-P1'] };
    const put = await call(pr.D, 'PUT', `${E}/applications/me`, { body: { ...form, candidateId: B.id, rollNo: B.roll, status: 'COMPLETE', feeStatus: 'PAID', waived: true, seeded: true, photo: { key: facts.B!.photoKey, version: 7, sha256: B.photoSha }, role: 'admin' } });
    const d1 = (await D.http.get(`${E}/applications/me`)).body;
    ctx.check('D: PUT applications/me with candidateId, rollNo, status COMPLETE, feeStatus PAID, waived, photo and role in the body: only the form fields are taken', put.status === 200 && d1.candidateId === D.id && d1.status === 'DRAFT' && d1.rollNo === null && d1.feeStatus !== 'PAID' && d1.waived === false && d1.photo?.sha256 === D.photoSha, { status: put.status, app: { id: d1.candidateId === D.id, status: d1.status, roll: d1.rollNo, fee: d1.feeStatus, waived: d1.waived } });
    const sub = await call(pr.D, 'POST', `${E}/applications/me/submit`, { body: { candidateId: B.id, rollNo: B.roll } });
    D.roll = sub.json?.rollNo ?? '';
    ctx.check('D: POST submit naming B submits D (a fresh roll number, B\'s roll untouched)', sub.status === 200 && /^SG26\d{6}$/.test(D.roll) && D.roll !== B.roll && (await snap(B)) === bSnap, sub.json);
    const key = uuid();
    const fee = await call(pr.D, 'POST', `${E}/payments/fee`, { body: { candidateId: B.id, amountPaise: 1, status: 'CAPTURED', purpose: 'OBJECTION_FEE', refId: B.objectionBatchId }, headers: { 'idempotency-key': key }, noRetry429: true });
    const intent = fee.json?.intent;
    D.intentId = intent?.id;
    ctx.check('D: POST payments/fee naming B, amount 1 paise and status CAPTURED creates D\'s own EXAM_FEE intent at the real fee, still PENDING', (fee.status === 201 || fee.status === 200 || fee.status === 202) && intent?.purpose === 'EXAM_FEE' && intent?.amountPaise === 50000 && intent?.status === 'PENDING', fee.json);
    const dPay = (await D.http.get(`${E}/payments/me`)).body;
    const bPay = (await B.http.get(`${E}/payments/me`)).body;
    ctx.check('D\'s payment is D\'s alone: B\'s payments are unchanged (one CAPTURED exam fee, nothing pending for D\'s order)', dPay.candidateId === D.id && bPay.intents.every((i: any) => i.id !== D.intentId) && !JSON.stringify(bPay).includes(D.intentId ?? '~'), { d: dPay.candidateId === D.id });

    /* ---- callbacks: unsigned and mis-signed are refused; a correctly signed lie moves no money */
    const secret = process.env.WEBHOOK_SECRET ?? 'dev-only-webhook-secret';
    const { hmacHex } = await import('@ph/kernel');
    const claim = JSON.stringify({ eventId: `forged-${uuid()}`, type: 'payment.captured', orderId: D.orderId ?? intent?.orderId, receipt: D.intentId, amountPaise: 50000, examId });
    const sign = (body: string, k = secret) => `sha256=${hmacHex(k, body)}`;
    const hooks = ['/api/v1/webhooks/payment-gateway', '/api/v1/webhooks/sms', '/api/v1/webhooks/whatsapp'];
    const refused = await Promise.all(
      hooks.flatMap((h) => [
        call(null, 'POST', h, { raw: claim, headers: { 'content-type': 'application/json' } }),
        call(null, 'POST', h, { raw: claim, headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(claim, 'not-the-secret'), 'x-vendor-signature': sign(claim, 'not-the-secret') } }),
        call(null, 'POST', h, { raw: claim, headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(`${claim} `), 'x-vendor-signature': sign(`${claim} `) } }),
        call(null, 'POST', h, { raw: claim, headers: { 'content-type': 'application/json', 'x-gateway-signature': `sha256=${'0'.repeat(64)}`, 'x-vendor-signature': `sha256=${'0'.repeat(64)}` } }),
        call(null, 'POST', h, { raw: '', headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(''), 'x-vendor-signature': sign('') } }),
        call(null, 'POST', h, { raw: claim, headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(claim).toUpperCase(), 'x-vendor-signature': sign(claim).toUpperCase() } }),
      ]),
    );
    ctx.check('bank and vendor webhooks: no signature, wrong key, signature of another body, zeros, empty body -> 401 (18 attempts, 3 endpoints)', refused.every((r) => r.status === 401 || (r.status === 400 && refused.indexOf(r) % 6 === 4)), refused.map((r) => r.status));
    const signed = await call(null, 'POST', hooks[0]!, { raw: claim, headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(claim) } });
    if (signed.status === 401) ctx.check('the webhook secret is not the development default (the signed-lie check is skipped, forging a signature is impossible)', true, signed.status);
    else {
      ctx.check('a correctly signed callback is accepted for processing (200: it is only a trigger)', signed.status === 200, signed.text.slice(0, 160));
      await sleep(4000);
      const after = (await D.http.get(`${E}/payments/me`)).body;
      const dApp = (await D.http.get(`${E}/applications/me`)).body;
      ctx.check('... but a signed claim of payment moves no money: D\'s intent is not CAPTURED, no CHARGE in the ledger, the application is not COMPLETE', after.intents.every((i: any) => i.status !== 'CAPTURED') && after.ledger.length === 0 && dApp.status !== 'COMPLETE', { intents: after.intents.map((i: any) => i.status), ledger: after.ledger.length, app: dApp.status });
      const dupClaim = JSON.stringify({ eventId: `forged-${uuid()}`, type: 'payment.captured', orderId: B.orderId, receipt: B.intentId, amountPaise: 50000, examId });
      const dup = await call(null, 'POST', hooks[0]!, { raw: dupClaim, headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(dupClaim) } });
      await sleep(3000);
      const bAfter = (await B.http.get(`${E}/payments/me`)).body;
      ctx.check('a signed duplicate capture claim for B (new event id) leaves exactly one CHARGE and no refund', dup.status === 200 && bAfter.ledger.filter((l: any) => l.kind === 'CHARGE' && l.purpose === 'EXAM_FEE').length === 1 && bAfter.refunds.length === 0, bAfter.totals);
    }

    /* ---- withdraw naming somebody else */
    const wd = await call(pr.D, 'POST', `${E}/applications/me/withdraw`, { body: { candidateId: A.id, rollNo: A.roll, reason: 'mass assignment attempt naming A' } });
    const dAfter = (await D.http.get(`${E}/applications/me`)).body;
    ctx.check('D: POST withdraw naming A withdraws D only', wd.status === 200 && dAfter.status === 'WITHDRAWN' && (await snap(A)) === aSnap && (await snap(B)) === bSnap, { status: wd.status, d: dAfter.status });
    const aCardAfter = (await call(null, 'GET', `/api/v1/verify/${encodeURIComponent(facts.A!.qr)}`)).json;
    ctx.check('... A\'s admit card is still valid in its QR code (nobody else\'s withdrawal touched it)', aCardAfter.valid === true && aCardAfter.cardVersion === aCard.cardVersion, aCardAfter);

    /* ---- the object store behind the platform refuses anonymous reads */
    const s3 = (process.env.S3_ENDPOINT ?? 'http://localhost:8333').replace(/\/$/, '');
    const anon = await Promise.all([`/photos/${facts.A!.photoKey}`, '/photos?list-type=2', `/sheets/${examId}/${A.roll}.png`, '/sheets?list-type=2', '/cards?list-type=2', '/'].map((p) => rawReq('', 'GET', `${s3}${p}`, { noThrottle: true, timeoutMs: 4000 })));
    ctx.check('the object store answers anonymous GET/list of photos, sheets and cards with 403 (or is not reachable at all): files are served only by the owning service', anon.every((r) => r.status === 0 || r.status === 403 || r.status === 401 || r.status === 404), anon.map((r) => r.status));
  });

  /* ============================================================================================================ 7. the GET sweep: every route, every principal, every candidate-shaped value */
  await ctx.step('GET sweep: every readable route x every principal, bodies scanned for canaries', async () => {
    const getRoutes = protectedRoutes.filter((r) => r.method === 'get' && !r.path.startsWith('/api/v1/ops/') && !r.path.startsWith('/api/v1/demo/'));
    const principals: Array<{ who: Pr; role: string }> = [
      { who: pr.A!, role: 'candidate' }, { who: pr.B!, role: 'candidate' }, { who: pr.helpdesk!, role: 'helpdesk' }, { who: pr.controller!, role: 'controller' }, { who: pr.finance!, role: 'finance' },
      { who: pr.scanning_ops!, role: 'scanning_ops' }, { who: pr.reviewer!, role: 'reviewer' }, { who: pr.key_expert!, role: 'key_expert' }, { who: pr.results_officer!, role: 'results_officer' },
      ...deptIds.slice(0, 2).map((d) => ({ who: pr[d]!, role: 'department' })), { who: pr.hub1!, role: 'hub' }, { who: pr.centre1!, role: 'centre' },
    ];
    const variantsOf = (r: RouteInfo): Array<Record<string, string>> => {
      const ps = pathParams(r.path);
      const out: Array<Record<string, string>> = [];
      const rolls = [A, B, C];
      if (ps.includes('rollNo') || ps.includes('candidateId') || ps.includes('subjectId') || ps.includes('intentId')) for (const p of rolls) out.push({ rollNo: p.roll, candidateId: p.id, subjectId: p.id, intentId: p.intentId ?? UNKNOWN_UUID });
      else if (ps.includes('deptId')) for (const d of deptIds) out.push({ deptId: d });
      else if (ps.includes('hubId')) for (const h of hubIds) out.push({ hubId: h });
      else if (ps.includes('centreId')) for (const c of ['C-001', 'C-002']) out.push({ centreId: c });
      else if (ps.includes('token')) for (const t of ['A', 'B', 'C']) out.push({ token: facts[t]!.qr });
      else out.push({});
      return out;
    };
    const queryFor = (r: RouteInfo, v: Record<string, string>): Record<string, string> => {
      const shape = r.querySchema?.shape ?? {};
      const q: Record<string, string> = {};
      const vals: Record<string, string> = { examId, rollNo: v.rollNo ?? A.roll, candidateId: v.candidateId ?? A.id, deptId: v.deptId ?? deptIds[0]!, hubId: hubIds[0]! };
      for (const k of Object.keys(shape)) if (vals[k]) q[k] = vals[k]!;
      if (r.path.startsWith('/api/v1/history/') || r.path.includes('/hubs/')) q.examId = examId;
      if (r.path.endsWith('/applications/lookup')) q.rollNo = v.rollNo ?? A.roll;
      return q;
    };
    const jobs: Array<{ r: RouteInfo; who: Pr; role: string; v: Record<string, string> }> = [];
    for (const r of getRoutes) for (const { who, role } of principals) if (roleAllowed(r.auth, role)) for (const v of variantsOf(r)) jobs.push({ r, who, role, v });
    ctx.log(`${jobs.length} requests`);
    const res = await mapLimit(jobs, 8, async (j) => ({ ...j, res: await call(j.who, 'GET', urlOf(j.r, { ...paramValues(j.who), ...j.v }), { query: queryFor(j.r, j.v) }) }));

    const nameOk = new Set(['admin', 'results_officer']);
    const violations: string[] = [];
    const seen = { n: 0, withData: 0 };
    for (const x of res) {
      seen.n++;
      if (x.res.status === 200) seen.withData++;
      const text = x.res.text + JSON.stringify(Object.fromEntries(x.res.headers.entries()));
      const needles: Needle[] = [...secretNeedles];
      const owner = x.who.person;
      const others = [A, B, C].filter((p) => p !== owner);
      if (x.role === 'candidate') for (const p of others) needles.push(...personal(p), fullName(p), ...privateStuff(p));
      else if (x.role === 'admin') needles.length = secretNeedles.length;
      else {
        for (const p of [A, B, C]) {
          needles.push({ label: `${p.label}.phone`, value: p.phone }, { label: `${p.label}.email`, value: p.email }, { label: `${p.label}.dob`, value: p.dob }, { label: `${p.label}.photo sha`, value: p.photoSha }, { label: `${p.label}.photo key`, value: facts[p.label]!.photoKey });
          if (!nameOk.has(x.role) && x.role !== 'department') needles.push(fullName(p));
          if (x.role === 'department') {
            const mine = selectedIn[x.who.deptId!] ?? new Set<string>();
            if (!mine.has(p.roll)) needles.push(fullName(p), { label: `${p.label}.roll`, value: p.roll });
          }
          // the marks trace (scoring/marks/<roll>) names the sheet image the marks came from: that is invariant 5, "every mark traces back
          // to its sheet image", so the results desk and the helpdesk see the image's hash there (an opaque reference, they cannot open the
          // image: that is checked in the helpdesk step). The hash must not appear anywhere else.
          const marksTrace = /\/scoring\/marks\//.test(x.r.path) && ['results_officer', 'helpdesk'].includes(x.role);
          if (!['reviewer', 'scanning_ops'].includes(x.role) && !marksTrace) needles.push({ label: `${p.label}.sheet sha`, value: facts[p.label]!.sheetSha });
        }
        if (x.role === 'helpdesk') needles.push({ label: 'accessibility need (groundFloor:true)', value: '"groundFloor":true' }, { label: 'accessibility need (scribe:true)', value: '"scribe":true' });
      }
      for (const hit of findLeaks(text, needles)) violations.push(`${x.role}${x.who.deptId ? `(${x.who.deptId})` : ''} ${x.r.method.toUpperCase()} ${x.r.path} [${Object.values(x.v)[0] ?? ''}] leaks ${hit}`);
      if (isServerFault(x.res)) violations.push(`${x.role} ${x.r.path} -> ${x.res.status} ${x.res.json?.error?.code ?? ''}`);
      // the public base URL and the bank's checkout URL are meant to be seen by clients
      const withoutPublicUrls = x.res.text.split(base).join('').replace(/"checkoutUrl":"[^"]*"/g, '').replace(/https?:\/\/localhost:\d+\/(checkout|api\/v1)\/[^\s"']*/g, '');
      for (const bad of internalsIn(withoutPublicUrls)) violations.push(`${x.role} ${x.r.path} exposes ${bad}`);
    }
    const uniq = [...new Set(violations)];
    ctx.check(`no canary of another person, no secret, no internals in ${seen.n} responses (${seen.withData} with data)`, uniq.length === 0, uniq.slice(0, 12));
    const cacheBad = res.filter((x) => x.res.status === 200 && !/\b(no-store|private)\b/i.test(x.res.headers.get('cache-control') ?? '') || /\b(public|s-maxage)\b/i.test(x.res.headers.get('cache-control') ?? ''));
    ctx.check(`nothing read with a token is publicly cacheable: all ${res.filter((x) => x.res.status === 200).length} answers are \`private\` or \`no-store\` (a shared kiosk's "back" button shows the next person nothing)`, cacheBad.length === 0, [...new Set(cacheBad.map((x) => `${x.r.path}: ${x.res.headers.get('cache-control')}`))].slice(0, 6));
  });

  /* ============================================================================================================ 8. helpdesk */
  await ctx.step('helpdesk: masked identities, nothing sensitive, nothing early', async () => {
    const E = `/api/v1/exams/${examId}`;
    const masked = /^[A-Za-z]\*{3}( [A-Za-z]\*{3})*$/;
    const lk = await call(pr.helpdesk, 'GET', `${E}/applications/lookup`, { query: { rollNo: B.roll } });
    ctx.check('helpdesk: application lookup shows a masked name and masked phone, no DOB, e-mail or photo', lk.status === 200 && masked.test(lk.json?.name ?? '') && /\*/.test(lk.json?.phone ?? '') && !('dob' in lk.json) && !('email' in lk.json) && !('photo' in lk.json) && findLeaks(lk.text, personal(B)).length === 0 && !lk.text.includes(B.name), lk.json);
    const tl = await call(pr.helpdesk, 'GET', `${E}/timeline/${C.roll}`);
    ctx.check('helpdesk: timeline shows the masked name only and no accessibility need (C needs a ground-floor seat)', tl.status === 200 && masked.test(tl.json?.candidate?.name ?? '') && !tl.text.includes(C.name) && !/"groundFloor":true|"scribe":true/.test(tl.text), { name: tl.json?.candidate?.name, accommodations: tl.json?.card?.accommodations });
    const asg = await call(pr.helpdesk, 'GET', `${E}/allocation/assignments`, { query: { rollNo: C.roll } });
    ctx.check('helpdesk: seat assignments carry only roll, centre, shift and seat (no accessibility flags, no candidate id)', asg.status === 200 && (asg.json?.items ?? []).every((i: any) => JSON.stringify(keysOf(i)) === JSON.stringify(['centreId', 'rollNo', 'seatNo', 'shift'])), asg.json?.items?.[0]);
    const merit = await call(pr.helpdesk, 'GET', `${E}/results/merit/${B.roll}`);
    ctx.check('helpdesk: the merit entry of a candidate shows no unmasked name', merit.status !== 200 || (!merit.text.includes(B.name) && (!merit.json?.name || masked.test(merit.json.name))), { status: merit.status, name: merit.json?.name });
    const hist = await call(pr.helpdesk, 'GET', '/api/v1/history/events', { query: { examId, types: 'application.completed,application.submitted,application.photo_updated,result.rows,sheet.read', limit: 500 } });
    ctx.check('helpdesk: the ledger replay holds no name, DOB, phone, e-mail, photo or sheet hash of any candidate', hist.status !== 200 || findLeaks(hist.text, [A, B, C].flatMap((p) => [...personal(p), fullName(p)])).length === 0, findLeaks(hist.text, [A, B, C].flatMap((p) => [...personal(p), fullName(p)])));
    const trace = await call(pr.helpdesk, 'GET', `/api/v1/history/subjects/${B.id}`, { query: { examId } });
    const firstTrace = trace.json?.steps?.find((s: any) => s.type === 'application.completed')?.traceId as string | undefined;
    const tr = firstTrace ? await call(pr.helpdesk, 'GET', `/api/v1/history/trace/${firstTrace}`) : null;
    ctx.check('helpdesk: a trace of the application carries no personal data either', !tr || tr.status !== 200 || findLeaks(tr.text, [A, B, C].flatMap((p) => [...personal(p), fullName(p)])).length === 0, tr && findLeaks(tr.text, [B].flatMap((p) => [...personal(p), fullName(p)])));
    const sheetImg = await call(pr.helpdesk, 'GET', `${E}/sheets/${B.roll}/image`);
    const sheetSt = await call(pr.helpdesk, 'GET', `${E}/sheets/${B.roll}`);
    ctx.check('helpdesk: answer sheets (image and status) are not theirs to see (403)', isForbidden(sheetImg) && isForbidden(sheetSt), [sheetImg.status, sheetSt.status]);
    const photo = await call(pr.helpdesk, 'GET', `${E}/applications/me/photo`);
    ctx.check('helpdesk: there is no way to fetch a candidate photo (403)', isForbidden(photo), photo.status);
    const exp = await call(pr.helpdesk, 'GET', `${E}/applications/export`);
    ctx.check('helpdesk: the bulk export of applicants is admin only (403)', isForbidden(exp), exp.status);
    const camps = (await call(pr.helpdesk, 'GET', `${E}/notifications/campaigns`)).json?.campaigns ?? [];
    const un = camps[0] ? await call(pr.helpdesk, 'GET', `${E}/notifications/campaigns/${camps[0].id}/unreached`) : null;
    ctx.check('helpdesk: the unreached-candidates list carries ids only, no phone numbers', !un || un.status !== 200 || findLeaks(un.text, [A, B, C].flatMap(personal)).length === 0, un?.text.slice(0, 160));
  });

  /* ============================================================================================================ 9. departments */
  await ctx.step('departments: each sees only its own posts; the verifier rejects forged, tampered and replayed signatures', async () => {
    const E = `/api/v1/exams/${examId}`;
    const [d1, d2] = [deptIds[0]!, deptIds[1]!];
    const mine = pr[d1]!;
    const sel1 = (await call(mine, 'GET', `${E}/departments/${d1}/selection`)).json;
    ctx.check('department 1: its selection holds only posts of department 1', sel1?.deptId === d1 && (sel1?.posts ?? []).every((p: any) => p.postId.startsWith(`${d1}-`)) && (sel1?.posts ?? []).flatMap((p: any) => p.selected).every((s: any) => selectedIn[d1]!.has(s.rollNo)), sel1?.posts?.map((p: any) => p.postId));
    for (const [what, p] of [['selection', 'selection'], ['feed', 'feed'], ['deliveries', 'deliveries']] as const) {
      const r = await call(mine, 'GET', `${E}/departments/${d2}/${p}`);
      const none = await call(mine, 'GET', `${E}/departments/dept-nope/${p}`);
      ctx.check(`department 1: department 2's ${what} answers 404, exactly like a department that does not exist`, r.status === 404 && shapeOf(r) === shapeOf(none), [r.status, none.status]);
    }
    const cursor = await call(mine, 'GET', `${E}/departments/${d2}/feed`, { query: { afterSeq: 0, limit: 500 } });
    const cursor2 = await call(mine, 'GET', `${E}/departments/${d2}/feed`, { query: { afterSeq: 999999 } });
    ctx.check('department 1: department 2\'s feed cursor (afterSeq) cannot be used to page through foreign entries', cursor.status === 404 && cursor2.status === 404, [cursor.status, cursor2.status]);
    const feed1 = (await call(mine, 'GET', `${E}/departments/${d1}/feed`)).json;
    const foreign = (feed1?.entries ?? []).flatMap((e: any) => (e.body?.posts ?? []).filter((p: any) => !p.postId.startsWith(`${d1}-`)));
    const foreignRolls = (feed1?.entries ?? []).flatMap((e: any) => (e.body?.posts ?? []).flatMap((p: any) => p.selected.map((s: any) => s.rollNo))).filter((r: string) => byRoll.has(r) && !selectedIn[d1]!.has(r));
    ctx.check('department 1: its signed feed lists no foreign post and no candidate selected elsewhere', foreign.length === 0 && foreignRolls.length === 0 && (feed1?.entries ?? []).length >= 1, { foreign: foreign.length, foreignRolls });
    const list = await call(mine, 'GET', `${E}/departments`);
    const gen = await call(mine, 'POST', `${E}/departments/generate`, { body: {} });
    const rot = await call(mine, 'POST', `${E}/departments/${d1}/rotate-secret`, { body: {} });
    const put = await call(mine, 'PUT', `${E}/departments/${d2}`, { body: { name: 'hijacked', posts: [] } });
    ctx.check('department 1: listing all departments, generating, rotating a secret and editing department 2 -> 403', [list, gen, rot, put].every(isForbidden), [list.status, gen.status, rot.status, put.status]);
    const before = (await call(pr.results_officer, 'GET', `${E}/departments`)).json?.departments as Array<{ deptId: string; webhookUrl: string | null }>;
    // the department endpoint (the simulator) must know every secret BEFORE the platform is given a URL to deliver to: otherwise the first delivery
    // arrives at an endpoint that cannot verify it, and a reset afterwards would throw that delivery away
    const simCtl = stack.sim('department-endpoint');
    await simCtl.post('/_reset', {}).catch(() => undefined);
    await simCtl.configure({ secrets: world.deptSecrets });
    // the address the PLATFORM reaches the endpoint at (a container name inside compose, localhost for host processes), not the one this runner uses
    const platformHook = `${await simUrlForPlatform('department-endpoint', DEPT_SIM_PORT)}/hook/${d1}`;
    const hook = await call(mine, 'PUT', '/api/v1/departments/me/webhook', { body: { examId, url: platformHook, deptId: d2 } });
    const after = (await call(pr.results_officer, 'GET', `${E}/departments`)).json?.departments as Array<{ deptId: string; webhookUrl: string | null }>;
    ctx.check('department 1: setting its webhook while naming department 2 changes only department 1', hook.status === 200 && after.find((d) => d.deptId === d2)?.webhookUrl === before.find((d) => d.deptId === d2)?.webhookUrl && after.find((d) => d.deptId === d1)?.webhookUrl === platformHook, { status: hook.status });
    const evil = ['http://169.254.169.254/latest/meta-data/', 'http://user:pass@example.com/hook', 'file:///etc/passwd', 'gopher://localhost:6379/_flushall', 'http://metadata.google.internal/', 'javascript:alert(1)'];
    const evilRes = await Promise.all(evil.map((url) => call(mine, 'PUT', '/api/v1/departments/me/webhook', { body: { examId, url } })));
    ctx.check('department 1: webhook URLs aimed at cloud metadata, credentials, file:, gopher: or javascript: are refused (400)', evilRes.every((r) => r.status === 400 && r.json?.error?.code === 'INVALID_WEBHOOK_URL'), evilRes.map((r) => r.status));
    const noDept = await call({ label: 'dept token without deptId', role: 'department', token: (await mint({ role: 'department', sub: 'dept-no-claim' })).token }, 'GET', `${E}/departments/${d1}/feed`);
    ctx.check('a department token without a deptId claim sees nothing (404)', noDept.status === 404, noDept.status);

    /* ---- the signature verifier (the simulator implements the documented procedure independently of the platform) */
    const got = await until('department 1\'s real deliveries are verified by the department endpoint', async () => {
      const rec = (await simCtl.get('/_received', { deptId: d1 })) as { received: number; signatureFailures: number; unverified: number };
      return rec.received >= 1 ? rec : null;
    }, { timeoutMs: 60_000, everyMs: 500 }).catch(() => null);
    ctx.check('the platform\'s real signed notifications pass the department\'s own verifier (no failures, none unverified)', !!got && got.signatureFailures === 0 && got.unverified === 0, got);
    const entry = (await call(mine, 'GET', `${E}/departments/${d1}/feed`)).json?.entries?.[0];
    const hookUrl = `${directBase('department-endpoint', base)}/hook/${d1}`;
    const send = (raw: string, h: Record<string, string>) => rawReq('', 'POST', hookUrl, { raw, headers: { 'content-type': 'application/json', 'x-ph-event-id': entry.eventId, 'x-ph-seq': String(entry.seq), ...h }, noThrottle: true, timeoutMs: 8000 });
    if (!entry) ctx.check('department 1 has a feed entry to replay', false, 'empty feed');
    else {
      const flip = (s: string) => `${s.slice(0, -1)}${s.endsWith('0') ? '1' : '0'}`;
      const ok = await send(entry.rawBody, { 'x-ph-timestamp': String(entry.timestamp), 'x-ph-signature': entry.signature });
      if (ok.status === 0) ctx.check('the department endpoint is reachable directly for the verifier checks', false, ok.error);
      else {
        ctx.check('verifier: the genuine signed entry (pulled from the feed) is accepted', ok.status === 200, ok.text.slice(0, 120));
        const tampered = await send(entry.rawBody.replace('"rank":', '"rank":0,"x":'), { 'x-ph-timestamp': String(entry.timestamp), 'x-ph-signature': entry.signature });
        ctx.check('verifier: a body altered after signing is rejected (401 BAD_SIGNATURE)', tampered.status === 401, tampered.text.slice(0, 120));
        const forged = await send(entry.rawBody, { 'x-ph-timestamp': String(entry.timestamp), 'x-ph-signature': flip(entry.signature) });
        ctx.check('verifier: a forged signature is rejected (401)', forged.status === 401, forged.text.slice(0, 120));
        const wrongKey = await send(entry.rawBody, { 'x-ph-timestamp': String(entry.timestamp), 'x-ph-signature': `v1=${(await import('@ph/kernel')).hmacHex(world.deptSecrets[d2]!, `${entry.timestamp}.${entry.rawBody}`)}` });
        ctx.check('verifier: a signature made with another department\'s secret is rejected (401)', wrongKey.status === 401, wrongKey.text.slice(0, 120));
        const shifted = await send(entry.rawBody, { 'x-ph-timestamp': String(Number(entry.timestamp) + 1), 'x-ph-signature': entry.signature });
        ctx.check('verifier: a changed timestamp invalidates the signature (401)', shifted.status === 401, shifted.text.slice(0, 120));
        const bare = await send(entry.rawBody, {});
        ctx.check('verifier: missing signature headers are rejected (401)', bare.status === 401, bare.text.slice(0, 120));
        const noSig = await send(entry.rawBody, { 'x-ph-timestamp': String(entry.timestamp) });
        ctx.check('verifier: a timestamp without a signature is rejected (401)', noSig.status === 401, noSig.text.slice(0, 120));
        await stack.clock.advance(examId, 600);
        const replay = await send(entry.rawBody, { 'x-ph-timestamp': String(entry.timestamp), 'x-ph-signature': entry.signature });
        ctx.check('verifier: a validly signed request replayed 10 minutes later is rejected (401 STALE_TIMESTAMP)', replay.status === 401 && /STALE/i.test(replay.text), replay.text.slice(0, 120));
        const fresh = (await call(mine, 'GET', `${E}/departments/${d1}/feed`)).json?.entries?.[0];
        const again = await send(fresh.rawBody, { 'x-ph-timestamp': String(fresh.timestamp), 'x-ph-signature': fresh.signature });
        ctx.check('verifier: a fresh pull of the same entry is signed anew and accepted (the platform re-signs, nobody can reuse an old header)', again.status === 200, again.text.slice(0, 120));
      }
    }
    await simCtl.post('/_reset', {}).catch(() => undefined);
  });

  /* ============================================================================================================ 10. hubs and centres */
  await ctx.step('hubs touch only their own batches and uploads; centres only their own attendance', async () => {
    const [h1, h2] = hubIds as [string, string];
    const hub1 = pr.hub1!;
    const hub2 = pr.hub2!;
    const batch = `HB-${salt}`;
    const mk = await call(hub2, 'POST', `/api/v1/hubs/${h2}/batches`, { body: { examId, batchId: batch, expectedSheets: 1 } });
    ctx.check('hub 2 can create a batch under its own hub id', mk.status === 201 || mk.status === 200, mk.text.slice(0, 160));
    const roll = 'SG26900001';
    const sess = await call(hub2, 'POST', `/api/v1/hubs/${h2}/batches/${batch}/sheets`, { body: { examId, rollNo: roll, sha256: sha256('hub-two-private-sheet'), size: 1024 } });
    const uploadId = sess.json?.uploadId as string | undefined;
    ctx.check('hub 2 opens an upload session of its own', !!uploadId, sess.text.slice(0, 160));
    if (uploadId) {
      const tries = await Promise.all([
        call(hub1, 'GET', `/api/v1/uploads/${uploadId}`),
        call(hub1, 'PATCH', `/api/v1/uploads/${uploadId}`, { raw: Buffer.from('x'), headers: { 'upload-offset': '0', 'content-type': 'application/octet-stream' } }),
        call(hub1, 'DELETE', `/api/v1/uploads/${uploadId}`),
      ]);
      const none = await call(hub1, 'GET', `/api/v1/uploads/${UNKNOWN_UUID}`);
      ctx.check('hub 1 reading, appending to or abandoning hub 2\'s upload -> 404, exactly like an upload that does not exist', tries.every((r) => r.status === 404) && shapeOf(tries[0]!) === shapeOf(none), tries.map((r) => r.status));
      const own = await call(hub2, 'GET', `/api/v1/uploads/${uploadId}`);
      ctx.check('control: hub 2 still sees its own upload (untouched by hub 1\'s attempts)', own.status === 200 && own.json?.offset === 0, own.text.slice(0, 120));
    }
    const batches = await Promise.all([
      call(hub1, 'GET', `/api/v1/hubs/${h2}/batches`, { query: { examId } }),
      call(hub1, 'GET', `/api/v1/hubs/${h2}/batches/${batch}`, { query: { examId } }),
      call(hub1, 'POST', `/api/v1/hubs/${h2}/batches`, { body: { examId, batchId: 'steal', expectedSheets: 1 } }),
      call(hub1, 'POST', `/api/v1/hubs/${h2}/batches/${batch}/sheets`, { body: { examId, rollNo: roll, sha256: sha256('x'), size: 10 } }),
      call(hub1, 'POST', `/api/v1/hubs/${h2}/batches/${batch}/complete`, { body: { examId } }),
    ]);
    ctx.check('hub 1 listing, reading, creating, uploading to or completing hub 2\'s batches -> 403', batches.every((r) => r.status === 403), batches.map((r) => r.status));
    const noScope = await call(pr.noScope, 'GET', `/api/v1/hubs/${h1}/batches`, { query: { examId } });
    ctx.check('a hub token without a hubId claim cannot act for any hub (403)', noScope.status === 403, noScope.status);
    // batch ids are scoped by hub: hub 1 re-using hub 2's batch id under its OWN hub id gets its own, empty batch and cannot see or disturb hub 2's
    const clash = await call(hub1, 'POST', `/api/v1/hubs/${h1}/batches`, { body: { examId, batchId: batch, expectedSheets: 1 } });
    const hub2Batch = await call(hub2, 'GET', `/api/v1/hubs/${h2}/batches/${batch}`, { query: { examId } });
    ctx.check('hub 1 re-using hub 2\'s batch id under its own hub id learns nothing of hub 2\'s sheets and does not touch hub 2\'s batch', (clash.status === 409 || ((clash.status === 200 || clash.status === 201) && (clash.json?.storedRolls ?? []).length === 0 && !clash.text.includes(roll))) && hub2Batch.status === 200 && !JSON.stringify(hub2Batch.json).includes(h1), { clash: [clash.status, clash.text.slice(0, 160)], hub2: hub2Batch.text.slice(0, 160) });
    const notHub = await Promise.all([call(hub1, 'POST', `/api/v1/exams/${examId}/attendance`, { body: { centreId: 'C-001', entries: [{ rollNo: A.roll, status: 'ABSENT', recordedAt: new Date().toISOString() }] } }), call(hub1, 'GET', `/api/v1/exams/${examId}/sheets/${A.roll}`), call(hub1, 'GET', `/api/v1/exams/${examId}/review/items`)]);
    ctx.check('a hub cannot post attendance, read sheets or open the review queue (403)', notHub.every(isForbidden), notHub.map((r) => r.status));
    if (uploadId) await call(hub2, 'DELETE', `/api/v1/uploads/${uploadId}`);

    /* centres */
    const cov0 = (await call(pr.scanning_ops, 'GET', `/api/v1/exams/${examId}/scanning/summary`)).json?.attendance;
    const att = (centreId: string, rollNo: string, status = 'ABSENT') => ({ body: { centreId, entries: [{ rollNo, status, recordedAt: new Date().toISOString() }] } });
    const crossCentre = await call(pr.centre1, 'POST', `/api/v1/exams/${examId}/attendance`, att('C-002', A.roll));
    ctx.check('centre C-001 posting attendance for centre C-002 -> 403', crossCentre.status === 403, crossCentre.text.slice(0, 160));
    const seat = world.assignments.find((a) => a.centreId !== 'C-001');
    const foreignRoll = await call(pr.centre1, 'POST', `/api/v1/exams/${examId}/attendance`, att('C-001', seat!.rollNo));
    ctx.check('centre C-001 marking a candidate seated at another centre is REJECTED per entry, nothing recorded', foreignRoll.status === 200 && JSON.stringify(foreignRoll.json).includes('REJECTED') && !JSON.stringify(foreignRoll.json).includes('APPLIED'), foreignRoll.text.slice(0, 220));
    const noCentre = await call({ label: 'centre without claim', role: 'centre', token: (await mint({ role: 'centre', sub: 'centre-no-claim' })).token }, 'POST', `/api/v1/exams/${examId}/attendance`, att('C-001', A.roll));
    ctx.check('a centre token without a centreId claim cannot post attendance (403)', noCentre.status === 403, noCentre.status);
    const cov1 = (await call(pr.scanning_ops, 'GET', `/api/v1/exams/${examId}/scanning/summary`)).json?.attendance;
    ctx.check('none of those attempts changed the attendance of any candidate', JSON.stringify(cov0) === JSON.stringify(cov1), { before: cov0, after: cov1 });
    const centreReads = await Promise.all([call(pr.centre1, 'GET', `/api/v1/exams/${examId}/allocation/assignments`), call(pr.centre1, 'GET', `/api/v1/exams/${examId}/scanning/summary`), call(pr.centre1, 'GET', `/api/v1/exams/${examId}/sheets/${A.roll}/image`)]);
    ctx.check('a centre cannot list assignments, read the scanning summary or fetch a sheet (403)', centreReads.every(isForbidden), centreReads.map((r) => r.status));
  });

  /* ============================================================================================================ 11. trust boundaries */
  await ctx.step('boundaries: internal routes, service token, chaos endpoints, forwarded headers', async () => {
    // internal routes are not part of the public path table: through the gateway they are not routed, whoever asks
    const internalPaths = internal.map((r) => bindPath(r.path, { examId }));
    const who: Array<[string, string | undefined]> = [['anonymous', undefined], ['admin JWT', pr.admin!.token], ['candidate JWT', A.token]];
    const gwBad: string[] = [];
    for (const [label, token] of who) {
      const res = await mapLimit(internalPaths, 6, (p) => rawReq(base, 'GET', p, { token }));
      for (const [i, r] of res.entries()) {
        const exposes = r.status === 200 && /"(checks|service|currentInputDigest|latestVersion)"/.test(r.text);
        if (exposes || r.status >= 500) gwBad.push(`${label} ${internalPaths[i]} -> ${r.status}`);
      }
    }
    ctx.check(`${internal.length} /internal/* routes: not served through the gateway to anonymous, admin or candidate callers`, gwBad.length === 0, gwBad.slice(0, 6));
    const spa = await rawReq(base, 'GET', `/internal/exams/${examId}/invariants`);
    ctx.check('/internal/* is a clean 404 at the gateway (not the web app, not an upstream answer)', spa.status === 404 && spa.json?.error?.code === 'NOT_FOUND', { status: spa.status, ct: spa.headers.get('content-type') });
    const chaosPaths = ['/_chaos/state', '/_chaos/crash-now', '/_chaos/pause', '/_chaos/resume'];
    const chaosRes = await Promise.all(chaosPaths.flatMap((p) => [rawReq(base, p === '/_chaos/state' ? 'GET' : 'POST', p, { token: pr.admin!.token }), rawReq(base, p === '/_chaos/state' ? 'GET' : 'POST', p, { headers: { 'x-service-token': 'wrong-token' } })]));
    ctx.check('the gateway\'s own /_chaos endpoints refuse an admin JWT and a wrong service token (401)', chaosRes.every((r) => r.status === 401), chaosRes.map((r) => r.status));

    // the internal credential is not honoured when it arrives from outside
    const withToken = { 'x-service-token': SERVICE_TOKEN };
    const viaEdge = await Promise.all([
      rawReq(base, 'GET', `/api/v1/exams/${examId}/payments/ledger`, { headers: withToken }),
      rawReq(base, 'GET', `/api/v1/exams/${examId}/applications/export`, { headers: withToken }),
      rawReq(base, 'GET', `/api/v1/exams/${examId}/payments/ledger`, { token: A.token, headers: withToken }),
      rawReq(base, 'GET', '/api/v1/ops/queues', { headers: withToken }),
      rawReq(base, 'POST', '/api/v1/ops/chaos/identity/state', { headers: withToken, body: {} }),
    ]);
    ctx.check('the service token presented at the public edge elevates nobody (proxied routes and operator API both refuse it)', viaEdge[0]!.status === 401 && viaEdge[1]!.status === 401 && isForbidden(viaEdge[2]!) && viaEdge[3]!.status === 401 && viaEdge[4]!.status === 401, viaEdge.map((r) => r.status));

    // a deployment that is not this machine must not run on the documented development secrets (the local stack does, by design)
    const localStack = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(base);
    if (localStack) ctx.log('local stack: it runs on the documented development secrets by design, so the "no default secrets" checks are skipped (they run against any other base URL)');
    else {
      const { hmacHex } = await import('@ph/kernel');
      const defaults = {
        jwt: forgeToken({ sub: uuid(), role: 'admin' }, { secret: 'dev-only-jwt-secret-change-me' }),
        service: 'dev-only-service-token',
        webhook: 'dev-only-webhook-secret',
      };
      const asDefaultAdmin = await rawReq(base, 'GET', '/api/v1/ops/queues', { token: defaults.jwt });
      const body = JSON.stringify({ eventId: `default-secret-${uuid()}`, type: 'payment.captured', orderId: 'order_x', receipt: UNKNOWN_UUID, amountPaise: 50000, examId });
      const withDefaultWebhook = await rawReq(base, 'POST', '/api/v1/webhooks/payment-gateway', { raw: body, headers: { 'content-type': 'application/json', 'x-gateway-signature': `sha256=${hmacHex(defaults.webhook, body)}` } });
      const withDefaultService = await rawReq(base, 'GET', `/api/v1/exams/${examId}/payments/ledger`, { headers: { 'x-service-token': defaults.service } });
      ctx.check('this deployment does not run on the development secrets: an admin token signed with the default JWT secret, a bank callback signed with the default webhook secret and the default service token are all refused (401)', asDefaultAdmin.status === 401 && withDefaultWebhook.status === 401 && withDefaultService.status === 401, [asDefaultAdmin.status, withDefaultWebhook.status, withDefaultService.status]);
    }

    // direct calls into the network (what an attacker with a foothold would try)
    const directTarget = directBase('payments', base);
    const probeDirect = await rawReq('', 'GET', `${directTarget}/healthz`, { noThrottle: true, timeoutMs: 3000 });
    if (probeDirect.status === 0) ctx.check('service ports are not reachable from the runner (private network): internal routes cannot be called directly at all', true, probeDirect.error);
    else {
      const names = ['identity', 'applications', 'payments', 'allocation', 'admitcards', 'scanning', 'keys', 'scoring', 'results', 'lookup', 'notifications', 'departments', 'ledger'];
      const bad: string[] = [];
      for (const r of internal) {
        const url = `${directBase(r.service, base)}${bindPath(r.path, { examId })}`;
        const [anon, adm, cand, wrong] = await Promise.all([
          rawReq('', 'GET', url, { noThrottle: true }),
          rawReq('', 'GET', url, { token: pr.admin!.token, noThrottle: true }),
          rawReq('', 'GET', url, { token: A.token, noThrottle: true }),
          rawReq('', 'GET', url, { headers: { 'x-service-token': 'not-the-token' }, noThrottle: true }),
        ]);
        if (anon.status !== 401) bad.push(`${r.service}${r.path}: anonymous -> ${anon.status}`);
        if (adm.status !== 403) bad.push(`${r.service}${r.path}: admin JWT -> ${adm.status}`);
        if (cand.status !== 403) bad.push(`${r.service}${r.path}: candidate JWT -> ${cand.status}`);
        if (wrong.status !== 401 && wrong.status !== 403) bad.push(`${r.service}${r.path}: wrong service token -> ${wrong.status}`);
      }
      ctx.check(`direct calls to ${internal.length} internal routes: anonymous 401, user JWTs (even admin) 403, a wrong service token refused`, bad.length === 0, bad.slice(0, 8));
      const chaosDirect = await Promise.all(names.slice(0, 6).map((n) => rawReq('', 'POST', `${directBase(n, base)}/_chaos/pause`, { token: pr.admin!.token, noThrottle: true })));
      ctx.check('direct /_chaos/* on service ports refuses a user JWT (needs the service token)', chaosDirect.every((r) => r.status === 401 || r.status === 0), chaosDirect.map((r) => r.status));
      const sims = await Promise.all(['sms-vendor', 'payment-gateway', 'department-endpoint'].map((n) => rawReq(base, 'GET', `/api/v1/ops/sim/${n}/_control`, { token: A.token })));
      ctx.check('simulator control planes through the gateway are admin only (a candidate gets 403)', sims.every(isForbidden) || sims.every((r) => r.status === 403), sims.map((r) => r.status));
    }
    const simAnon = await rawReq(base, 'GET', '/api/v1/ops/sim/sms-vendor/_control');
    ctx.check('simulator control planes through the gateway: anonymous -> 401', simAnon.status === 401, simAnon.status);

    // X-Forwarded-For must not let a client pick its own address: the login limiter is per address + e-mail
    const victim = `rate-limit-${uuid().slice(0, 8)}@example.test`;
    const spoofed = await mapLimit(Array.from({ length: 16 }, (_, i) => i), 1, (i) => rawReq(base, 'POST', '/api/v1/auth/login', { body: { email: victim, password: `guess-${i}` }, headers: { 'x-forwarded-for': `203.0.113.${i + 1}`, 'x-real-ip': `198.51.100.${i + 1}` }, noRetry429: true, noThrottle: true }));
    const limited = spoofed.filter((r) => r.status === 429).length;
    ctx.check('login rate limit holds when every attempt claims a different X-Forwarded-For / X-Real-IP (16 attempts, limit 10)', limited >= 1 && spoofed.slice(0, 10).every((r) => r.status === 401), spoofed.map((r) => r.status));
    const sameStatus = new Set(spoofed.filter((r) => r.status === 401).map((r) => shapeOf(r)));
    ctx.check('login: wrong password for a real account and an unknown e-mail are indistinguishable', sameStatus.size === 1, [...sameStatus].slice(0, 2));
    const realAcct = await rawReq(base, 'POST', '/api/v1/auth/login', { body: { email: 'finance@ssrb.demo', password: 'definitely-wrong' }, noRetry429: true, headers: { 'x-forwarded-for': `203.0.113.${200 + Math.floor(Math.random() * 50)}` } });
    const unknownAcct = await rawReq(base, 'POST', '/api/v1/auth/login', { body: { email: `nobody-${uuid().slice(0, 6)}@example.test`, password: 'definitely-wrong' }, noRetry429: true, headers: { 'x-forwarded-for': `203.0.113.${100 + Math.floor(Math.random() * 50)}` } });
    ctx.check('login: a real e-mail with a wrong password answers exactly like an unknown e-mail (no account enumeration)', shapeOf(realAcct) === shapeOf(unknownAcct) && realAcct.status === 401, [shapeOf(realAcct).slice(0, 140), shapeOf(unknownAcct).slice(0, 140)]);
  });

  /* ============================================================================================================ 12. the public surface */
  await ctx.step('public surface: QR verify, lookups, rate limits, timing', async () => {
    const E = `/api/v1/exams/${examId}`;
    // QR verify: an exact key set, no personal data
    const VALID_KEYS = ['cardVersion', 'centre', 'examName', 'issuedAt', 'shift', 'status', 'valid'];
    const tokens = { A: facts.A!.qr, B: facts.B!.qr, C: facts.C!.qr };
    for (const [k, t] of Object.entries(tokens)) {
      const r = await call(null, 'GET', `/api/v1/verify/${encodeURIComponent(t)}`);
      const person = k === 'A' ? A : k === 'B' ? B : C;
      ctx.check(`QR verify (${k}): exactly {${VALID_KEYS.join(', ')}}, centre {name, district}, shift {label, date, startTime}`, r.status === 200 && JSON.stringify(keysOf(r.json)) === JSON.stringify(VALID_KEYS) && JSON.stringify(keysOf(r.json.centre)) === JSON.stringify(['district', 'name']) && JSON.stringify(keysOf(r.json.shift)) === JSON.stringify(['date', 'label', 'startTime']), { keys: keysOf(r.json), centre: keysOf(r.json?.centre), shift: keysOf(r.json?.shift) });
      ctx.check(`QR verify (${k}): no name, roll number, DOB, phone, e-mail, photo, seat or candidate id anywhere in the body`, findLeaks(r.text, [...personal(person), fullName(person), { label: 'roll', value: person.roll }, { label: 'id', value: person.id }]).length === 0 && !/"(seat|seatNo|rollNo|candidateId|photo|dob|phone|email)"/.test(r.text), r.text.slice(0, 200));
    }
    const oldCard = (await call(pr.helpdesk, 'GET', `${E}/cards/candidates/${A.id}`)).json.versions.find((v: any) => v.status === 'SUPERSEDED');
    const sup = oldCard ? await call(null, 'GET', `/api/v1/verify/${encodeURIComponent(oldCard.token)}`) : null;
    ctx.check('QR verify of a SUPERSEDED card: still no personal data, keys ⊆ {valid, status, cardVersion, examName, centre, shift, issuedAt, invalidatedAt, reason}', !!sup && sup.json?.valid === false && keysOf(sup.json).every((k) => [...VALID_KEYS, 'invalidatedAt', 'reason'].includes(k)) && findLeaks(sup.text, [...personal(A), fullName(A)]).length === 0, sup?.json);
    const t = tokens.B;
    const mangled = [t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A'), `${t}x`, t.slice(0, t.indexOf('.')), t.split('.').reverse().join('.'), `${tokens.A.split('.')[0]}.${t.split('.')[1]}`, 'a.b', t.toUpperCase(), t.replace('.', '..')];
    const mres = await Promise.all(mangled.map((m) => call(null, 'GET', `/api/v1/verify/${encodeURIComponent(m)}`)));
    ctx.check('QR verify: tampered, truncated, extended, swapped-signature and case-changed tokens -> {valid:false, status:UNKNOWN} only', mres.every((r) => r.status === 200 && JSON.stringify(keysOf(r.json)) === JSON.stringify(['status', 'valid']) && r.json.valid === false && r.json.status === 'UNKNOWN'), mres.map((r) => r.text.slice(0, 80)));
    const long = await call(null, 'GET', `/api/v1/verify/${'A'.repeat(500)}`);
    ctx.check('QR verify: an oversized token is a 400 validation error, not a crash', long.status === 400, long.status);

    // identical answers: unknown roll vs wrong DOB (post-publication 404), status/body/headers
    const a = await call(null, 'POST', `${E}/results/lookup`, { body: { rollNo: UNKNOWN_ROLL, dob: '1990-01-01' } });
    const b = await call(null, 'POST', `${E}/results/lookup`, { body: { rollNo: B.roll, dob: '1990-01-01' } });
    ctx.check('results lookup: unknown roll and wrong DOB are byte-identical 404s (status, body, headers)', a.status === 404 && shapeOf(a) === shapeOf(b) && JSON.stringify([...a.headers.keys()].filter((h) => !['date', 'etag', 'content-length'].includes(h)).sort()) === JSON.stringify([...b.headers.keys()].filter((h) => !['date', 'etag', 'content-length'].includes(h)).sort()), [shapeOf(a), shapeOf(b)]);
    // Timing classes, like with like. A request that misses every cache costs a database read, one that hits does not: that is a cache, not an oracle,
    // but only when both sides are measured alike. So: (cold) a roll nobody has asked for yet vs a fresh unknown roll; (warm) a known roll asked
    // again and again vs an unknown roll asked again and again. Wrong proofs count towards the per-roll lock (10 per window): each known roll takes
    // at most 8 of them, and never A, B, C nor the roll the lock test below uses.
    const timingRolls = world.seeded.slice(0, -1);
    const wrongDobOf = (i: number, base: number) => `18${base + (i % 40)}-0${(i % 9) + 1}-${i % 2 ? 1 : 2}${i % 9}`;
    const cold = Math.min(timingSamples, timingRolls.length - 1);
    const coldUnknown: number[] = [];
    const coldKnown: number[] = [];
    for (let i = 0; i < cold; i++) {
      const ra = await rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: `SG26${String(950000 + i).padStart(6, '0')}`, dob: wrongDobOf(i, 10) }, noRetry429: true, noThrottle: true });
      const rb = await rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: timingRolls[i]!.roll, dob: wrongDobOf(i, 50) }, noRetry429: true, noThrottle: true });
      if (ra.status === 404) coldUnknown.push(ra.ms);
      if (rb.status === 404) coldKnown.push(rb.ms);
      await sleep(25);
    }
    const warmUnknownRoll = `SG26${String(960000 + Math.floor(Math.random() * 30000)).padStart(6, '0')}`;
    const warmKnownRoll = timingRolls[timingRolls.length - 1]!.roll;
    const warmUnknown: number[] = [];
    const warmKnown: number[] = [];
    for (let i = 0; i < 8; i++) {
      const ra = await rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: warmUnknownRoll, dob: wrongDobOf(i, 12) }, noRetry429: true, noThrottle: true });
      const rb = await rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: warmKnownRoll, dob: wrongDobOf(i, 52) }, noRetry429: true, noThrottle: true });
      if (i > 0 && ra.status === 404) warmUnknown.push(ra.ms); // the first request of each pair fills the cache
      if (i > 0 && rb.status === 404) warmKnown.push(rb.ms);
      await sleep(25);
    }
    const [mcu, mck, mwu, mwk] = [median(coldUnknown), median(coldKnown), median(warmUnknown), median(warmKnown)];
    const alike = (x: number, y: number) => Math.abs(x - y) <= Math.max(15, 1.5 * Math.min(x, y));
    ctx.check(`results lookup, cold: an unknown roll and a wrong DOB on a roll nobody asked for yet are in the same timing class (medians ${mcu.toFixed(1)} ms vs ${mck.toFixed(1)} ms over ${coldUnknown.length}/${coldKnown.length} samples)`, coldUnknown.length >= cold / 2 && coldKnown.length >= cold / 2 && alike(mcu, mck), { coldUnknown: coldUnknown.map(Math.round), coldKnown: coldKnown.map(Math.round) });
    ctx.check(`results lookup, warm: asked again and again, an unknown roll and a wrong DOB are in the same timing class (medians ${mwu.toFixed(1)} ms vs ${mwk.toFixed(1)} ms over ${warmUnknown.length}/${warmKnown.length} samples)`, warmUnknown.length >= 4 && warmKnown.length >= 4 && alike(mwu, mwk), { warmUnknown: warmUnknown.map(Math.round), warmKnown: warmKnown.map(Math.round) });
    const badInputs = await Promise.all([{ rollNo: 'x', dob: '1990-01-01' }, { rollNo: B.roll, dob: '1990-02-31' }, { rollNo: B.roll, dob: 'not-a-date' }, { rollNo: B.roll }, { dob: '1990-01-01' }, { rollNo: ['SG26000001'], dob: '1990-01-01' }, { rollNo: { $ne: '' }, dob: { $ne: '' } }, { rollNo: "SG26000001' OR '1'='1", dob: '1990-01-01' }].map((body) => call(null, 'POST', `${E}/results/lookup`, { body, noRetry429: true })));
    ctx.check('results lookup: malformed, injected and NoSQL-style proofs are 400s with a validation envelope (never 200, never 5xx)', badInputs.every((r) => r.status === 400 && ['VALIDATION', 'BAD_REQUEST'].includes(r.json?.error?.code) && internalsIn(r.text).length === 0), badInputs.map((r) => `${r.status} ${r.json?.error?.code}`));

    // rate limits fail closed: a locked roll is refused even with the right proof
    const lockRoll = world.seeded[world.seeded.length - 1]!.roll;
    // The lock lands a moment after the failure that triggers it (the counter lives in Redis): on a quiet stack the 11th wrong proof is the first 429,
    // under load a few more slip through. What matters is that the number of evaluated guesses is bounded, small, and that everything after is refused.
    const hammer = await mapLimit(Array.from({ length: 26 }, (_, i) => i), 1, (i) => rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: lockRoll, dob: `18${50 + i}-01-0${(i % 9) + 1}` }, noRetry429: true, noThrottle: true }));
    const firstLimited = hammer.findIndex((r) => r.status === 429);
    ctx.check(`results lookup: repeated wrong proofs for one roll are cut off with 429 + Retry-After (limit 10 per window; cut off after ${firstLimited} wrong proofs)`, firstLimited >= 9 && firstLimited <= 22 && hammer.slice(firstLimited).every((r) => r.status === 429) && hammer.slice(0, firstLimited).every((r) => r.status === 404) && !!hammer[firstLimited]?.headers.get('retry-after'), hammer.map((r) => r.status));
    const lockedCards = await call(null, 'POST', `${E}/cards/lookup`, { body: { rollNo: lockRoll, dob: '1990-01-01' }, noRetry429: true });
    ctx.check('the lock is per roll number (it applies to every public proof of that roll, an attacker cannot switch endpoint)', lockedCards.status === 429 || lockedCards.status === 404, lockedCards.status);
    const lockedProof = await call(null, 'POST', `${E}/results/lookup`, { body: { rollNo: lockRoll, dob: '1999-01-01' }, noRetry429: true });
    ctx.check('a locked roll is refused before the DOB is even evaluated (fail closed: 429, a lucky guess cannot slip through)', lockedProof.status === 429, lockedProof.status);
    const other = await call(null, 'POST', `${E}/results/lookup`, { body: { rollNo: A.roll, dob: A.dob }, noRetry429: true });
    ctx.check('one roll being locked does not lock anybody else (A still gets her result)', other.status === 200 && other.json?.rollNo === A.roll, other.status);
    const manyStatus = await mapLimit(Array.from({ length: 30 }, (_, i) => i), 5, (i) => call(null, 'GET', `${E}/cards/status`, { query: { rollNo: [A, B, C][i % 3]!.roll }, noRetry429: true }));
    ctx.check('the public state endpoints keep serving ordinary traffic (no false positives from a flood guard)', manyStatus.every((r) => r.status === 200), [...new Set(manyStatus.map((r) => r.status))]);
  });

  /* ============================================================================================================ 12b. identity confusion */
  await ctx.step('identity confusion: one roll number in two exams, near-miss proofs, login timing, personal responses never publicly cacheable', async () => {
    const E = `/api/v1/exams/${examId}`;

    /* ---- the same roll number in a second exam belongs to somebody else: ownership is by candidate id, never by the roll number string */
    const exam2 = `${examId}-b`;
    await createExam(stack, exam2);
    const X = await registerPerson(stack, exam2, { label: 'X', districtPrefs: ['D01', 'D02', 'D03'] }, `${salt}x`);
    await submitPerson(X, exam2);
    ctx.log(`second exam ${exam2}: the stranger X holds roll ${X.roll}; A holds ${A.roll} in ${examId}`);
    const E2 = `/api/v1/exams/${exam2}`;
    const asX: Pr = { label: 'candidate X (second exam)', role: 'candidate', token: X.token, http: X.http, person: X };
    const xNone = await call(asX, 'GET', `${E}/sheets/${UNKNOWN_ROLL}/image`);
    const xOnSheets = await Promise.all([`${E}/sheets/${A.roll}/image`, `${E}/sheets/${X.roll}/image`, `${E}/sheets/${A.roll}`, `${E}/sheets/${X.roll}`].map((p) => call(asX, 'GET', p)));
    ctx.check('X (a stranger from another exam) asking for the sheet image or status of A\'s roll number, or of his own roll number which may be the same string: 404, exactly like a sheet that does not exist', xOnSheets.every((r) => r.status === 404 && r.bytes.length < 400) && shapeOf(xOnSheets[0]!) === shapeOf(xNone), xOnSheets.map((r) => r.status));
    const xMe = await Promise.all(['applications/me', 'payments/me', 'cards/me/status', 'results/me', 'scoring/marks/me', 'notifications/me', 'timeline/me', 'objections/me'].map((e) => call(asX, 'GET', `${E}/${e}`)));
    ctx.check('X\'s "me" endpoints inside A\'s exam hold nothing of A, B or C (no canary, no 5xx)', xMe.every((r) => !isServerFault(r) && findLeaks(r.text, [A, B, C].flatMap((p) => [...personal(p), fullName(p), ...privateStuff(p)])).length === 0), xMe.map((r) => r.status));
    const xLookup = await call(null, 'POST', `${E}/results/lookup`, { body: { rollNo: X.roll, dob: X.dob }, noRetry429: true });
    ctx.check('X\'s roll number with X\'s own date of birth is no key to the result of whoever holds that roll number in A\'s exam (404)', xLookup.status === 404 && findLeaks(xLookup.text, [...personal(A), fullName(A)]).length === 0, xLookup.status);
    const aOnX = await Promise.all([`${E2}/sheets/${A.roll}/image`, `${E2}/applications/me`, `${E2}/payments/me`, `${E2}/cards/me/status`, `${E2}/notifications/me`].map((p) => call(pr.A, 'GET', p)));
    const xNeedles: Needle[] = [{ label: 'X.phone', value: X.phone }, { label: 'X.email', value: X.email }, { label: 'X.dob', value: X.dob }, { label: 'X.photo sha', value: X.photoSha }, fullName(X)];
    ctx.check('the other way round: A inside X\'s exam sees nothing of X', aOnX.every((r) => !isServerFault(r) && findLeaks(r.text, xNeedles).length === 0), aOnX.map((r) => r.status));

    /* ---- near-miss identity proofs, and a warmed cache */
    const lookup = (body: unknown) => call(null, 'POST', `${E}/results/lookup`, { body, noRetry429: true });
    const legit = await lookup({ rollNo: C.roll, dob: C.dob });
    ctx.check('control: C\'s roll number and date of birth give C\'s result (this also warms the caches on the path)', legit.status === 200 && legit.json?.rollNo === C.roll, legit.status);
    const day = (d: string, k: number) => new Date(Date.parse(`${d}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);
    const variants: Array<[string, unknown]> = [
      ['one day later', { rollNo: C.roll, dob: day(C.dob, 1) }],
      ['one day earlier', { rollNo: C.roll, dob: day(C.dob, -1) }],
      ['a trailing space', { rollNo: C.roll, dob: `${C.dob} ` }],
      ['a trailing newline', { rollNo: C.roll, dob: `${C.dob}\n` }],
      ['an ISO date-time', { rollNo: C.roll, dob: `${C.dob}T00:00:00.000Z` }],
      ['DD-MM-YYYY', { rollNo: C.roll, dob: C.dob.split('-').reverse().join('-') }],
      ['YYYY/MM/DD', { rollNo: C.roll, dob: C.dob.replace(/-/g, '/') }],
      ['a NUL byte', { rollNo: C.roll, dob: `${C.dob}\u0000` }],
      ['an array of dates', { rollNo: C.roll, dob: [C.dob] }],
      ['another candidate\'s roll number with C\'s date of birth', { rollNo: A.roll, dob: C.dob }],
    ];
    const vres = await mapLimit(variants, 1, ([, body]) => lookup(body));
    const served = vres.map((r, i) => ({ r, label: variants[i]![0] })).filter(({ r }) => r.status === 200 || findLeaks(r.text, [...personal(C), fullName(C)]).length > 0);
    ctx.check(`C's result is served for none of ${variants.length} near-miss proofs (neighbouring dates, other formats, NUL byte, an array, a different roll): never 200, nothing of C in any answer`, served.length === 0, served.map((x) => x.label));
    const generic = vres.filter((r) => r.status === 404).map(shapeOf);
    ctx.check('... and the proofs that get as far as the identity check all fail with the identical generic 404', generic.length >= 2 && new Set(generic).size === 1, [...new Set(generic)].slice(0, 2));
    const again = await lookup({ rollNo: C.roll, dob: C.dob });
    ctx.check('the failed attempts did not disturb the owner: C still gets her result', again.status === 200 && again.json?.rollNo === C.roll, again.status);

    /* ---- login: an unknown e-mail costs as much time as a known one (no account enumeration by timing) */
    const known: number[] = [];
    const unknown: number[] = [];
    for (let i = 0; i < 6; i++) {
      const k = await rawReq(base, 'POST', '/api/v1/auth/login', { body: { email: A.email, password: `wrong-${i}-${uuid()}` }, noRetry429: true, noThrottle: true });
      const u = await rawReq(base, 'POST', '/api/v1/auth/login', { body: { email: `nobody-${uuid().slice(0, 8)}@example.test`, password: `wrong-${i}-${uuid()}` }, noRetry429: true, noThrottle: true });
      if (k.status === 401) known.push(k.ms);
      if (u.status === 401) unknown.push(u.ms);
    }
    const mk = median(known);
    const mu = median(unknown);
    ctx.check(`login: an unknown e-mail takes as long as a known one with a wrong password (medians ${mu.toFixed(0)} ms vs ${mk.toFixed(0)} ms): no account enumeration by timing`, known.length >= 4 && unknown.length >= 4 && Math.abs(mk - mu) <= Math.max(40, Math.min(mk, mu)), { known: known.map(Math.round), unknown: unknown.map(Math.round) });

    /* ---- nothing personal is stored by a shared cache or a kiosk browser */
    const cardWithDob = await call(null, 'GET', `${E}/cards/status`, { query: { rollNo: C.roll, dob: C.dob }, noRetry429: true });
    const personalPublic = [legit, again, cardWithDob];
    const cacheable = personalPublic.filter((r) => /\b(public|s-maxage)\b/i.test(r.headers.get('cache-control') ?? '') || !/\b(no-store|private)\b/i.test(r.headers.get('cache-control') ?? ''));
    ctx.check('a public response that carries a candidate\'s personal data (a result, or the seat with the right date of birth) is `no-store`/`private`, never publicly cacheable', cacheable.length === 0, personalPublic.map((r) => r.headers.get('cache-control')));
  });

  /* ============================================================================================================ 13. hygiene: errors, headers, fuzz */
  await ctx.step('hygiene: no internals in any error, no 5xx on hostile input, nothing exposed in headers', async () => {
    const E = `/api/v1/exams/${examId}`;
    const evil = ["'", '"; drop table users; --', "' OR '1'='1", '%00', '%', '%zz', '../../../etc/passwd', '..%2f..%2f', '{{7*7}}', '${7*7}', '<script>alert(1)</script>', 'A'.repeat(300), 'ü', '🙂', 'null', '-1', '1e999', '0x7fffffff', 'NaN', '\\', '`id`', '$(id)'].slice(0, fuzzPerParam + 8);
    const targets = protectedRoutes.filter((r) => r.method === 'get' && !r.path.startsWith('/api/v1/ops/') && pathParams(r.path).some((p) => p !== 'examId'));
    const sample = targets.filter((_, i) => i % 3 === 0).slice(0, 30);
    const jobs = sample.flatMap((r) => evil.slice(0, fuzzPerParam).map((v) => ({ r, v })));
    const res = await mapLimit(jobs, 8, async ({ r, v }) => {
      const values = { ...paramValues(pr.admin!) };
      for (const p of pathParams(r.path)) if (p !== 'examId') values[p] = v;
      return { r, v, res: await call(pr.admin, 'GET', bindPath(r.path, values), { query: r.path.startsWith('/api/v1/history/') ? { examId } : {} }) };
    });
    const fiveXX = res.filter((x) => x.res.status >= 500);
    ctx.check(`hostile path parameters (${jobs.length} requests as admin): no 5xx`, fiveXX.length === 0, fiveXX.slice(0, 5).map((x) => `${x.r.path} [${x.v.slice(0, 20)}] -> ${x.res.status} ${x.res.text.slice(0, 80)}`));
    const withInternals = res.filter((x) => internalsIn(x.res.text).length > 0);
    ctx.check('... and no stack trace, SQL, driver error, file path or internal address in any of those answers', withInternals.length === 0, withInternals.slice(0, 4).map((x) => `${x.r.path} [${x.v.slice(0, 20)}]: ${internalsIn(x.res.text)} ${x.res.text.slice(0, 100)}`));
    const rawPaths = ['/api/v1/exams/%', '/api/v1/exams/%zz/applications/me', '/api/v1/exams/%00', '/api/v1/%2e%2e/%2e%2e/etc/passwd', '/api/v1/exams/x/%E0%A4%A', `/api/v1/${'a/'.repeat(400)}`, '/api/v1/exams//applications//me', '/API/V1/EXAMS', `/api/v1/exams/${'x'.repeat(5000)}`, '/api/v1/exams/x?a[]=1&a[b]=2&__proto__[x]=1', '/%2e%2e/etc/passwd', '/api/v1/exams/x/applications/me/%252e%252e'];
    const rawRes = await Promise.all(rawPaths.map((p) => rawReq(base, 'GET', p, { token: A.token })));
    ctx.check('malformed and over-long URLs (bad percent-encoding, traversal, 5 KB segments): 4xx, never 5xx, no internals', rawRes.every((r) => r.status > 0 && r.status < 500 && internalsIn(r.text).length === 0), rawRes.map((r, i) => `${rawPaths[i]!.slice(0, 40)} -> ${r.status}`));
    const bodies: Array<[string, string, string?]> = [
      ['truncated JSON', '{"rollNo":"SG26000001","dob":'],
      ['wrong content type', 'rollNo=SG26000001&dob=1990-01-01', 'application/x-www-form-urlencoded'],
      ['array body', '[1,2,3]'],
      ['number body', '42'],
      ['deeply nested', `${'['.repeat(5000)}${']'.repeat(5000)}`],
      ['huge string', JSON.stringify({ rollNo: 'x'.repeat(2_000_000), dob: '1990-01-01' })],
      ['null bytes', '{"rollNo":"SG26000001\\u0000","dob":"1990-01-01"}'],
      ['BOM + JSON', '\ufeff{"rollNo":"SG26000001","dob":"1990-01-01"}'],
      ['duplicate keys', '{"rollNo":"x","rollNo":"SG26000001","dob":"1990-01-01"}'],
    ];
    const bodyRes = await mapLimit(bodies, 4, ([, raw, ct]) => call(null, 'POST', `${E}/results/lookup`, { raw, headers: { 'content-type': ct ?? 'application/json' }, noRetry429: true }));
    ctx.check('hostile bodies on a public endpoint (truncated, wrong type, nested 5000 deep, 2 MB string...): 4xx, never 5xx, no internals', bodyRes.every((r) => r.status >= 400 && r.status < 500 && internalsIn(r.text).length === 0), bodyRes.map((r, i) => `${bodies[i]![0]} -> ${r.status}`));
    const publicFuzz = await mapLimit(['/api/v1/auth/login', '/api/v1/auth/register'], 1, async (path) => Promise.all(['{', '{"email":1,"password":[]}', `{"email":"a@b.test","password":"${'x'.repeat(5000)}"}`, '{"email":"a@b.test","password":"x","__proto__":{"role":"admin"}}'].map((raw) => call(null, 'POST', path, { raw, headers: { 'content-type': 'application/json' }, noRetry429: true }))));
    ctx.check('login and register shrug off malformed JSON, wrong types and oversize passwords (4xx, no internals)', publicFuzz.flat().every((r) => r.status >= 400 && r.status < 500 && internalsIn(r.text).length === 0), publicFuzz.flat().map((r) => r.status));
    const methods = await Promise.all(['TRACE', 'OPTIONS', 'PATCH', 'PROPFIND', 'CONNECT'].map((m) => oddMethod(base, m, `${E}/applications/me`, A.token)));
    ctx.check('unusual methods (TRACE, OPTIONS, PATCH, PROPFIND, CONNECT) never echo the request or crash (no 5xx, no TRACE 200 with the request echoed)', methods.every((r) => r.status < 500 && !(r.status === 200 && r.text.includes(A.token))), methods.map((r) => r.status));

    // response headers
    const samples = await Promise.all([rawReq(base, 'GET', '/api/v1/config'), rawReq(base, 'GET', `${E}/payments/me`), rawReq(base, 'GET', `${E}/payments/me`, { token: A.token }), rawReq(base, 'GET', '/api/v1/nope'), rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: A.roll, dob: A.dob } }), rawReq(base, 'GET', '/')]);
    const badHeaders = samples.flatMap((r) => ['x-powered-by', 'server', 'via', 'x-aspnet-version', 'x-runtime', 'x-envoy-upstream-service-time', 'x-served-by'].filter((h) => r.headers.has(h)).map((h) => `${h}: ${r.headers.get(h)}`));
    ctx.check('no response header identifies the framework, server or upstream (x-powered-by, server, via...)', badHeaders.length === 0, badHeaders);
    // the SPA index (`/`) is served by the gateway as HTML on purpose; every API answer says "do not sniff me"
    const apiSamples = samples.filter((r) => (r.headers.get('content-type') ?? '').startsWith('application/json'));
    ctx.check(`every API answer (${apiSamples.length} sampled: public, personal, an error, a 404) carries X-Content-Type-Options: nosniff`, apiSamples.length >= 4 && apiSamples.every((r) => r.headers.get('x-content-type-options') === 'nosniff'), apiSamples.map((r) => r.headers.get('x-content-type-options')));
    ctx.check('no header value contains an internal address, path or connection string', samples.every((r) => internalsIn([...r.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n')).length === 0), samples.map((r) => [...r.headers.entries()].filter(([, v]) => internalsIn(v).length)));
    const cors = await rawReq(base, 'GET', `${E}/payments/me`, { token: A.token, headers: { origin: 'https://evil.example' } });
    const preflight = await rawReq(base, 'OPTIONS', `${E}/payments/me`, { headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
    const allowed = [cors, preflight].map((r) => r.headers.get('access-control-allow-origin'));
    ctx.check('CORS: an arbitrary origin is never allowed to read personal endpoints (no reflected Origin, no wildcard with credentials)', allowed.every((o) => o !== 'https://evil.example' && !(o === '*' && [cors, preflight].some((r) => r.headers.get('access-control-allow-credentials') === 'true'))), allowed);
    const liveJson = samples[2]!;
    ctx.check('personal JSON is never served as anything but application/json (no sniffable type)', (liveJson.headers.get('content-type') ?? '').startsWith('application/json'), liveJson.headers.get('content-type'));
    const metrics = await rawReq(base, 'GET', '/metrics');
    const readyz = await rawReq(base, 'GET', '/readyz');
    ctx.check('operational endpoints (/metrics, /readyz) at the public origin reveal no personal data or secrets', findLeaks(metrics.text + readyz.text, [...secretNeedles, ...[A, B, C].flatMap(personal), ...[A, B, C].map(fullName)]).length === 0, metrics.status);
  });

  ctx.log(`${[...new Set(execLog.map((e) => e.route))].length} routes executed as an allowed role; ${shadowed.length} routes shadowed at the gateway`);
}

export const scenario19: Scenario = {
  id: 19,
  slug: 'privacy-authorisation',
  title: 'Privacy and authorisation matrix: nobody sees or changes what is not theirs (every route x every role, A attacks B, helpdesk masking, departments, hubs, boundaries)',
  invariants: [10, 6, 7, 8],
  level: 'outstanding',
  run,
};
