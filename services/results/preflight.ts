import type { ResultsEnv } from './env';
import { errMsg } from '@ph/kernel';

/**
 * The publication gate (invariant 6): "a result is published only when every sheet has been scored against the
 * final key". It runs before a revision is staged and again at the start of the staging job, and it FAILS CLOSED:
 * a dependency that cannot be asked, or that answers something we do not understand, is a blocker, never a pass.
 *
 * The evaluation itself is a pure function of the facts (unit-tested); gathering the facts is the only I/O.
 */

export interface Blocker {
  code: string;
  message: string;
  /** the answer may change by itself soon (a dependency is down, events are still arriving): the job retries instead of giving up */
  transient?: boolean;
  detail?: unknown;
}

export interface PreflightResult {
  ok: boolean;
  /** human readable "CODE: message" lines (the HTTP 409 carries these) */
  blockers: string[];
  blockerDetails: Blocker[];
  warnings: string[];
  /** the normalisation run that would be used (requested, else the latest one scoring knows) */
  normRunId: string | null;
  /** true when every blocker is transient */
  transientOnly: boolean;
}

export type Remote<T = unknown> = { ok: true; body: T } | { ok: false; error: string };

export interface NormRunFact {
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  final: boolean;
  inputDigest: string;
  eligible: number;
}

export interface LocalFacts {
  keyState: { latestVersion: number | null; finalVersion: number | null } | null;
  /** our copy of the chosen normalisation run (from norm.completed) */
  normRun: NormRunFact | null;
  /** marks.published rows held for the chosen run */
  marksReceived: number;
  /** marked candidates whose application.completed data is unknown */
  candidatesMissing: number;
  candidatesMissingSample: string[];
  /** marked candidates whose roll number differs between the marks and the application */
  rollMismatches: number;
  postsCount: number;
}

export interface PreflightFacts {
  requestedNormRunId: string | null;
  scoring: Remote;
  scanning: Remote;
  local: (normRunId: string | null) => LocalFacts;
}

interface RunRef {
  id?: string;
  normRunId?: string;
  keyVersion?: number;
  specVersion?: number;
  final?: boolean;
  inputDigest?: string | null;
  state?: string;
  eligible?: number | null;
}
interface ScoringCoverage {
  latestKeyVersion?: number | null;
  finalKeyVersion?: number | null;
  finalIsLatest?: boolean;
  pendingScoring?: number;
  runs?: { running?: number };
  /** the latest run of any kind (provisional or final) */
  latestNormRun?: RunRef | null;
  /** the latest FINAL run: what a publication is built from (a provisional run made afterwards does not invalidate it) */
  latestFinalNormRun?: RunRef | null;
  currentInputDigest?: string | null;
  /** the latest run (any kind) consumed exactly today's input */
  upToDate?: boolean;
  /** the latest final run is DONE, on the final = latest key, with the latest spec, from exactly today's sheets, nothing unscored */
  finalRunCurrent?: boolean;
}
interface ScanningCoverage {
  complete?: boolean;
  reasons?: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The run scoring says a publication must use: the latest FINAL run, else (older shape) the latest run. */
const runFor = (c: ScoringCoverage): RunRef | null => c.latestFinalNormRun ?? c.latestNormRun ?? null;

/** The run id to use: the officer's explicit choice, otherwise the one scoring says a publication must use. */
export function chooseNormRun(requested: string | null, scoring: Remote): string | null {
  if (requested) return requested;
  if (!scoring.ok || !isObj(scoring.body)) return null;
  const run = runFor(scoring.body as ScoringCoverage);
  return run ? (run.id ?? run.normRunId ?? null) : null;
}

export function evaluatePreflight(f: PreflightFacts): PreflightResult {
  const blockers: Blocker[] = [];
  const warnings: string[] = [];
  const block = (code: string, message: string, extra: Partial<Blocker> = {}) => blockers.push({ code, message, ...extra });
  const chosen = chooseNormRun(f.requestedNormRunId, f.scoring);

  /* ---- scoring: final key, everything scored, final & fresh normalisation run */
  let scoringFinal: number | null = null;
  let scoringRun: { digest: string | null; eligible: number | null } = { digest: null, eligible: null };
  if (!f.scoring.ok) {
    block('SCORING_UNREACHABLE', `scoring coverage could not be read (${f.scoring.error}); refusing to publish blind`, { transient: true });
  } else if (!isObj(f.scoring.body)) {
    block('SCORING_COVERAGE_INVALID', 'scoring coverage is not an object');
  } else {
    const c = f.scoring.body as ScoringCoverage;
    scoringFinal = typeof c.finalKeyVersion === 'number' ? c.finalKeyVersion : null;
    if (scoringFinal === null) block('NO_FINAL_KEY', 'no answer-key version has been finalised');
    else if (!(c.finalIsLatest === true || scoringFinal === c.latestKeyVersion)) {
      block('FINAL_KEY_NOT_LATEST', `key version ${scoringFinal} is final but version ${c.latestKeyVersion} is newer`, { detail: { finalKeyVersion: scoringFinal, latestKeyVersion: c.latestKeyVersion } });
    }
    if (typeof c.pendingScoring !== 'number') block('SCORING_COVERAGE_INVALID', 'scoring coverage has no pendingScoring count');
    else if (c.pendingScoring !== 0) block('PENDING_SCORING', `${c.pendingScoring} sheet(s) are not yet scored against the latest key`, { detail: { pendingScoring: c.pendingScoring } });
    if (typeof c.runs?.running === 'number' && c.runs.running > 0) block('RESCORE_RUNNING', `${c.runs.running} re-score run(s) are still running`, { transient: true });
    const run = runFor(c);
    if (!run) {
      block('NO_NORM_RUN', 'scoring has not produced a final normalisation run');
    } else {
      const runId = run.id ?? run.normRunId ?? null;
      scoringRun = { digest: run.inputDigest ?? null, eligible: typeof run.eligible === 'number' ? run.eligible : null };
      if (f.requestedNormRunId && runId !== f.requestedNormRunId) {
        block('NORM_RUN_NOT_LATEST', `normalisation run ${f.requestedNormRunId} is not the latest final run (${runId}); a newer run exists`, { detail: { latest: runId } });
      }
      if (run.state !== 'DONE') block('NORM_RUN_NOT_DONE', `normalisation run ${runId} is ${run.state ?? 'in an unknown state'}, not DONE`, { transient: true });
      if (run.final !== true) block('NORM_RUN_NOT_FINAL', `normalisation run ${runId} is not a final run`);
      if (scoringFinal !== null && run.keyVersion !== scoringFinal) {
        block('NORM_RUN_WRONG_KEY', `normalisation run ${runId} was computed with key version ${run.keyVersion}, not the final version ${scoringFinal}`, { detail: { runKeyVersion: run.keyVersion, finalKeyVersion: scoringFinal } });
      }
      // fresh = built from exactly the sheets and marks as they are now, with the latest spec (scoring's own judgement when it gives one)
      const fresh = c.latestFinalNormRun ? c.finalRunCurrent : c.upToDate;
      if (typeof run.inputDigest !== 'string' || typeof c.currentInputDigest !== 'string' || run.inputDigest !== c.currentInputDigest || fresh === false) {
        block('NORM_RUN_STALE', `normalisation run ${runId} no longer matches the current scored sheets or the latest normalisation spec; run normalisation again`, {
          detail: { runInputDigest: run.inputDigest ?? null, currentInputDigest: c.currentInputDigest ?? null, scoringSaysCurrent: fresh ?? null },
        });
      }
    }
  }

  /* ---- scanning: nothing open (no unreadable / flagged / missing sheets) */
  if (!f.scanning.ok) {
    block('SCANNING_UNREACHABLE', `scanning coverage could not be read (${f.scanning.error}); refusing to publish blind`, { transient: true });
  } else if (!isObj(f.scanning.body) || typeof (f.scanning.body as ScanningCoverage).complete !== 'boolean') {
    block('SCANNING_COVERAGE_INVALID', 'scanning coverage has no boolean "complete"');
  } else if ((f.scanning.body as ScanningCoverage).complete !== true) {
    const reasons = (f.scanning.body as ScanningCoverage).reasons ?? [];
    block('SCANNING_INCOMPLETE', `scanning is not complete${reasons.length ? `: ${reasons.join('; ')}` : ''}`, { detail: { reasons } });
  }

  /* ---- what this service itself holds */
  const local = f.local(chosen);
  if (chosen) {
    if (!local.normRun) {
      block('NORM_RUN_NOT_RECEIVED', `norm.completed for run ${chosen} has not been received`, { transient: true });
    } else {
      if (!local.normRun.final) block('NORM_RUN_NOT_FINAL', `normalisation run ${chosen} is not final (as announced by scoring)`);
      if (scoringFinal !== null && local.normRun.keyVersion !== scoringFinal) {
        block('NORM_RUN_WRONG_KEY', `normalisation run ${chosen} used key version ${local.normRun.keyVersion}, final is ${scoringFinal}`);
      }
      if (scoringRun.digest !== null && local.normRun.inputDigest !== scoringRun.digest) {
        block('NORM_RUN_MISMATCH', `the run announced for ${chosen} differs from scoring's latest run (input digest)`, { transient: true });
      }
      if (local.normRun.eligible <= 0) {
        block('NO_MARKS', `normalisation run ${chosen} has no eligible candidates`);
      } else if (local.marksReceived !== local.normRun.eligible) {
        block('MARKS_INCOMPLETE', `${local.marksReceived} of ${local.normRun.eligible} marks of run ${chosen} have been received`, {
          transient: local.marksReceived < local.normRun.eligible,
          detail: { received: local.marksReceived, expected: local.normRun.eligible },
        });
      }
      if (scoringRun.eligible !== null && scoringRun.eligible !== local.normRun.eligible) {
        block('MARKS_INCOMPLETE', `scoring reports ${scoringRun.eligible} eligible sheets for ${chosen} but norm.completed said ${local.normRun.eligible}`);
      }
    }
    if (local.candidatesMissing > 0) {
      block('CANDIDATES_MISSING', `application data (name, date of birth, preferences) is unknown for ${local.candidatesMissing} marked candidate(s)`, {
        transient: true,
        detail: { count: local.candidatesMissing, sample: local.candidatesMissingSample },
      });
    }
    if (local.rollMismatches > 0) block('ROLL_MISMATCH', `${local.rollMismatches} marked candidate(s) have a different roll number in the application`);
  }
  if (f.scoring.ok && scoringFinal !== null) {
    const ks = local.keyState;
    if (!ks || ks.finalVersion !== scoringFinal || ks.latestVersion !== scoringFinal) {
      block('KEY_STATE_LAGGING', `this service has seen key versions latest=${ks?.latestVersion ?? 'none'} final=${ks?.finalVersion ?? 'none'}; scoring says final=latest=${scoringFinal}`, { transient: true });
    }
  }
  if (local.postsCount === 0) warnings.push('no posts have been defined: the merit list will be published without any selection');

  const ok = blockers.length === 0;
  return {
    ok,
    blockers: blockers.map((b) => `${b.code}: ${b.message}`),
    blockerDetails: blockers,
    warnings,
    normRunId: chosen,
    transientOnly: blockers.length > 0 && blockers.every((b) => b.transient === true),
  };
}

/* ------------------------------------------------------------------ gathering */

const remote = async <T>(p: Promise<T>): Promise<Remote<T>> => {
  try {
    return { ok: true, body: await p };
  } catch (e) {
    return { ok: false, error: errMsg(e).slice(0, 300) };
  }
};

export async function localFacts(env: ResultsEnv, examId: string, normRunId: string | null): Promise<LocalFacts> {
  const ks = await env.pool.query(`select latest_version, final_version from key_state where exam_id = $1`, [examId]);
  const posts = await env.pool.query(`select count(*)::int as n from posts where exam_id = $1`, [examId]);
  const base: LocalFacts = {
    keyState: ks.rows[0] ? { latestVersion: ks.rows[0].latest_version, finalVersion: ks.rows[0].final_version } : null,
    normRun: null,
    marksReceived: 0,
    candidatesMissing: 0,
    candidatesMissingSample: [],
    rollMismatches: 0,
    postsCount: posts.rows[0].n,
  };
  if (!normRunId) return base;
  const run = await env.pool.query(
    `select norm_run_id, key_version, spec_version, final, input_digest, eligible from norm_runs_seen where exam_id = $1 and norm_run_id = $2`,
    [examId, normRunId],
  );
  if (run.rows[0]) {
    const r = run.rows[0];
    base.normRun = { normRunId: r.norm_run_id, keyVersion: r.key_version, specVersion: r.spec_version, final: r.final, inputDigest: r.input_digest, eligible: r.eligible };
  }
  const marks = await env.pool.query(
    `select count(*)::int as received,
            count(*) filter (where c.candidate_id is null)::int as missing,
            count(*) filter (where c.candidate_id is not null and c.roll_no <> m.roll_no)::int as roll_mismatch,
            (array_agg(m.candidate_id) filter (where c.candidate_id is null))[1:5] as sample
       from marks_in m left join candidates c on c.exam_id = m.exam_id and c.candidate_id = m.candidate_id
      where m.exam_id = $1 and m.norm_run_id = $2`,
    [examId, normRunId],
  );
  const m = marks.rows[0];
  base.marksReceived = m.received;
  base.candidatesMissing = m.missing;
  base.candidatesMissingSample = m.sample ?? [];
  base.rollMismatches = m.roll_mismatch;
  return base;
}

/** Asks scoring and scanning, reads our own tables, and evaluates. Never throws: every failure becomes a blocker. */
export async function runPreflight(env: ResultsEnv, examId: string, requestedNormRunId: string | null): Promise<PreflightResult> {
  const [scoring, scanning] = await Promise.all([remote(env.remotes.scoringCoverage(examId)), remote(env.remotes.scanningCoverage(examId))]);
  const chosen = chooseNormRun(requestedNormRunId, scoring);
  let local: LocalFacts;
  try {
    local = await localFacts(env, examId, chosen);
  } catch (e) {
    return {
      ok: false,
      blockers: [`LOCAL_STATE_UNAVAILABLE: ${errMsg(e)}`],
      blockerDetails: [{ code: 'LOCAL_STATE_UNAVAILABLE', message: errMsg(e), transient: true }],
      warnings: [],
      normRunId: chosen,
      transientOnly: true,
    };
  }
  return evaluatePreflight({ requestedNormRunId, scoring, scanning, local: () => local });
}
