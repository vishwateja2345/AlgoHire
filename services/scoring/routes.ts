import { z } from 'zod';
import { Reply, accepted, conflict, notFound, route, withTx } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { computeCoverage, localFinalBlockers } from './coverage';
import type { Deps } from './db';
import { scoringInvariants } from './invariants';
import { buildMarksView, findSheetByCandidate, findSheetByRoll } from './marks';
import { httpPeers } from './peers';
import type { Peers } from './peers';
import { resumeRun } from './rescore';
import { createSpec, getSpec, listSpecs, startNormRun } from './specs';

const P = '/api/v1/exams/:examId/scoring';
const examParams = z.object({ examId: z.string().min(1) });

const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function routes(ctx: ServiceContext): RouteDef[] {
  return buildRoutes(ctx, httpPeers(ctx.cfg.serviceToken));
}

export function buildRoutes(ctx: ServiceContext, peers: Peers): RouteDef[] {
  const { pool } = ctx;
  const deps: Deps = { clock: ctx.clock };

  return [
    /* ------------------------------------------------------------------ overview */
    route({
      method: 'get',
      path: `${P}/summary`,
      summary: 'Scoring overview: sheets, scores per key version, runs',
      description: 'Counts of known / eligible / flagged / voided sheets, how many are scored at each key version, and the latest re-score and normalisation runs.',
      tags: ['Scoring'],
      auth: ['results_officer', 'key_expert'],
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const [sheets, versions, rescore, norm, cov] = await Promise.all([
          pool.query(
            `select count(*)::int as known, count(*) filter (where responses is not null)::int as read, count(*) filter (where scorable)::int as eligible,
                    count(*) filter (where not eligible and not voided)::int as flagged, count(*) filter (where voided)::int as voided,
                    count(*) filter (where scorable and response_error is not null)::int as malformed
               from sheets where exam_id = $1`,
            [examId],
          ),
          pool.query(
            `select k.version, k.status, (f.version is not null) as final,
                    (select count(*) from sheets s join scores c on c.exam_id = s.exam_id and c.sheet_id = s.sheet_id and c.key_version = k.version and c.sheet_rev = s.content_rev
                      where s.exam_id = k.exam_id and s.scorable)::int as scored
               from key_sets k left join key_finals f on f.exam_id = k.exam_id and f.version = k.version where k.exam_id = $1 order by k.version`,
            [examId],
          ),
          pool.query(`select run_id, key_version, state, total, chunks_total, chunks_done from rescore_runs where exam_id = $1 order by key_version desc limit 10`, [examId]),
          pool.query(`select norm_run_id, key_version, spec_version, final, state, eligible_count, input_digest from norm_runs where exam_id = $1 order by run_seq desc limit 10`, [examId]),
          computeCoverage(pool, deps, examId, { digest: false }),
        ]);
        const s = sheets.rows[0];
        return {
          examId,
          sheets: { known: s.known, read: s.read, eligible: s.eligible, ineligible: s.flagged + s.voided, flagged: s.flagged, voided: s.voided, unscorableResponses: s.malformed },
          keyVersions: versions.rows.map((v) => ({ version: v.version, status: v.status, final: v.final, scored: v.scored, pending: s.eligible - v.scored })),
          latestKeyVersion: cov.latestKeyVersion,
          finalKeyVersion: cov.finalKeyVersion,
          pendingScoring: cov.pendingScoring,
          rescoreRuns: rescore.rows.map((r) => ({ runId: r.run_id, keyVersion: r.key_version, state: r.state, total: r.total, chunksTotal: r.chunks_total, chunksDone: r.chunks_done })),
          normalisationRuns: norm.rows.map((r) => ({ normRunId: r.norm_run_id, keyVersion: r.key_version, specVersion: r.spec_version, final: r.final, state: r.state, eligible: r.eligible_count, inputDigest: r.input_digest })),
        };
      },
    }),

    route({
      method: 'get',
      path: `${P}/runs`,
      summary: 'Re-score runs (one per key version) with chunk progress',
      tags: ['Scoring'],
      auth: ['results_officer', 'key_expert'],
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const { rows } = await pool.query(
          `select r.*, (select coalesce(sum(scored), 0)::int from rescore_chunks c where c.run_id = r.run_id) as scored
             from rescore_runs r where r.exam_id = $1 order by r.key_version`,
          [examId],
        );
        return {
          examId,
          runs: rows.map((r) => ({
            runId: r.run_id,
            keyVersion: r.key_version,
            state: r.state,
            reason: r.reason,
            total: r.total,
            chunksTotal: r.chunks_total,
            chunksDone: r.chunks_done,
            scoredByChunks: r.scored,
            createdAt: r.created_at.toISOString(),
            completedAt: r.completed_at?.toISOString() ?? null,
            lastProgressAt: r.heartbeat_at.toISOString(),
          })),
        };
      },
    }),

    route({
      method: 'post',
      path: `${P}/rescore`,
      summary: 'Resume / re-trigger a re-score run (manual)',
      description:
        'For a RUNNING run, re-enqueues its pending chunks (safe: a chunk is claimed once). For a finished run, audits it and scores any sheet that lacks a current score at that key version. Defaults to the latest key version.',
      tags: ['Scoring'],
      auth: ['results_officer'],
      params: examParams,
      body: z.object({ keyVersion: z.number().int().min(1).optional() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const { keyVersion } = c.body as { keyVersion?: number };
        return withTx(pool, (tx) => resumeRun(tx, deps, examId, keyVersion)).then((r) => ({ examId, ...r }));
      },
    }),

    /* ------------------------------------------------------------------ marks */
    route({
      method: 'get',
      path: `${P}/marks/me`,
      summary: 'My marks per key version / spec version, with trace and "why did my marks change"',
      description:
        'Only the caller\'s own marks. rawHistory: raw marks per key version and, for each later version, which key changes moved them. marks: normalised marks per (key version, spec version) with the trace ' +
        '{sheetId, imageKey, imageSha256, keyVersion, specVersion, normRunId} and `explain` (key-change reasons that sum to the raw delta + how the normalisation parameters moved). ' +
        'The normalised marks of a FINAL run are withheld until results has published them. A sheet that is flagged (absent candidate, conflicting upload, no seat) or voided is not scored: its owner gets 404 NO_MARKS until the flag is cleared.',
      tags: ['Marks'],
      auth: ['candidate'],
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const sheet = await findSheetByCandidate(pool, examId, c.principal!.sub);
        // a voided or flagged sheet is not scored: its owner has no marks to see (until the flag is cleared)
        if (!sheet || sheet.voided || !sheet.eligible) throw notFound('no marks for you yet', 'NO_MARKS');
        return buildMarksView(pool, examId, sheet, 'candidate');
      },
    }),

    route({
      method: 'get',
      path: `${P}/marks/:rollNo`,
      summary: "One candidate's marks with full trace and explanations (results desk)",
      description: 'Everything scoring knows about the roll number, including runs that are not published yet (results desk). The helpdesk sees published runs only. The raw history of a flagged or voided sheet is not shown (it is not scored; `sheet.eligible` says so).',
      tags: ['Marks'],
      auth: ['results_officer', 'helpdesk'],
      params: z.object({ examId: z.string().min(1), rollNo: z.string().min(1) }),
      handler: async (c) => {
        const { examId, rollNo } = c.params as { examId: string; rollNo: string };
        const sheet = await findSheetByRoll(pool, examId, rollNo);
        if (!sheet) throw notFound(`no sheet for roll number ${rollNo}`, 'NO_SUCH_SHEET');
        // the results desk sees every run; the helpdesk only what is published (nobody learns a result before the announced minute)
        return buildMarksView(pool, examId, sheet, c.principal?.role === 'helpdesk' ? 'candidate' : 'staff');
      },
    }),

    /* ------------------------------------------------------------------ normalisation */
    route({
      method: 'get',
      path: `${P}/normalisation/specs`,
      summary: 'Normalisation specifications (versioned data)',
      tags: ['Normalisation'],
      auth: ['results_officer'],
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const specs = await listSpecs(pool, deps, examId);
        return { examId, latestVersion: specs[specs.length - 1]!.version, specs };
      },
    }),

    route({
      method: 'post',
      path: `${P}/normalisation/specs`,
      summary: 'Publish normalisation specification version n+1',
      description:
        'Spec: {method:"zscore-v1", sd:"population"|"sample", rounding:0|1|2 (decimals of a mark), overrides:{"<shift>":{mean?,sd?}}} - mean/sd are MARKS (e.g. 62.5). ' +
        'A reason is mandatory. Specs are append-only: correcting a wrong specification is a NEW version, then a new normalisation run.',
      tags: ['Normalisation'],
      auth: ['results_officer'],
      params: examParams,
      body: z.object({ spec: z.record(z.string(), z.any()), reason: z.string().trim().min(3).max(500) }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as { spec: Record<string, unknown>; reason: string };
        const out = await withTx(pool, (tx) => createSpec(tx, deps, { examId, spec: b.spec, reason: b.reason, createdBy: c.principal!.sub }));
        return new Reply(201, { examId, ...out });
      },
    }),

    route({
      method: 'post',
      path: `${P}/normalisation/runs`,
      summary: 'Start a normalisation run',
      description:
        'Normalises every eligible sheet scored at `keyVersion` (default: latest) with spec `specVersion` (default: latest) and publishes marks.published batches. Returns 202 {normRunId}. ' +
        'The key version must be completely scored (all shifts). `final: true` is REFUSED (409, `reasons[]`) unless: the key version is FINAL and the latest published version (also according to the keys service), ' +
        'every eligible sheet is scored at it, and scanning reports complete coverage (no open review items, flags or missing sheets). Peers that cannot be reached count as "not complete" (fail closed).',
      tags: ['Normalisation'],
      auth: ['results_officer'],
      params: examParams,
      body: z.object({ keyVersion: z.number().int().min(1).optional(), specVersion: z.number().int().min(1).optional(), final: z.boolean().optional() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as { keyVersion?: number; specVersion?: number; final?: boolean };
        const cov = await computeCoverage(pool, deps, examId, { digest: false });
        const keyVersion = b.keyVersion ?? cov.latestKeyVersion;
        if (keyVersion === null) throw conflict('no key version has been published yet', 'NO_KEY_PUBLISHED');
        if ((await pool.query(`select 1 from key_sets where exam_id = $1 and version = $2`, [examId, keyVersion])).rowCount === 0) throw notFound(`key version ${keyVersion} is not known to scoring`, 'NO_SUCH_VERSION');
        const specVersion = b.specVersion ?? cov.latestSpecVersion;
        if (!(await getSpec(pool, examId, specVersion))) throw notFound(`normalisation spec version ${specVersion} does not exist`, 'NO_SUCH_SPEC');
        const final = b.final === true;

        const reasons: string[] = [];
        if (final) {
          reasons.push(...localFinalBlockers(cov, keyVersion));
          try {
            const k = await peers.keysLatest(examId);
            if (k.latestVersion !== keyVersion) reasons.push(`the keys service reports version ${k.latestVersion} as the latest; results must not be built on version ${keyVersion}`);
            if (k.finalVersion !== keyVersion) reasons.push(`the keys service reports version ${k.finalVersion ?? 'none'} as final, not ${keyVersion}`);
          } catch (e) {
            reasons.push(`keys service could not be consulted (${errMessage(e)}): refusing to finalise on an assumption`);
          }
          try {
            const sc = await peers.scanningCoverage(examId);
            if (sc.complete !== true) reasons.push(`scanning coverage is not complete: ${(sc.reasons ?? []).join('; ') || 'open review items, flags or missing sheets'}`);
          } catch (e) {
            reasons.push(`scanning coverage could not be consulted (${errMessage(e)}): refusing to finalise on an assumption`);
          }
        } else {
          const rs = (await pool.query(`select state, chunks_done, chunks_total from rescore_runs where exam_id = $1 and key_version = $2`, [examId, keyVersion])).rows[0];
          if (!rs) reasons.push(`key version ${keyVersion} has no re-score run`);
          else if (rs.state !== 'SCORED' && rs.state !== 'DONE') reasons.push(`key version ${keyVersion} is still being scored (${rs.chunks_done}/${rs.chunks_total} chunks): a normalisation over some shifts only would be wrong`);
        }
        if (reasons.length > 0) {
          const message = final ? 'final normalisation refused' : 'normalisation refused';
          return new Reply(409, { error: { code: final ? 'FINAL_NORMALISATION_REFUSED' : 'NORMALISATION_REFUSED', message, details: { reasons } }, reasons });
        }
        const run = await withTx(pool, (tx) => startNormRun(tx, deps, { examId, keyVersion, specVersion, final, trigger: 'MANUAL', createdBy: c.principal!.sub }));
        return accepted({ examId, normRunId: run.normRunId, keyVersion, specVersion, final, alreadyRunning: !run.created });
      },
    }),

    route({
      method: 'get',
      path: `${P}/normalisation/runs`,
      summary: 'Normalisation runs',
      tags: ['Normalisation'],
      auth: ['results_officer'],
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const { rows } = await pool.query(`select * from norm_runs where exam_id = $1 order by run_seq desc limit 200`, [examId]);
        return { examId, runs: rows.map(runView) };
      },
    }),

    route({
      method: 'get',
      path: `${P}/normalisation/runs/:id`,
      summary: 'One normalisation run: state, input digest and statistics per shift (n, mean, sd), the spec used',
      tags: ['Normalisation'],
      auth: ['results_officer'],
      params: z.object({ examId: z.string().min(1), id: z.string().min(1) }),
      handler: async (c) => {
        const { examId, id } = c.params as { examId: string; id: string };
        const r = (await pool.query(`select * from norm_runs where exam_id = $1 and norm_run_id = $2`, [examId, id])).rows[0];
        if (!r) throw notFound('no such normalisation run', 'NO_SUCH_RUN');
        const spec = await getSpec(pool, examId, r.spec_version);
        const stats = r.stats as { overall: { n: number; mean: number; sd: number }; shifts: Record<string, { n: number; mean: number; sd: number; overridden?: unknown }> } | null;
        return {
          ...runView(r),
          spec: spec?.spec ?? null,
          statistics: stats
            ? {
                unit: 'marks',
                overall: { n: stats.overall.n, mean: stats.overall.mean, sd: stats.overall.sd },
                shifts: Object.fromEntries(Object.entries(stats.shifts).map(([k, v]) => [k, { n: v.n, mean: v.mean, sd: v.sd, overridden: v.overridden ?? null }])),
              }
            : null,
        };
      },
    }),

    /* ------------------------------------------------------------------ internal */
    route({
      method: 'get',
      path: '/internal/exams/:examId/coverage',
      summary: 'Coverage of scoring: is every eligible sheet scored at the final key, and is the latest normalisation current?',
      description: 'Read by results before it stages a revision (gate / preflight). currentInputDigest is what a normalisation run would consume now; a run with a different inputDigest is stale.',
      tags: ['Internal'],
      auth: 'service',
      params: examParams,
      handler: async (c) => computeCoverage(pool, deps, (c.params as { examId: string }).examId),
    }),

    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Scoring self-check (SCORE-1..7)',
      tags: ['Internal'],
      auth: 'service',
      params: examParams,
      handler: async (c) => scoringInvariants(pool, (c.params as { examId: string }).examId),
    }),
  ];
}

function runView(r: Record<string, any>) {
  return {
    normRunId: r.norm_run_id as string,
    keyVersion: r.key_version as number,
    specVersion: r.spec_version as number,
    final: r.final as boolean,
    state: r.state as string,
    trigger: r.trigger as string,
    createdBy: r.created_by as string,
    createdAt: (r.created_at as Date).toISOString(),
    eligible: (r.eligible_count as number | null) ?? null,
    inputDigest: (r.input_digest as string | null) ?? null,
    computedAt: r.computed_at ? (r.computed_at as Date).toISOString() : null,
    batches: { emitted: r.batches_emitted as number, total: (r.batches_total as number | null) ?? null },
    completedAt: r.completed_at ? (r.completed_at as Date).toISOString() : null,
    failReason: (r.fail_reason as string | null) ?? null,
  };
}

