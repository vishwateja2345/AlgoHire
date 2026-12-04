import type { Pool } from '@ph/kernel';

export interface InvariantCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}

/** GET /internal/exams/:examId/invariants for the departments service, computed from its own database. */
export async function departmentsInvariants(pool: Pool, examId: string): Promise<{ service: 'departments'; checks: InvariantCheck[] }> {
  const checks: InvariantCheck[] = [];

  // DEPT-1: per department seq is 1..n (no gaps, no repeats), the counter agrees, revisions are unique and increase with seq
  const per = (
    await pool.query(
      `select f.dept_id, count(*)::int as entries, min(f.seq)::int as min_seq, max(f.seq)::int as max_seq, count(distinct f.revision)::int as revisions,
              (select next from feed_seq s where s.exam_id = f.exam_id and s.dept_id = f.dept_id) as next
         from feed f where f.exam_id = $1 group by f.exam_id, f.dept_id order by f.dept_id`,
      [examId],
    )
  ).rows;
  const badSeq = per.filter((d) => d.min_seq !== 1 || d.max_seq !== d.entries || d.revisions !== d.entries || d.next !== d.entries + 1).map((d) => d.dept_id);
  const unordered = (
    await pool.query(
      `select count(*)::int as n from (select revision, lag(revision) over (partition by dept_id order by seq) as prev from feed where exam_id = $1) x where prev is not null and revision <= prev`,
      [examId],
    )
  ).rows[0].n as number;
  checks.push({
    id: 'DEPT-1',
    name: "each department's seq is contiguous 1..n, one entry per revision, revisions increase with seq",
    ok: badSeq.length === 0 && unordered === 0,
    detail: { departments: per.length, entries: per.reduce((a, d) => a + d.entries, 0), departmentsWithProblems: badSeq, outOfOrderRevisions: unordered },
  });

  // DEPT-2: every feed entry has a delivery row
  const orphans = (await pool.query(`select count(*)::int as n from feed f left join deliveries d on d.exam_id = f.exam_id and d.dept_id = f.dept_id and d.seq = f.seq where f.exam_id = $1 and d.seq is null`, [examId])).rows[0].n as number;
  checks.push({ id: 'DEPT-2', name: 'every feed entry has a delivery row', ok: orphans === 0, detail: { feedEntriesWithoutDelivery: orphans } });

  // DEPT-3: delivered => at least one attempt and a delivery time
  const bad3 = (await pool.query(`select count(*)::int as n from deliveries where exam_id = $1 and state = 'DELIVERED' and (attempts < 1 or delivered_at is null)`, [examId])).rows[0].n as number;
  const states = (await pool.query(`select state, count(*)::int as n from deliveries where exam_id = $1 group by state`, [examId])).rows;
  checks.push({ id: 'DEPT-3', name: 'DELIVERED implies attempts >= 1 and delivered_at set', ok: bad3 === 0, detail: { violations: bad3, byState: Object.fromEntries(states.map((s) => [s.state, s.n])) } });

  // DEPT-4: no notification is recorded as delivered twice (one delivery row per feed entry, DELIVERED is terminal)
  const dup = (await pool.query(`select count(*)::int as n from (select dept_id, seq from deliveries where exam_id = $1 and state = 'DELIVERED' group by dept_id, seq having count(*) > 1) d`, [examId])).rows[0].n as number;
  const stuck = (await pool.query(`select count(*)::int as n from deliveries where exam_id = $1 and state = 'DELIVERED' and last_error is not null`, [examId])).rows[0].n as number;
  checks.push({ id: 'DEPT-4', name: 'no delivery is DELIVERED twice (and a delivered one carries no error)', ok: dup === 0 && stuck === 0, detail: { duplicates: dup, deliveredWithError: stuck } });

  return { service: 'departments', checks };
}
