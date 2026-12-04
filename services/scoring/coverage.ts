import type { Queryable } from '@ph/kernel';
import type { Deps } from './db';
import { latestSpecVersion } from './specs';

export interface RunRef {
  id: string;
  keyVersion: number;
  specVersion: number;
  final: boolean;
  inputDigest: string | null;
  state: string;
  eligible: number | null;
}

export interface Coverage {
  examId: string;
  latestKeyVersion: number | null;
  finalKeyVersion: number | null;
  finalIsLatest: boolean;
  /** sheets that are read, not flagged, not voided */
  eligibleSheets: number;
  scoredAtLatest: number;
  /** eligible sheets without a current score at the latest key version (blocks final normalisation and publication) */
  pendingScoring: number;
  /** eligible sheets whose responses cannot be scored (wrong length / characters): part of pendingScoring */
  malformedSheets: number;
  /** known sheets excluded from scoring: flagged or voided */
  ineligible: number;
  runs: { running: number; normRunning: number };
  latestRescore: { runId: string; keyVersion: number; state: string; chunksDone: number; chunksTotal: number } | null;
  latestSpecVersion: number;
  latestNormRun: RunRef | null;
  latestFinalNormRun: RunRef | null;
  /** digest of the eligible sheets (id, shift, raw marks) at the latest key, as a normalisation run would compute it now */
  currentInputDigest: string | null;
  /** the latest normalisation run (provisional or final) is DONE, for the latest key and spec, and consumed exactly today's input */
  upToDate: boolean;
  /**
   * What results needs: the latest FINAL run is DONE, built on the final key version that is also the latest, with the
   * latest spec, from exactly today's eligible sheets and marks, and nothing is left unscored. False = stale / absent.
   */
  finalRunCurrent: boolean;
}

/**
 * sha256 over `sheetId:shift:rawX100` lines ordered by sheet id (byte order) of every eligible sheet that has a
 * current score at `keyVersion`. Same text as the domain's inputDigest(), computed where the data is.
 */
export async function inputDigestSql(db: Queryable, examId: string, keyVersion: number): Promise<string> {
  const { rows } = await db.query(
    `select encode(sha256(convert_to(coalesce(string_agg(s.sheet_id || ':' || s.shift::text || ':' || c.raw_x100::text, E'\\n' order by s.sheet_id collate "C"), ''), 'UTF8')), 'hex') as digest
       from sheets s join scores c on c.exam_id = s.exam_id and c.sheet_id = s.sheet_id and c.key_version = $2 and c.sheet_rev = s.content_rev
      where s.exam_id = $1 and s.scorable`,
    [examId, keyVersion],
  );
  return rows[0].digest as string;
}

const runRef = (r: Record<string, any> | undefined): RunRef | null =>
  r ? { id: r.norm_run_id, keyVersion: r.key_version, specVersion: r.spec_version, final: r.final, inputDigest: r.input_digest, state: r.state, eligible: r.eligible_count } : null;

export async function computeCoverage(db: Queryable, deps: Deps, examId: string, opts: { digest?: boolean } = {}): Promise<Coverage> {
  const keys = (await db.query(`select (select max(version) from key_sets where exam_id = $1)::int as latest, (select max(version) from key_finals where exam_id = $1)::int as final`, [examId])).rows[0];
  const latest: number | null = keys.latest;
  const final: number | null = keys.final;
  const counts = (
    await db.query(
      `select count(*) filter (where s.scorable)::int as eligible,
              count(*) filter (where s.scorable and c.sheet_id is not null)::int as scored,
              count(*) filter (where s.scorable and s.response_error is not null)::int as malformed,
              count(*) filter (where not s.eligible or s.voided)::int as ineligible
         from sheets s left join scores c on c.exam_id = s.exam_id and c.sheet_id = s.sheet_id and c.key_version = $2 and c.sheet_rev = s.content_rev
        where s.exam_id = $1`,
      [examId, latest],
    )
  ).rows[0];
  const running = (await db.query(`select (select count(*) from rescore_runs where exam_id = $1 and state = 'RUNNING')::int as r, (select count(*) from norm_runs where exam_id = $1 and state = 'RUNNING')::int as n`, [examId])).rows[0];
  const rescore =
    latest === null
      ? undefined
      : (await db.query(`select run_id, key_version, state, chunks_done, chunks_total from rescore_runs where exam_id = $1 and key_version = $2`, [examId, latest])).rows[0];
  const lastRun = (await db.query(`select * from norm_runs where exam_id = $1 order by run_seq desc limit 1`, [examId])).rows[0];
  const lastFinal = (await db.query(`select * from norm_runs where exam_id = $1 and final order by run_seq desc limit 1`, [examId])).rows[0];
  const currentInputDigest = latest === null || opts.digest === false ? null : await inputDigestSql(db, examId, latest);
  const specVersion = await latestSpecVersion(db, deps, examId);
  const latestNormRun = runRef(lastRun);
  const latestFinal = runRef(lastFinal);
  const pending = counts.eligible - counts.scored;
  return {
    examId,
    latestKeyVersion: latest,
    finalKeyVersion: final,
    finalIsLatest: latest !== null && final === latest,
    eligibleSheets: counts.eligible,
    scoredAtLatest: counts.scored,
    pendingScoring: pending,
    malformedSheets: counts.malformed,
    ineligible: counts.ineligible,
    runs: { running: running.r, normRunning: running.n },
    latestRescore: rescore ? { runId: rescore.run_id, keyVersion: rescore.key_version, state: rescore.state, chunksDone: rescore.chunks_done, chunksTotal: rescore.chunks_total } : null,
    latestSpecVersion: specVersion,
    latestNormRun,
    latestFinalNormRun: latestFinal,
    currentInputDigest,
    upToDate:
      latestNormRun !== null &&
      latestNormRun.state === 'DONE' &&
      latestNormRun.keyVersion === latest &&
      latestNormRun.specVersion === specVersion &&
      latestNormRun.inputDigest !== null &&
      latestNormRun.inputDigest === currentInputDigest &&
      pending === 0,
    finalRunCurrent:
      latestFinal !== null &&
      latestFinal.state === 'DONE' &&
      latest !== null &&
      final === latest &&
      latestFinal.keyVersion === latest &&
      latestFinal.specVersion === specVersion &&
      latestFinal.inputDigest !== null &&
      latestFinal.inputDigest === currentInputDigest &&
      pending === 0,
  };
}

/**
 * Why a FINAL normalisation (and therefore publication) must not happen yet, judged from this service's own data.
 * Empty list = this service agrees. (The scanning coverage and the keys service are consulted on top of this.)
 */
export function localFinalBlockers(c: Coverage, keyVersion: number): string[] {
  const out: string[] = [];
  if (c.latestKeyVersion === null) return ['no key version has been published'];
  if (keyVersion !== c.latestKeyVersion) out.push(`key version ${keyVersion} is not the latest published version (${c.latestKeyVersion}): results must be built on the newest key`);
  if (c.finalKeyVersion === null) out.push('no key version has been finalised');
  else if (c.finalKeyVersion !== keyVersion) out.push(`key version ${keyVersion} is not final (the final version is ${c.finalKeyVersion})`);
  const rs = c.latestRescore;
  if (!rs || rs.keyVersion !== keyVersion) out.push(`key version ${keyVersion} has no re-score run yet`);
  else if (rs.state !== 'SCORED' && rs.state !== 'DONE') out.push(`key version ${keyVersion} is still being scored (${rs.chunksDone}/${rs.chunksTotal} chunks): every shift must be scored against it first`);
  if (c.pendingScoring > 0) out.push(`${c.pendingScoring} eligible sheet(s) are not scored against key version ${c.latestKeyVersion}${c.malformedSheets ? ` (${c.malformedSheets} have unscorable responses and must be re-read)` : ''}`);
  return out;
}
