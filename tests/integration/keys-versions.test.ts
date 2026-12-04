import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXAM_FACTS } from '@ph/contracts';
import { keysInvariants } from '../../services/keys/invariants';
import { diffVersions } from '../../services/keys/versions';
import { loadSnapshot } from '../../services/keys/db';
import { answersOf, setupKeys } from './keys-harness';
import type { KeysHarness } from './keys-harness';

const flip = (entry: string) => (entry === 'A' ? 'B' : 'A');

describe('keys: a version is ONE global snapshot of every shift', () => {
  let h: KeysHarness;
  beforeAll(async () => {
    h = await setupKeys();
  });
  afterAll(async () => {
    await h.stop();
  });

  it('version 1 holds 3 shifts x 150 entries and is announced once, with the full set', async () => {
    const exam = 'k-v1';
    const r = await h.publish(exam);
    expect(r).toMatchObject({ version: 1, status: 'PROVISIONAL', basedOn: null, changes: [] });

    const n = await h.db.pool.query(`select count(*)::int as n, count(distinct shift)::int as shifts from key_entries where exam_id = $1 and version = 1`, [exam]);
    expect(n.rows[0]).toEqual({ n: 450, shifts: 3 });

    const events = await h.events('key.version_published', exam);
    expect(events).toHaveLength(1);
    expect(Object.keys(events[0]!.shifts).sort()).toEqual(['1', '2', '3']);
    for (const shift of ['1', '2', '3']) expect(events[0]!.shifts[shift]).toHaveLength(EXAM_FACTS.questionsPerShift);
    expect(events[0]).toMatchObject({ version: 1, status: 'PROVISIONAL', basedOn: null, changes: [] });
    // some entries accept two answers (the demo generator makes ~4% multi-answer)
    expect(events[0]!.shifts['1'].some((a: string) => a.length === 2)).toBe(true);

    const inv = await keysInvariants(h.db.pool, exam);
    expect(inv.checks.every((c) => c.ok)).toBe(true);
  });

  it('refuses a partial key (missing shift, short shift, illegal option) and leaves nothing behind', async () => {
    const exam = 'k-partial';
    const full = (await h.publish('k-partial-template')).version; // only to get a valid key to mutate
    expect(full).toBe(1);
    const key = (await h.db.pool.query(`select shift, q, answers from key_entries where exam_id = 'k-partial-template' order by shift, q`)).rows;
    const shifts: Record<string, string[]> = { '1': [], '2': [], '3': [] };
    for (const r of key) shifts[String(r.shift)]![r.q - 1] = r.answers;

    const missingShift = { '1': shifts['1']!, '2': shifts['2']! };
    await expect(h.publish(exam, { shifts: missingShift })).rejects.toMatchObject({ status: 400, code: 'INVALID_KEY' });
    await expect(h.publish(exam, { shifts: { ...shifts, '3': shifts['3']!.slice(0, 149) } })).rejects.toMatchObject({ status: 400, code: 'INVALID_KEY' });
    const badOption = [...shifts['2']!];
    badOption[4] = 'E';
    await expect(h.publish(exam, { shifts: { ...shifts, '2': badOption } })).rejects.toMatchObject({ status: 400, code: 'INVALID_KEY' });
    await expect(h.publish(exam, { shifts: { ...shifts, '4': shifts['1']! } })).rejects.toMatchObject({ status: 400, code: 'INVALID_KEY' });
    await expect(h.publish(exam, { shifts: { ...shifts, '1': shifts['1']!.map((a, i) => (i === 0 ? 'AA' : a)) } })).rejects.toMatchObject({ code: 'INVALID_KEY' });

    for (const t of ['key_versions', 'key_entries', 'key_changes']) {
      expect((await h.db.pool.query(`select count(*)::int as n from ${t} where exam_id = $1`, [exam])).rows[0].n).toBe(0);
    }
    expect(await h.events('key.version_published', exam)).toHaveLength(0);
    // canonicalisation: "CA" is stored as "AC"
    const ok = await h.publish('k-canon', { shifts: { ...shifts, '1': shifts['1']!.map((a, i) => (i === 0 ? 'ca' : a)) } });
    expect(ok.version).toBe(1);
    expect((await h.db.pool.query(`select answers from key_entries where exam_id = 'k-canon' and shift = 1 and q = 1`)).rows[0].answers).toBe('AC');
  });

  it('the DATABASE refuses an incomplete version and any change to a published one', async () => {
    const exam = 'k-db';
    await h.publish(exam);
    const c = await h.db.pool.connect();
    try {
      await c.query('begin');
      await c.query(
        `insert into key_versions (exam_id, version, status, based_on, reason, created_by, published_at, shift_count, question_count) values ($1, 2, 'REVISED', 1, 'x', 'u', now(), 3, 150)`,
        [exam],
      );
      await c.query(`insert into key_entries select exam_id, 2, shift, q, answers from key_entries where exam_id = $1 and version = 1 and shift < 3`, [exam]); // shift 3 missing
      await expect(c.query('commit')).rejects.toThrow(/holds 300 entries over 2 shifts, expected 3 shifts x 150/);
    } finally {
      await c.query('rollback').catch(() => undefined);
      c.release();
    }
    await expect(h.db.pool.query(`update key_entries set answers = 'D' where exam_id = $1 and version = 1 and q = 1`, [exam])).rejects.toThrow(/append-only/);
    await expect(h.db.pool.query(`delete from key_entries where exam_id = $1`, [exam])).rejects.toThrow(/append-only/);
    await expect(h.db.pool.query(`update key_versions set reason = 'edited' where exam_id = $1`, [exam])).rejects.toThrow(/immutable/);
    await expect(h.db.pool.query(`delete from key_versions where exam_id = $1`, [exam])).rejects.toThrow(/append-only/);
    // gap in the chain: version 3 without 2
    await expect(
      h.db.pool.query(`insert into key_versions (exam_id, version, status, based_on, reason, created_by, published_at, shift_count, question_count) values ($1, 3, 'REVISED', 1, 'x', 'u', now(), 3, 150)`, [exam]),
    ).rejects.toThrow(/key_versions_chain_ck/);
  });

  it('a revision changes 3 answers and drops 1 question across shifts: full set, before/after list, same transaction as the event', async () => {
    const exam = 'k-rev';
    await h.publish(exam);
    const v1 = await loadSnapshot(h.db.pool, exam, 1);
    const k1 = Object.fromEntries([...v1].map(([s, row]) => [String(s), row]));
    const r = await h.publish(exam, {
      basedOn: 1,
      reason: 'expert committee decision 2026-12-14',
      changes: [
        { shift: 1, q: 17, answers: flip(answersOf(k1, 1, 17)) },
        { shift: 2, q: 90, answers: 'AC' },
        { shift: 3, q: 150, answers: flip(answersOf(k1, 3, 150)) },
        { shift: 2, q: 5, drop: true },
      ],
    });
    expect(r).toMatchObject({ version: 2, status: 'REVISED', basedOn: 1 });
    expect(r.changes).toHaveLength(4);
    expect(r.changes.find((c) => c.shift === 2 && c.q === 5)).toMatchObject({ before: answersOf(k1, 2, 5), after: '!' });

    // version 2 is a FULL snapshot (not a patch) and differs from version 1 in exactly those places
    const diff = await diffVersions(h.db.pool, exam, 1, 2);
    expect(diff.map((d) => [d.shift, d.q, d.kind]).sort()).toEqual(
      [
        [1, 17, 'ANSWER_CHANGED'],
        [2, 90, expect.stringMatching(/ANSWER_CHANGED|ALTERNATE_ACCEPTED/)],
        [2, 5, 'DROPPED'],
        [3, 150, 'ANSWER_CHANGED'],
      ].sort(),
    );
    expect((await h.db.pool.query(`select count(*)::int as n from key_entries where exam_id = $1 and version = 2`, [exam])).rows[0].n).toBe(450);

    const events = await h.events('key.version_published', exam);
    expect(events).toHaveLength(2);
    expect(Object.keys(events[1]!.shifts).sort()).toEqual(['1', '2', '3']);
    expect(events[1]!.changes).toHaveLength(4);
    expect(events[1]!.shifts['2'][4]).toBe('!');
    expect(events[1]).toMatchObject({ version: 2, status: 'REVISED', basedOn: 1, reason: 'expert committee decision 2026-12-14' });
  });

  it('stale base, no-op revision, bad input and first-version rules are refused with precise errors', async () => {
    const exam = 'k-rules';
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 1, answers: 'A' }], shifts: undefined })).rejects.toMatchObject({ code: 'FULL_SET_REQUIRED' });
    await expect(h.publish(exam, { basedOn: 4, shifts: undefined, changes: [{ shift: 1, q: 1, answers: 'A' }] })).rejects.toMatchObject({ code: 'NO_SUCH_BASE' });
    await h.publish(exam);
    const k1 = Object.fromEntries([...(await loadSnapshot(h.db.pool, exam, 1))].map(([s, row]) => [String(s), row]));
    const c = { shift: 1, q: 1, answers: flip(answersOf(k1, 1, 1)) };

    await h.publish(exam, { basedOn: 1, changes: [c] }); // v2
    await expect(h.publish(exam, { basedOn: 1, changes: [{ shift: 1, q: 2, answers: 'D' }] })).rejects.toMatchObject({ status: 409, code: 'STALE_BASE', details: { latestVersion: 2 } });
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 1, answers: c.answers }] })).rejects.toMatchObject({ status: 422, code: 'NO_EFFECTIVE_CHANGES' });
    await expect(h.publish(exam, { changes: [{ shift: 9, q: 1, answers: 'A' }] })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 151, answers: 'A' }] })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 3, answers: 'A', drop: true }] })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 3 }] })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 3, answers: 'AZ' }] })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 3, answers: 'A' }, { shift: 1, q: 3, answers: 'B' }] })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 3, answers: 'A' }], objectionDeadline: new Date(h.clock.nowMs() - 1000).toISOString() })).rejects.toMatchObject({ code: 'DEADLINE_IN_PAST' });
    expect((await h.db.pool.query(`select count(*)::int as n from key_versions where exam_id = $1`, [exam])).rows[0].n).toBe(2);
  });

  it('finalise is idempotent (one key.finalised), only for the latest version; a newer one needs force and the finalisation stays', async () => {
    const exam = 'k-final';
    await h.publish(exam);
    const { withTx } = await import('@ph/kernel');
    const { finaliseVersion } = await import('../../services/keys/versions');
    const fin = (v: number) => withTx(h.db.pool, (tx) => finaliseVersion(tx, h.deps, exam, v));
    const k1 = Object.fromEntries([...(await loadSnapshot(h.db.pool, exam, 1))].map(([s, row]) => [String(s), row]));
    await h.publish(exam, { basedOn: 1, changes: [{ shift: 1, q: 1, answers: flip(answersOf(k1, 1, 1)) }] }); // v2

    await expect(fin(1)).rejects.toMatchObject({ status: 409, code: 'NOT_LATEST_VERSION' });
    await expect(fin(9)).rejects.toMatchObject({ status: 404 });
    const first = await fin(2);
    expect(first.alreadyFinal).toBe(false);
    const again = await Promise.all([fin(2), fin(2), fin(2)]);
    for (const a of again) expect(a).toMatchObject({ alreadyFinal: true, finalisedAt: first.finalisedAt });
    expect(await h.events('key.finalised', exam)).toHaveLength(1);

    // final => no further revision without force
    await expect(h.publish(exam, { changes: [{ shift: 1, q: 2, answers: 'D' }] })).rejects.toMatchObject({ status: 409, code: 'KEY_FINAL' });
    const forced = await h.publish(exam, { changes: [{ shift: 1, q: 2, answers: 'D' }], force: true, reason: 'board ordered a correction after finalisation' });
    expect(forced).toMatchObject({ version: 3, forced: true });
    const v = await h.db.pool.query(`select version, finalised_at is not null as final, forced from key_versions where exam_id = $1 order by version`, [exam]);
    expect(v.rows).toEqual([
      { version: 1, final: false, forced: false },
      { version: 2, final: true, forced: false }, // the earlier finalisation stays on record
      { version: 3, final: false, forced: true },
    ]);
    await expect(h.db.pool.query(`update key_versions set finalised_at = null where exam_id = $1 and version = 2`, [exam])).rejects.toThrow(/permanent/);
  });

  it('concurrent publishers: against the same base exactly one wins; blind publishes serialise into a contiguous chain', async () => {
    const exam = 'k-race';
    await h.publish(exam);
    const k1 = Object.fromEntries([...(await loadSnapshot(h.db.pool, exam, 1))].map(([s, row]) => [String(s), row]));

    const sameBase = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((q) => h.publish(exam, { basedOn: 1, changes: [{ shift: 1, q, answers: flip(answersOf(k1, 1, q)) }] })),
    );
    expect(sameBase.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of sameBase.filter((x) => x.status === 'rejected')) expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'STALE_BASE' });

    const blind = await Promise.allSettled([10, 11, 12, 13].map((q) => h.publish(exam, { changes: [{ shift: 2, q, answers: flip(answersOf(k1, 2, q)) }] })));
    expect(blind.every((r) => r.status === 'fulfilled')).toBe(true);
    const versions = (await h.db.pool.query(`select version, based_on from key_versions where exam_id = $1 order by version`, [exam])).rows;
    expect(versions.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(versions.map((r) => r.based_on)).toEqual([null, 1, 2, 3, 4, 5]);
    // every blind change is present in the final snapshot (none lost to a race)
    const last = await loadSnapshot(h.db.pool, exam, 6);
    for (const q of [10, 11, 12, 13]) expect(last.get(2)![q - 1]).toBe(flip(answersOf(k1, 2, q)));

    const inv = await keysInvariants(h.db.pool, exam);
    expect(inv.checks.find((c) => c.id === 'KEYS-1')).toMatchObject({ ok: true, detail: { versions: 6, latest: 6 } });
  });

  it('KEYS-1 can fail: a tampered chain / missing entries are reported', async () => {
    const exam = 'k-tamper';
    await h.publish(exam);
    await h.db.pool.query(`alter table key_entries disable trigger key_entries_append_only`);
    try {
      await h.db.pool.query(`delete from key_entries where exam_id = $1 and version = 1 and shift = 3 and q = 150`, [exam]);
      const inv = await keysInvariants(h.db.pool, exam);
      expect(inv.checks.find((c) => c.id === 'KEYS-1')).toMatchObject({ ok: false });
    } finally {
      await h.db.pool.query(`alter table key_entries enable trigger key_entries_append_only`);
    }
  });
});
