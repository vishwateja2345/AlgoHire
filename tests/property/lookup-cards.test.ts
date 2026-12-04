import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { QUEUES } from '@ph/contracts';
import { Rng } from '@ph/kernel';
import { derive, foldFacts } from '../../services/lookup/cardstate';
import type { CardFact } from '../../services/lookup/cardstate';
import { lookupInvariants } from '../../services/lookup/invariants';
import { T0, cardInvalidated, cardIssued, cardQueued, cid, invalidatedItem, issuedItem, roll, tokenOf } from '../unit/lookup-fixtures';
import { startHarness } from '../integration/lookup-harness';
import type { Harness } from '../integration/lookup-harness';

/** One step of the true history, with the order in which it really happened (the array index). */
type Step =
  | { kind: 'issued'; n: number; version: number; at: number }
  | { kind: 'invalidated'; n: number; version: number; at: number; reason: 'SEAT_CHANGED' | 'PHOTO_UPDATED' | 'WITHDRAWN' }
  | { kind: 'queued'; n: number; at: number; runId: string; ordinal: number };

const OPS = ['issue', 'reissue', 'photo', 'withdraw', 'queue'] as const;
const script = fc.array(fc.record({ n: fc.integer({ min: 1, max: 4 }), op: fc.constantFrom(...OPS) }), { minLength: 1, maxLength: 16 });

/** Replays the abstract operations into the causal event list. Every reissue invalidates the old card BEFORE issuing the next. */
function causalHistory(ops: Array<{ n: number; op: (typeof OPS)[number] }>): Step[] {
  const out: Step[] = [];
  const st = new Map<number, { version: number; valid: number | null }>();
  let at = T0;
  const tick = () => (at += 1_000);
  for (const { n, op } of ops) {
    const s = st.get(n) ?? { version: 0, valid: null };
    st.set(n, s);
    const issue = () => {
      s.version++;
      out.push({ kind: 'issued', n, version: s.version, at: tick() });
      s.valid = s.version;
    };
    if (op === 'queue') out.push({ kind: 'queued', n, at: tick(), runId: `run-${out.length % 3}`, ordinal: out.length });
    else if (op === 'issue') {
      if (s.valid === null) issue();
    } else if (op === 'withdraw') {
      if (s.valid !== null) {
        out.push({ kind: 'invalidated', n, version: s.valid, at: tick(), reason: 'WITHDRAWN' });
        s.valid = null;
      }
    } else {
      if (s.valid !== null) out.push({ kind: 'invalidated', n, version: s.valid, at: tick(), reason: op === 'photo' ? 'PHOTO_UPDATED' : 'SEAT_CHANGED' });
      issue();
    }
  }
  return out;
}

/** The oracle: tokens that were issued and never invalidated, in the true causal order. */
function oracleValid(steps: Step[]): Set<string> {
  const valid = new Set<string>();
  for (const s of steps) {
    if (s.kind === 'issued') valid.add(tokenOf(s.n, s.version));
    if (s.kind === 'invalidated') valid.delete(tokenOf(s.n, s.version));
  }
  return valid;
}

const toFact = (s: Step): CardFact =>
  s.kind === 'queued'
    ? { kind: 'queued', candidateId: cid(s.n), rollNo: roll(s.n), queue: { atMs: s.at, runId: s.runId, ordinal: s.ordinal } }
    : s.kind === 'issued'
      ? { kind: 'issued', candidateId: cid(s.n), rollNo: roll(s.n), version: s.version, token: tokenOf(s.n, s.version), issued: { atMs: s.at, centre: { id: 'C-001', name: 'College', district: 'D', address: 'A' }, shift: { id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' }, seatNo: s.version, accommodations: { groundFloor: false, scribe: false }, runId: null, photoVersion: 1, urgent: false } }
      : { kind: 'invalidated', candidateId: cid(s.n), rollNo: roll(s.n), version: s.version, token: tokenOf(s.n, s.version), invalidation: { atMs: s.at, reason: s.reason } };

/** Duplicates some steps and shuffles everything: what the broker may do under retries and redelivery. */
const scramble = <T>(xs: T[], seed: number, dupMask: number): T[] => new Rng(seed).shuffle([...xs, ...xs.filter((_, i) => (dupMask >> (i % 20)) & 1)]);

const byCandidate = (steps: Step[]) => {
  const m = new Map<number, Step[]>();
  for (const s of steps) m.set(s.n, [...(m.get(s.n) ?? []), s]);
  return m;
};

describe('property: card projection (pure)', () => {
  it('any duplicated, shuffled delivery gives exactly the state of the causal order, and the valid-token set equals the oracle', () => {
    fc.assert(
      fc.property(script, fc.integer(), fc.integer({ min: 0, max: 2 ** 20 }), (ops, seed, dup) => {
        const steps = causalHistory(ops);
        const valid = new Set<string>();
        for (const [n, mine] of byCandidate(steps)) {
          const causal = derive(foldFacts(cid(n), roll(n), mine.map(toFact)));
          const scrambled = derive(foldFacts(cid(n), roll(n), scramble(mine, seed, dup).map(toFact)));
          expect(scrambled).toEqual(causal);
          for (const v of scrambled.versions) if (v.status === 'VALID') valid.add(v.token);
        }
        expect(valid).toEqual(oracleValid(steps));
      }),
      { numRuns: 500 },
    );
  });

  it('a replaced or withdrawn token is never VALID, whatever arrives and in whatever order (invariant 8)', () => {
    fc.assert(
      fc.property(script, fc.integer(), (ops, seed) => {
        const steps = causalHistory(ops);
        const dead = new Set(steps.filter((s) => s.kind === 'invalidated').map((s) => tokenOf(s.n, (s as { version: number }).version)));
        for (const [n, mine] of byCandidate(steps)) {
          const d = derive(foldFacts(cid(n), roll(n), scramble(mine, seed, 0xfffff).map(toFact)));
          for (const v of d.versions) if (dead.has(v.token)) expect(v.status).not.toBe('VALID');
        }
      }),
      { numRuns: 500 },
    );
  });

  it('even arbitrary, causally nonsensical events keep "at most one VALID card per candidate, and it is the newest"', () => {
    const arbitrary = fc.array(
      fc.record({ kind: fc.constantFrom('issued', 'invalidated'), version: fc.integer({ min: 1, max: 5 }), at: fc.integer({ min: 0, max: 50 }), reason: fc.constantFrom('SEAT_CHANGED', 'PHOTO_UPDATED', 'WITHDRAWN', 'REISSUED') }),
      { minLength: 1, maxLength: 20 },
    );
    fc.assert(
      fc.property(arbitrary, (evs) => {
        const facts = evs.map((e): CardFact => toFact(e.kind === 'issued' ? { kind: 'issued', n: 1, version: e.version, at: T0 + e.at } : { kind: 'invalidated', n: 1, version: e.version, at: T0 + e.at, reason: e.reason as 'SEAT_CHANGED' }));
        const d = derive(foldFacts(cid(1), roll(1), facts));
        const valid = d.versions.filter((v) => v.status === 'VALID');
        expect(valid.length).toBeLessThanOrEqual(1);
        const newest = Math.max(...d.versions.map((v) => v.version));
        for (const v of valid) expect(v.version).toBe(newest);
        for (const v of d.versions) if (v.invalidatedAtMs !== null) expect(v.status).not.toBe('VALID');
      }),
      { numRuns: 500 },
    );
  });
});

describe('property: card projection through the database', () => {
  let h: Harness;
  beforeAll(async () => void (h = await startHarness()), 60_000);
  afterAll(async () => void (await h.close()));

  const toEvent = (x: string, s: Step) =>
    s.kind === 'issued'
      ? cardIssued(x, [issuedItem(s.n, s.version, { issuedAt: new Date(s.at).toISOString() })])
      : s.kind === 'invalidated'
        ? cardInvalidated(x, [invalidatedItem(s.n, s.version, s.reason, s.at)])
        : cardQueued(x, s.runId, [{ n: s.n, ordinal: s.ordinal }], new Date(s.at).toISOString());

  it('concurrent, duplicated, shuffled handlers land on the oracle valid set; the database invariants hold; cards_current agrees', async () => {
    await fc.assert(
      fc.asyncProperty(script, fc.integer(), fc.integer({ min: 0, max: 2 ** 20 }), async (ops, seed, dup) => {
        const x = h.exam();
        const steps = causalHistory(ops);
        // the same facts also arrive as one bulk event (a rebuild-style batch) under yet another message id
        const bulk = cardIssued(x, steps.filter((s): s is Extract<Step, { kind: 'issued' }> => s.kind === 'issued').map((s) => issuedItem(s.n, s.version, { issuedAt: new Date(s.at).toISOString() })));
        const events = scramble([...steps.map((s) => toEvent(x, s)), bulk], seed, dup);
        await Promise.all(events.map((e) => h.deliver(QUEUES.lookupCards, e)));

        const rows = (await h.db.pool.query(`select token, status from card_versions where exam_id = $1`, [x])).rows;
        expect(new Set(rows.filter((r) => r.status === 'VALID').map((r) => r.token))).toEqual(oracleValid(steps));

        // the database state equals the pure projection of the causal order, candidate by candidate
        for (const [n, mine] of byCandidate(steps)) {
          const want = derive(foldFacts(cid(n), roll(n), mine.map(toFact)));
          const got = (await h.db.pool.query(`select state, version, token, ordinal, run_id from cards_current where exam_id = $1 and candidate_id = $2`, [x, cid(n)])).rows[0];
          expect(got).toMatchObject({ state: want.current.state, version: want.current.version, token: want.current.token, ordinal: want.current.ordinal, run_id: want.current.runId });
        }
        expect((await lookupInvariants(h.svc, x)).checks.filter((c) => !c.ok)).toEqual([]);
      }),
      { numRuns: 25 },
    );
  }, 120_000);

  it('a version-increasing history never ends with an old token valid, even when every delivery order is tried for a single candidate', async () => {
    const x = h.exam();
    const evs = [cardIssued(x, [issuedItem(1, 1)]), cardInvalidated(x, [invalidatedItem(1, 1)]), cardIssued(x, [issuedItem(1, 2)]), cardInvalidated(x, [invalidatedItem(1, 2, 'PHOTO_UPDATED')]), cardIssued(x, [issuedItem(1, 3)])];
    const perms = (a: typeof evs): Array<typeof evs> => (a.length <= 1 ? [a] : a.flatMap((e, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [e, ...p])));
    const all = perms(evs);
    expect(all).toHaveLength(120);
    for (const [i, order] of all.entries()) {
      const y = `${x}-${i}`;
      for (const e of order) await h.deliver(QUEUES.lookupCards, { ...e, examId: y, id: `${e.id}-${i}` });
      const valid = (await h.db.pool.query(`select token from card_versions where exam_id = $1 and status = 'VALID'`, [y])).rows.map((r) => r.token);
      expect(valid).toEqual([tokenOf(1, 3)]);
    }
  }, 120_000);
});

void it;
