import { describe, expect, it } from 'vitest';
import type { ResultRow } from '@ph/contracts';
import { enrichTimeline, explainCard } from '../../services/lookup/explain';
import type { TimelineRow } from '../../services/lookup/explain';
import { buildLookupBody, explainMarksChange, publicDocOf } from '../../services/lookup/resultdoc';
import type { VisibleEntry } from '../../services/lookup/resultdoc';
import { applyRevisionEvent, emptyRevision, readyTransitions, statusOfRevision } from '../../services/lookup/revisionmodel';
import type { RevisionEvent, RevisionHeader } from '../../services/lookup/revisionmodel';
import { mapTimeline } from '../../services/lookup/timelinemap';
import { T0, cardInvalidated, cardIssued, cid, env, invalidatedItem, issuedItem, resultRow, roll } from './lookup-fixtures';

const header = (count: number): RevisionHeader => ({ kind: 'INITIAL', publishAtMs: T0, count, digest: 'd' });
const rows = (...r: string[]): RevisionEvent => ({ type: 'rows', rolls: r });

describe('lookup: result revision lifecycle (reference model of the SQL)', () => {
  it('becomes READY exactly when header and exactly `count` distinct rows are known, whatever the order', () => {
    const events: RevisionEvent[] = [{ type: 'staged', header: header(3) }, rows('A', 'B'), rows('C')];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0]]) {
      let m = emptyRevision();
      for (const i of order) m = applyRevisionEvent(m, events[i]!);
      expect(statusOfRevision(m)).toBe('READY');
    }
  });

  it('counts reaching `count` is a single transition even when pages are duplicated and replayed', () => {
    const evs: RevisionEvent[] = [rows('A', 'B'), { type: 'staged', header: header(3) }, rows('A', 'B'), rows('C'), rows('C'), rows('A'), { type: 'staged', header: header(3) }];
    expect(readyTransitions(evs)).toBe(1);
  });

  it('rows arriving before the header never make a revision READY by themselves', () => {
    let m = applyRevisionEvent(emptyRevision(), rows('A', 'B', 'C'));
    expect(statusOfRevision(m)).toBe('STAGING');
    m = applyRevisionEvent(m, { type: 'staged', header: header(3) });
    expect(statusOfRevision(m)).toBe('READY');
  });

  it('WITHDRAWN is absorbing: later header or rows can never make it READY', () => {
    const evs: RevisionEvent[] = [{ type: 'withdrawn' }, { type: 'staged', header: header(1) }, rows('A')];
    let m = emptyRevision();
    for (const e of evs) m = applyRevisionEvent(m, e);
    expect(statusOfRevision(m)).toBe('WITHDRAWN');
    expect(readyTransitions(evs)).toBe(0);
  });

  it('too few rows keeps the revision STAGING (never served partial)', () => {
    let m = applyRevisionEvent(emptyRevision(), { type: 'staged', header: header(3) });
    m = applyRevisionEvent(m, rows('A', 'B'));
    expect(statusOfRevision(m)).toBe('STAGING');
  });

  it('a sealed header is not replaced by a different second one', () => {
    let m = applyRevisionEvent(emptyRevision(), { type: 'staged', header: header(3) });
    m = applyRevisionEvent(m, { type: 'staged', header: { ...header(99), publishAtMs: T0 - 1 } });
    expect(m.header).toEqual(header(3));
  });
});

describe('lookup: result documents', () => {
  const rev = (revision: number, publishAtMs: number, over: Record<string, unknown> = {}) => ({ revision, kind: revision === 1 ? ('INITIAL' as const) : ('CORRECTION' as const), status: 'READY' as const, publishAtMs, reason: revision === 1 ? 'Initial publication' : 'Answer key revised', keyVersion: revision, specVersion: 1, ...over });
  const doc = (n: number, over: Record<string, unknown> = {}) => publicDocOf(resultRow(n, over) as unknown as ResultRow);

  it('the public doc never carries the sheet image key or the candidate id', () => {
    const d = publicDocOf(resultRow(1) as unknown as ResultRow);
    expect(JSON.stringify(d)).not.toContain('sheets/1.png');
    expect(d).not.toHaveProperty('imageKey');
    expect(d).not.toHaveProperty('candidateId');
    expect(d.sheet).toBe(true);
    expect(d.marks).toEqual({ rawX100: 11_790, correct: 119, wrong: 1, blank: 29, normalisedX100: 11_990, shift: 1 });
  });

  it('a single revision: the document is that revision, history has one entry', () => {
    const body = buildLookupBody(roll(1), [{ rev: rev(1, T0), doc: doc(1) }]);
    expect(body).toMatchObject({ rollNo: roll(1), revision: 1, kind: 'INITIAL', publishedAt: new Date(T0).toISOString(), rank: 1, sheet: { available: true } });
    expect(body.revisions).toHaveLength(1);
    expect(JSON.stringify(body).length).toBeLessThan(2048); // responses stay under 2 KB
  });

  it('a correction: top-level fields come from the highest revision; history lists each revision with its own reason, marks, rank and change', () => {
    const change = { prevRevision: 1, prevRank: 5, prevNormalisedX100: 11_950, prevSelection: null };
    const explain = { prev: { keyVersion: 1, specVersion: 1, rawX100: 11_700, normalisedX100: 11_950 }, rawDeltaX100: 100, normalisedDeltaX100: 50, reasons: [{ q: 12, kind: 'ANSWER_CHANGED' as const, before: 'B', after: 'C', yourAnswer: 'C', deltaX100: 125 }], normalisation: null };
    const entries: VisibleEntry[] = [
      { rev: rev(2, T0 + 600_000), doc: doc(1, { rank: 3, normalisedX100: 12_000, change, explain, keyVersion: 2 }) },
      { rev: rev(1, T0), doc: doc(1) },
    ];
    const body = buildLookupBody(roll(1), entries);
    expect(body).toMatchObject({ revision: 2, kind: 'CORRECTION', keyVersion: 2, rank: 3, publishedAt: new Date(T0 + 600_000).toISOString() });
    expect(body.marks.normalisedX100).toBe(12_000);
    expect(body.revisions.map((r) => r.revision)).toEqual([1, 2]);
    expect(body.revisions[1]).toMatchObject({ reason: 'Answer key revised', rank: 3, change });
    expect(body.revisions[0]).toMatchObject({ reason: 'Initial publication', rank: 1, change: null });
    expect(body.explain?.reasons[0]).toMatchObject({ q: 12, before: 'B', after: 'C' });
  });

  it('explains the marks change in plain language, only from what is visible', () => {
    const explain = { prev: { keyVersion: 1, specVersion: 1, rawX100: 11_700, normalisedX100: 11_950 }, rawDeltaX100: 100, normalisedDeltaX100: 50, reasons: [{ q: 12, kind: 'ANSWER_CHANGED' as const, before: 'B', after: 'C', yourAnswer: 'C', deltaX100: 125 }], normalisation: null };
    const two: VisibleEntry[] = [
      { rev: rev(1, T0), doc: doc(1, { normalisedX100: 11_950 }) },
      { rev: rev(2, T0 + 1), doc: doc(1, { normalisedX100: 12_000, explain }) },
    ];
    const text = explainMarksChange(two)!;
    expect(text).toContain('119.50');
    expect(text).toContain('120.00');
    expect(text).toContain('Q12');
    expect(text).toContain('Answer key revised');
    expect(explainMarksChange(two.slice(0, 1))).toContain('Marks have not changed');
    expect(explainMarksChange([])).toBeNull();
  });
});

describe('lookup: timeline', () => {
  const names = (id: string) => ({ 'C-001': 'Govt College Tirupati', 'C-002': 'City College Nellore' })[id] ?? id;
  const src = (e: ReturnType<typeof env>) => ({ id: e.id, type: e.type, occurredAt: e.occurredAt, payload: e.payload });

  it('maps seat moves to a human title naming both seats', () => {
    const e = env('seat.assigned', 'x', {
      runId: 'r1',
      kind: 'CANCEL_MOVE',
      items: [{ candidateId: cid(1), rollNo: roll(1), centreId: 'C-002', shift: 2, seatNo: 55, ground: false, scribe: false, assignmentVersion: 2, fallback: false, previous: { centreId: 'C-001', shift: 1, seatNo: 12 } }],
    });
    const [t] = mapTimeline(src(e), names);
    expect(t).toMatchObject({ candidateId: cid(1), kind: 'SEAT_MOVED' });
    expect(t!.title).toBe('Seat moved from Govt College Tirupati (shift 1, seat 12) to City College Nellore (shift 2, seat 55)');
  });

  it('folds several objections of one candidate in one event into a single entry (idempotency key: event, candidate, kind)', () => {
    const e = env('objection.filed', 'x', { batchId: 'b1', items: [12, 45, 7].map((q) => ({ objectionId: `o${q}`, candidateId: cid(1), rollNo: roll(1), shift: 1, q, claimed: 'C' })) });
    const out = mapTimeline(src(e), names);
    expect(out).toHaveLength(1);
    expect(out[0]!.title).toBe('Objection filed for 3 questions: Q7, Q12, Q45');
  });

  it('keys events that only carry a roll number by roll, and exam-wide events by *', () => {
    const unreadable = mapTimeline(src(env('sheet.unreadable', 'x', { sheetId: 's1', rollNo: roll(9), reviewId: 'rv', reason: 'smudged' })), names);
    expect(unreadable[0]!.candidateId).toBe(`roll:${roll(9)}`);
    const pub = mapTimeline(src(env('result.published', 'x', { revision: 2, kind: 'CORRECTION', publishAt: 'a', publishedAt: new Date(T0).toISOString(), count: 5, digest: 'd', reason: 'key revised', changedCount: 3 })), names);
    expect(pub[0]).toMatchObject({ candidateId: '*', kind: 'RESULT_PUBLISHED' });
  });

  it('never copies answers, sheet image keys or contact data into the timeline', () => {
    const e = env('sheet.read', 'x', { sheetId: 's1', candidateId: cid(1), rollNo: roll(1), shift: 1, responses: 'ABCD'.repeat(37), imageKey: 'sheets/secret.png', imageSha256: 'abc', readBy: 'OMR', hubId: 'h1', reviewId: null });
    const json = JSON.stringify(mapTimeline(src(e), names));
    expect(json).not.toContain('ABCDABCD');
    expect(json).not.toContain('secret.png');
  });

  it('read-time enrichment words a reissue as "seat moved from X to Y" or "photo updated", independent of projection order', () => {
    const issued1 = mapTimeline(src(cardIssued('x', [issuedItem(1, 1)])), names)[0]!;
    const issued2 = mapTimeline(src(cardIssued('x', [issuedItem(1, 2)])), names)[0]!;
    const inv1 = mapTimeline(src(cardInvalidated('x', [invalidatedItem(1, 1, 'SEAT_CHANGED')])), names)[0]!;
    const row = (t: (typeof issued1), at: number): TimelineRow => ({ at: new Date(at).toISOString(), kind: t.kind, title: t.title, detail: t.detail });
    const rows = [row(issued2, T0 + 3), row(inv1, T0 + 2), row(issued1, T0 + 1)];
    const out = enrichTimeline(rows);
    expect(out.find((r) => r.detail.version === 2 && r.kind === 'CARD_ISSUED')!.title).toMatch(/^Admit card v2 issued – seat moved from Govt College 1.*to Govt College 2/);
    expect(out.find((r) => r.detail.version === 1 && r.kind === 'CARD_ISSUED')!.title).toBe(issued1.title);

    const same = mapTimeline(src(cardIssued('x', [issuedItem(1, 2, { centre: issuedItem(1, 1).centre, seatNo: issuedItem(1, 1).seatNo })])), names)[0]!;
    const photoInv = mapTimeline(src(cardInvalidated('x', [invalidatedItem(1, 1, 'PHOTO_UPDATED')])), names)[0]!;
    const out2 = enrichTimeline([row(issued1, T0 + 1), row(photoInv, T0 + 2), row(same, T0 + 3)]);
    expect(out2[2]!.title).toBe('Admit card v2 issued – photo updated');
  });
});

describe('lookup: plain-language admit card answers', () => {
  const cur = { state: 'ISSUED' as const, version: 2, token: 'synthetic-card-token', ordinal: null, runId: null, queuedAtMs: null, centre: { name: 'Govt College', district: 'Tirupati' }, shift: { label: 'Shift 2', date: '2026-12-12', startTime: '14:30' }, seatNo: 55, accommodations: null, issuedAtMs: T0, invalidatedAtMs: null, reason: null };
  it('summarises the valid card and the replaced one', () => {
    const text = explainCard(cur, [{ version: 1, status: 'SUPERSEDED', reason: 'SEAT_CHANGED', invalidatedAtMs: T0, centreName: 'Old College', seatNo: 12 }, { version: 2, status: 'VALID', reason: null, invalidatedAtMs: null, centreName: 'Govt College', seatNo: 55 }], null);
    expect(text).toContain('v2 is ready and valid');
    expect(text).toContain('Govt College, Tirupati');
    expect(text).toContain('seat 55');
    expect(text).toContain('v1 was replaced');
    expect(text).toContain('Old College');
  });
  it('says there is no card when nothing is known', () => {
    expect(explainCard(null, [], null)).toContain('No admit card');
  });
});
