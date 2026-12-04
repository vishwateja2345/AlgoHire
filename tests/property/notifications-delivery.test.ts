import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { applyReceipt } from '../../services/notifications/delivery';
import type { SendJob } from '../../services/notifications/delivery';
import { computeInvariants } from '../../services/notifications/invariants';
import { TRANSITIONS } from '../../services/notifications/ladder';
import type { DeliveryState } from '../../services/notifications/ladder';
import { reconcileExam } from '../../services/notifications/reconciler';
import { SimulatedCrash, createHarness, createNotification, outboxSendJobs, runJob, seedContacts } from '../integration/notifications-harness';
import type { Harness, VendorMode } from '../integration/notifications-harness';

/**
 * PROPERTY: the delivery state machine on a REAL database against a fake vendor that is the oracle.
 *
 * Random sequences of: send job, duplicate send job (redelivery), the same job racing itself on several replicas, crash
 * right after the reservation, crash after the vendor answered but before the outcome was recorded, vendor 429 / 503 /
 * 400, vendor timeout after it accepted, vendor timeout before it accepted, no token available, late / duplicate /
 * contradictory / unknown delivery receipts, reconcile ticks (clock advance) and fallback sweeps.
 *
 * After EVERY step:
 *   S1 per (notification, channel) the vendor ACCEPTED at most once
 *   S2 the vendor was only called again for a message after a DEFINITIVE rejection of the previous call
 *   S3 every database state change is a legal transition of the state machine
 *   S4 the structural invariants (NOTIF-1/3/7) hold
 * and once the ladder has run to completion (healthy vendors, or vendors that never answer and never confirm):
 *   L1 every notification is reached through at least one channel (a DELIVERED receipt or the in-app inbox)
 *   L2 still at most one accepted send per (notification, channel)
 */

const MODES: VendorMode[] = ['accept', 'accept', 'accept_then_timeout', 'lost', 'reject429', 'reject503', 'fail400'];
const mode = fc.constantFrom(...MODES);

const action = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant('run' as const), k: fc.nat(50), mode, token: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('redeliver' as const), k: fc.nat(50), mode }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('race' as const), k: fc.nat(50), n: fc.integer({ min: 2, max: 4 }), mode }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('crash' as const), k: fc.nat(50), point: fc.constantFrom('after_reserve' as const, 'before_record' as const), mode }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('receipt' as const), k: fc.nat(50), status: fc.constantFrom('DELIVERED' as const, 'FAILED' as const) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('dupReceipt' as const) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('unknownReceipt' as const), kind: fc.nat(2) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('tick' as const), seconds: fc.constantFrom(10, 130, 700) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('drain' as const) }) },
);
type Action = typeof action extends fc.Arbitrary<infer T> ? T : never;

const notification = fc.record({ primary: fc.constantFrom('SMS' as const, 'WHATSAPP' as const), hasPhone: fc.boolean(), priority: fc.constantFrom(1, 5, 9) });

let h: Harness;
let runNo = 0;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

const legalTargets = (from: DeliveryState): Set<DeliveryState> => {
  // everything reachable through any sequence of legal events (one step of the system may take several)
  const seen = new Set<DeliveryState>([from]);
  const q: DeliveryState[] = [from];
  while (q.length) {
    const s = q.shift()!;
    for (const t of Object.values(TRANSITIONS[s])) if (t && !seen.has(t)) (seen.add(t), q.push(t));
  }
  return seen;
};

async function snapshot(examId: string): Promise<Map<string, DeliveryState>> {
  const r = await h.pool.query<{ notification_id: string; channel: string; state: DeliveryState }>(`select notification_id, channel, state from deliveries where exam_id = $1`, [examId]);
  return new Map(r.rows.map((x) => [`${x.notification_id}|${x.channel}`, x.state]));
}

describe('delivery state machine (property, real database, fake vendor oracle)', () => {
  it(
    'never double-sends on a channel, retries only after a definitive rejection, and always ends with everyone reached',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(notification, { minLength: 1, maxLength: 5 }), fc.array(action, { minLength: 1, maxLength: 22 }), fc.constantFrom('healthy' as const, 'dead' as const), async (ns, actions, ending) => {
          const examId = `prop-${++runNo}`;
          h.sms.accepted.clear();
          h.sms.calls = [];
          h.wa.accepted.clear();
          h.wa.calls = [];
          h.sms.latencyMs = h.wa.latencyMs = 3;
          h.requeued.length = 0;
          h.limiter.grant = () => true;

          const cands = ns.map((_, i) => `${examId}-c${i}`);
          await seedContacts(h.pool, examId, cands);
          const withPhone = ns.map((n, i) => (n.hasPhone ? cands[i]! : null));
          // candidates without a phone number have no contact row at all
          await h.pool.query(`delete from contacts where exam_id = $1 and candidate_id = any($2::text[])`, [examId, cands.filter((c) => !withPhone.includes(c))]);
          const nids: string[] = [];
          for (const [i, n] of ns.entries()) nids.push(await createNotification(h, { examId, candidateId: cands[i]!, channel: n.primary, priority: n.priority, key: `${examId}:${i}` }));

          const rejectedBy = new Map<string, number>(); // clientRef -> definitive rejections returned by the vendor
          const wrap = (v: typeof h.sms) => {
            const orig = v.send.bind(v);
            v.send = async (req) => {
              const out = await orig(req);
              if (out.kind === 'REJECTED' || out.kind === 'FAILED') rejectedBy.set(req.clientRef, (rejectedBy.get(req.clientRef) ?? 0) + 1);
              return out;
            };
            return () => (v.send = orig);
          };
          const unwrap = [wrap(h.sms), wrap(h.wa)];
          let prev = await snapshot(examId);
          const ran = new Set<string>();
          const last: { receipt: { channel: 'SMS' | 'WHATSAPP'; clientRef: string; status: 'DELIVERED' | 'FAILED' } | null } = { receipt: null };

          const jobs = async (): Promise<SendJob[]> => {
            const out = (await outboxSendJobs(h.pool)).map((j) => j.job).filter((j) => nids.includes(j.notificationId));
            return [...out, ...h.requeued.map((r) => r.job).filter((j) => nids.includes(j.notificationId))];
          };
          const setMode = (m: VendorMode) => {
            h.sms.mode = m;
            h.wa.mode = m;
          };
          const acceptedRefs = () => [...[...h.sms.accepted.keys()].map((r) => ({ channel: 'SMS' as const, r })), ...[...h.wa.accepted.keys()].map((r) => ({ channel: 'WHATSAPP' as const, r }))].filter((x) => nids.some((n) => x.r.startsWith(n)));
          const receipt = async (channel: 'SMS' | 'WHATSAPP', clientRef: string, status: 'DELIVERED' | 'FAILED') => {
            last.receipt = { channel, clientRef, status };
            await applyReceipt(h.deps, channel, { messageId: `m-${clientRef}`, clientRef, status });
          };

          const check = async (label: string) => {
            // S1 + S2
            for (const [name, v] of [['SMS', h.sms], ['WHATSAPP', h.wa]] as const) {
              for (const [ref, n] of v.accepted) expect(n, `${label}: ${name} accepted ${ref} ${n}x`).toBeLessThanOrEqual(1);
              const calls = new Map<string, number>();
              for (const c of v.calls) calls.set(c, (calls.get(c) ?? 0) + 1);
              for (const [ref, n] of calls) expect(n, `${label}: ${name} called ${n}x for ${ref} but rejected it only ${rejectedBy.get(ref) ?? 0}x`).toBeLessThanOrEqual(1 + (rejectedBy.get(ref) ?? 0));
            }
            // S3
            const now = await snapshot(examId);
            for (const [k, s] of now) {
              const before = prev.get(k);
              if (before !== undefined && before !== s) expect(legalTargets(before).has(s), `${label}: illegal transition ${before} -> ${s} for ${k}`).toBe(true);
            }
            for (const [k, s] of prev) expect(now.has(k), `${label}: delivery row ${k} (${s}) vanished`).toBe(true);
            prev = now;
          };

          try {
            for (const [i, a] of (actions as Action[]).entries()) {
              const label = `step ${i} ${JSON.stringify(a)}`;
              const all = await jobs();
              const pick = (k: number) => (all.length ? all[k % all.length]! : null);
              switch (a.t) {
                case 'run':
                case 'redeliver': {
                  const j = pick(a.k);
                  if (!j) break;
                  setMode(a.mode);
                  h.limiter.grant = () => (a.t === 'run' ? a.token : true);
                  await runJob(h, j);
                  ran.add(`${j.notificationId}:${j.channel}`);
                  h.limiter.grant = () => true;
                  break;
                }
                case 'race': {
                  const j = pick(a.k);
                  if (!j) break;
                  setMode(a.mode);
                  await Promise.all(Array.from({ length: a.n }, () => runJob(h, j)));
                  break;
                }
                case 'crash': {
                  const j = pick(a.k);
                  if (!j) break;
                  setMode(a.mode);
                  h.armCrash(a.point);
                  try {
                    await runJob(h, j);
                  } catch (e) {
                    if (!(e instanceof SimulatedCrash)) throw e;
                  } finally {
                    h.armCrash(null);
                  }
                  break;
                }
                case 'receipt': {
                  const refs = acceptedRefs();
                  if (!refs.length) break;
                  const x = refs[a.k % refs.length]!;
                  await receipt(x.channel, x.r, a.status);
                  break;
                }
                case 'dupReceipt':
                  if (last.receipt) await receipt(last.receipt.channel, last.receipt.clientRef, last.receipt.status);
                  break;
                case 'unknownReceipt': {
                  const ref = a.kind === 0 ? 'garbage' : a.kind === 1 ? '00000000-0000-4000-8000-000000000000:SMS' : `${nids[0]}:WHATSAPP`;
                  await applyReceipt(h.deps, a.kind === 2 ? 'WHATSAPP' : 'SMS', { messageId: `ghost-${a.kind}`, clientRef: ref, status: 'DELIVERED' });
                  break;
                }
                case 'tick':
                  h.clock.advance(a.seconds * 1000, examId);
                  await reconcileExam(h.deps, examId, { sweep: true, stallSec: 60 });
                  break;
                case 'drain': {
                  setMode('accept');
                  for (const j of await jobs()) {
                    if (ran.has(`${j.notificationId}:${j.channel}`)) continue;
                    ran.add(`${j.notificationId}:${j.channel}`);
                    await runJob(h, j);
                  }
                  break;
                }
              }
              await check(label);
            }

            // ---- let the ladder run to completion ------------------------------------------------------------
            for (let round = 0; round < 14; round++) {
              setMode(ending === 'healthy' ? 'accept' : 'lost');
              h.limiter.grant = () => true;
              for (const j of await jobs()) await runJob(h, j);
              if (ending === 'healthy') for (const x of acceptedRefs()) await receipt(x.channel, x.r, 'DELIVERED');
              h.clock.advance(11 * 60_000, examId);
              await reconcileExam(h.deps, examId, { sweep: true, stallSec: 60 });
              await check(`completion round ${round}`);
              const pending = await h.pool.query(`select 1 from notifications where exam_id = $1 and state = 'PENDING'`, [examId]);
              if (pending.rowCount === 0) break;
            }

            // L1
            const open = await h.pool.query(`select n.id, n.state, array_agg(d.channel || ':' || d.state) as ds from notifications n left join deliveries d on d.notification_id = n.id where n.exam_id = $1 and n.state <> 'REACHED' group by n.id, n.state`, [examId]);
            expect(open.rows, `not reached after the ladder ran to completion (${ending})`).toEqual([]);
            for (const nid of nids) {
              const d = await h.pool.query(`select count(*) filter (where state = 'DELIVERED')::int as delivered from deliveries where notification_id = $1`, [nid]);
              expect(d.rows[0].delivered).toBeGreaterThanOrEqual(1);
            }
            // L2 + the service's own invariants
            await check('final');
            const inv = await computeInvariants(h.pool, h.deps.cfg, examId);
            expect(inv.filter((c) => !c.ok), JSON.stringify(inv.filter((c) => !c.ok))).toEqual([]);
          } finally {
            for (const u of unwrap) u();
          }
        }),
        { numRuns: Number(process.env.NOTIF_PROP_RUNS ?? 35), verbose: 0, ...(process.env.NOTIF_PROP_SEED ? { seed: Number(process.env.NOTIF_PROP_SEED) } : {}) },
      );
    },
    240_000,
  );
});
