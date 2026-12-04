import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTx } from '@ph/kernel';
import { loadSnapshot } from '../../services/keys/db';
import { keysInvariants } from '../../services/keys/invariants';
import { createObjectionBatch, decideFiled } from '../../services/keys/objections';
import { sweepStuckObjections } from '../../services/keys/sweeper';
import { finaliseVersion } from '../../services/keys/versions';
import { answersOf, candidate, expert, setupKeys } from './keys-harness';
import type { KeysHarness } from './keys-harness';

const flip = (entry: string) => (entry === 'A' ? 'B' : 'A');
const FEE = 10_000;

describe('keys: objections', () => {
  let h: KeysHarness;
  beforeAll(async () => {
    h = await setupKeys();
  });
  afterAll(async () => {
    await h.stop();
  });

  /** exam with `n` seated candidates (c1.. in shifts 1,2,3,1,2,3...) and provisional key v1 */
  async function world(examId: string, n = 6) {
    await h.deliver('exam.created', examId, {
      name: 'Test exam', shortName: 'T', year: 2026,
      shifts: [1, 2, 3].map((id) => ({ id, label: `Shift ${id}`, date: '2026-12-12', startTime: '09:00', endTime: '12:00' })),
      applicationOpensAt: '2026-10-01T00:00:00Z', applicationClosesAt: '2026-11-01T00:00:00Z', feePaise: 50_000, objectionFeePaise: FEE,
      questionsPerShift: 150, options: ['A', 'B', 'C', 'D'], marking: { correct: 100, wrong: -25, blank: 0 },
    });
    await h.seat(examId, Array.from({ length: n }, (_, i) => ({ candidateId: `${examId}-c${i + 1}`, rollNo: `SG26${String(i + 1).padStart(6, '0')}`, shift: (i % 3) + 1 })));
    await h.publish(examId);
    const snap = await loadSnapshot(h.db.pool, examId, 1);
    return { examId, cand: (i: number) => `${examId}-c${i}`, key: Object.fromEntries([...snap].map(([s, row]) => [String(s), row])) };
  }
  const file = (examId: string, candidateId: string, qs: Array<number | { q: number; claimed?: string }>) =>
    withTx(h.db.pool, (tx) =>
      createObjectionBatch(tx, h.deps, { examId, candidateId, questions: qs.map((x) => (typeof x === 'number' ? { q: x, claimed: 'C', reason: 'the key is wrong' } : { q: x.q, claimed: x.claimed ?? 'C', reason: 'the key is wrong' })) }),
    );
  const pay = (examId: string, batchId: string, candidateId: string, amountPaise: number, id?: string, purpose: 'OBJECTION_FEE' | 'EXAM_FEE' = 'OBJECTION_FEE') =>
    h.deliver('payment.captured', examId, { intentId: `intent-${randomUUID()}`, purpose, candidateId, refId: batchId, amountPaise, gatewayRef: 'gw', capturedAt: h.clock.iso(examId) }, id);
  const status = async (examId: string) => (await h.db.pool.query(`select candidate_id, q, status, decided_in_version, note from objections where exam_id = $1 order by candidate_id, q`, [examId])).rows;

  it("the paper comes from the candidate's SEAT, never from the request: the same Q5 is upheld for one shift and rejected for another", async () => {
    const w = await world('o-seat', 3);
    // c1 sits shift 1, c2 shift 2: both object Q5 and pay
    const b1 = await file(w.examId, w.cand(1), [5]);
    const b2 = await file(w.examId, w.cand(2), [5]);
    expect(b1).toMatchObject({ shift: 1, amountPaise: FEE, created: true });
    expect(b2).toMatchObject({ shift: 2 });
    expect((await h.events('objection.batch_submitted', w.examId)).map((e) => [e.candidateId, e.shift])).toEqual([[w.cand(1), 1], [w.cand(2), 2]]);
    await pay(w.examId, b1.batchId, w.cand(1), FEE);
    await pay(w.examId, b2.batchId, w.cand(2), FEE);

    await h.publish(w.examId, { basedOn: 1, reason: 'shift 1 Q5 corrected', changes: [{ shift: 1, q: 5, answers: flip(answersOf(w.key, 1, 5)) }] });
    const rows = await status(w.examId);
    expect(rows.find((r) => r.candidate_id === w.cand(1))).toMatchObject({ status: 'UPHELD', decided_in_version: 2 });
    expect(rows.find((r) => r.candidate_id === w.cand(2))).toMatchObject({ status: 'REJECTED', decided_in_version: 2 });
  });

  it('through the API a smuggled "shift" in the body is ignored and the seat wins', async () => {
    const w = await world('o-http', 3);
    const http = await h.startHttp();
    try {
      const path = `/api/v1/exams/${w.examId}/objections`;
      const questions = [{ q: 7, claimed: 'B', reason: 'wrong key' }];
      const staleSeat = await http.call('POST', path, candidate(w.cand(2)), { expectedShift: 1, questions });
      expect(staleSeat.status).toBe(409);
      expect(staleSeat.body.error.code).toBe('OBJECTION_SHIFT_CHANGED');
      const staleKey = await http.call('POST', path, candidate(w.cand(2)), { expectedShift: 2, expectedKeyVersion: 2, questions });
      expect(staleKey.status).toBe(409);
      expect(staleKey.body.error).toMatchObject({ code: 'OBJECTION_KEY_CHANGED', details: { latestVersion: 1 } });
      const r = await http.call('POST', `/api/v1/exams/${w.examId}/objections`, candidate(w.cand(2)), { shift: 1, questions: [{ q: 7, claimed: 'B', reason: 'wrong key' }] });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ shift: 2, amountPaise: FEE, status: 'AWAITING_PAYMENT', replayed: false });
      expect(r.body.next).toContain(`/api/v1/exams/${w.examId}/payments/objection-fee`);
      // an identical retry (lost response) returns the same batch instead of an error
      const again = await http.call('POST', `/api/v1/exams/${w.examId}/objections`, candidate(w.cand(2)), { questions: [{ q: 7, claimed: 'B', reason: 'wrong key' }] });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ batchId: r.body.batchId, replayed: true });
      // a different claim for the same question is a real conflict
      const clash = await http.call('POST', `/api/v1/exams/${w.examId}/objections`, candidate(w.cand(2)), { questions: [{ q: 7, claimed: 'D', reason: 'x' }] });
      expect(clash.status).toBe(409);
      expect(clash.body.error).toMatchObject({ code: 'DUPLICATE_OBJECTION', details: { questions: [7] } });
    } finally {
      await http.close();
    }
  });

  it('validation: unknown seat, question range, claimed option, duplicates, empty, window closed, key final', async () => {
    const w = await world('o-valid', 2);
    await expect(file(w.examId, 'nobody', [1])).rejects.toMatchObject({ status: 422, code: 'NO_SEAT_ASSIGNMENT' });
    await expect(file(w.examId, w.cand(1), [0])).rejects.toMatchObject({ status: 400, code: 'INVALID_OBJECTION' });
    await expect(file(w.examId, w.cand(1), [151])).rejects.toMatchObject({ code: 'INVALID_OBJECTION' });
    await expect(file(w.examId, w.cand(1), [3, 3])).rejects.toMatchObject({ code: 'INVALID_OBJECTION' });
    await expect(file(w.examId, w.cand(1), [{ q: 3, claimed: 'E' }])).rejects.toMatchObject({ code: 'INVALID_OBJECTION' });
    await expect(file(w.examId, w.cand(1), [])).rejects.toMatchObject({ code: 'INVALID_OBJECTION' });
    expect((await h.db.pool.query(`select count(*)::int as n from objection_batches where exam_id = $1`, [w.examId])).rows[0].n).toBe(0);

    // no key at all
    await h.seat('o-nokey', [{ candidateId: 'x1', rollNo: 'SG26000001', shift: 1 }]);
    await expect(file('o-nokey', 'x1', [1])).rejects.toMatchObject({ status: 409, code: 'NO_KEY_PUBLISHED' });

    // objection window: version 2 allows objections for one hour of EXAM time
    const deadline = new Date(h.clock.nowMs(w.examId) + 3_600_000).toISOString();
    await h.publish(w.examId, { basedOn: 1, changes: [{ shift: 1, q: 1, answers: flip(answersOf(w.key, 1, 1)) }], objectionDeadline: deadline });
    await file(w.examId, w.cand(1), [10]); // inside the window
    h.clock.advance(3_600_001, w.examId);
    await expect(file(w.examId, w.cand(1), [11])).rejects.toMatchObject({ status: 409, code: 'OBJECTION_WINDOW_CLOSED' });
    h.clock.advance(-3_600_001, w.examId);
    await file(w.examId, w.cand(1), [11]); // the exam clock decides, not the wall clock

    await withTx(h.db.pool, (tx) => finaliseVersion(tx, h.deps, w.examId, 2));
    await expect(file(w.examId, w.cand(1), [12])).rejects.toMatchObject({ status: 409, code: 'KEY_FINAL' });
  });

  it('one objection per (candidate, question): concurrent identical requests make ONE batch; overlapping requests never duplicate a question', async () => {
    const w = await world('o-conc', 2);
    const identical = await Promise.all([1, 2, 3, 4, 5].map(() => file(w.examId, w.cand(1), [20, 21, 22])));
    expect(new Set(identical.map((r) => r.batchId)).size).toBe(1);
    expect(identical.filter((r) => r.created)).toHaveLength(1);
    expect(await h.events('objection.batch_submitted', w.examId)).toHaveLength(1);

    const overlapping = await Promise.allSettled([[30, 31], [31, 32], [32, 33], [33, 34], [34, 35]].map((qs) => file(w.examId, w.cand(2), qs)));
    const ok = overlapping.filter((r) => r.status === 'fulfilled') as Array<PromiseFulfilledResult<Awaited<ReturnType<typeof file>>>>;
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of overlapping.filter((x) => x.status === 'rejected')) expect((r as PromiseRejectedResult).reason).toMatchObject({ status: 409, code: 'DUPLICATE_OBJECTION' });
    const dup = await h.db.pool.query(`select q, count(*)::int as n from objections where exam_id = $1 and candidate_id = $2 group by q having count(*) > 1`, [w.examId, w.cand(2)]);
    expect(dup.rows).toEqual([]);
    for (const r of ok) {
      const n = await h.db.pool.query(`select count(*)::int as n from objections where batch_id = $1`, [r.value.batchId]);
      expect(n.rows[0].n).toBe(r.value.questions.length);
    }
    // the unique constraint is the backstop even for code that bypasses the service
    await expect(
      h.db.pool.query(
        `insert into objections (objection_id, exam_id, batch_id, candidate_id, roll_no, shift, q, claimed, reason, status, fee_paise, filed_against_version, created_at)
         select 'dup-1', exam_id, batch_id, candidate_id, roll_no, shift, q, claimed, reason, 'AWAITING_PAYMENT', fee_paise, filed_against_version, created_at from objections where exam_id = $1 and candidate_id = $2 limit 1`,
        [w.examId, w.cand(1)],
      ),
    ).rejects.toThrow(/objections_candidate_question_uq/);
  });

  it('payment.captured files a batch exactly once, however many times / how concurrently it is delivered; wrong payers and amounts are not filed', async () => {
    const w = await world('o-pay', 4);
    const b = await file(w.examId, w.cand(1), [1, 2, 3]);
    expect(b.amountPaise).toBe(3 * FEE);

    await pay(w.examId, b.batchId, w.cand(2), 3 * FEE); // somebody else's money
    await pay(w.examId, b.batchId, w.cand(1), 2 * FEE); // too little
    await pay(w.examId, b.batchId, w.cand(1), 3 * FEE, undefined, 'EXAM_FEE'); // an exam fee is not an objection fee
    await pay(w.examId, 'no-such-batch', w.cand(1), 3 * FEE);
    expect((await h.db.pool.query(`select status from objection_batches where batch_id = $1`, [b.batchId])).rows[0].status).toBe('AWAITING_PAYMENT');
    expect(await h.events('objection.filed', w.examId)).toHaveLength(0);
    const alerts = await h.events('ops.alert', w.examId);
    expect(alerts.map((a) => a.kind).sort()).toEqual(['OBJECTION_PAYMENT_MISMATCH', 'OBJECTION_PAYMENT_MISMATCH', 'OBJECTION_PAYMENT_UNKNOWN_BATCH']);

    // delivered 6 times at once, each with its own message id (the inbox cannot help here): ONE filing
    await Promise.all(Array.from({ length: 6 }, () => pay(w.examId, b.batchId, w.cand(1), 3 * FEE)));
    await pay(w.examId, b.batchId, w.cand(1), 3 * FEE); // and once more later
    const filed = await h.events('objection.filed', w.examId);
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ batchId: b.batchId });
    expect(filed[0]!.items.map((i: { q: number }) => i.q)).toEqual([1, 2, 3]);
    expect((await status(w.examId)).map((r) => r.status)).toEqual(['FILED', 'FILED', 'FILED']);
  });

  it('decision rule: upheld iff the question changed (answer changed, alternate added, dropped); refund = the fee; the note says why', async () => {
    const w = await world('o-rule', 2);
    const k = w.key;
    const alt = (answersOf(k, 1, 2) === 'A' ? 'B' : 'A') + answersOf(k, 1, 2).replace(/[AB]/g, '');
    const b = await file(w.examId, w.cand(1), [1, 2, 3, 4, 5]);
    await pay(w.examId, b.batchId, w.cand(1), 5 * FEE);
    expect(await h.events('objection.decided', w.examId)).toHaveLength(0); // nothing to decide against yet

    await h.publish(w.examId, {
      basedOn: 1,
      reason: 'committee',
      changes: [
        { shift: 1, q: 1, answers: flip(answersOf(k, 1, 1)) }, // answer changed
        { shift: 1, q: 2, answers: [...new Set((answersOf(k, 1, 2) + alt).split(''))].sort().join('') }, // alternate accepted (superset)
        { shift: 1, q: 3, drop: true }, // dropped
        { shift: 2, q: 4, answers: flip(answersOf(k, 2, 4)) }, // a change on ANOTHER paper does not count
      ],
    });
    const decided = await h.events('objection.decided', w.examId);
    expect(decided).toHaveLength(1);
    expect(decided[0]!.keyVersion).toBe(2);
    const byQ = Object.fromEntries(decided[0]!.items.map((i: any) => [i.q, i]));
    expect(byQ[1]).toMatchObject({ upheld: true, refundPaise: FEE, candidateId: w.cand(1), shift: 1, batchId: b.batchId, note: `Q1 key changed from ${answersOf(k, 1, 1)} to ${flip(answersOf(k, 1, 1))} in version 2` });
    expect(byQ[2]).toMatchObject({ upheld: true, refundPaise: FEE });
    expect(byQ[3]).toMatchObject({ upheld: true, refundPaise: FEE, note: `Q3 was dropped in version 2 (key was ${answersOf(k, 1, 3)})` });
    expect(byQ[4]).toMatchObject({ upheld: false, refundPaise: 0, note: `Q4 key unchanged (${answersOf(k, 1, 4)}) in version 2` });
    expect(byQ[5]).toMatchObject({ upheld: false, refundPaise: 0 });
    expect((await status(w.examId)).map((r) => r.status)).toEqual(['UPHELD', 'UPHELD', 'UPHELD', 'REJECTED', 'REJECTED']);
  });

  it('each objection is decided EXACTLY ONCE: repeated, concurrent and swept decisions emit nothing more', async () => {
    const w = await world('o-once', 6);
    const batches = [];
    for (let i = 1; i <= 6; i++) {
      const b = await file(w.examId, w.cand(i), [1, 2, 3]);
      await pay(w.examId, b.batchId, w.cand(i), 3 * FEE);
      batches.push(b);
    }
    // publish v2 (decides all 18) but ALSO race explicit decisions against it
    const results = await Promise.allSettled([
      h.publish(w.examId, { basedOn: 1, reason: 'committee', changes: [{ shift: 1, q: 1, answers: flip(answersOf(w.key, 1, 1)) }, { shift: 2, q: 2, drop: true }] }),
    ]);
    expect(results[0]!.status).toBe('fulfilled');
    const again = await Promise.all([1, 2, 3, 4].map(() => withTx(h.db.pool, async (tx) => decideFiled(tx, h.deps, w.examId, 2))));
    expect(again.every((r) => r.decided === 0)).toBe(true);
    expect(await withTx(h.db.pool, (tx) => decideFiled(tx, h.deps, w.examId, 1))).toMatchObject({ decided: 0 });
    expect(await sweepStuckObjections(h.ctx)).toBe(0);

    const events = await h.events('objection.decided', w.examId);
    const ids = events.flatMap((e) => e.items.map((i: { objectionId: string }) => i.objectionId));
    expect(ids).toHaveLength(18);
    expect(new Set(ids).size).toBe(18);
    const inv = await keysInvariants(h.db.pool, w.examId);
    expect(inv.checks.every((c) => c.ok)).toBe(true);

    // and a decided objection is frozen by the database itself
    await expect(h.db.pool.query(`update objections set status = 'REJECTED' where exam_id = $1 and status = 'UPHELD'`, [w.examId])).rejects.toThrow(/already decided/);
    await expect(h.db.pool.query(`update objections set status = 'FILED' where exam_id = $1`, [w.examId])).rejects.toThrow(/already decided/);
    await expect(h.db.pool.query(`delete from objections where exam_id = $1`, [w.examId])).rejects.toThrow(/never deleted/);
    // AWAITING_PAYMENT -> UPHELD (skipping FILED) is illegal too
    const b = await file(w.examId, w.cand(1), [40]);
    await expect(h.db.pool.query(`update objections set status = 'UPHELD', decided_in_version = 2 where batch_id = $1`, [b.batchId])).rejects.toThrow(/illegal objection transition/);
  });

  it('a payment that lands AFTER the revised key was published is decided at once against the newest version', async () => {
    const w = await world('o-late', 2);
    const b = await file(w.examId, w.cand(1), [7, 8]);
    await h.publish(w.examId, { basedOn: 1, reason: 'committee', changes: [{ shift: 1, q: 7, answers: flip(answersOf(w.key, 1, 7)) }] });
    expect(await h.events('objection.decided', w.examId)).toHaveLength(0); // unpaid: not filed, not decided
    await pay(w.examId, b.batchId, w.cand(1), 2 * FEE);
    const decided = await h.events('objection.decided', w.examId);
    expect(decided).toHaveLength(1);
    expect(decided[0]!.items.map((i: any) => [i.q, i.upheld, i.refundPaise])).toEqual([[7, true, FEE], [8, false, 0]]);
    expect((await h.events('objection.filed', w.examId))).toHaveLength(1);
  });

  it('finalising decides what is still FILED (rejected: nothing changed) and closes the window for good', async () => {
    const w = await world('o-fin', 2);
    const b = await file(w.examId, w.cand(1), [9]);
    await pay(w.examId, b.batchId, w.cand(1), FEE);
    const pending = await file(w.examId, w.cand(2), [9]); // created before finalisation, paid after
    const fin = await withTx(h.db.pool, (tx) => finaliseVersion(tx, h.deps, w.examId, 1));
    expect(fin.decisions).toMatchObject({ decided: 1, upheld: 0, rejected: 1 });
    await pay(w.examId, pending.batchId, w.cand(2), FEE);
    const rows = await status(w.examId);
    expect(rows.map((r) => [r.status, r.decided_in_version])).toEqual([['REJECTED', 1], ['REJECTED', 1]]);
    expect(rows[0]!.note).toBe(`Q9 key unchanged (${answersOf(w.key, 1, 9)}) in version 1`);
    await expect(file(w.examId, w.cand(1), [10])).rejects.toMatchObject({ code: 'KEY_FINAL' });
  });

  it('12,000 objections filed and paid: one revision decides them all, in batches of <= 500, each exactly once; re-running changes nothing', async () => {
    const examId = 'o-scale';
    const w = await world(examId, 3);
    const N = 12_000;
    await h.db.pool.query(
      `insert into objection_batches (batch_id, exam_id, candidate_id, roll_no, shift, status, amount_paise, filed_against_version, created_at, paid_at)
       select 'b' || g, $1, 'cand' || g, 'SG26' || lpad(g::text, 6, '0'), 1 + g % 3, 'PAID', ${FEE}, 1, now(), now() from generate_series(1, ${N}) g`,
      [examId],
    );
    await h.db.pool.query(
      `insert into objections (objection_id, exam_id, batch_id, candidate_id, roll_no, shift, q, claimed, reason, status, fee_paise, filed_against_version, created_at)
       select 'o' || g, $1, 'b' || g, 'cand' || g, 'SG26' || lpad(g::text, 6, '0'), 1 + g % 3, 1 + g % 150, 'A', 'r', 'FILED', ${FEE}, 1, now() from generate_series(1, ${N}) g`,
      [examId],
    );
    // the revision changes Q1..Q10 of every shift and drops Q20 of shift 1
    const changes = [1, 2, 3].flatMap((shift) => Array.from({ length: 10 }, (_, i) => ({ shift, q: i + 1, answers: flip(answersOf(w.key, shift, i + 1)) })));
    changes.push({ shift: 1, q: 20, drop: true } as any);
    const changed = new Set(changes.map((c) => `${c.shift}:${c.q}`));
    let expectedUpheld = 0;
    for (let g = 1; g <= N; g++) if (changed.has(`${1 + (g % 3)}:${1 + (g % 150)}`)) expectedUpheld++;

    const t0 = Date.now();
    const r = await h.publish(examId, { basedOn: 1, reason: 'committee', changes });
    const ms = Date.now() - t0;
    expect(r.decisions).toMatchObject({ decided: N, upheld: expectedUpheld, rejected: N - expectedUpheld });

    const events = await h.events('objection.decided', examId);
    expect(events).toHaveLength(Math.ceil(N / 500));
    for (const e of events) expect(e.items.length).toBeLessThanOrEqual(500);
    const items = events.flatMap((e) => e.items as Array<{ objectionId: string; upheld: boolean; refundPaise: number }>);
    expect(items).toHaveLength(N);
    expect(new Set(items.map((i) => i.objectionId)).size).toBe(N);
    expect(items.filter((i) => i.upheld)).toHaveLength(expectedUpheld);
    expect(items.every((i) => (i.upheld ? i.refundPaise === FEE : i.refundPaise === 0))).toBe(true);

    expect(await withTx(h.db.pool, (tx) => decideFiled(tx, h.deps, examId, 2))).toMatchObject({ decided: 0 });
    expect(await h.events('objection.decided', examId)).toHaveLength(events.length);
    const inv = await keysInvariants(h.db.pool, examId);
    expect(inv.checks.every((c) => c.ok), JSON.stringify(inv.checks.filter((c) => !c.ok))).toBe(true);
    console.info(`decided ${N} objections (${expectedUpheld} upheld) in ${events.length} events: ${ms} ms including the publication`);
  });

  it('KEYS-2 and KEYS-3 can fail: a doubled decision event or a decision that contradicts the key is reported', async () => {
    const w = await world('o-inv', 2);
    const b = await file(w.examId, w.cand(1), [1]);
    await pay(w.examId, b.batchId, w.cand(1), FEE);
    await h.publish(w.examId, { basedOn: 1, reason: 'committee', changes: [{ shift: 1, q: 1, answers: flip(answersOf(w.key, 1, 1)) }] });
    expect((await keysInvariants(h.db.pool, w.examId)).checks.every((c) => c.ok)).toBe(true);

    // duplicate the decision event in the outbox (what a bug emitting twice would look like)
    await h.db.pool.query(`insert into outbox (id, exchange, routing_key, body) select gen_random_uuid(), exchange, routing_key, body from outbox where body->>'type' = 'objection.decided' and body->>'examId' = $1`, [w.examId]);
    expect((await keysInvariants(h.db.pool, w.examId)).checks.find((c) => c.id === 'KEYS-2')).toMatchObject({ ok: false });

    // an UPHELD objection whose question did not change
    await h.db.pool.query(`alter table objections disable trigger objections_guard`);
    try {
      await h.db.pool.query(`update objections set filed_against_version = 2 where exam_id = $1`, [w.examId]);
      expect((await keysInvariants(h.db.pool, w.examId)).checks.find((c) => c.id === 'KEYS-3')).toMatchObject({ ok: false });
    } finally {
      await h.db.pool.query(`alter table objections enable trigger objections_guard`);
    }
  });

  it('seat.assigned is applied by assignmentVersion: late and repeated events never move a candidate back', async () => {
    const examId = 'o-seat-ver';
    await h.seat(examId, [{ candidateId: 'm1', rollNo: 'SG26000001', shift: 1, assignmentVersion: 1 }]);
    await h.seat(examId, [{ candidateId: 'm1', rollNo: 'SG26000001', shift: 3, assignmentVersion: 3 }]); // moved
    await h.seat(examId, [{ candidateId: 'm1', rollNo: 'SG26000001', shift: 2, assignmentVersion: 2 }]); // late, older
    await h.seat(examId, [{ candidateId: 'm1', rollNo: 'SG26000001', shift: 3, assignmentVersion: 3 }]); // repeated
    const r = await h.db.pool.query(`select shift, assignment_version from roll_shift where exam_id = $1`, [examId]);
    expect(r.rows).toEqual([{ shift: 3, assignment_version: 3 }]);
    // and a single event carrying the same roll twice is reduced to its newest assignment
    await h.seat(examId, [
      { candidateId: 'm2', rollNo: 'SG26000002', shift: 1, assignmentVersion: 1 },
      { candidateId: 'm2', rollNo: 'SG26000002', shift: 2, assignmentVersion: 2 },
    ]);
    expect((await h.db.pool.query(`select shift from roll_shift where exam_id = $1 and roll_no = 'SG26000002'`, [examId])).rows[0].shift).toBe(2);
  });

  it('HTTP: only experts decide and list; a candidate sees only their own objections', async () => {
    const w = await world('o-roles', 3);
    const http = await h.startHttp();
    try {
      const b1 = await file(w.examId, w.cand(1), [1]);
      await file(w.examId, w.cand(2), [2]);
      await pay(w.examId, b1.batchId, w.cand(1), FEE);
      const P = `/api/v1/exams/${w.examId}`;
      expect((await http.call('GET', `${P}/objections`, candidate(w.cand(1)))).status).toBe(403);
      expect((await http.call('GET', `${P}/objections`, null)).status).toBe(401);
      expect((await http.call('POST', `${P}/objections/decide`, candidate(w.cand(1)), {})).status).toBe(403);
      const mine = await http.call('GET', `${P}/objections/me`, candidate(w.cand(1)));
      expect(mine.body.objections.map((o: any) => [o.q, o.status])).toEqual([[1, 'FILED']]);
      expect((await http.call('GET', `${P}/objections/me`, candidate(w.cand(2)))).body.objections.map((o: any) => o.status)).toEqual(['AWAITING_PAYMENT']);

      const list = await http.call('GET', `${P}/objections?status=FILED`, expert);
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0]).toMatchObject({ candidateId: w.cand(1), q: 1 });
      const summary = await http.call('GET', `${P}/objections/summary`, expert);
      expect(summary.body).toMatchObject({ total: 2, byStatus: { FILED: 1, AWAITING_PAYMENT: 1, UPHELD: 0, REJECTED: 0 } });
      expect(summary.body.mostContested[0]).toMatchObject({ total: 1 });

      // paginate: 5 objections by one candidate, pages of 2
      const b5 = await file(w.examId, w.cand(3), [11, 12, 13, 14, 15]);
      const seen: number[] = [];
      let cursor: string | null = null;
      do {
        const page: any = await http.call('GET', `${P}/objections?status=AWAITING_PAYMENT&limit=2${cursor ? `&cursor=${cursor}` : ''}`, expert);
        for (const i of page.body.items) seen.push(i.q);
        cursor = page.body.nextCursor;
      } while (cursor);
      expect(seen.sort((a, b) => a - b)).toEqual([2, 11, 12, 13, 14, 15]);
      expect(b5.questions).toHaveLength(5);

      // explicit decision: no-op when nothing was revised and nothing changed; REJECTS the filed one (key unchanged)
      const d = await http.call('POST', `${P}/objections/decide`, expert, { keyVersion: 1 });
      expect(d.status).toBe(200);
      expect(d.body).toMatchObject({ decided: 1, upheld: 0, rejected: 1 });
      const d2 = await http.call('POST', `${P}/objections/decide`, expert, {});
      expect(d2.body).toMatchObject({ decided: 0 });
      expect((await http.call('POST', `${P}/objections/decide`, expert, { keyVersion: 9 })).status).toBe(404);
    } finally {
      await http.close();
    }
  });
});
