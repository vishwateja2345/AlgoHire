import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDb, withTx } from '@ph/kernel';
import type { Pool, TestDb, Tx } from '@ph/kernel';
import { INTENT_STATUSES, canTransition } from '../../services/payments/domain';

/**
 * The invariants below must hold even if the application is buggy, restarted mid-way or bypassed: every test here talks
 * SQL straight to the database and tries to break a money rule. The database must say no (or refuse to COMMIT).
 */
let db: TestDb;
let pool: Pool;
const EXAM = 'exam-guards';
const NOW = '2026-12-05T04:30:00Z';

beforeAll(async () => {
  db = await createTestDb('payments');
  pool = db.pool;
});
afterAll(async () => {
  await db.drop();
});

type Q = Pick<Pool, 'query'> | Pick<Tx, 'query'>;

async function slot(candidateId: string, purpose = 'EXAM_FEE', refId = '', amount = 50_000, q: Q = pool): Promise<string> {
  const id = randomUUID();
  await q.query(`insert into obligations (id, exam_id, candidate_id, purpose, ref_id, amount_paise, created_at) values ($1,$2,$3,$4,$5,$6,$7)`, [id, EXAM, candidateId, purpose, refId, amount, NOW]);
  return id;
}

interface IntentOpts {
  obligationId: string;
  candidateId: string;
  purpose?: string;
  refId?: string;
  amount?: number;
  status?: string;
  attempt?: number;
  orderId?: string | null;
  captured?: number | null;
}
async function intent(o: IntentOpts, q: Q = pool): Promise<string> {
  const id = randomUUID();
  await q.query(
    `insert into intents (id, exam_id, candidate_id, purpose, ref_id, obligation_id, attempt, amount_paise, status, order_id, captured_amount_paise, created_at, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
    [id, EXAM, o.candidateId, o.purpose ?? 'EXAM_FEE', o.refId ?? '', o.obligationId, o.attempt ?? 1, o.amount ?? 50_000, o.status ?? 'PENDING', o.orderId ?? null, o.captured ?? null, NOW],
  );
  return id;
}

async function ledger(o: { intentId: string; candidateId: string; kind: string; amount: number; ref: string; purpose?: string; refId?: string }, q: Q = pool): Promise<void> {
  await q.query(`insert into ledger_entries (id, exam_id, candidate_id, intent_id, kind, amount_paise, ref, purpose, ref_id, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
    randomUUID(),
    EXAM,
    o.candidateId,
    o.intentId,
    o.kind,
    o.amount,
    o.ref,
    o.purpose ?? 'EXAM_FEE',
    o.refId ?? '',
    NOW,
  ]);
}

/** A captured fee: intent CAPTURED + its CHARGE line, committed together as the application does. */
async function capturedFee(candidateId: string, amount = 50_000): Promise<{ obligationId: string; intentId: string }> {
  return withTx(pool, async (tx) => {
    const obligationId = await slot(candidateId, 'EXAM_FEE', '', amount, tx);
    const intentId = await intent({ obligationId, candidateId, amount, status: 'CAPTURED', captured: amount, orderId: `order_${randomUUID()}` }, tx);
    await ledger({ intentId, candidateId, kind: 'CHARGE', amount, ref: `charge:${intentId}` }, tx);
    return { obligationId, intentId };
  });
}

const refusal = (p: Promise<unknown>) => p.then(
  () => 'accepted',
  (e: { code?: string; message?: string }) => `${e.code ?? '?'}: ${e.message ?? ''}`,
);

describe('payments database guards: "paid once"', () => {
  it('two live intents for the same (candidate, purpose, ref) cannot exist; a new attempt is possible once the old one FAILED', async () => {
    const c = 'cand-live';
    const o = await slot(c);
    const first = await intent({ obligationId: o, candidateId: c, status: 'CREATED', attempt: 1 });
    for (const status of ['CREATED', 'PENDING', 'CAPTURED', 'DISPUTED'] as const) {
      const r = await refusal(intent({ obligationId: o, candidateId: c, status, attempt: 2, captured: status === 'CAPTURED' ? 50_000 : null }));
      expect(r).toMatch(/^23505/); // unique violation on intents_one_live_per_slot
    }
    await pool.query(`update intents set status = 'FAILED' where id = $1`, [first]);
    await intent({ obligationId: o, candidateId: c, status: 'PENDING', attempt: 2 }); // allowed now
    expect(await refusal(intent({ obligationId: o, candidateId: c, status: 'PENDING', attempt: 3 }))).toMatch(/^23505/);
    // dead attempts do not count: any number of FAILED/EXPIRED/DUPLICATE rows may sit next to the live one
    await intent({ obligationId: o, candidateId: c, status: 'EXPIRED', attempt: 4 });
  });

  it('a WAIVED intent also occupies the slot, so a waived candidate cannot get a payable intent', async () => {
    const c = 'cand-waived';
    const o = await slot(c);
    await withTx(pool, async (tx) => {
      const w = await intent({ obligationId: o, candidateId: c, status: 'WAIVED', amount: 0 }, tx);
      await ledger({ intentId: w, candidateId: c, kind: 'WAIVER', amount: 0, ref: `waiver:${EXAM}:${c}` }, tx);
    });
    expect(await refusal(intent({ obligationId: o, candidateId: c, status: 'PENDING', attempt: 2 }))).toMatch(/^23505/);
  });

  it('one gateway order belongs to at most one intent', async () => {
    const c1 = 'cand-order-1';
    const c2 = 'cand-order-2';
    await intent({ obligationId: await slot(c1), candidateId: c1, orderId: 'order_shared' });
    expect(await refusal(intent({ obligationId: await slot(c2), candidateId: c2, orderId: 'order_shared' }))).toMatch(/^23505/);
  });

  it('twenty concurrent attempts to open an intent for one slot create exactly one', async () => {
    const c = 'cand-race';
    const o = await slot(c);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => refusal(intent({ obligationId: o, candidateId: c, status: 'CREATED', attempt: i + 1 }))));
    expect(results.filter((r) => r === 'accepted')).toHaveLength(1);
    expect(results.filter((r) => r.startsWith('23505'))).toHaveLength(19);
  });
});

describe('payments database guards: the ledger', () => {
  it('a CHARGE ref can be written once: charge:<intentId> is structurally idempotent', async () => {
    const { intentId } = await capturedFee('cand-ledger-1');
    expect(await refusal(ledger({ intentId, candidateId: 'cand-ledger-1', kind: 'CHARGE', amount: 50_000, ref: `charge:${intentId}` }))).toMatch(/^23505/);
  });

  it('the ledger is append-only: no UPDATE, DELETE or TRUNCATE', async () => {
    const { intentId } = await capturedFee('cand-ledger-2');
    expect(await refusal(pool.query(`update ledger_entries set amount_paise = 1 where intent_id = $1`, [intentId]))).toMatch(/append-only/);
    expect(await refusal(pool.query(`delete from ledger_entries where intent_id = $1`, [intentId]))).toMatch(/append-only/);
    expect(await refusal(pool.query(`truncate ledger_entries`))).toMatch(/append-only/);
  });

  it('signs are enforced per kind (CHARGE > 0, REFUND < 0, WAIVER = 0)', async () => {
    const c = 'cand-ledger-3';
    const { intentId } = await capturedFee(c);
    expect(await refusal(ledger({ intentId, candidateId: c, kind: 'CHARGE', amount: -5, ref: 'x1' }))).toMatch(/23514/);
    expect(await refusal(ledger({ intentId, candidateId: c, kind: 'REFUND', amount: 5, ref: 'refund:x2' }))).toMatch(/23514/);
    expect(await refusal(ledger({ intentId, candidateId: c, kind: 'WAIVER', amount: 100, ref: 'x3' }))).toMatch(/23514/);
    expect(await refusal(ledger({ intentId, candidateId: c, kind: 'BONUS', amount: 100, ref: 'x4' }))).toMatch(/23514/);
  });

  it('a capture cannot commit without its CHARGE line, and a CHARGE cannot commit for an intent that is not captured', async () => {
    const c = 'cand-ledger-4';
    const o = await slot(c);
    const withoutCharge = withTx(pool, async (tx) => {
      await intent({ obligationId: o, candidateId: c, status: 'CAPTURED', captured: 50_000, orderId: 'order_nocharge' }, tx);
    });
    expect(await refusal(withoutCharge)).toMatch(/needs exactly one CHARGE/);

    const c2 = 'cand-ledger-5';
    const pending = await intent({ obligationId: await slot(c2), candidateId: c2, status: 'PENDING' });
    expect(await refusal(ledger({ intentId: pending, candidateId: c2, kind: 'CHARGE', amount: 50_000, ref: `charge:${pending}` }))).toMatch(/but has 1 charge/);

    // updating a pending intent to CAPTURED without the ledger line is refused at COMMIT too
    expect(await refusal(pool.query(`update intents set status = 'CAPTURED', captured_amount_paise = 50000 where id = $1`, [pending]))).toMatch(/needs exactly one CHARGE/);
    const still = await pool.query(`select status from intents where id = $1`, [pending]);
    expect(still.rows[0].status).toBe('PENDING');
  });

  it('a CHARGE must equal the captured amount, and "CAPTURED" requires the exact intent amount', async () => {
    const c = 'cand-ledger-6';
    const o = await slot(c);
    expect(await refusal(intent({ obligationId: o, candidateId: c, status: 'CAPTURED', amount: 50_000, captured: 40_000, orderId: 'order_short' }))).toMatch(/intents_captured_amount_ck/);
    const mismatch = withTx(pool, async (tx) => {
      const id = await intent({ obligationId: o, candidateId: c, status: 'CAPTURED', amount: 50_000, captured: 50_000, orderId: 'order_ok' }, tx);
      await ledger({ intentId: id, candidateId: c, kind: 'CHARGE', amount: 49_999, ref: `charge:${id}` }, tx);
    });
    expect(await refusal(mismatch)).toMatch(/needs exactly one CHARGE entry of its captured amount/);
  });

  it('a WAIVED intent needs exactly one WAIVER entry, and nobody else may have one', async () => {
    const c = 'cand-waiver-1';
    const o = await slot(c);
    expect(await refusal(withTx(pool, async (tx) => void (await intent({ obligationId: o, candidateId: c, status: 'WAIVED', amount: 0 }, tx))))).toMatch(/needs exactly one WAIVER/);
    const { intentId } = await capturedFee('cand-waiver-2');
    expect(await refusal(ledger({ intentId, candidateId: 'cand-waiver-2', kind: 'WAIVER', amount: 0, ref: `waiver:${EXAM}:cand-waiver-2` }))).toMatch(/23514/);
  });
});

describe('payments database guards: refunds', () => {
  const refundRequest = (q: Q, ref: string, candidateId: string, amount: number, intentId: string | null, status = 'PENDING', reason = 'OBJECTION_UPHELD') =>
    q.query(
      `insert into refund_requests (refund_ref, exam_id, candidate_id, reason, purpose, ref_id, intent_id, amount_paise, status, requested_at, processed_at) values ($1,$2,$3,$4,'OBJECTION_FEE','b1',$5,$6,$7,$8,$9)`,
      [ref, EXAM, candidateId, reason, intentId, amount, status, NOW, status === 'PROCESSED' ? NOW : null],
    );

  async function paidObjection(c: string, batch: string, amount: number): Promise<string> {
    return withTx(pool, async (tx) => {
      const o = await slot(c, 'OBJECTION_FEE', batch, amount, tx);
      const id = await intent({ obligationId: o, candidateId: c, purpose: 'OBJECTION_FEE', refId: batch, amount, status: 'CAPTURED', captured: amount, orderId: `order_${randomUUID()}` }, tx);
      await ledger({ intentId: id, candidateId: c, kind: 'CHARGE', amount, ref: `charge:${id}`, purpose: 'OBJECTION_FEE', refId: batch }, tx);
      return id;
    });
  }
  const processRefund = (intentId: string, c: string, ref: string, amount: number) =>
    withTx(pool, async (tx) => {
      await tx.query(`update refund_requests set status = 'PROCESSED', processed_at = $2 where refund_ref = $1`, [ref, NOW]);
      await ledger({ intentId, candidateId: c, kind: 'REFUND', amount: -amount, ref: `refund:${ref}`, purpose: 'OBJECTION_FEE', refId: 'b1' }, tx);
    });

  it('an upheld objection is refunded once: the refund ref is the primary key and the ledger ref is unique', async () => {
    const c = 'cand-refund-1';
    const intentId = await paidObjection(c, 'b1', 30_000);
    await refundRequest(pool, 'objection:o1', c, 10_000, intentId);
    expect(await refusal(refundRequest(pool, 'objection:o1', c, 10_000, intentId))).toMatch(/^23505/);
    await processRefund(intentId, c, 'objection:o1', 10_000);
    // a second REFUND line for the same ref is impossible, even from a "retry" that skipped the request
    expect(await refusal(ledger({ intentId, candidateId: c, kind: 'REFUND', amount: -10_000, ref: 'refund:objection:o1' }))).toMatch(/^23505/);
    // and the request cannot be reopened
    expect(await refusal(pool.query(`update refund_requests set status = 'PENDING' where refund_ref = 'objection:o1'`))).toMatch(/final/);
  });

  it('refunds can never exceed the charge (checked per intent, serialised under concurrency)', async () => {
    const c = 'cand-refund-2';
    const intentId = await paidObjection(c, 'b1', 30_000); // three questions
    for (let i = 0; i < 4; i++) await refundRequest(pool, `objection:cap-${i}`, c, 10_000, intentId);
    const outcomes = await Promise.all([0, 1, 2, 3].map((i) => refusal(processRefund(intentId, c, `objection:cap-${i}`, 10_000))));
    expect(outcomes.filter((r) => r === 'accepted')).toHaveLength(3);
    expect(outcomes.filter((r) => /exceeds the charge/.test(r))).toHaveLength(1);
    const total = await pool.query(`select coalesce(-sum(amount_paise),0)::int as refunded from ledger_entries where intent_id = $1 and kind = 'REFUND'`, [intentId]);
    expect(total.rows[0].refunded).toBe(30_000);
  });

  it('a refund needs a charge, and a PROCESSED request cannot commit without its REFUND line (nor the other way round)', async () => {
    const c = 'cand-refund-3';
    const uncharged = await intent({ obligationId: await slot(c, 'OBJECTION_FEE', 'b1'), candidateId: c, purpose: 'OBJECTION_FEE', refId: 'b1', status: 'PENDING' });
    await refundRequest(pool, 'objection:nocharge', c, 10_000, uncharged);
    expect(await refusal(processRefund(uncharged, c, 'objection:nocharge', 10_000))).toMatch(/exceeds the charge/);

    const intentId = await paidObjection('cand-refund-4', 'b1', 10_000);
    await refundRequest(pool, 'objection:half', 'cand-refund-4', 10_000, intentId);
    expect(await refusal(pool.query(`update refund_requests set status = 'PROCESSED', processed_at = $2 where refund_ref = $1`, ['objection:half', NOW]))).toMatch(/needs exactly one REFUND entry/);
    expect(await refusal(ledger({ intentId, candidateId: 'cand-refund-4', kind: 'REFUND', amount: -10_000, ref: 'refund:objection:half' }))).toMatch(/is PENDING but already has a REFUND/);
    expect(await refusal(ledger({ intentId, candidateId: 'cand-refund-4', kind: 'REFUND', amount: -1, ref: 'refund:objection:ghost' }))).toMatch(/has no refund request/);
  });

  it('the refund amount of a request cannot be rewritten', async () => {
    const c = 'cand-refund-5';
    const intentId = await paidObjection(c, 'b1', 10_000);
    await refundRequest(pool, 'objection:imm', c, 10_000, intentId);
    expect(await refusal(pool.query(`update refund_requests set amount_paise = 1 where refund_ref = 'objection:imm'`))).toMatch(/immutable/);
  });
});

describe('payments database guards: the state machine is monotonic', () => {
  it('the database trigger and the TypeScript state machine agree on every (from -> to) pair', async () => {
    const disagreements: string[] = [];
    for (const from of INTENT_STATUSES) {
      for (const to of INTENT_STATUSES) {
        if (from === to) continue;
        const c = await pool.connect();
        try {
          // never committed: the deferred ledger checks are irrelevant here, only the transition rule is under test
          await c.query('begin');
          const cand = `cand-matrix-${from}-${to}`;
          const o = await slot(cand, 'EXAM_FEE', '', 50_000, c);
          const id = await intent({ obligationId: o, candidateId: cand, status: from, captured: from === 'CAPTURED' || from === 'DUPLICATE' ? 50_000 : null }, c);
          let allowed = true;
          try {
            await c.query(`update intents set status = $2, captured_amount_paise = case when $2 = 'CAPTURED' then amount_paise else captured_amount_paise end where id = $1`, [id, to]);
          } catch (e) {
            if (!/illegal intent status transition/.test((e as Error).message)) throw e;
            allowed = false;
          }
          if (allowed !== canTransition(from, to)) disagreements.push(`${from} -> ${to}: database ${allowed ? 'allows' : 'refuses'}, TypeScript ${canTransition(from, to) ? 'allows' : 'refuses'}`);
        } finally {
          await c.query('rollback').catch(() => undefined);
          c.release();
        }
      }
    }
    expect(disagreements).toEqual([]);
  });

  it('CAPTURED is final: it cannot go back to FAILED, PENDING or anything else', async () => {
    const { intentId } = await capturedFee('cand-sm-1');
    for (const to of ['FAILED', 'PENDING', 'CREATED', 'EXPIRED', 'DISPUTED', 'WAIVED', 'DUPLICATE']) {
      expect(await refusal(pool.query(`update intents set status = $2 where id = $1`, [intentId, to]))).toMatch(/illegal intent status transition|needs exactly one|23514/);
    }
    const s = await pool.query(`select status from intents where id = $1`, [intentId]);
    expect(s.rows[0].status).toBe('CAPTURED');
  });

  it('identity, amount and the bound order cannot be rewritten; a recorded capture is immutable', async () => {
    const c = 'cand-sm-2';
    const id = await intent({ obligationId: await slot(c), candidateId: c, status: 'PENDING', orderId: 'order_bound' });
    expect(await refusal(pool.query(`update intents set order_id = 'order_other' where id = $1`, [id]))).toMatch(/already bound/);
    expect(await refusal(pool.query(`update intents set amount_paise = 1 where id = $1`, [id]))).toMatch(/immutable/);
    expect(await refusal(pool.query(`update intents set candidate_id = 'someone-else' where id = $1`, [id]))).toMatch(/immutable/);
    const { intentId } = await capturedFee('cand-sm-3');
    expect(await refusal(pool.query(`update intents set captured_amount_paise = 1 where id = $1`, [intentId]))).toMatch(/cannot be rewritten|23514/);
  });

  it('money rows are never deleted and fee policy versions are immutable', async () => {
    const { intentId, obligationId } = await capturedFee('cand-sm-4');
    expect(await refusal(pool.query(`delete from intents where id = $1`, [intentId]))).toMatch(/never deleted/);
    expect(await refusal(pool.query(`delete from obligations where id = $1`, [obligationId]))).toMatch(/never deleted/);
    await pool.query(`insert into fee_policy (exam_id, version, amount_paise, objection_fee_paise, waiver_categories, source, created_at) values ($1, 1, 50000, 10000, '{BPL}', 'test', $2)`, [EXAM, NOW]);
    expect(await refusal(pool.query(`update fee_policy set amount_paise = 1 where exam_id = $1`, [EXAM]))).toMatch(/immutable/);
    expect(await refusal(pool.query(`insert into fee_policy (exam_id, version, amount_paise, objection_fee_paise, waiver_categories, source, created_at) values ($1, 1, 1, 1, '{}', 'test', $2)`, [EXAM, NOW]))).toMatch(/^23505/);
  });

  it('a gateway callback delivered twice is stored once (eventId is the key)', async () => {
    const ins = () =>
      pool.query(`insert into gateway_callbacks (event_id, exam_id, type, received_at, last_delivered_at, payload) values ('evt_1', $1, 'payment.captured', $2, $2, '{}') on conflict (event_id) do nothing`, [EXAM, NOW]);
    expect((await ins()).rowCount).toBe(1);
    expect((await ins()).rowCount).toBe(0);
  });
});
