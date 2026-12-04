import type { Queryable } from './common';
import { assignmentsDigest } from './store';

export interface InvariantCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}
export interface InvariantReport {
  service: 'allocation';
  checks: InvariantCheck[];
}

/** An applicant received this long before a run read the applicants counts as "seen by that run" (covers handler transactions still in flight). */
const CONSIDERED_MARGIN = "interval '30 seconds'";

const num = async (db: Queryable, sql: string, params: unknown[]): Promise<number> => ((await db.query(sql, params)).rows[0].n as number) ?? 0;

/**
 * The invariants, computed from the allocation database only. The same function backs
 * GET /internal/exams/:examId/invariants and the property tests, so what the tests assert is what operators see.
 */
export async function computeInvariants(db: Queryable, examId: string): Promise<InvariantReport> {
  const checks: InvariantCheck[] = [];

  // ALLOC-1: capacity (invariant 2) - and the counters that the CHECK constraints guard equal the real counts
  {
    const bad = await db.query(
      `select s.centre_id, s.shift, s.capacity, s.assigned, s.ground_assigned, s.scribe_assigned,
              coalesce(a.n, 0)::int as n, coalesce(a.g, 0)::int as g, coalesce(a.sc, 0)::int as sc
         from slots s
         left join (select centre_id, shift, count(*) as n, count(*) filter (where ground) as g, count(*) filter (where scribe) as sc
                      from assignments where exam_id = $1 group by centre_id, shift) a on a.centre_id = s.centre_id and a.shift = s.shift
        where s.exam_id = $1 and (coalesce(a.n, 0) > s.capacity or s.assigned <> coalesce(a.n, 0) or s.ground_assigned <> coalesce(a.g, 0) or s.scribe_assigned <> coalesce(a.sc, 0))
        order by s.centre_id, s.shift limit 20`,
      [examId],
    );
    const tot = (await db.query(`select count(*)::int as slots, coalesce(sum(capacity), 0)::bigint as capacity, coalesce(sum(assigned), 0)::bigint as assigned from slots where exam_id = $1`, [examId])).rows[0];
    const orphans = await num(db, `select count(*)::int as n from assignments a where a.exam_id = $1 and not exists (select 1 from slots s where s.exam_id = a.exam_id and s.centre_id = a.centre_id and s.shift = a.shift)`, [examId]);
    checks.push({
      id: 'ALLOC-1',
      name: 'no (centre, shift) holds more candidates than seats, and the slot counters equal the real counts',
      ok: bad.rowCount === 0 && orphans === 0,
      detail: { slots: tot.slots, capacity: tot.capacity, assigned: tot.assigned, orphanAssignments: orphans, violations: bad.rows },
    });
  }

  // ALLOC-2: one seat per candidate; seated or reported
  {
    const duplicates = await num(db, `select count(*)::int as n from (select candidate_id from assignments where exam_id = $1 group by candidate_id having count(*) > 1) d`, [examId]);
    const seatedNotActive = await num(
      db,
      `select count(*)::int as n from assignments a left join applicants p on p.exam_id = a.exam_id and p.candidate_id = a.candidate_id where a.exam_id = $1 and (p.candidate_id is null or p.status <> 'ACTIVE')`,
      [examId],
    );
    const unallocatedAlsoSeated = await num(db, `select count(*)::int as n from unallocated u join assignments a on a.exam_id = u.exam_id and a.candidate_id = u.candidate_id where u.exam_id = $1`, [examId]);
    const unallocatedNotActive = await num(
      db,
      `select count(*)::int as n from unallocated u left join applicants p on p.exam_id = u.exam_id and p.candidate_id = u.candidate_id where u.exam_id = $1 and (p.candidate_id is null or p.status <> 'ACTIVE')`,
      [examId],
    );
    const last = (
      await db.query(
        `select run_id, kind, stats->>'readAt' as read_at from runs
          where exam_id = $1 and state = 'COMPLETED' and kind in ('FULL', 'TOPUP') and stats ? 'readAt' order by touched_at desc limit 1`,
        [examId],
      )
    ).rows[0];
    const unseated = `not exists (select 1 from assignments a where a.exam_id = p.exam_id and a.candidate_id = p.candidate_id) and not exists (select 1 from unallocated u where u.exam_id = p.exam_id and u.candidate_id = p.candidate_id)`;
    const lost = last ? await num(db, `select count(*)::int as n from applicants p where p.exam_id = $1 and p.status = 'ACTIVE' and p.received_at < ($2::timestamptz - ${CONSIDERED_MARGIN}) and ${unseated}`, [examId, last.read_at]) : 0;
    const pending = await num(db, `select count(*)::int as n from applicants p where p.exam_id = $1 and p.status = 'ACTIVE' and ${unseated}`, [examId]);
    const reported = await num(db, `select count(*)::int as n from unallocated where exam_id = $1`, [examId]);
    checks.push({
      id: 'ALLOC-2',
      name: 'each candidate holds at most one seat, nobody withdrawn is seated, and every applicant a completed run considered is seated or reported unallocated',
      ok: duplicates === 0 && seatedNotActive === 0 && unallocatedAlsoSeated === 0 && unallocatedNotActive === 0 && lost === 0,
      detail: { duplicates, seatedNotActive, unallocatedAlsoSeated, unallocatedNotActive, consideredButLost: lost, unallocated: reported, pendingNextRun: pending, latestReadRun: last ? { runId: last.run_id, kind: last.kind, readAt: last.read_at } : null },
    });
  }

  // ALLOC-3: accessibility
  {
    const r = (
      await db.query(
        `select count(*) filter (where p.needs_ground)::int as ground_needs, count(*) filter (where p.needs_scribe)::int as scribe_needs,
                count(*) filter (where p.needs_ground and not a.ground)::int as ground_unmet,
                count(*) filter (where p.needs_scribe and not a.scribe)::int as scribe_unmet,
                count(*) filter (where a.needs_ground and not a.ground)::int as flag_bad
           from assignments a join applicants p on p.exam_id = a.exam_id and p.candidate_id = a.candidate_id where a.exam_id = $1`,
        [examId],
      )
    ).rows[0];
    const scribeOver = await num(db, `select count(*)::int as n from slots where exam_id = $1 and scribe_assigned > scribe_capacity`, [examId]);
    const floorWrong = await num(db, `select count(*)::int as n from assignments a join slots s on s.exam_id = a.exam_id and s.centre_id = a.centre_id and s.shift = a.shift where a.exam_id = $1 and a.ground <> (a.seat_no <= s.ground_capacity)`, [examId]);
    const waiting = await num(
      db,
      `select count(*)::int as n from applicants p where p.exam_id = $1 and p.status = 'ACTIVE' and (p.needs_ground or p.needs_scribe) and not exists (select 1 from assignments a where a.exam_id = p.exam_id and a.candidate_id = p.candidate_id)`,
      [examId],
    );
    checks.push({
      id: 'ALLOC-3',
      name: 'every candidate with a ground-floor need holds a ground-floor seat, every scribe need is counted in a scribe slot',
      ok: r.ground_unmet === 0 && r.scribe_unmet === 0 && r.flag_bad === 0 && scribeOver === 0 && floorWrong === 0,
      detail: { groundNeedsSeated: r.ground_needs, scribeNeedsSeated: r.scribe_needs, groundNeedUnmet: r.ground_unmet, scribeNeedUnmet: r.scribe_unmet, groundFlagViolations: r.flag_bad, scribeSlotsOverCapacity: scribeOver, groundFlagDisagreesWithSeat: floorWrong, withNeedsStillWaiting: waiting },
    });
  }

  // ALLOC-4: seat numbers
  {
    const outOfRange = await num(db, `select count(*)::int as n from assignments a join slots s on s.exam_id = a.exam_id and s.centre_id = a.centre_id and s.shift = a.shift where a.exam_id = $1 and (a.seat_no < 1 or a.seat_no > s.capacity)`, [examId]);
    const duplicateSeats = await num(db, `select count(*)::int as n from (select 1 from assignments where exam_id = $1 group by centre_id, shift, seat_no having count(*) > 1) d`, [examId]);
    checks.push({ id: 'ALLOC-4', name: 'no seat number is given twice and every seat number lies within 1..capacity', ok: outOfRange === 0 && duplicateSeats === 0, detail: { outOfRange, duplicateSeats } });
  }

  // ALLOC-5: cancelled centres
  {
    const seated = await num(db, `select count(*)::int as n from assignments a join centres c on c.exam_id = a.exam_id and c.centre_id = a.centre_id where a.exam_id = $1 and c.status = 'CANCELLED'`, [examId]);
    const open = await num(
      db,
      `select count(*)::int as n from centres c left join slots s on s.exam_id = c.exam_id and s.centre_id = c.centre_id where c.exam_id = $1 and c.status = 'CANCELLED' and (c.seats_per_shift > 0 or s.capacity > 0 or s.cancelled = false)`,
      [examId],
    );
    const cancelled = await num(db, `select count(*)::int as n from centres where exam_id = $1 and status = 'CANCELLED'`, [examId]);
    checks.push({ id: 'ALLOC-5', name: 'nobody is seated in a cancelled centre (its capacity is 0 for good)', ok: seated === 0 && open === 0, detail: { cancelledCentres: cancelled, seatedInCancelled: seated, cancelledWithCapacity: open } });
  }

  // ALLOC-6: the latest applied FULL run still reproduces its own digest
  {
    const full = (await db.query(`select run_id, output_digest, (stats->>'assigned')::int as assigned, touched_at from runs where exam_id = $1 and kind = 'FULL' and state = 'COMPLETED' and outcome = 'APPLIED' order by touched_at desc limit 1`, [examId])).rows[0];
    if (!full) {
      checks.push({ id: 'ALLOC-6', name: "the latest FULL run's output digest equals the digest of the assignments", ok: true, detail: { skipped: true, reason: 'no applied FULL run yet' } });
    } else {
      // touched_at is the real completion time of a run (clock_timestamp under the exam lock), i.e. execution order
      const later = await num(db, `select count(*)::int as n from runs where exam_id = $1 and state = 'COMPLETED' and outcome = 'APPLIED' and run_id <> $2 and touched_at > $3`, [examId, full.run_id, full.touched_at]);
      const now = await assignmentsDigest(db, examId);
      if (later > 0 || now.count !== full.assigned) {
        checks.push({
          id: 'ALLOC-6',
          name: "the latest FULL run's output digest equals the digest of the assignments",
          ok: true,
          detail: { skipped: true, reason: later > 0 ? `${later} later operation(s) changed assignments` : `assignment count changed since the run (${full.assigned} -> ${now.count}: withdrawals)`, runId: full.run_id },
        });
      } else {
        checks.push({ id: 'ALLOC-6', name: "the latest FULL run's output digest equals the digest of the assignments", ok: now.digest === full.output_digest, detail: { runId: full.run_id, stored: full.output_digest, current: now.digest, assignments: now.count } });
      }
    }
  }

  // ALLOC-7: versions
  {
    const bad = await num(db, `select count(*)::int as n from assignments a join applicants p on p.exam_id = a.exam_id and p.candidate_id = a.candidate_id where a.exam_id = $1 and a.assignment_version <> p.seat_version + 1`, [examId]);
    checks.push({ id: 'ALLOC-7', name: 'assignment versions are consistent: the live version is the highest released version + 1', ok: bad === 0, detail: { inconsistent: bad } });
  }

  // ALLOC-8: centres mirror into slots
  {
    const bad = await num(
      db,
      `select count(*)::int as n from centres c
         cross join lateral unnest(coalesce((select shift_ids from exams where exam_id = c.exam_id), '{}'::smallint[])) as sh(shift)
         left join slots s on s.exam_id = c.exam_id and s.centre_id = c.centre_id and s.shift = sh.shift
        where c.exam_id = $1 and (s.shift is null or s.capacity <> c.seats_per_shift or s.ground_capacity <> c.ground_seats or s.scribe_capacity <> c.scribe_slots)`,
      [examId],
    );
    checks.push({ id: 'ALLOC-8', name: 'every centre has a slot per exam shift that mirrors its declared capacity', ok: bad === 0, detail: { mismatched: bad } });
  }
  return { service: 'allocation', checks };
}

/** Test helper: the failing checks as a readable list (empty when everything holds). */
export async function failingInvariants(db: Queryable, examId: string): Promise<string[]> {
  const r = await computeInvariants(db, examId);
  return r.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${JSON.stringify(c.detail)}`);
}
