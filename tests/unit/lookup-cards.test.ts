import { describe, expect, it } from 'vitest';
import { TokenConflictError, applyFact, derive, emptyCandidate, foldFacts, mergeRun } from '../../services/lookup/cardstate';
import type { CardFact, CardReason, IssuedFacts } from '../../services/lookup/cardstate';
import { buildCardStatus, buildVerifyBody } from '../../services/lookup/cardstatus';
import type { CardRowView, RunView } from '../../services/lookup/cardstatus';
import { cid, roll, tokenOf } from './lookup-fixtures';

const T = Date.parse('2026-12-05T04:30:00.000Z');
const N = 7;
const facts = (version: number, over: Partial<IssuedFacts> = {}): IssuedFacts => ({
  atMs: T + version * 1000,
  centre: { id: 'C-001', name: `College ${version}`, district: 'Tirupati', address: 'Main Rd' },
  shift: { id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' },
  seatNo: 10 * version,
  accommodations: { groundFloor: false, scribe: false },
  runId: 'run-1',
  photoVersion: 1,
  urgent: false,
  ...over,
});
const issued = (version: number, over: Partial<IssuedFacts> = {}): CardFact => ({ kind: 'issued', candidateId: cid(N), rollNo: roll(N), version, token: tokenOf(N, version), issued: facts(version, over) });
const invalidated = (version: number, reason: CardReason = 'SEAT_CHANGED', atMs = T + version * 1000 + 500): CardFact => ({
  kind: 'invalidated',
  candidateId: cid(N),
  rollNo: roll(N),
  version,
  token: tokenOf(N, version),
  invalidation: { atMs, reason },
});
const queued = (ordinal: number, atMs = T, runId = 'run-1'): CardFact => ({ kind: 'queued', candidateId: cid(N), rollNo: roll(N), queue: { atMs, runId, ordinal } });
const fold = (fs: CardFact[]) => derive(foldFacts(cid(N), roll(N), fs));
const statusOf = (fs: CardFact[], v: number) => fold(fs).versions.find((x) => x.version === v)?.status;

describe('lookup: card projection (pure)', () => {
  it('a plain history: issued -> ISSUED/VALID; invalidated -> REPLACED; reissued -> ISSUED again with the old token dead', () => {
    expect(fold([issued(1)]).current).toMatchObject({ state: 'ISSUED', version: 1, token: tokenOf(N, 1) });
    expect(fold([issued(1), invalidated(1)]).current).toMatchObject({ state: 'REPLACED', version: 1, reason: 'SEAT_CHANGED' });
    const d = fold([issued(1), invalidated(1), issued(2)]);
    expect(d.current).toMatchObject({ state: 'ISSUED', version: 2 });
    expect(d.versions.map((v) => v.status)).toEqual(['SUPERSEDED', 'VALID']);
  });

  it('invalidated BEFORE issued: the late card.issued cannot make the token valid again (tombstone)', () => {
    const inOrder = fold([issued(1), invalidated(1)]);
    const reversed = fold([invalidated(1), issued(1)]);
    expect(statusOf([invalidated(1), issued(1)], 1)).toBe('SUPERSEDED');
    expect(reversed).toEqual(inOrder);
    // while only the tombstone exists the token is already invalid, with no centre/shift known yet
    const only = fold([invalidated(1)]);
    expect(only.versions[0]).toMatchObject({ status: 'SUPERSEDED', issued: null });
    expect(only.current).toMatchObject({ state: 'REPLACED', centre: null });
  });

  it('withdrawal outranks every other reason and is final for that token', () => {
    expect(statusOf([issued(1), invalidated(1, 'WITHDRAWN')], 1)).toBe('WITHDRAWN');
    expect(fold([issued(1), invalidated(1, 'WITHDRAWN')]).current.state).toBe('WITHDRAWN');
    // two different invalidations of the same token, either order: WITHDRAWN wins, earliest time is kept
    const a = fold([issued(1), invalidated(1, 'SEAT_CHANGED', T + 5000), invalidated(1, 'WITHDRAWN', T + 9000)]);
    const b = fold([invalidated(1, 'WITHDRAWN', T + 9000), issued(1), invalidated(1, 'SEAT_CHANGED', T + 5000)]);
    expect(a).toEqual(b);
    expect(a.versions[0]).toMatchObject({ status: 'WITHDRAWN', reason: 'WITHDRAWN', invalidatedAtMs: T + 5000 });
  });

  it('an OLDER version arriving after a newer one never overwrites it (and is itself already superseded)', () => {
    const d = fold([issued(2), issued(1)]);
    expect(d.current).toMatchObject({ state: 'ISSUED', version: 2 });
    expect(d.versions.map((v) => [v.version, v.status])).toEqual([[1, 'SUPERSEDED'], [2, 'VALID']]);
    // even an explicit "valid-looking" old card without any invalidation event is superseded by the newer version
    expect(statusOf([issued(1), issued(2)], 1)).toBe('SUPERSEDED');
  });

  it('a newer version that is itself only a tombstone supersedes the older ones', () => {
    const d = fold([issued(1), invalidated(2)]);
    expect(d.versions.map((v) => [v.version, v.status])).toEqual([[1, 'SUPERSEDED'], [2, 'SUPERSEDED']]);
    expect(d.current).toMatchObject({ state: 'REPLACED', version: 2 });
  });

  it('is idempotent: any event applied again changes nothing', () => {
    const all = [issued(1), invalidated(1), issued(2), queued(5)];
    const once = fold(all);
    expect(fold([...all, ...all, ...all])).toEqual(once);
  });

  it('is commutative: every permutation of the same events gives the same state', () => {
    const all = [issued(1), invalidated(1, 'PHOTO_UPDATED'), issued(2), invalidated(2, 'SEAT_CHANGED'), issued(3), queued(9), queued(4, T + 5000, 'run-2')];
    const want = fold(all);
    const perms = [[...all].reverse(), [all[4]!, all[2]!, all[0]!, all[6]!, all[1]!, all[3]!, all[5]!], [all[3]!, all[1]!, all[5]!, all[0]!, all[2]!, all[4]!, all[6]!]];
    for (const p of perms) expect(fold(p)).toEqual(want);
    expect(want.current).toMatchObject({ state: 'ISSUED', version: 3 });
  });

  it('two different tokens for the same candidate and version are a producer bug, not silently merged', () => {
    const clash: CardFact = { ...(issued(1) as Extract<CardFact, { kind: 'issued' }>), token: tokenOf(N, 2) };
    expect(() => applyFact(applyFact(emptyCandidate(cid(N), roll(N)), issued(1)), clash)).toThrow(TokenConflictError);
  });

  it('keeps the latest queue fact and never lets a queue event downgrade an issued card', () => {
    expect(fold([queued(50)]).current).toMatchObject({ state: 'QUEUED', version: 0, ordinal: 50, runId: 'run-1' });
    const d = fold([issued(1), queued(50), queued(3, T + 9_000, 'run-2')]);
    expect(d.current).toMatchObject({ state: 'ISSUED', version: 1, ordinal: 3, runId: 'run-2' });
    expect(fold([queued(3, T + 9_000, 'run-2'), queued(50), issued(1)])).toEqual(d);
  });

  it('merges an earlier duplicate issue deterministically (earliest issue time wins)', () => {
    const a = fold([issued(1, { atMs: T + 9000 }), issued(1, { atMs: T + 1000 })]);
    const b = fold([issued(1, { atMs: T + 1000 }), issued(1, { atMs: T + 9000 })]);
    expect(a).toEqual(b);
    expect(a.versions[0]!.issuedAtMs).toBe(T + 1000);
  });
});

describe('lookup: card run progress merge', () => {
  const r = (done: number, state: 'RUNNING' | 'COMPLETED' = 'RUNNING', rate: number | null = 10, total = 100, failed = 0) => ({ total, done, failed, ratePerSec: rate, state });
  it('counters only grow and COMPLETED is final: a late old snapshot cannot move a run backwards', () => {
    const a = mergeRun(null, r(40));
    const b = mergeRun(a, r(90, 'COMPLETED', null));
    expect(b).toMatchObject({ done: 90, state: 'COMPLETED' });
    expect(mergeRun(b, r(10))).toMatchObject({ done: 90, state: 'COMPLETED' });
  });
  it('takes the rate from the freshest snapshot only', () => {
    const a = mergeRun(null, r(40, 'RUNNING', 10));
    expect(mergeRun(a, r(20, 'RUNNING', 999)).ratePerSec).toBe(10);
    expect(mergeRun(a, r(60, 'RUNNING', 25)).ratePerSec).toBe(25);
  });
});

describe('lookup: admit card status for candidates', () => {
  const base: CardRowView = { state: 'ISSUED', version: 2, token: 'synthetic-card-token', ordinal: null, runId: null, queuedAtMs: null, centre: { id: 'C-001', name: 'Govt College', district: 'Tirupati' }, shift: { label: 'Shift 1', date: '2026-12-12', startTime: '09:00' }, seatNo: 55, accommodations: { groundFloor: true, scribe: false }, issuedAtMs: T, invalidatedAtMs: null, reason: null };
  const run: RunView = { total: 1000, done: 200, failed: 0, ratePerSec: 20, state: 'RUNNING' };

  it('no card yet -> NOT_RELEASED', () => {
    expect(buildCardStatus('e1', null, null, 'full').state).toBe('NOT_RELEASED');
  });

  it('READY exposes the QR with the download link and seat details only to the signed-in owner', () => {
    const s = buildCardStatus('e1', base, null, 'owner');
    expect(s).toMatchObject({ state: 'READY', version: 2, token: base.token, downloadUrl: '/api/v1/exams/e1/cards/me/download', seatNo: 55, accommodations: { groundFloor: true } });
    expect(s.centre?.name).toBe('Govt College');
    expect(buildCardStatus('e1', base, null, 'full')).not.toHaveProperty('token');
    expect(buildCardStatus('e1', { ...base, state: 'REPLACED' }, null, 'owner')).not.toHaveProperty('token');
  });

  it('a roll number alone never reveals where the candidate sits', () => {
    const s = buildCardStatus('e1', base, null, 'public');
    expect(s).toMatchObject({ state: 'READY', version: 2 });
    expect(s).not.toHaveProperty('centre');
    expect(s).not.toHaveProperty('shift');
    expect(s).not.toHaveProperty('seatNo');
    expect(s).not.toHaveProperty('downloadUrl');
  });

  it('QUEUED shows position, people ahead and an ETA: aheadOfYou = max(0, ordinal - done), eta = ceil(ahead / max(rate, 1))', () => {
    const q: CardRowView = { ...base, state: 'QUEUED', version: 0, ordinal: 1000, runId: 'r', queuedAtMs: T, seatNo: null, centre: null, shift: null, accommodations: null, issuedAtMs: null };
    const s = buildCardStatus('e1', q, run, 'full');
    expect(s.state).toBe('QUEUED');
    expect(s.position).toEqual({ ordinal: 1000, aheadOfYou: 800, runDone: 200, runTotal: 1000, etaSeconds: 40 });
    expect(buildCardStatus('e1', q, { ...run, ratePerSec: 0 }, 'full').position?.etaSeconds).toBe(800); // rate floor of 1/s
  });

  it('GENERATING once the run has reached the candidate\'s slot', () => {
    const q: CardRowView = { ...base, state: 'QUEUED', version: 0, ordinal: 150, runId: 'r', queuedAtMs: T };
    const s = buildCardStatus('e1', q, run, 'full');
    expect(s.state).toBe('GENERATING');
    expect(s.position?.aheadOfYou).toBe(0);
  });

  it('REPLACED says the old card is dead; WITHDRAWN is reported as not released with a reason', () => {
    const rep = buildCardStatus('e1', { ...base, state: 'REPLACED', invalidatedAtMs: T + 1, reason: 'SEAT_CHANGED' }, null, 'full');
    expect(rep).toMatchObject({ state: 'REPLACED', version: 2, reason: 'SEAT_CHANGED' });
    expect(rep.message).toContain('no longer valid');
    expect(rep).not.toHaveProperty('seatNo'); // the old seat is not shown for a dead card
    const w = buildCardStatus('e1', { ...base, state: 'WITHDRAWN', invalidatedAtMs: T + 1, reason: 'WITHDRAWN' }, null, 'full');
    expect(w).toMatchObject({ state: 'NOT_RELEASED', reason: 'APPLICATION_WITHDRAWN' });
  });

  it('a queue position older than the invalidation is not shown for a replaced card', () => {
    const old = buildCardStatus('e1', { ...base, state: 'REPLACED', ordinal: 5, runId: 'r', queuedAtMs: T, invalidatedAtMs: T + 10_000, reason: 'PHOTO_UPDATED' }, run, 'full');
    expect(old.position).toBeUndefined();
    const fresh = buildCardStatus('e1', { ...base, state: 'REPLACED', ordinal: 5, runId: 'r', queuedAtMs: T + 20_000, invalidatedAtMs: T + 10_000, reason: 'PHOTO_UPDATED' }, run, 'full');
    expect(fresh.position?.ordinal).toBe(5);
  });
});

describe('lookup: QR verification body', () => {
  const row = { version: 2, status: 'VALID' as const, issuedAtMs: T, invalidatedAtMs: null, supersededAtMs: null, reason: null, centreName: 'Govt College', district: 'Tirupati', shiftLabel: 'Shift 1', shiftDate: '2026-12-12', shiftStart: '09:00' };

  it('VALID shows where and when, and nothing personal', () => {
    const b = buildVerifyBody(row, 'Saptagiri Recruitment 2026');
    expect(b).toEqual({ valid: true, status: 'VALID', cardVersion: 2, examName: 'Saptagiri Recruitment 2026', centre: { name: 'Govt College', district: 'Tirupati' }, shift: { label: 'Shift 1', date: '2026-12-12', startTime: '09:00' }, issuedAt: new Date(T).toISOString() });
    for (const forbidden of ['name', 'rollNo', 'candidateId', 'photo', 'dob']) expect(b).not.toHaveProperty(forbidden);
  });

  it('a replaced card is invalid, with when and why', () => {
    const b = buildVerifyBody({ ...row, status: 'SUPERSEDED', invalidatedAtMs: T + 5000, reason: 'SEAT_CHANGED' }, null);
    expect(b).toMatchObject({ valid: false, status: 'SUPERSEDED', reason: 'SEAT_CHANGED', invalidatedAt: new Date(T + 5000).toISOString() });
  });

  it('an implicitly superseded card (a newer version exists) reports REISSUED', () => {
    expect(buildVerifyBody({ ...row, status: 'SUPERSEDED', supersededAtMs: T + 9000 }, null)).toMatchObject({ valid: false, reason: 'REISSUED', invalidatedAt: new Date(T + 9000).toISOString() });
  });

  it('a tombstone (invalidated before issued) is invalid without centre or shift', () => {
    const b = buildVerifyBody({ ...row, status: 'SUPERSEDED', issuedAtMs: null, invalidatedAtMs: T, reason: 'WITHDRAWN', centreName: null, district: null, shiftLabel: null, shiftDate: null, shiftStart: null }, null);
    expect(b).toMatchObject({ valid: false });
    expect(b).not.toHaveProperty('centre');
    expect(b).not.toHaveProperty('shift');
  });
});
