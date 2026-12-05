/* Offline answers for the department portal (feed, selection lists, deliveries, endpoint), the public admit-card lookup and the public notice list.
   Departments dept-01..dept-40 exist; what they see follows the "Results gate" switch of the mock panel:
     announced (before the minute) -> nothing published, the selection list answers 403 NOT_PUBLISHED
     live, revision 1              -> one notification per department, delivered
     live, revision 2 (correction) -> a second notification with changed selections
   Delivery histories (both logins have a story; every other department simply receives each notification at once):
     dept-01  its server was down from the first notification and came back after hours: seq 1 shows many attempts before it was
              delivered, seq 2 follows at once (the notifications go out in order). Caught up.
     dept-02  its server is still down: seq 1 keeps failing on the retry schedule (5 s, 30 s, 2 min, 10 min, 1 h, then every 6 h),
              seq 2 waits behind it. Saving an address through the endpoint form delivers both at once, in order.
   The department list (GET .../departments) belongs to the results desk's mock (console-b.ts). This file is registered before it
   so a department's delivery history matches the feed it sits next to.
   The feed is signed for real (HMAC-SHA256 over timestamp + "." + rawBody) so the in-browser verifier can check it. */
import { departmentDigest, hmacSha256Hex, stableStringify } from '../../pages/dept/crypto';
import { DEPARTMENT_NAMES } from '../reference';
import { HOUR, MIN, PUBLIC, bad, between, err, hex, iso, mockNow, notFound, reg, rng, scn, uuidFrom } from './core';
import { mySeat } from './portal';
import { gate, publishedAtOf } from './public';
import { CARD, W, advance, atLeast, cardPosition } from './state';
import { DEFAULT_EXAM, ME, POST_VACANCIES, person } from './world';

const DEPT_COUNT = 40;
const REASON_2 = 'Answer key corrected after expert review of shift 2 (Q17, Q88, Q103); shift 2 normalisation recomputed.';
const ROLES = ['Junior Assistant', 'Technical Officer', 'Field Inspector', 'Senior Clerk'];

interface Row {
  rollNo: string;
  name: string;
  rank: number;
  normalisedX100: number;
}
interface PostDoc {
  postId: string;
  title: string;
  vacancies: number;
  selected: Row[];
  added: string[];
  removed: string[];
}
interface Body {
  eventId: string;
  seq: number;
  kind: 'SELECTION_LIST' | 'SELECTION_REVISION';
  exam: string;
  revision: number;
  reason: string;
  publishedAt: string;
  department: { id: string; name: string };
  posts: PostDoc[];
  digest: string;
}

const deptIdOf = (n: number): string => `dept-${String(n).padStart(2, '0')}`;
const deptNoOf = (id: string): number => {
  const m = /^dept-(\d{2})$/.exec(id);
  const n = m ? Number(m[1]) : 0;
  return n >= 1 && n <= DEPT_COUNT ? n : 0;
};
const deptNameOf = (n: number): string => DEPARTMENT_NAMES[n - 1] ?? `Department ${n}`;
const postIdOf = (n: number, k: number): string => `${deptIdOf(n)}-P${k}`;
const postTitleOf = (n: number, k: number): string => `${deptNameOf(n)}: ${ROLES[(n + k) % ROLES.length]}`;
const secretOf = (id: string): string => hex(rng(`dept-secret:${id}`), 64);
const examId = (): string => DEFAULT_EXAM.id;

/* ------------------------------------------------------------------ the lists */
/** One post at one revision. Ranks follow merit order within the post; the correction raises the marks of every third candidate (the shift that was normalised wrongly) and swaps a few at the cut-off. */
function postAt(n: number, k: number, revision: number): PostDoc {
  const slot = (n - 1) * 2 + k;
  const vacancies = POST_VACANCIES(n, k);
  const filled = Math.max(8, vacancies - ((n + k) % 4));
  const r = rng(`dept:${n}:${k}`);
  const pool = Array.from({ length: filled + 8 }, (_, j) => ({ j, i: 10_000 + slot * 400 + j, marks: 13_900 - j * 28 - between(r, 0, 12) }));
  const swaps = 1 + ((n * 7 + k * 3) % 4);
  const out = new Set(Array.from({ length: swaps }, (_, t) => filled - 2 - t * 3));
  const first = pool.slice(0, filled);
  const asRows = (members: typeof pool): Row[] =>
    [...members]
      .sort((a, b) => b.marks - a.marks || a.i - b.i)
      .map((m, idx) => ({ rollNo: person(m.i).rollNo, name: person(m.i).name, rank: idx * 80 + slot, normalisedX100: m.marks }));
  const before = asRows(first);
  let selected = before;
  if (revision >= 2) {
    const kept = first.filter((m) => !out.has(m.j)).map((m) => (m.j % 3 === 1 ? { ...m, marks: m.marks + 60 + ((m.j * 13) % 90) } : m));
    const entered = pool.slice(filled, filled + out.size);
    selected = asRows([...kept, ...entered]);
  }
  const had = new Set(before.map((x) => x.rollNo));
  const has = new Set(selected.map((x) => x.rollNo));
  const sortRolls = (xs: string[]): string[] => xs.sort();
  return {
    postId: postIdOf(n, k),
    title: postTitleOf(n, k),
    vacancies,
    selected,
    // revision 1: everybody on the list counts as added, as the platform does when there is no previous revision
    added: sortRolls(revision >= 2 ? selected.filter((x) => !had.has(x.rollNo)).map((x) => x.rollNo) : selected.map((x) => x.rollNo)),
    removed: revision >= 2 ? sortRolls(before.filter((x) => !has.has(x.rollNo)).map((x) => x.rollNo)) : [],
  };
}

const publishedRevs = (): number[] => {
  const g = gate();
  return g.state === 'LIVE' ? (g.revision === 2 ? [1, 2] : [1]) : [];
};
const createdAt = (rev: number): number => publishedAtOf(rev) + 1000;

const bodies = new Map<string, Promise<{ body: Body; raw: string }>>();
function bodyOf(n: number, rev: number): Promise<{ body: Body; raw: string }> {
  const key = `${n}:${rev}:${scn.results}`;
  let p = bodies.get(key);
  if (!p) {
    p = (async () => {
      const posts = [postAt(n, 1, rev), postAt(n, 2, rev)];
      const body: Body = {
        eventId: uuidFrom(`dept-event:${n}:${rev}`),
        seq: rev,
        kind: rev === 1 ? 'SELECTION_LIST' : 'SELECTION_REVISION',
        exam: examId(),
        revision: rev,
        reason: rev === 1 ? 'Initial publication' : REASON_2,
        publishedAt: iso(publishedAtOf(rev)),
        department: { id: deptIdOf(n), name: deptNameOf(n) },
        posts,
        digest: await departmentDigest(posts),
      };
      return { body, raw: stableStringify(body) };
    })();
    bodies.set(key, p);
  }
  return p;
}

/* ------------------------------------------------------------------ deliveries */
const endpoints = new Map<string, { url: string; at: number }>();
/** seconds after the first attempt at which attempts 1, 2, 3... are made: 5 s, 30 s, 2 min, 10 min, 1 h, then every 6 h */
const ATTEMPT_AT = [0, 5, 35, 155, 755, 4355, 25_955, 47_555, 69_155, 90_755, 112_355, 133_955, 155_555, 177_155, 198_755, 220_355, 241_955, 259_200];

/** `?deptdead=1` shows a notification the platform has given up on (72 hours of failures), which the canned timeline is too short to reach by itself */
const GAVE_UP = new URLSearchParams(location.search).has('deptdead');

/** When dept-01's server came back: its latest scheduled retry of the first notification that is at least a few minutes old. Null while that notification is too fresh to have failed. */
function recoveredAt(): number | null {
  if (scn.results === 'announced') return null;
  const first = createdAt(1);
  const horizon = mockNow() - 3 * MIN;
  return ATTEMPT_AT.map((t) => first + t * 1000).filter((t) => t > first && t <= horizon).at(-1) ?? null;
}

interface Delivery {
  seq: number;
  revision: number;
  eventId: string;
  state: 'PENDING' | 'DELIVERED' | 'DEAD';
  attempts: number;
  firstDueAt: string;
  nextAttemptAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
  deliveredAt: string | null;
}

function deliveryOf(n: number, rev: number): Delivery {
  const created = createdAt(rev);
  const now = mockNow();
  const base = { seq: rev, revision: rev, eventId: uuidFrom(`dept-event:${n}:${rev}`), firstDueAt: iso(created) };
  const delivered = (attempts: number, at: number): Delivery =>
    at <= now
      ? { ...base, state: 'DELIVERED', attempts, nextAttemptAt: null, lastStatus: 200, lastError: null, deliveredAt: iso(at) }
      : { ...base, state: 'PENDING', attempts: 0, nextAttemptAt: iso(created), lastStatus: null, lastError: null, deliveredAt: null };
  const normal = (): Delivery => delivered(1, created + 1000);

  // dept-01: the server was down from the first notification and came back after about a day; whatever was waiting was delivered in order, then it kept up
  if (n === 1) {
    const back = recoveredAt();
    if (back === null) return normal();
    return rev === 1 ? delivered(ATTEMPT_AT.filter((t) => created + t * 1000 <= back).length, back) : delivered(1, Math.max(created, back) + 1000);
  }

  // dept-02: the server has been down since the first notification. Until the department saves a working address, seq 1 keeps failing on the retry schedule and seq 2 waits behind it
  if (n === 2) {
    const first = createdAt(1);
    const fixedAt = endpoints.get(deptIdOf(n))?.at ?? null;
    if (fixedAt !== null && fixedAt <= created) return normal();
    if (fixedAt !== null) return delivered(rev === 1 ? ATTEMPT_AT.filter((t) => first + t * 1000 <= fixedAt).length + 1 : 1, fixedAt + rev * 1000);
    if (rev !== 1) return { ...base, state: 'PENDING', attempts: 0, nextAttemptAt: iso(created), lastStatus: null, lastError: null, deliveredAt: null };
    const age = Math.max(0, (now - created) / 1000) + (GAVE_UP ? 72 * 3600 : 0);
    const made = ATTEMPT_AT.filter((t) => t <= age).length;
    if (age >= ATTEMPT_AT[ATTEMPT_AT.length - 1]!) return { ...base, state: 'DEAD', attempts: ATTEMPT_AT.length, nextAttemptAt: null, lastStatus: 503, lastError: 'HTTP 503', deliveredAt: null };
    return { ...base, state: 'PENDING', attempts: made, nextAttemptAt: iso(created + ATTEMPT_AT[made]! * 1000), lastStatus: made ? 503 : null, lastError: made ? 'HTTP 503' : null, deliveredAt: null };
  }
  return normal();
}

/* ------------------------------------------------------------------ routes */
const ownDepartment = (c: { session: { role: string; deptId?: string } | null }, id: string): void => {
  if (c.session?.role === 'department' && c.session.deptId !== id) throw notFound('no such department');
};
const knownDept = (id: string): number => {
  const n = deptNoOf(id);
  if (!n) throw notFound('no such department');
  return n;
};
const BASE = '/api/v1/exams/:examId/departments';

reg('GET', `${BASE}/:deptId/selection`, ['department', 'results_officer'], async (c) => {
  const id = c.params.deptId!;
  ownDepartment(c, id);
  const n = knownDept(id);
  const revs = publishedRevs();
  if (!revs.length) throw err(403, 'NOT_PUBLISHED', 'no selection list has been published for this department yet');
  const latest = revs.at(-1)!;
  const asked = c.query.get('revision');
  const rev = asked ? Number(asked) : latest;
  if (!revs.includes(rev)) throw notFound(`no revision ${asked} in this department's feed`);
  const { body } = await bodyOf(n, rev);
  return {
    examId: examId(),
    deptId: id,
    department: body.department,
    revision: rev,
    valid: rev === latest,
    supersededByRevision: rev === latest ? null : latest,
    kind: body.kind,
    reason: body.reason,
    publishedAt: body.publishedAt,
    digest: body.digest,
    seq: rev,
    posts: body.posts,
    history: revs.map((r) => ({ revision: r, seq: r, kind: r === 1 ? 'SELECTION_LIST' : 'SELECTION_REVISION', reason: r === 1 ? 'Initial publication' : REASON_2, valid: r === latest })),
  };
});

reg('GET', `${BASE}/:deptId/feed`, ['department'], async (c) => {
  const id = c.params.deptId!;
  ownDepartment(c, id);
  const n = knownDept(id);
  const after = Number(c.query.get('afterSeq') ?? 0) || 0;
  const limit = Math.min(500, Math.max(1, Number(c.query.get('limit') ?? 100) || 100));
  const revs = publishedRevs();
  const wanted = revs.filter((r) => r > after).slice(0, limit);
  // pulled copies are signed afresh at pull time, as the platform does
  const timestamp = Math.floor(mockNow() / 1000);
  const secret = secretOf(id);
  const entries = await Promise.all(
    wanted.map(async (rev) => {
      const { body, raw } = await bodyOf(n, rev);
      const d = deliveryOf(n, rev);
      return {
        seq: rev,
        eventId: body.eventId,
        kind: body.kind,
        revision: rev,
        reason: body.reason,
        createdAt: iso(createdAt(rev)),
        timestamp,
        signature: `v1=${await hmacSha256Hex(secret, `${timestamp}.${raw}`)}`,
        rawBody: raw,
        body,
        delivery: { state: d.state, attempts: d.attempts, deliveredAt: d.deliveredAt, lastStatus: d.lastStatus, lastError: d.lastError },
      };
    }),
  );
  return {
    examId: examId(),
    deptId: id,
    headSeq: revs.length,
    nextAfterSeq: entries.length ? entries[entries.length - 1]!.seq : after,
    hasMore: wanted.length > 0 && wanted[wanted.length - 1]! < revs.length,
    entries,
    // mock-only convenience: the platform shows a department its secret once, when it is registered, and does not return it here
    secret,
  };
});

reg('GET', `${BASE}/:deptId/deliveries`, ['department'], (c) => {
  const id = c.params.deptId!;
  ownDepartment(c, id);
  const n = knownDept(id);
  const state = c.query.get('state');
  const after = Number(c.query.get('afterSeq') ?? 0) || 0;
  return { examId: examId(), deptId: id, deliveries: publishedRevs().filter((r) => r > after).map((r) => deliveryOf(n, r)).filter((d) => !state || d.state === state) };
});

reg('GET', `${BASE}/:deptId/webhook`, ['department', 'results_officer'], (c) => {
  const id = c.params.deptId!;
  ownDepartment(c, id);
  knownDept(id);
  const on = endpoints.get(id);
  return { examId: examId(), deptId: id, webhookUrl: on?.url ?? `https://hooks.${id}.example.gov/notifications`, updatedAt: iso(on?.at ?? mockNow()) };
});

reg('PUT', '/api/v1/departments/me/webhook', ['department'], (c) => {
  const b = c.body as { examId?: string; url?: string };
  const id = c.session?.deptId;
  if (!id) throw err(403, 'FORBIDDEN', 'this account has no department');
  // the same rules as the departments service (url.ts, demo mode)
  const invalid = (m: string): never => {
    throw err(400, 'INVALID_WEBHOOK_URL', m);
  };
  let u: URL;
  try {
    u = new URL(String(b.url ?? ''));
  } catch {
    return invalid('webhook url is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') invalid('webhook url must be http(s)');
  if (u.username || u.password) invalid('webhook url must not contain credentials');
  if (u.hostname === 'metadata.google.internal' || /^169\.254\./.test(u.hostname)) invalid('webhook url points at a link-local / metadata address');
  endpoints.set(id, { url: u.toString(), at: mockNow() });
  return { deptId: id, examId: b.examId ?? examId(), webhookUrl: u.toString() };
});

/* ------------------------------------------------------------------ the public notice list (lookup service) */
reg('GET', '/api/v1/exams/:examId/results/notifications', PUBLIC, () => {
  const items = publishedRevs()
    .map((rev) => ({
      revision: rev,
      kind: rev === 1 ? 'INITIAL' : 'CORRECTION',
      publishedAt: iso(publishedAtOf(rev)),
      publishAt: iso(publishedAtOf(rev)),
      reason: rev === 1 ? null : REASON_2,
      changedCount: rev === 1 ? null : 412_906,
      keyVersion: rev === 1 ? 2 : 3,
      specVersion: rev === 1 ? 1 : 2,
      count: 874_215,
    }))
    .reverse();
  return { items };
});

/* ------------------------------------------------------------------ public admit-card status (roll number + date of birth) */
const failures = new Map<string, { n: number; at: number }>();
const FAIL_LIMIT = 10;
const FAIL_WINDOW = 5 * MIN;

function cardStatus(rollNo: string, dob: string): unknown {
  const roll = rollNo.trim().toUpperCase();
  const f = failures.get(roll);
  if (f && mockNow() - f.at < FAIL_WINDOW && f.n >= FAIL_LIMIT) throw err(429, 'RATE_LIMITED', 'Too many attempts. Please wait a minute and try again.');
  if (!/^[A-Z0-9-]{3,24}$/.test(roll)) throw bad('rollNo is not valid');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) throw bad('dob is not a valid calendar date (YYYY-MM-DD)');
  const miss = (): never => {
    const cur = f && mockNow() - f.at < FAIL_WINDOW ? f : { n: 0, at: mockNow() };
    failures.set(roll, { n: cur.n + 1, at: cur.at });
    throw err(404, 'NOT_FOUND', 'No matching candidate. Check the roll number and date of birth.');
  };
  if (roll === ME.rollNo && dob === ME.dob) {
    advance();
    const s = W.stage;
    if (!atLeast('seated') || s === 'seated') return { state: 'NOT_RELEASED', message: 'Admit cards have not been released for this roll number yet.' };
    if (s === 'queued' || s === 'generating') {
      const p = cardPosition();
      const generating = s === 'generating' && p.ahead === 0;
      return {
        state: generating ? 'GENERATING' : 'QUEUED',
        position: { ordinal: CARD.ordinal, aheadOfYou: p.ahead, runDone: p.runDone, runTotal: CARD.total, etaSeconds: p.eta },
        message: generating ? 'Your admit card is being generated.' : 'Your admit card is waiting to be generated.',
      };
    }
    if (s === 'replaced') return { state: 'REPLACED', version: W.cardVersion, reason: 'SEAT_CHANGED', message: `Your previous admit card (v${W.cardVersion}) is no longer valid because your seat or centre changed. A new card is being generated; do not use the old one.` };
    return { state: 'READY', version: W.cardVersion, message: 'Your admit card is ready.', downloadUrl: `/api/v1/exams/${examId()}/cards/me/download`, ...mySeat(), issuedAt: iso(mockNow() - (W.cardVersion > 1 ? 5 : 52) * HOUR) };
  }
  const m = /^SG26(\d{6})$/.exec(roll);
  const i = m ? Number(m[1]) : 0;
  if (!m || i < 1 || person(i).dob !== dob) return miss();
  const kind = i % 4;
  if (kind === 0) return { state: 'NOT_RELEASED', message: 'Admit cards have not been released for this roll number yet.' };
  if (kind === 1) return { state: 'QUEUED', position: { ordinal: 52_000 + i, aheadOfYou: 31_400, runDone: 20_600 + i, runTotal: CARD.total, etaSeconds: 1310 }, message: 'Your admit card is waiting to be generated.' };
  const seat = mySeat();
  return { state: 'READY', version: 1, message: 'Your admit card is ready.', downloadUrl: `/api/v1/exams/${examId()}/cards/me/download`, centre: { ...seat.centre, district: seat.centre.district }, shift: seat.shift, seatNo: 100 + (i % 400), accommodations: { groundFloor: false, scribe: false }, issuedAt: iso(mockNow() - 30 * HOUR) };
}

reg('GET', '/api/v1/exams/:examId/cards/status', PUBLIC, (c) => cardStatus(c.query.get('rollNo') ?? '', c.query.get('dob') ?? ''));
reg('POST', '/api/v1/exams/:examId/cards/lookup', PUBLIC, (c) => {
  const b = c.body as { rollNo?: string; dob?: string };
  return cardStatus(String(b.rollNo ?? ''), String(b.dob ?? ''));
});
