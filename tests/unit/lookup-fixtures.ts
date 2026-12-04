import { randomUUID } from 'node:crypto';
import type { Envelope, PayloadInput } from '@ph/contracts';
import { mintToken } from '../../services/lookup/tokens';

/** Shared builders for the lookup tests: valid event payloads (they pass the contracts' zod schemas) and envelopes. */
export const SECRET = 'test-qr-secret';
export const T0 = Date.parse('2026-12-05T04:30:00.000Z');
export const iso = (ms: number): string => new Date(ms).toISOString();

export const cid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
export const roll = (n: number): string => `SG26${String(n).padStart(6, '0')}`;
export const dobOf = (n: number): string => `199${n % 10}-0${(n % 9) + 1}-1${n % 9}`;
export const tokenOf = (n: number, version: number): string => mintToken(SECRET, cid(n), version);

export const centre = (k = 1) => ({ id: `C-00${k}`, name: `Govt College ${k}`, district: 'Tirupati', address: 'Main Rd' });
export const shiftInfo = (id = 1) => ({ id, label: `Shift ${id}`, date: '2026-12-12', startTime: '09:00', endTime: '12:00' });

export function issuedItem(n: number, version: number, over: Record<string, unknown> = {}) {
  return {
    candidateId: cid(n),
    rollNo: roll(n),
    version,
    token: tokenOf(n, version),
    objectKey: `cards/${n}/v${version}.pdf`,
    runId: 'run-1',
    centre: centre(version),
    shift: shiftInfo(1),
    seatNo: 100 + version,
    accommodations: { groundFloor: false, scribe: false },
    photoVersion: 1,
    urgent: false,
    issuedAt: iso(T0 + version * 60_000),
    ...over,
  };
}

export type InvalidationReason = 'SEAT_CHANGED' | 'PHOTO_UPDATED' | 'WITHDRAWN' | 'REISSUED';
export const invalidatedItem = (n: number, version: number, reason: InvalidationReason = 'SEAT_CHANGED', atMs = T0 + version * 60_000 + 30_000) => ({
  candidateId: cid(n),
  rollNo: roll(n),
  version,
  token: tokenOf(n, version),
  reason,
  invalidatedAt: iso(atMs),
});

export function env<T extends string>(type: T, examId: string, payload: unknown, occurredAt: string = iso(T0), id: string = randomUUID()): Envelope {
  return { id, type, version: 1, examId, occurredAt, producer: 'test', traceId: 'trace-' + id.slice(0, 8), causationId: null, key: null, payload };
}

export const cardIssued = (examId: string, items: ReturnType<typeof issuedItem>[], id?: string) => env('card.issued', examId, { items } satisfies PayloadInput<'card.issued'>, iso(T0), id);
export const cardInvalidated = (examId: string, items: ReturnType<typeof invalidatedItem>[], id?: string) => env('card.invalidated', examId, { items } satisfies PayloadInput<'card.invalidated'>, iso(T0), id);
export const cardQueued = (examId: string, runId: string, items: Array<{ n: number; ordinal: number }>, at = iso(T0), id?: string) =>
  env('card.queued', examId, { runId, items: items.map((i) => ({ candidateId: cid(i.n), rollNo: roll(i.n), ordinal: i.ordinal })) }, at, id);
export const runProgress = (examId: string, runId: string, total: number, done: number, state: 'RUNNING' | 'COMPLETED' = 'RUNNING', ratePerSec = 10, failed = 0) =>
  env('cards.run_progress', examId, { runId, total, done, failed, ratePerSec, state });

export const completed = (examId: string, ns: number[]) =>
  env('application.completed', examId, {
    items: ns.map((n) => ({
      candidateId: cid(n),
      rollNo: roll(n),
      name: `Candidate Number${n}`,
      dob: `199${n % 10}-0${(n % 9) + 1}-1${n % 9}`,
      phone: '9999999999',
      email: `c${n}@example.org`,
      category: 'GEN',
      needs: { groundFloor: false, scribe: false },
      districtPrefs: ['D01'],
      postPrefs: [],
      submittedAt: iso(T0 - 86_400_000),
      photo: { key: `photos/${n}`, version: 1, sha256: 'x' },
      waived: false,
    })),
  } satisfies PayloadInput<'application.completed'>);

/** A result row as the results service emits it. */
export function resultRow(n: number, over: Record<string, unknown> = {}) {
  return {
    candidateId: cid(n),
    rollNo: roll(n),
    name: `Candidate Number${n}`,
    shift: 1,
    rank: n,
    position: n,
    normalisedX100: 12_000 - n * 10,
    rawX100: 11_800 - n * 10,
    correct: 120 - (n % 20),
    wrong: n % 7,
    blank: 150 - 120 - (n % 7),
    sheetId: `sheet-${n}`,
    imageKey: `sheets/${n}.png`,
    keyVersion: 1,
    specVersion: 1,
    selection: n % 3 === 0 ? { deptId: 'dept-01', postId: 'dept-01-P1', postTitle: 'Junior Assistant' } : null,
    change: null,
    explain: null,
    ...over,
  };
}

export const staged = (examId: string, revision: number, count: number, publishAtMs: number, over: Record<string, unknown> = {}) =>
  env('result.revision_staged', examId, {
    revision,
    previousRevision: revision > 1 ? revision - 1 : null,
    kind: revision > 1 ? 'CORRECTION' : 'INITIAL',
    publishAt: iso(publishAtMs),
    normRunId: `norm-${revision}`,
    keyVersion: revision,
    specVersion: 1,
    count,
    digest: `digest-${revision}`,
    reason: revision > 1 ? 'Answer key revised' : 'Initial publication',
    changedCount: revision > 1 ? 3 : 0,
    ...over,
  });

export const rowsEvent = (examId: string, revision: number, ns: number[], page = 0, over: Record<string, unknown> = {}, id?: string) =>
  env('result.rows', examId, { revision, page, items: ns.map((n) => resultRow(n, { keyVersion: revision, ...over })) }, iso(T0), id);

export const withdrawn = (examId: string, revision: number, reason = 'wrong normalisation spec') => env('result.revision_withdrawn', examId, { revision, reason });

export const published = (examId: string, revision: number, publishAtMs: number, publishedAtMs = publishAtMs + 2_000, count = 0) =>
  env('result.published', examId, { revision, kind: revision > 1 ? 'CORRECTION' : 'INITIAL', publishAt: iso(publishAtMs), publishedAt: iso(publishedAtMs), count, digest: `digest-${revision}`, reason: 'go live', changedCount: 0 });
