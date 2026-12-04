import type { LookupService } from './service';
import { resultsStatus } from './gate';

/** Admin view of what the read model holds and how far it has got: counts, last applied, revision states, card runs. */
export async function readmodelStatus(svc: LookupService, examId: string) {
  const { pool } = svc.d;
  const q = async (sql: string, params: unknown[] = [examId]) => (await pool.query(sql, params)).rows;
  const [cands, centres, cardsByState, versionsByStatus, runs, revs, rowsTotal, timelineCapped, exam, applied, stats] = await Promise.all([
    q(`select count(*)::int as n from candidates where exam_id = $1`),
    q(`select count(*)::int as n from centres where exam_id = $1`),
    q(`select state, count(*)::int as n from cards_current where exam_id = $1 group by state order by state`),
    q(`select status, count(*)::int as n from card_versions where exam_id = $1 group by status order by status`),
    q(`select run_id, total, done, failed, rate_per_sec, state, updated_at from card_runs where exam_id = $1 order by run_id`),
    q(
      `select revision, kind, status, publish_at, count, received, digest, reason, changed_count, key_version, spec_version, previous_revision, published_at, ready_at from result_revisions where exam_id = $1 order by revision`,
    ),
    q(`select count(*)::int as n from result_rows where exam_id = $1`),
    // timeline can hold millions of rows: count up to a cap instead of scanning it all
    q(`select count(*)::int as n from (select 1 from timeline where exam_id = $1 limit 100001) t`),
    q(`select name, short_name, year from exams where exam_id = $1`),
    q(`select consumer, count(*)::int as handled, max(processed_at) as last_applied_at from inbox group by consumer order by consumer`, []),
    q(`select revision, candidates, computed_at from result_revision_stats where exam_id = $1 order by revision`),
  ]);
  const g = await svc.gateNow(examId);
  const visible = new Set(g.vis.map((v) => v.revision));
  return {
    examId,
    exam: exam[0] ?? null,
    now: new Date(g.nowMs).toISOString(),
    gate: resultsStatus(g.revs, g.nowMs),
    projections: {
      candidates: { count: cands[0].n },
      centres: { count: centres[0].n },
      cardsCurrent: { byState: Object.fromEntries(cardsByState.map((r) => [r.state, r.n])), count: cardsByState.reduce((s, r) => s + r.n, 0) },
      cardVersions: { byStatus: Object.fromEntries(versionsByStatus.map((r) => [r.status, r.n])), count: versionsByStatus.reduce((s, r) => s + r.n, 0) },
      cardRuns: runs.map((r) => ({ runId: r.run_id, total: r.total, done: r.done, failed: r.failed, ratePerSec: r.rate_per_sec, state: r.state, updatedAt: r.updated_at })),
      resultRevisions: revs.map((r) => ({
        revision: r.revision,
        kind: r.kind,
        status: r.status,
        visible: visible.has(r.revision),
        publishAt: r.publish_at,
        count: r.count,
        received: r.received,
        complete: r.count !== null && r.received === r.count,
        digest: r.digest,
        reason: r.reason,
        changedCount: r.changed_count,
        keyVersion: r.key_version,
        specVersion: r.spec_version,
        previousRevision: r.previous_revision,
        publishedAt: r.published_at,
        readyAt: r.ready_at,
      })),
      resultRows: { count: rowsTotal[0].n },
      resultStats: stats.map((s) => ({ revision: s.revision, candidates: s.candidates, computedAt: s.computed_at })),
      timeline: { count: timelineCapped[0].n, capped: timelineCapped[0].n > 100000 },
    },
    lastApplied: Object.fromEntries(applied.map((r) => [r.consumer, { handled: r.handled, lastAppliedAt: r.last_applied_at }])),
  };
}
