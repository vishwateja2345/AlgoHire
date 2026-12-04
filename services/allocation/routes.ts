import { z } from 'zod';
import { DISTRICTS } from '@ph/contracts';
import { accepted, conflict, notFound, route, sleep, tooEarly, unprocessable, withTx } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { httpError } from './common';
import type { OpDeps } from './common';
import { upsertCentres } from './centres';
import { generateCentres, summariseCentres } from './generate';
import { computeInvariants } from './invariants';
import { createRun, getRun, listRuns } from './runs';
import type { RunRecord } from './runs';
import { verifyRun } from './snapshot';
import { assignmentsDigest } from './store';

const TAG = 'Allocation';
const Exam = z.object({ examId: z.string().min(1).max(128).describe('Exam id') });
const ExamCentre = Exam.extend({ centreId: z.string().min(1).max(64) });
const ExamRun = Exam.extend({ runId: z.string().min(1).max(64) });
const int = (min: number, max: number, def?: number) => (def === undefined ? z.coerce.number().int().min(min).max(max) : z.coerce.number().int().min(min).max(max).default(def));
const districtNames = JSON.stringify(Object.fromEntries(DISTRICTS.map(({ code, name }) => [code, name])));

const CentreIn = z.object({
  centreId: z.string().min(1).max(64).describe('Centre id, e.g. C-001'),
  name: z.string().min(1).max(200),
  district: z.string().min(1).max(100).describe('District code (D01..D30); a district name is accepted and mapped to its code'),
  address: z.string().max(500).default(''),
  seatsPerShift: z.number().int().min(1).max(100_000).describe('Seats of this centre in EACH shift (capacity of every (centre, shift) slot)'),
  groundSeats: z.number().int().min(0).max(100_000).default(0).describe('How many of the seats are on the ground floor (seat numbers 1..groundSeats)'),
  scribeSlots: z.number().int().min(0).max(100_000).default(0).describe('How many candidates with a scribe need the centre can serve per shift'),
});

const GenerateBody = z
  .object({
    seed: z.string().min(1).max(64).default('ssrb'),
    centres: z.number().int().min(1).max(2000).default(450),
    districts: z.number().int().min(1).max(DISTRICTS.length).default(DISTRICTS.length),
    minSeats: z.number().int().min(1).max(5000).default(200),
    maxSeats: z.number().int().min(1).max(5000).default(1200),
    targetCandidates: z.number().int().min(1).max(5_000_000).optional().describe('Scale the seats so total capacity is about 1.06 x this number (tight demo runs)'),
  })
  .refine((b) => b.maxSeats >= b.minSeats, { message: 'maxSeats must be >= minSeats', path: ['maxSeats'] });

const RunBody = z.object({
  kind: z.enum(['FULL', 'TOPUP']).describe('FULL: allocate every active applicant from scratch (no-op when it reproduces the stored result). TOPUP: seat only applicants without a seat.'),
  seed: z.string().min(1).max(64).default('ssrb').describe('Seed of the tie-break hash; the same data and seed always give the same result'),
  replace: z.boolean().default(false).describe('FULL only: apply a result that differs from the stored seats (otherwise the run is rejected with 409 ALLOCATION_WOULD_CHANGE)'),
});

/** the shape of a run (and of an operation) as the API shows it */
function runView(r: RunRecord) {
  const s = r.stats ?? {};
  return {
    ...r,
    ...(r.kind === 'CANCEL_MOVE' ? { operationId: r.runId, affected: s.affected ?? null, moved: s.moved ?? null, unplaced: s.unplaced ?? null } : {}),
  };
}

export function routes(ctx: ServiceContext): RouteDef[] {
  const { pool } = ctx;
  const deps: OpDeps = { clock: ctx.clock };

  /** exam.created normally arrives within milliseconds of the exam being created; give it a moment before saying "too early" */
  async function examShifts(examId: string, waitMs = 3000): Promise<number[]> {
    const t0 = Date.now();
    for (;;) {
      const r = await pool.query(`select shift_ids from exams where exam_id = $1`, [examId]);
      if (r.rows[0]) return (r.rows[0].shift_ids as number[]).map(Number);
      if (Date.now() - t0 >= waitMs) throw tooEarly(`exam ${examId} is not known to allocation yet (exam.created has not been received); retry shortly`, 'EXAM_NOT_READY');
      await sleep(100);
    }
  }

  return [
    /* ------------------------------------------------------------------ centres */
    route({
      method: 'put',
      path: '/api/v1/exams/:examId/allocation/centres',
      summary: 'Bulk upsert centres and their per-shift capacity',
      description:
        'Creates or updates centres (id, name, district, address, seats per shift, ground-floor seats, scribe slots) and one slot per exam shift (shift ids come from exam.created). ' +
        'Capacity can grow freely but never drops below what is assigned (409 CAPACITY_BELOW_ASSIGNED); a cancelled centre cannot be changed (409). ' +
        'Emits centre.upserted for new/changed centres only, so repeating the request is free. Serialised with allocation runs (503 ALLOCATION_BUSY if a run holds the exam for too long).',
      tags: [TAG],
      auth: ['controller'],
      params: Exam,
      body: z.object({ centres: z.array(CentreIn).min(1).max(2000) }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const { centres } = c.body as { centres: z.infer<typeof CentreIn>[] };
        try {
          return await withTx(pool, (tx) => upsertCentres(tx, deps, examId, centres));
        } catch (e) {
          return httpError(e);
        }
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/allocation/centres/generate',
      summary: 'Demo: generate a deterministic set of centres',
      description:
        'Admin demo helper. Centre n gets id C-nnn in district D(n mod districts), named "<District> <kind> <n>"; seats per shift are random in [minSeats, maxSeats], ground seats 4-8% and scribe slots 2-4% of the seats. ' +
        'With targetCandidates the seats are scaled so total capacity is about 1.06 x targetCandidates (min 6 seats per slot, at least one ground seat and one scribe unit, the biggest centre keeps >= 40). Same parameters, same centres.',
      tags: [TAG],
      auth: ['admin'],
      params: Exam,
      body: GenerateBody,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as z.infer<typeof GenerateBody>;
        const shifts = await examShifts(examId);
        const generated = generateCentres(b, shifts.length);
        try {
          const r = await withTx(pool, (tx) => upsertCentres(tx, deps, examId, generated));
          return { seed: b.seed, ...summariseCentres(generated, shifts.length), ...r, sample: generated.slice(0, 3) };
        } catch (e) {
          return httpError(e);
        }
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/allocation/centres',
      summary: 'List centres with capacity and usage per shift',
      description: 'Centres for this exam with declared capacity and seats taken per shift. Filter by district or status, or search by ID, name, district or address.',
      tags: [TAG],
      auth: ['controller', 'helpdesk', 'scanning_ops'],
      params: Exam,
      query: z.object({ district: z.string().max(100).optional(), status: z.enum(['ACTIVE', 'CANCELLED']).optional(), q: z.string().trim().max(120).optional(), limit: int(1, 5000, 1000) }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const q = c.query as { district?: string; status?: string; q?: string; limit: number };
        const search = (q.q ?? '').toLowerCase();
        const code = /^c[\s-]*0*(\d+)$/.exec(search)?.[1];
        const words = search.replace(/\bcenter(s?)\b/g, 'centre$1').replace(/\bgovt\b/g, 'government').match(/[\p{L}\p{N}]+/gu) ?? [];
        const { rows } = await pool.query(
          `with matched as (
             select c.exam_id, c.centre_id, lower(c.centre_id) = $5 as exact_code
             from centres c
             where c.exam_id = $1 and ($2::text is null or c.district = $2) and ($3::text is null or c.status = $3)
               and (lower(c.centre_id) = $5
                 or case when $6::text is not null then lower(c.centre_id) ~ ('^c[[:space:]-]*0*' || $6 || '$')
                    else not exists (select from unnest($7::text[]) as term(word)
                      where strpos(regexp_replace(regexp_replace(lower(concat_ws(' ', c.centre_id, c.name, c.district, $8::jsonb ->> c.district, c.address, c.status)),
                        '\\mcenters?\\M', 'centre', 'g'), '\\mgovt\\M', 'government', 'g'), term.word) = 0) end)
             order by exact_code desc, c.centre_id limit $4
           )
           select c.centre_id, c.name, c.district, c.address, c.seats_per_shift, c.ground_seats, c.scribe_slots, c.status, c.cancel_reason, c.cancelled_at,
                  coalesce(json_agg(json_build_object('shift', s.shift, 'capacity', s.capacity, 'groundCapacity', s.ground_capacity, 'scribeCapacity', s.scribe_capacity,
                                                      'assigned', s.assigned, 'groundAssigned', s.ground_assigned, 'scribeAssigned', s.scribe_assigned) order by s.shift)
                           filter (where s.shift is not null), '[]'::json) as shifts
             from matched m join centres c using (exam_id, centre_id)
             left join slots s on s.exam_id = c.exam_id and s.centre_id = c.centre_id
            group by c.exam_id, c.centre_id, m.exact_code order by m.exact_code desc, c.centre_id`,
          [examId, q.district ?? null, q.status ?? null, q.limit, search, code ?? null, words, districtNames],
        );
        return {
          items: rows.map((r) => ({
            centreId: r.centre_id,
            name: r.name,
            district: r.district,
            address: r.address,
            status: r.status,
            seatsPerShift: r.seats_per_shift,
            groundSeats: r.ground_seats,
            scribeSlots: r.scribe_slots,
            cancelReason: r.cancel_reason,
            cancelledAt: r.cancelled_at ? (r.cancelled_at as Date).toISOString() : null,
            shifts: r.shifts,
          })),
        };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/allocation/summary',
      summary: 'Utilisation per district and centre, accessibility usage, unallocated applicants and run digests',
      description: 'Per district and per centre: capacity, assigned, free, utilisation, ground-floor and scribe usage (also per shift). `district.unallocated` counts unseated applicants whose first preference is that district; `applicants` has the totals; `runs.latestFull` carries the digests of the last applied FULL run.',
      tags: [TAG],
      auth: ['controller'],
      params: Exam,
      query: z.object({ centres: z.enum(['true', 'false']).default('true').describe('false: districts only') }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const withCentres = (c.query as { centres: string }).centres === 'true';
        const [slotRows, counts, runRows, exam, unallocRows] = await Promise.all([
          pool.query(
            `select c.centre_id, c.name, c.district, c.address, c.status, s.shift, s.capacity, s.ground_capacity, s.scribe_capacity, s.assigned, s.ground_assigned, s.scribe_assigned
               from centres c join slots s on s.exam_id = c.exam_id and s.centre_id = c.centre_id where c.exam_id = $1 order by c.district, c.centre_id, s.shift`,
            [examId],
          ),
          pool.query(
            `select (select count(*)::int from applicants where exam_id = $1 and status = 'ACTIVE') as active,
                    (select count(*)::int from applicants where exam_id = $1 and status = 'WITHDRAWN') as withdrawn,
                    (select count(*)::int from assignments where exam_id = $1) as seated,
                    (select count(*)::int from unallocated where exam_id = $1) as unallocated,
                    (select count(*)::int from unallocated where exam_id = $1 and reason = 'NO_ACCESSIBLE_SEAT') as no_accessible_seat`,
            [examId],
          ),
          pool.query(`select * from runs where exam_id = $1 and state = 'COMPLETED' order by touched_at desc limit 50`, [examId]),
          pool.query(`select shift_ids, seed from exams where exam_id = $1`, [examId]),
          pool.query(
            `select coalesce(p.district_prefs[1], '') as district, count(*)::int as n from unallocated u
               join applicants p on p.exam_id = u.exam_id and p.candidate_id = u.candidate_id where u.exam_id = $1 group by 1`,
            [examId],
          ),
        ]);
        const unallocatedBy = new Map<string, number>(unallocRows.rows.map((r) => [r.district as string, r.n as number]));
        type Agg = { capacity: number; assigned: number; groundCapacity: number; groundAssigned: number; scribeCapacity: number; scribeAssigned: number };
        const zero = (): Agg => ({ capacity: 0, assigned: 0, groundCapacity: 0, groundAssigned: 0, scribeCapacity: 0, scribeAssigned: 0 });
        const add = (a: Agg, r: any) => {
          a.capacity += r.capacity;
          a.assigned += r.assigned;
          a.groundCapacity += r.ground_capacity;
          a.groundAssigned += r.ground_assigned;
          a.scribeCapacity += r.scribe_capacity;
          a.scribeAssigned += r.scribe_assigned;
        };
        const view = (a: Agg) => ({ capacity: a.capacity, assigned: a.assigned, free: a.capacity - a.assigned, utilisation: a.capacity > 0 ? Math.round((a.assigned / a.capacity) * 10_000) / 10_000 : 0, ground: { capacity: a.groundCapacity, assigned: a.groundAssigned }, scribe: { capacity: a.scribeCapacity, assigned: a.scribeAssigned } });
        const total = zero();
        const byDistrict = new Map<string, { agg: Agg; centres: Set<string>; shifts: Map<number, Agg> }>();
        const byCentre = new Map<string, { meta: any; agg: Agg; shifts: Array<{ shift: number } & ReturnType<typeof view>> }>();
        for (const r of slotRows.rows) {
          add(total, r);
          const d = byDistrict.get(r.district) ?? byDistrict.set(r.district, { agg: zero(), centres: new Set(), shifts: new Map() }).get(r.district)!;
          add(d.agg, r);
          d.centres.add(r.centre_id);
          add(d.shifts.get(r.shift) ?? d.shifts.set(r.shift, zero()).get(r.shift)!, r);
          const ce = byCentre.get(r.centre_id) ?? byCentre.set(r.centre_id, { meta: r, agg: zero(), shifts: [] }).get(r.centre_id)!;
          add(ce.agg, r);
          const one = zero();
          add(one, r);
          ce.shifts.push({ shift: r.shift, ...view(one) });
        }
        const names = new Map(DISTRICTS.map((d) => [d.code, d.name]));
        const runs = runRows.rows.map((r) => ({ runId: r.run_id, kind: r.kind, outcome: r.outcome, inputDigest: r.input_digest, outputDigest: r.output_digest, finishedAt: (r.finished_at as Date | null)?.toISOString() ?? null }));
        const k = counts.rows[0];
        return {
          examId,
          shifts: exam.rows[0]?.shift_ids ?? [],
          seed: exam.rows[0]?.seed ?? null,
          totals: { centres: byCentre.size, activeCentres: [...byCentre.values()].filter((x) => x.meta.status === 'ACTIVE').length, cancelledCentres: [...byCentre.values()].filter((x) => x.meta.status === 'CANCELLED').length, ...view(total) },
          applicants: { active: k.active, withdrawn: k.withdrawn, seated: k.seated, unseated: k.active - k.seated, unallocated: k.unallocated, unallocatedNoAccessibleSeat: k.no_accessible_seat, pendingNextRun: Math.max(0, k.active - k.seated - k.unallocated) },
          districts: [...byDistrict.entries()].map(([code, d]) => ({ district: code, name: names.get(code) ?? code, centres: d.centres.size, ...view(d.agg), unallocated: unallocatedBy.get(code) ?? 0, shifts: [...d.shifts.entries()].map(([shift, a]) => ({ shift, ...view(a) })) })),
          ...(withCentres ? { centres: [...byCentre.entries()].map(([id, x]) => ({ centreId: id, name: x.meta.name, district: x.meta.district, address: x.meta.address, status: x.meta.status, ...view(x.agg), shifts: x.shifts })) } : {}),
          runs: { latestFull: runs.find((r) => r.kind === 'FULL' && r.outcome === 'APPLIED') ?? null, latest: runs.slice(0, 5) },
        };
      },
    }),

    /* ------------------------------------------------------------------ runs */
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/allocation/runs',
      summary: 'Start an allocation run (FULL or TOPUP); returns immediately, a worker executes it',
      description:
        'FULL allocates all active applicants from scratch with the pure deterministic algorithm. If seats already exist the result is recomputed in memory: identical output digest => outcome UNCHANGED (nothing written, no events); a different result is rejected (run FAILED with error 409 ALLOCATION_WOULD_CHANGE) unless replace=true, in which case only the seats that differ are rewritten. ' +
        'TOPUP seats only applicants without a seat, into the remaining capacity, never moving anybody. Poll GET /runs/:runId.',
      tags: [TAG],
      auth: ['controller'],
      params: Exam,
      body: RunBody,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as z.infer<typeof RunBody>;
        const { run } = await createRun(pool, deps, { examId, kind: b.kind, seed: b.seed, replace: b.replace, requestedBy: c.principal?.sub });
        return accepted({ runId: run.runId, kind: run.kind, state: run.state, seed: run.seed, replace: run.replace });
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/allocation/runs',
      summary: 'List allocation runs and operations, newest first',
      description: 'FULL and TOPUP runs and CENTRE cancellation operations (kind CANCEL_MOVE) with state, outcome and digests. Use kind= to filter.',
      tags: [TAG],
      auth: ['controller'],
      params: Exam,
      query: z.object({ kind: z.enum(['FULL', 'TOPUP', 'CANCEL_MOVE']).optional(), limit: int(1, 500, 50) }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const q = c.query as { kind?: 'FULL' | 'TOPUP' | 'CANCEL_MOVE'; limit: number };
        return { items: (await listRuns(pool, examId, q.limit, q.kind)).map(runView) };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/allocation/runs/:runId',
      summary: 'State, digests, statistics and duration of one run',
      description: 'state QUEUED | RUNNING | COMPLETED | FAILED; outcome APPLIED | UNCHANGED | REJECTED; inputDigest/outputDigest make runs comparable (same input => same output digest); stats carry rounds, fallback count, accessibility lane, timings.',
      tags: [TAG],
      auth: ['controller'],
      params: ExamRun,
      handler: async (c) => {
        const { examId, runId } = c.params as { examId: string; runId: string };
        const r = await getRun(pool, examId, runId);
        if (!r) throw notFound(`run ${runId} not found`);
        return runView(r);
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/allocation/runs/:runId/verify',
      summary: 'Recompute a FULL run and prove it reproduces its digests',
      description: 'Replays the stored input snapshot of the run (or, if none was kept, the current data) through the pure algorithm and compares the digests: same input digest must give the same output digest.',
      tags: [TAG],
      auth: ['controller'],
      params: ExamRun,
      handler: async (c) => {
        const { examId, runId } = c.params as { examId: string; runId: string };
        const r = await getRun(pool, examId, runId);
        if (!r) throw notFound(`run ${runId} not found`);
        if (r.kind !== 'FULL') throw unprocessable('only FULL runs can be replayed from their input; TOPUP and CANCEL_MOVE depend on the seats around them', 'VERIFY_UNSUPPORTED');
        if (r.state !== 'COMPLETED' || !r.outputDigest) throw conflict(`run ${runId} has no result to verify (state ${r.state})`, 'RUN_NOT_COMPLETED');
        return verifyRun(pool, r);
      },
    }),

    /* ------------------------------------------------------------------ cancellation */
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/allocation/centres/:centreId/cancel',
      summary: 'Cancel a centre and move exactly its candidates',
      description:
        'Marks the centre CANCELLED (capacity 0 for good) and moves only its candidates, accessibility lane first then by application time: same shift in another centre of the district, then the district\'s other shifts, then their other preference districts, then the fallback district. ' +
        'Everyone else keeps the identical seat. Emits centre.cancelled, centre.upserted and seat.assigned (kind CANCEL_MOVE, previous seat, assignmentVersion + 1) so admit cards are reissued. Asking again returns the same operation.',
      tags: [TAG],
      auth: ['controller'],
      params: ExamCentre,
      body: z.object({ reason: z.string().min(1).max(500) }),
      handler: async (c) => {
        const { examId, centreId } = c.params as { examId: string; centreId: string };
        const { reason } = c.body as { reason: string };
        const centre = (await pool.query(`select status from centres where exam_id = $1 and centre_id = $2`, [examId, centreId])).rows[0];
        if (!centre) throw notFound(`centre ${centreId} not found`);
        const seed = (await pool.query(`select seed from exams where exam_id = $1`, [examId])).rows[0]?.seed ?? 'ssrb';
        const { run, created } = await createRun(pool, deps, { examId, kind: 'CANCEL_MOVE', seed, centreId, reason, requestedBy: c.principal?.sub });
        return accepted({ operationId: run.runId, centreId, state: run.state, created });
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/allocation/operations/:operationId',
      summary: 'State of a centre-cancellation operation (moved, unplaced, durations)',
      description: 'operationId is the id returned by POST /centres/:centreId/cancel. state QUEUED | RUNNING | COMPLETED | FAILED; affected = candidates seated in the centre, moved = re-seated elsewhere, unplaced = left without a seat (also reported as ops.alert and in GET /unallocated).',
      tags: [TAG],
      auth: ['controller'],
      params: Exam.extend({ operationId: z.string().min(1).max(64) }),
      handler: async (c) => {
        const { examId, operationId } = c.params as { examId: string; operationId: string };
        const r = await getRun(pool, examId, operationId);
        if (!r) throw notFound(`operation ${operationId} not found`);
        return runView(r);
      },
    }),

    /* ------------------------------------------------------------------ assignments */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/allocation/assignments',
      summary: 'Who sits where (filter by centre, shift, candidate or roll number; cursor paging)',
      description: 'Controllers see candidate id, flags and versions. The helpdesk sees only roll number, centre, shift and seat (accessibility flags are sensitive).',
      tags: [TAG],
      auth: ['controller', 'helpdesk'],
      params: Exam,
      query: z.object({ centreId: z.string().max(64).optional(), shift: int(1, 9).optional(), candidateId: z.string().max(64).optional(), rollNo: z.string().max(32).optional(), limit: int(1, 5000, 100), cursor: z.string().max(64).optional() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const q = c.query as { centreId?: string; shift?: number; candidateId?: string; rollNo?: string; limit: number; cursor?: string };
        const masked = c.principal?.role === 'helpdesk';
        const { rows } = await pool.query(
          `select a.candidate_id, p.roll_no, a.centre_id, a.shift, a.seat_no, a.ground, a.scribe, a.fallback, a.assignment_version, a.run_id
             from assignments a join applicants p on p.exam_id = a.exam_id and p.candidate_id = a.candidate_id
            where a.exam_id = $1 and ($2::text is null or a.centre_id = $2) and ($3::int is null or a.shift = $3) and ($4::text is null or a.candidate_id = $4)
              and ($5::text is null or p.roll_no = $5) and ($6::text is null or a.candidate_id > $6)
            order by a.candidate_id limit $7`,
          [examId, q.centreId ?? null, q.shift ?? null, q.candidateId ?? null, q.rollNo ?? null, q.cursor ?? null, q.limit],
        );
        const items = rows.map((r) =>
          masked
            ? { rollNo: r.roll_no, centreId: r.centre_id, shift: r.shift, seatNo: r.seat_no }
            : { candidateId: r.candidate_id, rollNo: r.roll_no, centreId: r.centre_id, shift: r.shift, seatNo: r.seat_no, ground: r.ground, scribe: r.scribe, fallback: r.fallback, assignmentVersion: r.assignment_version, runId: r.run_id },
        );
        return { items, count: items.length, nextCursor: rows.length === q.limit ? rows[rows.length - 1].candidate_id : null };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/allocation/assignments/digest',
      summary: 'Cheap digest of the current assignments (count + sha256), comparable with a run\'s outputDigest',
      description:
        'digest = sha256 of the canonical JSON of the candidateId-sorted [candidateId, centreId, shift, seatNo] tuples, i.e. exactly digestOf(...) of the kernel, so a client holding the list can recompute it. ' +
        'Filters let scenarios prove "nobody else was disturbed": the digest excluding a centre before a cancellation equals the digest excluding the operation\'s run id after it.',
      tags: [TAG],
      auth: ['controller'],
      params: Exam,
      query: z.object({ centreId: z.string().max(64).optional(), shift: int(1, 9).optional(), excludeCentreId: z.string().max(64).optional(), excludeRunId: z.string().max(64).optional() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        return assignmentsDigest(pool, examId, c.query as { centreId?: string; shift?: number; excludeCentreId?: string; excludeRunId?: string });
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/allocation/unallocated',
      summary: 'Applicants a run could not seat, with the reason (CAPACITY or NO_ACCESSIBLE_SEAT)',
      description: 'CAPACITY: every usable seat is taken. NO_ACCESSIBLE_SEAT: the candidate needs a ground-floor seat or a scribe that no slot can provide; they are deliberately left unseated rather than given a seat they cannot use. Add capacity (PUT /centres) and run TOPUP to seat them.',
      tags: [TAG],
      auth: ['controller'],
      params: Exam,
      query: z.object({ limit: int(1, 5000, 200), cursor: z.string().max(64).optional() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const q = c.query as { limit: number; cursor?: string };
        const { rows } = await pool.query(
          `select u.candidate_id, p.roll_no, u.reason, u.run_id, p.needs_ground, p.needs_scribe from unallocated u join applicants p on p.exam_id = u.exam_id and p.candidate_id = u.candidate_id
            where u.exam_id = $1 and ($2::text is null or u.candidate_id > $2) order by u.candidate_id limit $3`,
          [examId, q.cursor ?? null, q.limit],
        );
        return {
          items: rows.map((r) => ({ candidateId: r.candidate_id, rollNo: r.roll_no, reason: r.reason, runId: r.run_id, needsGroundFloor: r.needs_ground, needsScribe: r.needs_scribe })),
          nextCursor: rows.length === q.limit ? rows[rows.length - 1].candidate_id : null,
        };
      },
    }),

    /* ------------------------------------------------------------------ internal */
    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Allocation invariants computed from the allocation database (ALLOC-1..ALLOC-8)',
      description: 'ALLOC-1 capacity + counters, ALLOC-2 one seat per candidate / seated-or-reported, ALLOC-3 accessibility, ALLOC-4 seat numbers, ALLOC-5 cancelled centres, ALLOC-6 digest reproducibility (skipped with a reason when later operations touched the seats), ALLOC-7 versions, ALLOC-8 centre/slot mirroring.',
      tags: ['Internal'],
      auth: 'service',
      params: Exam,
      handler: async (c) => computeInvariants(pool, (c.params as { examId: string }).examId),
    }),
  ];
}

