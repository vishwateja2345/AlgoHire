/* Public and identity endpoints: config, auth, exams, results gate + lookup, admit-card verification. */
import { DEPARTMENT_NAMES, districtName } from '../reference';
import { ANY, DAY, HOUR, PUBLIC, Reply, bad, between, created, err, hex, ist, iso, mintToken, mockNow, pickFrom, reg, rng, scn, uuidFrom } from './core';
import { W, ceilMinute, setStage, startSession } from './state';
import { ACCOUNTS, DEFAULT_EXAM, EXAMS, ME, SHIFT_DEFS, T0, centres, examById, person } from './world';
import type { MockExam } from './world';

/* ------------------------------------------------------------------ config & auth */
reg('GET', '/api/v1/config', PUBLIC, () => ({
  demoMode: true,
  chaosEnabled: true,
  publicBaseUrl: location.origin,
  retry: { tiersMs: [1000, 5000, 20000, 60000, 300000], maxAttempts: 8 },
}));

reg('GET', '/api/v1/auth/demo-accounts', PUBLIC, () => ACCOUNTS.map(({ role, email, password, note }) => ({ role, email, password, note })));

reg('POST', '/api/v1/auth/login', PUBLIC, (c) => {
  const { email, password } = c.body as { email?: string; password?: string };
  const a = ACCOUNTS.find((x) => x.email.toLowerCase() === String(email ?? '').toLowerCase().trim() && x.password === password);
  const reg2 = W.signedUpAs && W.signedUpAs.email.toLowerCase() === String(email ?? '').toLowerCase().trim();
  if (!a && !reg2) throw err(401, 'INVALID_CREDENTIALS', 'That email and password do not match.');
  if (a) {
    if (a.role === 'candidate') startSession('demo');
    const token = mintToken({ sub: a.sub, role: a.role, name: a.name, deptId: a.deptId, hubId: a.hubId, centreId: a.centreId });
    return { token, user: { id: a.sub, role: a.role, name: a.name, deptId: a.deptId, hubId: a.hubId, centreId: a.centreId } };
  }
  const w = W.signedUpAs!;
  return { token: mintToken({ sub: w.sub, role: 'candidate', name: w.name }), user: { id: w.sub, role: 'candidate', name: w.name } };
});

reg('POST', '/api/v1/auth/register', PUBLIC, (c) => {
  const b = c.body as { email?: string; phone?: string; password?: string; name?: string };
  if (!b.name || !b.email || !b.password || b.password.length < 8) throw bad('name, email and a password of at least 8 characters are required');
  if (ACCOUNTS.some((a) => a.email === b.email!.toLowerCase()) || b.email.toLowerCase().startsWith('taken@')) throw err(409, 'EMAIL_TAKEN', 'An account with this email already exists. Sign in instead.');
  const sub = uuidFrom(`reg:${b.email.toLowerCase()}`);
  startSession('registered', { sub, name: b.name, email: b.email });
  return created({ user: { id: sub, role: 'candidate', name: b.name }, token: mintToken({ sub, role: 'candidate', name: b.name }) });
});

reg('GET', '/api/v1/auth/me', ANY, (c) => ({ id: c.session!.sub, role: c.session!.role, name: c.session!.name }));

/* ------------------------------------------------------------------ exams */
const examView = (e: MockExam) => ({
  id: e.id,
  name: e.name,
  shortName: e.shortName,
  year: e.year,
  createdAt: new Date(T0 - 60 * DAY).toISOString(),
  config: {
    shifts: e.shifts,
    applicationOpensAt: e.applicationOpensAt,
    applicationClosesAt: e.applicationClosesAt,
    feePaise: e.feePaise,
    objectionFeePaise: e.objectionFeePaise,
    questionsPerShift: e.questionsPerShift,
    options: e.options,
    marking: e.marking,
  },
});

reg('GET', '/api/v1/exams', PUBLIC, () => ({ exams: EXAMS.map(examView) }));
reg('GET', '/api/v1/exams/:examId', PUBLIC, (c) => {
  const e = examById(c.params.examId!);
  if (!e) throw err(404, 'NOT_FOUND', 'no such exam');
  return examView(e);
});
reg('POST', '/api/v1/exams', ['admin'], (c) => {
  const b = c.body as { id?: string; name?: string; shortName?: string; year?: number; examDate?: string; feePaise?: number; objectionFeePaise?: number };
  if (!b.name || !b.shortName) throw bad('name and shortName are required');
  const id = b.id ?? `${b.shortName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${hex(rng(b.name), 4)}`;
  if (examById(id)) throw err(409, 'EXAM_EXISTS', `exam ${id} already exists`);
  const d = b.examDate ?? '2026-12-12';
  const next = new Date(ist(d, '12:00') + DAY + 5.5 * HOUR).toISOString().slice(0, 10);
  const shifts = [
    { id: 1, label: 'Shift 1', date: d, startTime: '09:30', endTime: '12:30' },
    { id: 2, label: 'Shift 2', date: d, startTime: '14:30', endTime: '17:30' },
    { id: 3, label: 'Shift 3', date: next, startTime: '09:30', endTime: '12:30' },
  ];
  const e: MockExam = {
    id,
    name: b.name,
    shortName: b.shortName,
    year: b.year ?? Number(d.slice(0, 4)),
    shifts,
    applicationOpensAt: iso(),
    applicationClosesAt: new Date(ist(d, '00:00') - 30 * DAY).toISOString(),
    feePaise: b.feePaise ?? 50_000,
    objectionFeePaise: b.objectionFeePaise ?? 10_000,
    questionsPerShift: 150,
    options: ['A', 'B', 'C', 'D'],
    marking: { correct: 100, wrong: -25, blank: 0 },
  };
  EXAMS.push(e);
  return created({ id, name: e.name, shortName: e.shortName });
});

/* ------------------------------------------------------------------ the results gate */
const dayIst = (ms: number): string => new Date(ms + 5.5 * HOUR).toISOString().slice(0, 10);
export const PUBLISHED_REV1 = ist(dayIst(T0), '11:00') - DAY;
export const PUBLISHED_REV2 = T0 - 2 * HOUR;

export interface Gate {
  state: 'NOT_ANNOUNCED' | 'ANNOUNCED' | 'LIVE';
  publishAt?: string;
  revision?: number;
  publishedAt?: string;
}
export function gate(): Gate {
  const now = mockNow();
  switch (scn.results) {
    case 'not':
      return { state: 'NOT_ANNOUNCED' };
    case 'announced':
      if (now >= W.publishAt) return { state: 'LIVE', revision: 1, publishAt: iso(W.publishAt), publishedAt: iso(W.publishAt) };
      return { state: 'ANNOUNCED', publishAt: iso(W.publishAt) };
    case 'live':
      return { state: 'LIVE', revision: 1, publishAt: iso(PUBLISHED_REV1), publishedAt: iso(PUBLISHED_REV1) };
    default:
      return { state: 'LIVE', revision: 2, publishAt: iso(PUBLISHED_REV1), publishedAt: iso(PUBLISHED_REV2) };
  }
}
export const publishedAtOf = (rev: number): number => (rev === 1 ? (scn.results === 'announced' ? W.publishAt : PUBLISHED_REV1) : PUBLISHED_REV2);

reg('GET', '/api/v1/exams/:examId/results/status', PUBLIC, () => gate());

const EXPLAIN_ME = {
  prev: { keyVersion: 2, specVersion: 1, rawX100: 11750, normalisedX100: 11920 },
  rawDeltaX100: 350,
  normalisedDeltaX100: 397,
  reasons: [
    { q: 17, kind: 'ANSWER_CHANGED', before: 'B', after: 'C', yourAnswer: 'C', deltaX100: 125 },
    { q: 88, kind: 'DROPPED', before: 'D', after: '!', yourAnswer: '-', deltaX100: 100 },
    { q: 103, kind: 'ALTERNATE_ACCEPTED', before: 'A', after: 'AC', yourAnswer: 'C', deltaX100: 125 },
  ],
  normalisation: { shift: 2, prevShiftMean: 74.2, prevShiftSd: 21.1, shiftMean: 74.65, shiftSd: 21.04, prevOverallMean: 76.32, prevOverallSd: 21.35, overallMean: 76.4, overallSd: 21.31 },
};
const SEL = { deptId: 'dept-04', postId: 'dept-04-P1', postTitle: `${DEPARTMENT_NAMES[3]} · Post 1` };

export function resultDocFor(roll: string, name: string, isMe: boolean) {
  const rev = gate().revision ?? 1;
  const r = rng(`marks:${roll}`);
  if (isMe) {
    const rev1 = { revision: 1, publishedAt: iso(publishedAtOf(1)), reason: 'Initial publication', normalisedX100: 11920, rank: 4210, selection: null, change: null, explain: null };
    const rev2 = {
      revision: 2,
      publishedAt: iso(PUBLISHED_REV2),
      reason: 'Answer key corrected after expert review (Q17, Q88, Q103); shift 2 normalisation recomputed.',
      normalisedX100: 12317,
      rank: 3987,
      selection: SEL,
      change: { prevRevision: 1, prevRank: 4210, prevNormalisedX100: 11920, prevSelection: null },
      explain: EXPLAIN_ME,
    };
    const cur = rev === 2 ? rev2 : rev1;
    return {
      rollNo: roll,
      name,
      revision: rev,
      publishedAt: cur.publishedAt,
      kind: rev === 2 ? 'CORRECTION' : 'INITIAL',
      keyVersion: rev === 2 ? 3 : 2,
      specVersion: rev === 2 ? 2 : 1,
      marks: rev === 2 ? { rawX100: 12100, correct: 124, wrong: 12, blank: 14, normalisedX100: 12317, shift: 2 } : { rawX100: 11750, correct: 121, wrong: 14, blank: 15, normalisedX100: 11920, shift: 2 },
      rank: cur.rank,
      selection: cur.selection,
      revisions: rev === 2 ? [rev2, rev1] : [rev1],
      explain: cur.explain,
      sheet: { available: true },
    };
  }
  const correct = between(r, 55, 138);
  const wrong = between(r, 4, Math.min(45, 150 - correct));
  const blank = 150 - correct - wrong;
  const raw = correct * 100 - wrong * 25;
  const norm = raw + between(r, -180, 260);
  const rank = Math.max(1, Math.round(((15000 - norm) / 15000) ** 2.2 * 900_000));
  return {
    rollNo: roll,
    name,
    revision: 1,
    publishedAt: iso(publishedAtOf(1)),
    kind: 'INITIAL',
    keyVersion: 2,
    specVersion: 1,
    marks: { rawX100: raw, correct, wrong, blank, normalisedX100: norm, shift: between(r, 1, 3) },
    rank,
    selection: rank <= 3200 ? { deptId: `dept-${String(1 + (rank % 40)).padStart(2, '0')}`, postId: `dept-${String(1 + (rank % 40)).padStart(2, '0')}-P${1 + (rank % 2)}`, postTitle: `${DEPARTMENT_NAMES[rank % 40]} · Post ${1 + (rank % 2)}` } : null,
    revisions: [{ revision: 1, publishedAt: iso(publishedAtOf(1)), reason: 'Initial publication', normalisedX100: norm, rank, selection: null, change: null }],
    explain: null,
    sheet: { available: true },
  };
}

function requireLive(): void {
  const g = gate();
  if (g.state !== 'LIVE') throw err(425, 'NOT_YET_PUBLISHED', 'Results are not published yet.', g.publishAt ? { publishAt: g.publishAt } : undefined);
}

reg('POST', '/api/v1/exams/:examId/results/lookup', PUBLIC, (c) => {
  const b = c.body as { rollNo?: string; dob?: string };
  requireLive();
  const roll = String(b.rollNo ?? '').trim().toUpperCase();
  if (roll === ME.rollNo && b.dob === ME.dob) return resultDocFor(roll, ME.name, true);
  const m = /^SG26(\d{6})$/.exec(roll);
  if (m) {
    const p = person(Number(m[1]));
    if (p.dob === b.dob && Number(m[1]) > 0) return resultDocFor(roll, p.name, false);
  }
  throw err(404, 'NOT_FOUND', 'No record matches that roll number and date of birth.');
});

reg('GET', '/api/v1/exams/:examId/results/me', ['candidate'], () => {
  requireLive();
  return resultDocFor(ME.rollNo, ME.name, true);
});

/* ------------------------------------------------------------------ admit-card verification (public, from the QR) */
export function cardToken(version: number): string {
  return `${hex(rng(`ctok:${version}`), 22)}.${hex(rng(`csig:${version}`), 14)}`;
}

reg('GET', '/api/v1/verify/:token', PUBLIC, (c) => {
  const t = c.params.token!;
  const low = t.toLowerCase();
  const base = (cv: number, ci: number) => {
    const ce = centres()[ci]!;
    const sh = SHIFT_DEFS[1]!;
    return { cardVersion: cv, examName: DEFAULT_EXAM.name, centre: { name: ce.name, district: ce.district }, shift: { label: sh.label, date: sh.date, startTime: sh.startTime }, issuedAt: new Date(T0 - 2 * DAY).toISOString() };
  };
  let kind: string;
  if (low.startsWith('valid') || t === cardToken(W.cardVersion)) kind = 'VALID';
  else if (low.startsWith('replaced') || low.startsWith('seat') || t === cardToken(W.cardVersion - 1)) kind = 'SEAT';
  else if (low.startsWith('photo')) kind = 'PHOTO';
  else if (low.startsWith('withdrawn')) kind = 'WITHDRAWN';
  else if (low.startsWith('unknown')) kind = 'UNKNOWN';
  else kind = pickFrom(rng(t), ['VALID', 'VALID', 'SEAT', 'PHOTO', 'WITHDRAWN', 'UNKNOWN']);
  if (kind === 'VALID') return { valid: true, status: 'VALID', ...base(W.cardVersion, 0 + W.centreIdx) };
  if (kind === 'UNKNOWN') return { valid: false, status: 'UNKNOWN' };
  if (kind === 'WITHDRAWN') return { valid: false, status: 'WITHDRAWN', ...base(1, 3), invalidatedAt: new Date(T0 - 6 * HOUR).toISOString(), reason: 'WITHDRAWN' };
  return { valid: false, status: 'SUPERSEDED', ...base(1, 3), invalidatedAt: new Date(T0 - 3 * HOUR).toISOString(), reason: kind === 'SEAT' ? 'SEAT_CHANGED' : 'PHOTO_UPDATED' };
});

export { districtName, ceilMinute, setStage, Reply };
