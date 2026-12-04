import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '@ph/contracts';
import { PermanentError, withTx } from '@ph/kernel';
import { computeChecksum } from '../../services/lookup/checksum';
import { lookupInvariants } from '../../services/lookup/invariants';
import { applyForQueue } from '../../services/lookup/projections';
import { T0, cardInvalidated, cardIssued, cardQueued, cid, completed, env, invalidatedItem, issuedItem, roll, runProgress, tokenOf } from '../unit/lookup-fixtures';
import { startHarness } from './lookup-harness';
import type { Harness } from './lookup-harness';

const Q = QUEUES.lookupCards;
let h: Harness;
beforeAll(async () => void (h = await startHarness()), 60_000);
afterAll(async () => void (await h.close()));

const versions = async (exam: string, n: number) =>
  (await h.db.pool.query(`select version, status, reason, issued_at, invalidated_at, superseded_at, centre_name, rev from card_versions where exam_id = $1 and candidate_id = $2 order by version`, [exam, cid(n)])).rows;
const current = async (exam: string, n: number) => (await h.db.pool.query(`select * from cards_current where exam_id = $1 and candidate_id = $2`, [exam, cid(n)])).rows[0];
const allOk = async (exam: string) => {
  const r = await lookupInvariants(h.svc, exam);
  expect(r.checks.filter((c) => !c.ok)).toEqual([]);
};

describe('lookup cards projection (database)', () => {
  it('issue -> invalidate -> reissue ends with exactly one VALID token, the newest', async () => {
    const x = h.exam();
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 1)]));
    expect((await current(x, 1)).state).toBe('ISSUED');
    await h.deliver(Q, cardInvalidated(x, [invalidatedItem(1, 1, 'SEAT_CHANGED')]));
    expect(await current(x, 1)).toMatchObject({ state: 'REPLACED', version: 1, reason: 'SEAT_CHANGED' });
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 2)]));
    expect(await current(x, 1)).toMatchObject({ state: 'ISSUED', version: 2, token: tokenOf(1, 2), seat_no: 102 });
    expect((await versions(x, 1)).map((v) => [v.version, v.status])).toEqual([[1, 'SUPERSEDED'], [2, 'VALID']]);
    await allOk(x);
  });

  it('invalidated BEFORE issued: the tombstone keeps the late card.issued from resurrecting the token, and the end state equals the in-order one', async () => {
    const a = h.exam();
    const b = h.exam();
    await h.deliver(Q, cardIssued(a, [issuedItem(1, 1)]));
    await h.deliver(Q, cardInvalidated(a, [invalidatedItem(1, 1)]));
    await h.deliver(Q, cardInvalidated(b, [invalidatedItem(1, 1)]));
    expect((await versions(b, 1))[0]).toMatchObject({ status: 'SUPERSEDED', issued_at: null, centre_name: null }); // tombstone: nothing known yet
    await h.deliver(Q, cardIssued(b, [issuedItem(1, 1)]));
    expect((await versions(b, 1))[0]).toMatchObject({ status: 'SUPERSEDED', centre_name: 'Govt College 1' });
    const sa = await computeChecksum(h.db.pool, a);
    const sb = await computeChecksum(h.db.pool, b);
    expect(sb.parts.cardVersions.digest).toBe(sa.parts.cardVersions.digest);
    expect(sb.parts.cardsCurrent.digest).toBe(sa.parts.cardsCurrent.digest);
    await allOk(b);
  });

  it('an older version arriving after a newer one never overwrites it and is itself not valid', async () => {
    const x = h.exam();
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 2)]));
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 1)]));
    expect((await versions(x, 1)).map((v) => [v.version, v.status])).toEqual([[1, 'SUPERSEDED'], [2, 'VALID']]);
    expect(await current(x, 1)).toMatchObject({ state: 'ISSUED', version: 2 });
    await allOk(x);
  });

  it('a redelivered message is a no-op (inbox), and the same content under a NEW message id changes nothing either', async () => {
    const x = h.exam();
    const ev = cardIssued(x, [issuedItem(1, 1)]);
    expect(await h.deliver(Q, ev)).toBe(true);
    expect(await h.deliver(Q, ev)).toBe(false);
    const before = await versions(x, 1);
    expect(await h.deliver(Q, cardIssued(x, [issuedItem(1, 1)]))).toBe(true); // replayed history: different id, same facts
    expect(await versions(x, 1)).toEqual(before); // rev did not even move: nothing was rewritten
  });

  it('keeps queue position without ever downgrading an issued card; run progress never moves backwards', async () => {
    const x = h.exam();
    await h.deliver(Q, cardQueued(x, 'run-1', [{ n: 1, ordinal: 40 }, { n: 2, ordinal: 41 }]));
    expect(await current(x, 1)).toMatchObject({ state: 'QUEUED', version: 0, ordinal: 40, run_id: 'run-1' });
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 1)]));
    await h.deliver(Q, cardQueued(x, 'run-1', [{ n: 1, ordinal: 40 }])); // a late queue event
    expect(await current(x, 1)).toMatchObject({ state: 'ISSUED', version: 1 });

    await h.deliver(Q, runProgress(x, 'run-1', 100, 80));
    await h.deliver(Q, runProgress(x, 'run-1', 100, 100, 'COMPLETED'));
    await h.deliver(Q, runProgress(x, 'run-1', 100, 30)); // stale
    const run = (await h.db.pool.query(`select total, done, state from card_runs where exam_id = $1`, [x])).rows[0];
    expect(run).toEqual({ total: 100, done: 100, state: 'COMPLETED' });
  });

  it('two different tokens for one candidate version are rejected as a permanent error', async () => {
    const x = h.exam();
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 1)]));
    const bad = cardIssued(x, [issuedItem(1, 1, { token: tokenOf(1, 9) })]);
    await expect(h.deliver(Q, bad)).rejects.toBeInstanceOf(PermanentError);
    expect((await versions(x, 1)).length).toBe(1); // rolled back
  });
});

describe('lookup cards: the database refuses to break the invariants (even for code that tries)', () => {
  const exam = () => h.exam();
  const seed = async (x: string) => {
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 1)]));
    await h.deliver(Q, cardInvalidated(x, [invalidatedItem(1, 1)]));
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 2)]));
  };

  it('an invalidated token cannot be made VALID again by clearing its facts', async () => {
    const x = exam();
    await seed(x);
    await expect(h.db.pool.query(`update card_versions set invalidated_at = null, reason = null where token = $1`, [tokenOf(1, 1)])).rejects.toThrow(/never be valid again/);
    await expect(h.db.pool.query(`update card_versions set superseded_at = null, invalidated_at = null, reason = null where token = $1`, [tokenOf(1, 1)])).rejects.toThrow(/never be valid again/);
    await expect(h.db.pool.query(`update card_versions set status = 'VALID' where token = $1`, [tokenOf(1, 1)])).rejects.toThrow(/can only be updated to DEFAULT/);
    expect((await versions(x, 1))[0]!.status).toBe('SUPERSEDED');
  });

  it('a withdrawal cannot be downgraded to a replacement', async () => {
    const x = exam();
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 1)]));
    await h.deliver(Q, cardInvalidated(x, [invalidatedItem(1, 1, 'WITHDRAWN')]));
    await expect(h.db.pool.query(`update card_versions set reason = 'SEAT_CHANGED' where token = $1`, [tokenOf(1, 1)])).rejects.toThrow();
  });

  it('a candidate can never have two VALID versions (partial unique index)', async () => {
    const x = exam();
    await h.deliver(Q, cardIssued(x, [issuedItem(1, 1)]));
    await expect(
      h.db.pool.query(`insert into card_versions (token, exam_id, candidate_id, roll_no, version, issued_at) values ('forged-token', $1, $2, $3, 2, now())`, [x, cid(1), roll(1)]),
    ).rejects.toThrow(/one_valid_per_candidate|newer card version/);
    expect((await versions(x, 1)).length).toBe(1);
  });

  it('an OLD version cannot be VALID while a newer one exists, even a newer tombstone (checked at commit)', async () => {
    const x = exam();
    await h.deliver(Q, cardInvalidated(x, [invalidatedItem(1, 3)])); // only a tombstone of v3 is known
    await expect(
      h.db.pool.query(`insert into card_versions (token, exam_id, candidate_id, roll_no, version, issued_at) values ('old-valid', $1, $2, $3, 1, now())`, [x, cid(1), roll(1)]),
    ).rejects.toThrow(/VALID although a newer card version exists/);
  });

  it('the commit-time check judges the FINAL state of the transaction, not each statement on its own (a long rebuild can fix things up as it goes)', async () => {
    const x = exam();
    await withTx(h.db.pool, async (tx) => {
      await tx.query(`insert into card_versions (token, exam_id, candidate_id, roll_no, version, issued_at) values ('t-v1', $1, $2, $3, 1, now())`, [x, cid(1), roll(1)]); // VALID for now
      await tx.query(`insert into card_versions (token, exam_id, candidate_id, roll_no, version, invalidated_at, reason) values ('t-v2', $1, $2, $3, 2, now(), 'WITHDRAWN')`, [x, cid(1), roll(1)]);
      await tx.query(`update card_versions set superseded_at = now() where exam_id = $1 and token = 't-v1'`, [x]); // v1 is superseded before the commit
    });
    expect((await versions(x, 1)).map((v) => [v.version, v.status])).toEqual([[1, 'SUPERSEDED'], [2, 'WITHDRAWN']]);
    // ... but a transaction that really ends with an old VALID card is refused
    await expect(
      withTx(h.db.pool, async (tx) => {
        await tx.query(`insert into card_versions (token, exam_id, candidate_id, roll_no, version, issued_at) values ('u-v1', $1, $2, $3, 1, now())`, [x, cid(2), roll(2)]);
        await tx.query(`insert into card_versions (token, exam_id, candidate_id, roll_no, version, invalidated_at, reason) values ('u-v2', $1, $2, $3, 2, now(), 'WITHDRAWN')`, [x, cid(2), roll(2)]);
      }),
    ).rejects.toThrow(/VALID although a newer card version exists/);
  });

  it('a token cannot be re-pointed at another candidate or version', async () => {
    const x = exam();
    await seed(x);
    await expect(h.db.pool.query(`update card_versions set version = 7 where token = $1`, [tokenOf(1, 2)])).rejects.toThrow(/bound to its candidate/);
    await expect(h.db.pool.query(`update card_versions set candidate_id = 'someone-else' where token = $1`, [tokenOf(1, 2)])).rejects.toThrow(/bound to its candidate/);
  });

  it('cards_current rejects an ISSUED row without a token and a QUEUED row with a version', async () => {
    const x = exam();
    await expect(h.db.pool.query(`insert into cards_current (exam_id, candidate_id, roll_no, state, version) values ($1, 'c', 'r', 'ISSUED', 0)`, [x])).rejects.toThrow(/cards_current_issued_has_token_ck/);
    await expect(h.db.pool.query(`insert into cards_current (exam_id, candidate_id, roll_no, state, version) values ($1, 'c', 'r', 'QUEUED', 3)`, [x])).rejects.toThrow(/cards_current_queued_is_version_zero_ck/);
  });
});

describe('lookup cards: concurrent, duplicated, shuffled delivery converges', () => {
  it('30 candidates x (issue v1, invalidate v1, issue v2) delivered in parallel, shuffled, with duplicates, lands on the causal result', async () => {
    const x = h.exam();
    const ns = Array.from({ length: 30 }, (_, i) => i + 1);
    const evs = [
      ...ns.map((n) => cardIssued(x, [issuedItem(n, 1)])),
      ...ns.map((n) => cardInvalidated(x, [invalidatedItem(n, 1, n % 2 ? 'SEAT_CHANGED' : 'PHOTO_UPDATED')])),
      ...ns.map((n) => cardIssued(x, [issuedItem(n, 2)])),
      cardIssued(x, ns.map((n) => issuedItem(n, 2))), // a bulk event repeating everything under another id
      ...ns.slice(0, 10).map((n) => cardQueued(x, 'run-9', [{ n, ordinal: n }])),
    ];
    // deterministic shuffle + duplicates
    const shuffled = [...evs, ...evs.slice(0, 20)].map((e, i) => ({ e, k: (i * 7919) % 101 })).sort((a, b) => a.k - b.k).map((z) => z.e);
    await Promise.all(shuffled.map((e) => h.deliver(Q, e)));
    for (const n of ns) {
      expect((await versions(x, n)).map((v) => [v.version, v.status])).toEqual([[1, 'SUPERSEDED'], [2, 'VALID']]);
      expect(await current(x, n)).toMatchObject({ state: 'ISSUED', version: 2, token: tokenOf(n, 2) });
    }
    await allOk(x);
  });

  it('a rebuild-style replay of everything on top of the live state changes nothing (same checksum)', async () => {
    const x = h.exam();
    const evs = [cardIssued(x, [issuedItem(1, 1), issuedItem(2, 1)]), cardInvalidated(x, [invalidatedItem(1, 1)]), cardIssued(x, [issuedItem(1, 2)]), cardQueued(x, 'r', [{ n: 3, ordinal: 3 }])];
    for (const e of evs) await h.deliver(Q, e);
    const before = await computeChecksum(h.db.pool, x);
    await withTx(h.db.pool, async (tx) => {
      for (const e of evs) await applyForQueue(Q.name, tx, h.deps, e, { live: false });
    });
    expect((await computeChecksum(h.db.pool, x)).checksum).toBe(before.checksum);
  });
});

describe('lookup: candidates and timeline projections', () => {
  it('never stores a date of birth: only the HMAC of roll number and date', async () => {
    const x = h.exam();
    await h.deliver(QUEUES.lookupResults, completed(x, [1, 2, 3]));
    const rows = (await h.db.pool.query(`select * from candidates where exam_id = $1 order by roll_no`, [x])).rows;
    expect(rows).toHaveLength(3);
    const dump = JSON.stringify(rows);
    for (const n of [1, 2, 3]) expect(dump).not.toContain(`199${n % 10}-0${(n % 9) + 1}`);
    expect(rows[0].dob_hash).toMatch(/^[0-9a-f]{64}$/);
    // no column anywhere in the database holds the raw date
    const grep = await h.db.pool.query(`select count(*)::int as n from candidates where exam_id = $1 and (name || roll_no || dob_hash) like '%1991-%'`, [x]);
    expect(grep.rows[0].n).toBe(0);
  });

  it('timeline: idempotent per (event, candidate, kind); roll-only events and exam-wide events are keyed apart', async () => {
    const x = h.exam();
    const T = QUEUES.lookupTimeline;
    const issued = cardIssued(x, [issuedItem(1, 1)]);
    await h.deliver(T, issued);
    await withTx(h.db.pool, (tx) => applyForQueue(T.name, tx, h.deps, issued, { live: true })); // same event id applied again, outside the inbox
    await h.deliver(T, cardInvalidated(x, [invalidatedItem(1, 1)]));
    await h.deliver(T, env('sheet.unreadable', x, { sheetId: 's1', rollNo: roll(1), reviewId: 'rv', reason: 'smudge' }));
    await h.deliver(T, env('result.published', x, { revision: 1, kind: 'INITIAL', publishAt: new Date(T0).toISOString(), publishedAt: new Date(T0).toISOString(), count: 1, digest: 'd', reason: 'live', changedCount: 0 }));
    const rows = (await h.db.pool.query(`select candidate_id, kind from timeline where exam_id = $1 order by seq`, [x])).rows;
    expect(rows).toEqual([
      { candidate_id: cid(1), kind: 'CARD_ISSUED' },
      { candidate_id: cid(1), kind: 'CARD_INVALIDATED' },
      { candidate_id: `roll:${roll(1)}`, kind: 'SHEET_UNREADABLE' },
      { candidate_id: '*', kind: 'RESULT_PUBLISHED' },
    ]);
  });
});
