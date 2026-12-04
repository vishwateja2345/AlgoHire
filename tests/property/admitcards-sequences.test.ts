import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { JOBS_EXCHANGE, QUEUES } from '@ph/contracts';
import { TransientError } from '@ph/kernel';
import { healRun } from '../../services/admitcards/heal';
import { computeInvariants } from '../../services/admitcards/invariants';
import { handlePlan, startRun } from '../../services/admitcards/planner';
import { SimulatedCrash, handleRender } from '../../services/admitcards/render';
import { sweepOnce } from '../../services/admitcards/sweeper';
import {
  BUCKETS,
  assignSeats,
  cid,
  deliver,
  events,
  makeHarness,
  photoBytes,
  photoKey,
  q,
  range,
  roll,
  seatItem,
  seedCandidates,
  seedCentres,
  seedExam,
  sha256,
} from '../integration/admitcards-helpers';
import type { Harness, JobRow } from '../integration/admitcards-helpers';

/**
 * Random interleavings of everything that can happen to admit cards - releases, job deliveries in ANY order (with
 * duplicates, crashes, concurrent bursts, sweeper re-sends), seat moves / photo updates / withdrawals / centre
 * cancellations arriving late, twice or out of order - against the real handlers and a real Postgres.
 *
 *  SAFETY  after every step: CARD-1..8 hold (at most one live card, counters equal rows, no stale live card, tokens valid...)
 *  CONVERGE after quiescence + one more release: every entitled candidate has exactly one ISSUED live card equal to their
 *           current seat and photo, nobody else has a live card, every run completed, and the events tell the same story
 *           (one card.issued per issued version, one card.invalidated per invalid version).
 */

type Seat = { c: number; centre: number; shift: number; seatNo: number; v: number };
type Action =
  | { t: 'release' }
  | { t: 'jobs'; n: number; seed: number; dup: boolean }
  | { t: 'crash'; seed: number; at: number }
  | ({ t: 'seat' } & Seat)
  | { t: 'seatBatch'; cs: number[]; centre: number; shift: number; v: number }
  | { t: 'photo'; c: number; v: number }
  | { t: 'withdraw'; c: number }
  | { t: 'unseat'; c: number }
  | { t: 'centre'; k: number; cancelled: boolean; addr: number; ts: number }
  | { t: 'redeliver'; i: number }
  | { t: 'sweep' }
  | { t: 'breakPhoto'; c: number }
  | { t: 'fixPhoto'; c: number }
  | { t: 'heal' }
  | { t: 'burst'; a: Action[] };

/** the action language for a world of `k` candidates; bursts run 2..maxBurst actions at the same time */
function actions(k: number, maxBurst: number): fc.Arbitrary<Action> {
  const cand = fc.integer({ min: 1, max: k });
  const simple: fc.Arbitrary<Action> = fc.oneof(
    { weight: 3, arbitrary: fc.constant<Action>({ t: 'release' }) },
    { weight: 6, arbitrary: fc.record({ t: fc.constant('jobs' as const), n: fc.integer({ min: 1, max: 6 }), seed: fc.nat(1000), dup: fc.boolean() }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('crash' as const), seed: fc.nat(1000), at: fc.integer({ min: 0, max: 5 }) }) },
    { weight: 5, arbitrary: fc.record({ t: fc.constant('seat' as const), c: cand, centre: fc.integer({ min: 1, max: 3 }), shift: fc.integer({ min: 1, max: 3 }), seatNo: fc.integer({ min: 1, max: 30 }), v: fc.integer({ min: 1, max: 6 }) }) },
    // one event moving several candidates (in arbitrary order): the lock-order-sensitive case
    { weight: k > 10 ? 4 : 1, arbitrary: fc.record({ t: fc.constant('seatBatch' as const), cs: fc.uniqueArray(cand, { minLength: 2, maxLength: Math.min(k, 12) }), centre: fc.integer({ min: 1, max: 3 }), shift: fc.integer({ min: 1, max: 3 }), v: fc.integer({ min: 1, max: 6 }) }) },
    { weight: 4, arbitrary: fc.record({ t: fc.constant('photo' as const), c: cand, v: fc.integer({ min: 1, max: 5 }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('withdraw' as const), c: cand }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('unseat' as const), c: cand }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('centre' as const), k: fc.integer({ min: 1, max: 3 }), cancelled: fc.boolean(), addr: fc.nat(3), ts: fc.integer({ min: -2, max: 5 }) }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('redeliver' as const), i: fc.nat(50) }) },
    { weight: 2, arbitrary: fc.constant<Action>({ t: 'sweep' }) },
    // failure injection: a photo object disappears from storage (renders fail, cards park), comes back, the operator heals
    { weight: 2, arbitrary: fc.record({ t: fc.constant('breakPhoto' as const), c: cand }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('fixPhoto' as const), c: cand }) },
    { weight: 1, arbitrary: fc.constant<Action>({ t: 'heal' }) },
  );
  return fc.oneof({ weight: 7, arbitrary: simple }, { weight: 2, arbitrary: fc.record({ t: fc.constant('burst' as const), a: fc.array(simple, { minLength: 2, maxLength: maxBurst }) }) });
}

interface Delivered {
  type: string;
  payload: unknown;
  id: string;
  occurredAt: string;
}

class Sim {
  delivered: Delivered[] = [];
  /** photo objects currently "lost" from storage: key -> bytes to restore */
  broken = new Map<string, Buffer>();
  constructor(readonly h: Harness) {}

  async send(type: string, payload: unknown, occurredAt?: string): Promise<void> {
    const id = await deliver(this.h, type, payload, occurredAt ? { occurredAt } : {});
    this.delivered.push({ type, payload, id, occurredAt: occurredAt ?? this.h.clock.iso(this.h.examId) });
  }

  /** deliver a random subset of pending jobs, in random order, optionally twice; crash = die mid-chunk and get redelivered */
  async jobs(a: { n: number; seed: number; dup: boolean }, crashAt?: number): Promise<void> {
    const pending = (await this.h.db.pool.query(`select seq from outbox where published_at is null and exchange = $1`, [JOBS_EXCHANGE])).rows.map((r) => r.seq as number);
    let s = a.seed + 1;
    const rnd = () => (s = (s * 48271) % 2147483647) / 2147483647;
    const chosen = [...pending].sort(() => rnd() - 0.5).slice(0, a.n);
    // take exactly those rows; concurrent workers that chose the same ones simply get fewer (SKIP LOCKED: never wait, never deadlock)
    const { rows } = await this.h.db.pool.query(
      `with t as (select seq from outbox where seq = any($1::bigint[]) and published_at is null order by seq for update skip locked)
       update outbox o set published_at = now() from t where o.seq = t.seq returning o.seq, o.routing_key, o.priority, o.body`,
      [chosen],
    );
    const mine = rows.map((r) => ({ seq: r.seq as number, routingKey: r.routing_key as string, priority: r.priority as number, env: r.body })) as JobRow[];
    for (const job of mine) {
      const crash = crashAt !== undefined && job.routingKey === QUEUES.jobsCardsRender.name;
      try {
        await this.runOne(job, crash ? crashAt : undefined);
        if (a.dup) await this.runOne(job);
      } catch (e) {
        if (e instanceof SimulatedCrash || e instanceof TransientError) {
          // the broker redelivers it
          await this.h.db.pool.query(`update outbox set published_at = null where seq = $1`, [job.seq]);
        } else throw e;
      }
    }
  }

  private async runOne(job: JobRow, crashAt?: number): Promise<void> {
    if (job.routingKey === QUEUES.jobsCardsPlan.name) await handlePlan(this.h.deps, job.env);
    else
      await handleRender(this.h.deps, job.env, crashAt === undefined ? undefined : { afterStored: (_c, i) => { if (i >= crashAt) throw new SimulatedCrash('kill -9'); } });
  }

  async perform(a: Action): Promise<void> {
    const { h } = this;
    h.clock.advance(1_000, h.examId);
    switch (a.t) {
      case 'release':
        await startRun(h.deps, h.examId, 'RELEASE', 'prop');
        return;
      case 'jobs':
        return this.jobs(a);
      case 'crash':
        return this.jobs({ n: 1, seed: a.seed, dup: false }, a.at);
      case 'seat':
        return this.send('seat.assigned', { runId: 'alloc-prop', kind: 'MANUAL', items: [seatItem({ n: a.c, centreId: `C-00${a.centre}`, shift: a.shift, seatNo: a.seatNo, version: a.v })] });
      case 'seatBatch':
        return this.send('seat.assigned', {
          runId: 'alloc-prop-batch',
          kind: 'CANCEL_MOVE',
          items: a.cs.map((c, i) => seatItem({ n: c, centreId: `C-00${a.centre}`, shift: a.shift, seatNo: 100 + i, version: a.v })),
        });
      case 'photo': {
        const bytes = photoBytes(a.c, a.v);
        await h.store.put(BUCKETS.photos, photoKey(h.examId, a.c, a.v), bytes);
        return this.send('application.photo_updated', { candidateId: cid(a.c), rollNo: roll(a.c), photo: { key: photoKey(h.examId, a.c, a.v), version: a.v, sha256: sha256(bytes) }, updatedAt: h.clock.iso(h.examId) });
      }
      case 'withdraw':
        return this.send('application.withdrawn', { candidateId: cid(a.c), rollNo: roll(a.c), reason: 'withdrew' });
      case 'unseat': {
        const s = (await q(h, `select centre_id, shift, seat_no from seats where exam_id = $1 and candidate_id = $2`, [h.examId, cid(a.c)]))[0];
        if (!s) return;
        return this.send('seat.released', { items: [{ candidateId: cid(a.c), rollNo: roll(a.c), centreId: s.centre_id, shift: s.shift, seatNo: s.seat_no, reason: 'released' }] });
      }
      case 'centre': {
        const at = new Date(Date.parse(h.clock.iso(h.examId)) + a.ts * 1000).toISOString();
        return this.send(
          'centre.upserted',
          { items: [{ centreId: `C-00${a.k}`, name: `Government College ${a.k}`, district: `D0${a.k}`, address: `address variant ${a.addr}`, seatsPerShift: 100, groundSeats: 5, scribeSlots: 2, status: a.cancelled ? 'CANCELLED' : 'ACTIVE' }] },
          at,
        );
      }
      case 'redeliver': {
        if (!this.delivered.length) return;
        const d = this.delivered[a.i % this.delivered.length]!;
        await deliver(h, d.type, d.payload, { id: d.id, occurredAt: d.occurredAt }); // same message id: must be a no-op
        return;
      }
      case 'sweep': {
        await h.db.pool.query(`update cards set enqueued_at = now() - interval '10 minutes', attempted_at = null where exam_id = $1 and status = 'QUEUED'`, [h.examId]);
        h.deps.signals = { renderQueue: async () => ({ messages: 0, consumers: 1 }) };
        await sweepOnce(h.deps, { examId: h.examId });
        return;
      }
      case 'breakPhoto': {
        const row = (await q(h, `select photo_key from candidates where exam_id = $1 and candidate_id = $2`, [h.examId, cid(a.c)]))[0];
        const key = row?.photo_key as string | undefined;
        const obj = key ? h.store.objects.get(`${h.deps.buckets.photos}/${key}`) : undefined;
        if (key && obj) {
          this.broken.set(key, obj);
          h.store.objects.delete(`${h.deps.buckets.photos}/${key}`);
        }
        return;
      }
      case 'fixPhoto': {
        const row = (await q(h, `select photo_key from candidates where exam_id = $1 and candidate_id = $2`, [h.examId, cid(a.c)]))[0];
        const key = row?.photo_key as string | undefined;
        if (key && this.broken.has(key)) {
          h.store.objects.set(`${h.deps.buckets.photos}/${key}`, this.broken.get(key)!);
          this.broken.delete(key);
        }
        return;
      }
      case 'heal': {
        const r = (await q(h, `select run_id from card_runs where exam_id = $1 order by created_at desc limit 1`, [h.examId]))[0];
        if (r) await healRun(h.deps, h.examId, r.run_id as string, 'prop');
        return;
      }
      case 'burst':
        await Promise.all(a.a.map((x) => this.perform(x)));
    }
  }

  /** storage is repaired (what the operator does before healing) */
  fixAllPhotos(): void {
    for (const [key, bytes] of this.broken) this.h.store.objects.set(`${this.h.deps.buckets.photos}/${key}`, bytes);
    this.broken.clear();
  }

  /** deliver everything that is pending until nothing is left */
  async quiesce(): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const pending = await q(this.h, `select count(*)::int as n from outbox where published_at is null and exchange = $1`, [JOBS_EXCHANGE]);
      if (pending[0].n === 0) return;
      await this.jobs({ n: 1000, seed: i, dup: false });
    }
    throw new Error('jobs did not quiesce');
  }
}

async function safety(h: Harness, where: string, o: { allowParked?: boolean } = {}): Promise<void> {
  const r = await computeInvariants(h.deps, h.examId);
  // CARD-8 ("no card is parked as failed") is the operator-attention check: expected while photos are being broken on purpose
  const bad = r.checks.filter((c) => !c.ok && !(o.allowParked && c.id === 'CARD-8'));
  if (bad.length) {
    if (process.env.PROP_DEBUG) {
      console.log('RUNS', JSON.stringify(await q(h, 'select run_id, state, total, done, failed, cancelled, plan_cursor from card_runs where exam_id = $1', [h.examId])));
      console.log('CARDS', JSON.stringify(await q(h, 'select candidate_id, version, status, run_id from cards where exam_id = $1', [h.examId])));
      console.log('JOBS', JSON.stringify(await q(h, `select seq, routing_key, published_at is not null as pub, body->>'examId' as exam from outbox where exchange = 'ph.jobs' order by seq`)));
    }
    throw new Error(`${where}: ${bad.map((b) => `${b.id} ${JSON.stringify(b.detail)}`).join(' | ')}`);
  }
}

/** what the spec says every candidate's card situation must be once everything has settled */
async function oracle(h: Harness): Promise<void> {
  const rows = await q(
    h,
    `select c.candidate_id, c.roll_no, c.status, c.completed, c.photo_key, c.photo_version,
            s.centre_id, s.shift, s.seat_no, s.ground, s.scribe, s.released, ce.status as centre_status
       from candidates c
       left join seats s on s.exam_id = c.exam_id and s.candidate_id = c.candidate_id
       left join centres ce on ce.exam_id = s.exam_id and ce.centre_id = s.centre_id
      where c.exam_id = $1 order by c.roll_no`,
    [h.examId],
  );
  for (const r of rows) {
    const entitled = r.status === 'ACTIVE' && r.completed && r.photo_key !== null && r.centre_id !== null && !r.released && (r.centre_status ?? 'ACTIVE') !== 'CANCELLED';
    const live = await q(h, `select * from cards where exam_id = $1 and candidate_id = $2 and status in ('QUEUED','ISSUED')`, [h.examId, r.candidate_id]);
    if (entitled) {
      expect(live, `${r.roll_no} must have exactly one live card`).toHaveLength(1);
      if (live[0]!.status !== 'ISSUED' && process.env.PROP_DEBUG) {
        console.log('STUCK CARD', JSON.stringify(await q(h, `select version, status, run_id, ordinal, urgent, fail_count, failed_at, attempted_at, enqueued_at, now() as now from cards where exam_id = $1 and candidate_id = $2 order by version`, [h.examId, r.candidate_id])));
        console.log(
          'JOBS FOR IT',
          JSON.stringify(
            (await q(h, `select seq, routing_key, priority, published_at, body->'payload' as payload, created_at from outbox where exchange = 'ph.jobs' and body->>'examId' = $1 order by seq`, [h.examId])).filter((j) => JSON.stringify(j.payload).includes(r.candidate_id)),
          ),
        );
      }
      expect(live[0]).toMatchObject({ status: 'ISSUED', centre_id: r.centre_id, shift: r.shift, seat_no: r.seat_no, ground: r.ground, scribe: r.scribe, photo_version: r.photo_version, photo_key: r.photo_key });
    } else {
      expect(live, `${r.roll_no} must have no live card`).toHaveLength(0);
    }
    // versions only ever go up, one per row
    const vs = (await q(h, `select version from cards where exam_id = $1 and candidate_id = $2 order by version`, [h.examId, r.candidate_id])).map((x) => x.version as number);
    expect(vs).toEqual(range(1, vs.length));
  }
  expect(await q(h, `select run_id, state from card_runs where exam_id = $1 and state <> 'COMPLETED'`, [h.examId])).toEqual([]); // liveness: every run finished
  expect(await q(h, `select candidate_id from cards where exam_id = $1 and status = 'QUEUED'`, [h.examId])).toEqual([]); // nothing left waiting

  // the events tell the same story as the rows
  const issued = (await events<{ items: Array<{ candidateId: string; version: number }> }>(h, 'card.issued')).flatMap((e) => e.payload.items.map((i) => `${i.candidateId}:${i.version}`));
  const invalidated = (await events<{ items: Array<{ candidateId: string; version: number; token: string }> }>(h, 'card.invalidated')).flatMap((e) => e.payload.items.map((i) => `${i.candidateId}:${i.version}`));
  expect(new Set(issued).size, 'card.issued is never repeated for a version').toBe(issued.length);
  expect(new Set(invalidated).size, 'card.invalidated is never repeated for a version').toBe(invalidated.length);
  const everIssued = (await q(h, `select candidate_id, version from cards where exam_id = $1 and issued_at is not null`, [h.examId])).map((c) => `${c.candidate_id}:${c.version}`);
  const invalid = (await q(h, `select candidate_id, version from cards where exam_id = $1 and status in ('SUPERSEDED','WITHDRAWN')`, [h.examId])).map((c) => `${c.candidate_id}:${c.version}`);
  expect([...issued].sort()).toEqual([...everIssued].sort());
  expect([...invalidated].sort()).toEqual([...invalid].sort());
}

/** deadlocks Postgres has detected in this database so far (the lock protocol is designed so that there are none) */
async function deadlocks(h: Harness): Promise<number> {
  return (await q(h, `select deadlocks::int as n from pg_stat_database where datname = current_database()`))[0].n as number;
}

function defineProperty(label: string, o: { k: number; maxBurst: number; maxActions: number; runs: number; tuning: Parameters<typeof makeHarness>[0] }): void {
  describe(`admit cards under random interleavings (${label})`, () => {
    let base: Harness;
    beforeAll(async () => {
      base = await makeHarness(o.tuning);
    });
    afterAll(async () => base?.close());

    let run = 0;
    it(
      'safety after every step, convergence to the spec at quiescence, no deadlock',
      async () => {
        const before = await deadlocks(base);
        await fc.assert(
          fc.asyncProperty(fc.array(actions(o.k, o.maxBurst), { minLength: 3, maxLength: o.maxActions }), async (acts) => {
            const h: Harness = { ...base, examId: `prop-${++run}` };
            h.deps = { ...base.deps };
            const sim = new Sim(h);
            await seedExam(h);
            await seedCentres(h, 3);
            await seedCandidates(h, 1, o.k);
            await assignSeats(h, range(1, o.k).map((n) => ({ n })));

            for (const [i, a] of acts.entries()) {
              await sim.perform(a);
              await safety(h, `after step ${i} ${JSON.stringify(a)}`, { allowParked: true });
            }
            // storage is repaired; jobs drain; whatever got parked meanwhile still needs the operator
            sim.fixAllPhotos();
            await sim.quiesce();
            await safety(h, 'after quiescence', { allowParked: true });
            const lastRun = (await q(h, `select run_id from card_runs where exam_id = $1 order by created_at desc limit 1`, [h.examId]))[0];
            if (lastRun) await healRun(h.deps, h.examId, lastRun.run_id as string, 'prop');
            await sim.quiesce();
            // one more release collects whatever the events alone do not create, then everything must converge
            await startRun(h.deps, h.examId, 'RELEASE', 'prop');
            await sim.quiesce();
            await safety(h, 'after final release'); // strict: nothing parked, every invariant
            await oracle(h);
          }),
          {
            numRuns: Number(process.env.PROP_RUNS ?? o.runs),
            endOnFailure: false,
            // replay a reported counterexample: PROP_SEED=... PROP_PATH=...
            ...(process.env.PROP_SEED ? { seed: Number(process.env.PROP_SEED) } : {}),
            ...(process.env.PROP_PATH ? { path: process.env.PROP_PATH } : {}),
          },
        );
        expect(await deadlocks(base), 'Postgres reported deadlocks: the lock order (advisory locks sorted -> card rows -> run row) was violated').toBe(before);
      },
      900_000,
    );
  });
}

defineProperty('6 candidates, tiny chunks and batches', { k: 6, maxBurst: 3, maxActions: 22, runs: 40, tuning: { chunkSize: 3, planBatch: 2, renderConcurrency: 3, progressEveryMs: 0, maxFails: 3 } });
defineProperty('stress: 30 candidates, multi-candidate seat batches, bursts of up to 6 concurrent actions', {
  k: 30,
  maxBurst: 6,
  maxActions: 30,
  runs: 12,
  tuning: { chunkSize: 5, planBatch: 7, renderConcurrency: 4, progressEveryMs: 0, maxFails: 3 },
});

