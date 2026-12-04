import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import { AppError, TransientError } from '@ph/kernel';
import type { Envelope } from '@ph/contracts';
import { getMine, saveDraft, submit, uploadPhoto, withdraw } from '../../services/applications/applications';
import { createExam } from '../../services/applications/exams';
import { invariants } from '../../services/applications/invariants';
import { deliver, outboxEvents, paymentCaptured, paymentWaived, png, q, startHarness, validProfile } from '../integration/applications-testkit';
import type { Harness } from '../integration/applications-testkit';

/**
 * Model-based test of the whole application life cycle. Random sequences of candidate actions, payment events
 * (fresh, duplicated, re-delivered, arriving before the application is submitted, retried later) and withdrawals run against
 * the real service code and a small executable model of the SPECIFICATION; afterwards the database, the announced events and the
 * invariants must all agree with the model.
 */
const DAY = 86_400_000;
const CANDIDATES = 4;
const PHOTO_VARIANTS = 3;

type Action =
  | { t: 'save'; c: number; full: boolean }
  | { t: 'photo'; c: number; v: number }
  | { t: 'submit'; c: number }
  | { t: 'apply'; c: number; v: number } // the happy path in one go: complete profile, photo, submit
  | { t: 'pay'; c: number }
  | { t: 'waive'; c: number }
  | { t: 'objectionPay'; c: number }
  | { t: 'withdraw'; c: number }
  | { t: 'redeliver'; pick: number }
  | { t: 'retry'; pick: number }
  | { t: 'closeWindow' };

const cand = fc.nat(CANDIDATES - 1);
const arbAction: fc.Arbitrary<Action> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ t: fc.constant('save' as const), c: cand, full: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('photo' as const), c: cand, v: fc.nat(PHOTO_VARIANTS - 1) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('submit' as const), c: cand }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('apply' as const), c: cand, v: fc.nat(PHOTO_VARIANTS - 1) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('pay' as const), c: cand }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('waive' as const), c: cand }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('objectionPay' as const), c: cand }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('withdraw' as const), c: cand }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('redeliver' as const), pick: fc.nat(1000) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('retry' as const), pick: fc.nat(1000) }) },
  { weight: 1, arbitrary: fc.constant({ t: 'closeWindow' as const }) },
);

interface Model {
  status: 'NONE' | 'DRAFT' | 'SUBMITTED' | 'COMPLETE' | 'WITHDRAWN';
  full: boolean;
  photoVariant: number | null;
  photoVersion: number;
  roll: number | null;
  fee: 'PENDING' | 'PAID' | 'WAIVED';
  completed: number;
  withdrawn: number;
  submitted: number;
  photoEvents: number[];
}

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const codeOf = (e: unknown): string => (e instanceof AppError ? e.code : e instanceof TransientError ? 'TRANSIENT' : `UNEXPECTED:${String(e)}`);
async function outcome<T>(f: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
  try {
    return { ok: true, value: await f() };
  } catch (e) {
    return { ok: false, code: codeOf(e) };
  }
}
const rollNo = (n: number | null): string | null => (n === null ? null : `SG26${String(n).padStart(6, '0')}`);

describe('application life cycle (model-based)', () => {
  it('any sequence of actions, duplicates and re-deliveries keeps the database, the events and the invariants consistent with the model', async () => {
    // evidence that the generated sequences really reach the interesting corners (the test is not vacuous)
    const coverage = { COMPLETE: 0, WITHDRAWN: 0, SUBMITTED: 0, DRAFT: 0, duplicatesAbsorbed: 0, paymentBeforeSubmit: 0, retriesSucceeded: 0, photoAfterSubmit: 0, withdrawnThenPaid: 0, windowClosed: 0 };

    await fc.assert(
      fc.asyncProperty(fc.array(arbAction, { minLength: 4, maxLength: 36, size: 'max' }), async (actions) => {
        const now = h.clock.nowMs();
        const created = await createExam(h.deps, {
          id: `prop-${randomUUID().slice(0, 8)}`,
          name: 'Property exam',
          shortName: 'PROP',
          examDate: new Date(now + 40 * DAY).toISOString().slice(0, 10),
          applicationOpensAt: new Date(now - 2 * DAY).toISOString(),
          applicationClosesAt: new Date(now + 10 * DAY).toISOString(),
        });
        const examId = created.id;
        const ids = Array.from({ length: CANDIDATES }, () => randomUUID());
        const model: Model[] = ids.map(() => ({ status: 'NONE', full: false, photoVariant: null, photoVersion: 0, roll: null, fee: 'PENDING', completed: 0, withdrawn: 0, submitted: 0, photoEvents: [] }));
        let nextRoll = 1;
        let closed = false;
        const delivered: Envelope<any>[] = []; // successfully handled messages (candidates for re-delivery)
        const pending: Array<{ env: Envelope<any>; c: number }> = []; // failed (transient) messages the broker would retry

        // what the SPECIFICATION says happens when a payment/waiver for candidate c is processed now
        const settle = (c: number, kind: 'PAID' | 'WAIVED'): 'ok' | 'transient' => {
          const m = model[c]!;
          if (m.status === 'NONE' || m.status === 'DRAFT') return 'transient';
          if (m.status === 'SUBMITTED') {
            m.status = 'COMPLETE';
            m.fee = kind;
            m.completed++;
          } else if (m.status === 'WITHDRAWN' && m.fee === 'PENDING') {
            m.fee = kind; // fee fact recorded, the application stays withdrawn
            coverage.withdrawnThenPaid++;
          }
          return 'ok';
        };

        const step = async (a: Action): Promise<void> => {
          const label = JSON.stringify(a);
          switch (a.t) {
            case 'apply': {
              await step({ t: 'save', c: a.c, full: true });
              await step({ t: 'photo', c: a.c, v: a.v });
              await step({ t: 'submit', c: a.c });
              break;
            }
            case 'save': {
              const m = model[a.c]!;
              const res = await outcome(() => saveDraft(h.deps, examId, ids[a.c]!, a.full ? validProfile(a.c + 1) : { name: `Partial ${a.c}` }));
              if (closed) expect(res, label).toEqual({ ok: false, code: 'WINDOW_CLOSED' });
              else if (m.status === 'NONE' || m.status === 'DRAFT') {
                expect(res.ok, label).toBe(true);
                m.status = 'DRAFT';
                m.full ||= a.full;
              } else expect(res, label).toEqual({ ok: false, code: m.status === 'WITHDRAWN' ? 'APPLICATION_WITHDRAWN' : 'ALREADY_SUBMITTED' });
              break;
            }
            case 'photo': {
              const m = model[a.c]!;
              const res = await outcome(() => uploadPhoto(h.deps, examId, ids[a.c]!, png(a.v)));
              if (m.status === 'WITHDRAWN') expect(res, label).toEqual({ ok: false, code: 'APPLICATION_WITHDRAWN' });
              else if (closed && (m.status === 'NONE' || m.status === 'DRAFT')) expect(res, label).toEqual({ ok: false, code: 'WINDOW_CLOSED' });
              else {
                expect(res.ok, label).toBe(true);
                if (m.status === 'NONE') m.status = 'DRAFT';
                if (m.photoVariant === a.v) expect(res.ok && res.value.unchanged, label).toBe(true);
                else {
                  m.photoVariant = a.v;
                  m.photoVersion++;
                  if (m.status === 'SUBMITTED' || m.status === 'COMPLETE') {
                    m.photoEvents.push(m.photoVersion);
                    coverage.photoAfterSubmit++;
                  }
                  expect(res.ok && res.value.photo.version, label).toBe(m.photoVersion);
                }
              }
              break;
            }
            case 'submit': {
              const m = model[a.c]!;
              const res = await outcome(() => submit(h.deps, examId, ids[a.c]!));
              if (m.status === 'WITHDRAWN') expect(res, label).toEqual({ ok: false, code: 'APPLICATION_WITHDRAWN' });
              else if (m.status === 'SUBMITTED' || m.status === 'COMPLETE') expect(res.ok && res.value.rollNo, label).toBe(rollNo(m.roll));
              else if (m.status === 'NONE') expect(res, label).toEqual({ ok: false, code: 'PROFILE_INCOMPLETE' });
              else if (closed) expect(res, label).toEqual({ ok: false, code: 'WINDOW_CLOSED' });
              else if (!m.full || m.photoVersion === 0) expect(res, label).toEqual({ ok: false, code: 'PROFILE_INCOMPLETE' });
              else {
                m.status = 'SUBMITTED';
                m.roll = nextRoll++;
                m.submitted++;
                expect(res.ok && res.value.rollNo, label).toBe(rollNo(m.roll));
              }
              break;
            }
            case 'pay':
            case 'waive':
            case 'objectionPay': {
              const env = a.t === 'waive' ? paymentWaived(examId, ids[a.c]!) : paymentCaptured(examId, ids[a.c]!, a.t === 'objectionPay' ? { purpose: 'OBJECTION_FEE', refId: 'b1' } : {});
              const res = await outcome(() => deliver(h, env, 0));
              if (a.t === 'objectionPay') {
                expect(res.ok && res.value, label).toBe('ok');
                break;
              }
              if (settle(a.c, a.t === 'waive' ? 'WAIVED' : 'PAID') === 'transient') {
                expect(res, label).toEqual({ ok: false, code: 'TRANSIENT' });
                pending.push({ env, c: a.c });
                coverage.paymentBeforeSubmit++;
              } else {
                expect(res.ok && res.value, label).toBe('ok');
                delivered.push(env);
              }
              break;
            }
            case 'redeliver': {
              if (delivered.length === 0) break;
              const res = await outcome(() => deliver(h, delivered[a.pick % delivered.length]!, 1));
              expect(res.ok && res.value, 'a re-delivered message must be absorbed by the inbox').toBe('duplicate');
              coverage.duplicatesAbsorbed++;
              break;
            }
            case 'retry': {
              if (pending.length === 0) break;
              const idx = a.pick % pending.length;
              const { env, c } = pending[idx]!;
              const res = await outcome(() => deliver(h, env, 1));
              if (settle(c, env.type === 'payment.waived' ? 'WAIVED' : 'PAID') === 'transient') {
                expect(res, 'still no submitted application: retried again').toEqual({ ok: false, code: 'TRANSIENT' });
              } else {
                expect(res.ok && res.value).toBe('ok');
                pending.splice(idx, 1);
                delivered.push(env);
                coverage.retriesSucceeded++;
              }
              break;
            }
            case 'withdraw': {
              const m = model[a.c]!;
              const res = await outcome(() => withdraw(h.deps, examId, ids[a.c]!, 'property test'));
              if (m.status === 'NONE') expect(res, label).toEqual({ ok: false, code: 'APPLICATION_NOT_FOUND' });
              else if (m.status === 'DRAFT') expect(res, label).toEqual({ ok: false, code: 'NOT_SUBMITTED' });
              else if (m.status === 'WITHDRAWN') expect(res.ok && res.value.alreadyWithdrawn, label).toBe(true);
              else {
                expect(res.ok && res.value.alreadyWithdrawn, label).toBe(false);
                m.status = 'WITHDRAWN';
                m.withdrawn++;
              }
              break;
            }
            case 'closeWindow':
              if (!closed) {
                h.clock.advance(11 * DAY, examId);
                closed = true;
                coverage.windowClosed++;
              }
              break;
          }
        };
        for (const a of actions) await step(a);

        // ---- the database agrees with the model
        for (const [c, m] of model.entries()) {
          if (m.status !== 'NONE') coverage[m.status]++;
          const rows = await q(h, `select status, roll_no, photo_version, fee_status, waived from applications where exam_id = $1 and candidate_id = $2`, [examId, ids[c]!]);
          if (m.status === 'NONE') {
            expect(rows).toHaveLength(0);
            continue;
          }
          expect(rows, `candidate ${c}`).toHaveLength(1);
          expect(rows[0]).toMatchObject({ status: m.status, roll_no: rollNo(m.roll), photo_version: m.photoVersion, fee_status: m.fee, waived: m.fee === 'WAIVED' });
          expect((await getMine(h.deps, examId, ids[c]!)).status).toBe(m.status); // the candidate's own view never contradicts the row
        }

        // ---- the announced events agree with the model: each exactly as often as the model says, in life-cycle order
        const events = await outboxEvents(h, examId);
        const about = (type: string, id: string) => events.filter((e) => e.type === type && (e.payload.candidateId === id || e.payload.items?.some((i: { candidateId: string }) => i.candidateId === id)));
        const rank: Record<string, number> = { 'application.submitted': 0, 'application.photo_updated': 1, 'application.completed': 1, 'application.withdrawn': 2 };
        for (const [c, m] of model.entries()) {
          const id = ids[c]!;
          expect(about('application.submitted', id), `submitted events of ${c}`).toHaveLength(m.submitted);
          expect(about('application.completed', id), `completed events of ${c}`).toHaveLength(m.completed);
          expect(about('application.withdrawn', id), `withdrawn events of ${c}`).toHaveLength(m.withdrawn);
          expect(about('application.photo_updated', id).map((e) => e.payload.photo.version), `photo events of ${c}`).toEqual(m.photoEvents);
          const order = events.filter((e) => e.type !== 'exam.created' && about(e.type, id).includes(e)).map((e) => e.type);
          expect(order.map((t) => rank[t]!), `event order of ${c}: ${order.join(' > ')}`).toEqual(order.map((t) => rank[t]!).sort((x, y) => x - y));
          if (order.includes('application.completed')) expect(order.indexOf('application.submitted')).toBeLessThan(order.indexOf('application.completed'));
          if (order.includes('application.withdrawn') && order.includes('application.completed')) expect(order.indexOf('application.completed')).toBeLessThan(order.indexOf('application.withdrawn')); // never completed after the withdrawal
        }
        expect(
          events
            .filter((e) => e.type === 'application.submitted')
            .map((e) => e.payload.rollNo)
            .sort(),
        ).toEqual(Array.from({ length: nextRoll - 1 }, (_, i) => rollNo(i + 1))); // gap-free, no duplicates

        // ---- and the service's own invariants hold
        for (const check of (await invariants(h.deps, examId)).checks) expect(check.ok, `${check.id} ${JSON.stringify(check.detail)}`).toBe(true);
      }),
      { numRuns: 80, endOnFailure: true },
    );

    for (const [what, n] of Object.entries(coverage)) expect(n, `the generated sequences never exercised: ${what}`).toBeGreaterThan(0);
  });
});
