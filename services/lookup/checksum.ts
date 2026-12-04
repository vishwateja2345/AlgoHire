import { digestOf } from '@ph/kernel';

export interface Q {
  query: (text: string, values?: any[]) => Promise<{ rows: any[] }>;
}

export interface TableDigest {
  count: number;
  digest: string;
}
export interface ChecksumParts {
  cardsCurrent: TableDigest;
  cardVersions: TableDigest;
  resultRevisions: TableDigest;
  resultRows: Array<{ revision: number; count: number; digest: string }>;
}
/**
 * Purely derived tables, reported next to the checksum but NOT part of it: they are a function of tables that are, so they cannot
 * disagree with a correct rebuild, and whether a lazily built row exists yet must not make two equal read models look different.
 * LOOK-8 recomputes them from the rows and compares.
 */
export interface DerivedParts {
  resultStats: Array<{ revision: number; candidates: number; digest: string }>;
}

const ms = (col: string) => `(extract(epoch from ${col}) * 1000)::bigint`;
/** order-independent 60-bit hash of a row, summed: the digest does not depend on scan order, only on the set of rows. */
const rowHash = (arr: string) => `('x' || left(md5((${arr})::text), 15))::bit(60)::bigint::numeric`;

/**
 * Digest of everything a rebuild must reproduce: cards_current, card_versions, result_revisions metadata and result_rows
 * (count + digest per revision). Bookkeeping columns (updated_at, rev, ready_at) are excluded on purpose: they record WHEN
 * something was applied, not WHAT the read model says, so two different delivery orders of the same events agree.
 */
export async function computeChecksum(db: Q, examId: string): Promise<{ checksum: string; parts: ChecksumParts; derived: DerivedParts }> {
  const one = async (sql: string): Promise<TableDigest> => {
    const r = (await db.query(sql, [examId])).rows[0];
    return { count: Number(r.n), digest: String(r.d) };
  };
  const cardsCurrent = await one(
    `select count(*)::int as n, coalesce(sum(${rowHash(`jsonb_build_array(candidate_id, roll_no, state, version, token, ordinal, run_id, ${ms('queued_at')}, centre, shift, seat_no, accommodations, ${ms('issued_at')}, ${ms('invalidated_at')}, reason)`)}), 0)::text as d
       from cards_current where exam_id = $1`,
  );
  const cardVersions = await one(
    `select count(*)::int as n, coalesce(sum(${rowHash(`jsonb_build_array(token, candidate_id, roll_no, version, status, ${ms('issued_at')}, ${ms('invalidated_at')}, ${ms('superseded_at')}, reason, centre_name, district, shift_label, shift_date, shift_start, detail)`)}), 0)::text as d
       from card_versions where exam_id = $1`,
  );
  const resultRevisions = await one(
    `select count(*)::int as n, md5(coalesce(jsonb_agg(jsonb_build_array(revision, kind, status, ${ms('publish_at')}, count, received, digest, reason, changed_count, key_version, spec_version, norm_run_id, previous_revision, ${ms('published_at')}, withdrawn_reason) order by revision)::text, '[]')) as d
       from result_revisions where exam_id = $1`,
  );
  const rows = await db.query(
    `select revision, count(*)::int as n, coalesce(sum(${rowHash('jsonb_build_array(roll_no, candidate_id, doc)')}), 0)::text as d
       from result_rows where exam_id = $1 group by revision order by revision`,
    [examId],
  );
  const resultRows = rows.rows.map((r) => ({ revision: Number(r.revision), count: Number(r.n), digest: String(r.d) }));
  const parts: ChecksumParts = { cardsCurrent, cardVersions, resultRevisions, resultRows };
  const stats = await db.query(`select revision, candidates, md5(stats::text) as d from result_revision_stats where exam_id = $1 order by revision`, [examId]);
  const derived: DerivedParts = { resultStats: stats.rows.map((r) => ({ revision: Number(r.revision), candidates: Number(r.candidates), digest: String(r.d) })) };
  return { checksum: digestOf(parts), parts, derived };
}
