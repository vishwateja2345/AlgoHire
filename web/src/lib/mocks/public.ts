/* Public and identity endpoints: config, auth, exams. (The results gate, lookups and QR verification are in results.ts.) */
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
  now: new Date(mockNow()).toISOString(),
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

/* The results gate, result documents, statistics, notices and QR verification live in results.ts; portal.ts still imports them from here. */
export { PUBLISHED_REV1, PUBLISHED_REV2, cardToken, gate, publishedAtOf, resultDocFor } from './results';
export type { Gate } from './results';

export { districtName, ceilMinute, setStage, Reply };
