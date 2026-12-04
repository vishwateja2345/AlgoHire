import { z } from 'zod';
import { AppError, Reply, notFound, route, unprocessable } from '@ph/kernel';
import type { Queryable, RouteDef } from '@ph/kernel';
import type { ResultsEnv } from './env';
import { resultsInvariants } from './invariants';
import { runPreflight } from './preflight';
import { dropMerit, rebuildMerit } from './rebuild';
import { isVisible, loadRevision, manifestOf, requestRevision, supersededBy, withdrawError, withdrawRevision } from './revisions';
import type { RevisionRow } from './revisions';

const examParam = z.object({ examId: z.string().min(1).max(100).describe('exam id') });
const revisionParams = examParam.extend({ revision: z.coerce.number().int().min(1).describe('revision number (1 = the initial publication)') });
const BASE = '/api/v1/exams/:examId/results';
const TAG = 'Results';

/** "Venkata Teja" -> "V*** T***": the helpdesk can confirm who is calling, not read their name out. */
const maskName = (name: string): string =>
  name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `${Array.from(w)[0]}***`)
    .join(' ');

/** Nobody sees rows of a revision until it is recorded as published AND its announced minute has passed on the exam clock. */
async function pendingInfo(env: ResultsEnv, examId: string) {
  const { rows } = await env.pool.query<RevisionRow>(`select * from revisions where exam_id = $1 and status in ('STAGING','STAGED','PUBLISHED') order by revision desc limit 1`, [examId]);
  return rows[0] ? { revision: rows[0].revision, status: rows[0].status, publishAt: rows[0].publish_at.toISOString() } : null;
}
const notPublished = async (env: ResultsEnv, examId: string, what: string) =>
  new AppError(403, 'NOT_PUBLISHED', `${what} is not published yet; results are only readable from the announced minute`, { pending: await pendingInfo(env, examId) });

async function readable(env: ResultsEnv, examId: string, revision?: number): Promise<RevisionRow> {
  const now = env.clock.now(examId);
  if (revision !== undefined) {
    const r = await loadRevision(env.pool, examId, revision);
    if (!r) throw notFound(`revision ${revision} does not exist`);
    if (!isVisible(r, now)) throw await notPublished(env, examId, `revision ${revision}`);
    return r;
  }
  const { rows } = await env.pool.query<RevisionRow>(`select * from revisions where exam_id = $1 and status = 'PUBLISHED'`, [examId]);
  if (!rows[0] || !isVisible(rows[0], now)) throw await notPublished(env, examId, 'the result');
  return rows[0];
}

/** A dropped merit list must never read as "an empty list": report it as what it is. */
async function assertRowsPresent(db: Queryable, r: RevisionRow): Promise<void> {
  if (!r.count) return;
  const { rows } = await db.query(`select 1 from merit where exam_id = $1 and revision = $2 limit 1`, [r.exam_id, r.revision]);
  if (!rows[0]) throw new AppError(503, 'MERIT_ROWS_MISSING', `the merit rows of revision ${r.revision} are missing; an administrator must run POST /api/v1/exams/${r.exam_id}/results/merit/rebuild`);
}

export function routes(env: ResultsEnv): RouteDef[] {
  const { pool } = env;
  return [
    route({
      method: 'post',
      path: `${BASE}/revisions`,
      summary: 'Stage a numbered result revision (publication gate + sealed staging job)',
      description:
        'Runs the publication gate (fails closed: any unreachable dependency is a blocker): the final key is the latest, every sheet is scored against it, the chosen normalisation run is final, DONE, for that key and not stale, scanning is complete, and this service holds every mark and every candidate. ' +
        'On success the revision is numbered, a staging job computes merit + selections and announces the rows to the lookup service, and the response is 202. Nothing is visible before `publishAt`. ' +
        '`reason` is required for every revision after the first. A correction may ask for `publishAt` = now. Send an Idempotency-Key header to make client retries return the same revision.',
      tags: [TAG],
      auth: ['results_officer'],
      params: examParam,
      body: z.object({
        normRunId: z.string().min(1).optional().describe('normalisation run to publish; defaults to the latest run scoring reports'),
        publishAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO-8601 timestamp').describe('exam-clock instant at which results go live for everyone (must not be in the past, except for a correction asking for "now")'),
        reason: z.string().max(2_000).optional().describe('why this revision exists (mandatory for revision >= 2)'),
      }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as { normRunId?: string; publishAt: string; reason?: string };
        const out = await requestRevision(env, {
          examId,
          normRunId: b.normRunId ?? null,
          publishAt: b.publishAt,
          reason: b.reason ?? null,
          actor: c.principal!.sub,
          idempotencyKey: c.req.header('idempotency-key') ?? null,
        });
        if (out.kind === 'blocked') {
          const p = out.preflight;
          return new Reply(409, {
            error: { code: 'PREFLIGHT_FAILED', message: 'the publication gate is closed: nothing was staged', details: { blockers: p.blockers } },
            blockers: p.blockers,
            blockerDetails: p.blockerDetails,
            warnings: p.warnings,
            normRunId: p.normRunId,
            traceId: c.traceId,
          });
        }
        const now = env.clock.now(examId);
        return new Reply(202, { ...manifestOf(out.revision, now), warnings: out.warnings, replayed: out.replayed }, out.replayed ? { 'idempotent-replay': 'true' } : {});
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/revisions`,
      summary: 'List result revisions (manifests only: counts, digest, publish time, status)',
      description: 'Manifests never contain candidate rows. `visible` tells whether readers can see the revision at this instant of the exam clock.',
      tags: [TAG],
      auth: ['results_officer', 'helpdesk'],
      params: examParam,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const now = env.clock.now(examId);
        const { rows } = await pool.query<RevisionRow>(`select * from revisions where exam_id = $1 order by revision`, [examId]);
        const live = rows.find((r) => r.status === 'PUBLISHED' && isVisible(r, now));
        const out = [];
        for (const r of rows) out.push(manifestOf(r, now, await supersededBy(pool, examId, r.revision)));
        return { examId, now: now.toISOString(), liveRevision: live?.revision ?? null, revisions: out };
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/revisions/:revision`,
      summary: 'One revision: manifest and state (never rows)',
      tags: [TAG],
      auth: ['results_officer', 'helpdesk'],
      params: revisionParams,
      handler: async (c) => {
        const { examId, revision } = c.params as { examId: string; revision: number };
        const r = await loadRevision(pool, examId, revision);
        if (!r) throw notFound(`revision ${revision} does not exist`);
        return manifestOf(r, env.clock.now(examId), await supersededBy(pool, examId, revision));
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/revisions/:revision/diff`,
      summary: 'Every candidate whose result differs between this revision and the one it replaced (published revisions only)',
      description: 'Per candidate: previous and new rank, normalised marks and selected post. Candidates new to the list or no longer on it are included. Paged by roll number.',
      tags: [TAG],
      auth: ['results_officer'],
      params: revisionParams,
      query: z.object({ limit: z.coerce.number().int().min(1).max(1000).default(200), cursor: z.string().optional().describe('roll number of the last item of the previous page') }),
      handler: async (c) => {
        const { examId, revision } = c.params as { examId: string; revision: number };
        const q = c.query as { limit: number; cursor?: string };
        const r = await readable(env, examId, revision);
        if (!r.previous_revision) throw unprocessable(`revision ${revision} is the first publication: there is nothing to compare it with`, 'NO_PREVIOUS_REVISION');
        await assertRowsPresent(pool, r);
        const prev = await loadRevision(pool, examId, r.previous_revision);
        if (prev) await assertRowsPresent(pool, prev);
        const { rows } = await pool.query(
          `select coalesce(c.roll_no, p.roll_no) as roll_no, coalesce(c.candidate_id, p.candidate_id) as candidate_id,
                  p.rank as prev_rank, c.rank as rank, p.normalised_x100 as prev_normalised_x100, c.normalised_x100 as normalised_x100,
                  ps.post_id as prev_post_id, cs.post_id as post_id, (p.candidate_id is null) as added, (c.candidate_id is null) as removed
             from (select * from merit where exam_id = $1 and revision = $2) c
             full join (select * from merit where exam_id = $1 and revision = $3) p on p.candidate_id = c.candidate_id
             left join selections cs on cs.exam_id = $1 and cs.revision = $2 and cs.candidate_id = c.candidate_id
             left join selections ps on ps.exam_id = $1 and ps.revision = $3 and ps.candidate_id = p.candidate_id
            where (c.candidate_id is null or p.candidate_id is null or c.rank <> p.rank or c.normalised_x100 <> p.normalised_x100 or cs.post_id is distinct from ps.post_id)
              and coalesce(c.roll_no, p.roll_no) > $4
            order by coalesce(c.roll_no, p.roll_no) limit $5`,
          [examId, revision, r.previous_revision, q.cursor ?? '', q.limit],
        );
        return {
          revision,
          previousRevision: r.previous_revision,
          reason: r.reason,
          changedCount: r.changed_count,
          items: rows.map((x) => ({
            rollNo: x.roll_no,
            candidateId: x.candidate_id,
            change: x.added ? 'ADDED' : x.removed ? 'REMOVED' : 'CHANGED',
            previous: x.added ? null : { rank: x.prev_rank, normalisedX100: x.prev_normalised_x100, postId: x.prev_post_id },
            current: x.removed ? null : { rank: x.rank, normalisedX100: x.normalised_x100, postId: x.post_id },
          })),
          nextCursor: rows.length === q.limit ? rows[rows.length - 1].roll_no : null,
        };
      },
    }),

    route({
      method: 'post',
      path: `${BASE}/revisions/:revision/withdraw`,
      summary: 'Withdraw a revision that has not been published',
      description: 'Only STAGING / STAGED revisions can be withdrawn (the database refuses anything else). The lookup service is told with result.revision_withdrawn and will never serve it. Published revisions are corrected by a new numbered revision, never withdrawn.',
      tags: [TAG],
      auth: ['results_officer'],
      params: revisionParams,
      body: z.object({ reason: z.string().min(3).max(2_000).describe('why the revision is withdrawn') }),
      handler: async (c) => {
        const { examId, revision } = c.params as { examId: string; revision: number };
        const out = await withdrawRevision(env, examId, revision, (c.body as { reason: string }).reason.trim());
        if (!out.ok) throw withdrawError(out);
        const r = (await loadRevision(pool, examId, revision))!;
        return { ...manifestOf(r, env.clock.now(examId)), alreadyWithdrawn: out.already };
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/merit`,
      summary: 'The merit list of a published revision (default: the live one), paged by position',
      description: '403 NOT_PUBLISHED until the revision is published and its announced minute has passed. `valid:false` marks a superseded revision.',
      tags: [TAG],
      auth: ['results_officer'],
      params: examParam,
      query: z.object({
        revision: z.coerce.number().int().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(1000).default(100),
        cursor: z.coerce.number().int().min(0).default(0).describe('position of the last item of the previous page'),
      }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const q = c.query as { revision?: number; limit: number; cursor: number };
        const r = await readable(env, examId, q.revision);
        await assertRowsPresent(pool, r);
        const { rows } = await pool.query(
          `select m.position, m.rank, m.roll_no, coalesce(c.name, '') as name, m.normalised_x100, m.raw_x100, m.wrong, m.shift, s.dept_id, s.post_id, rp.title as post_title
             from merit m
             left join candidates c on c.exam_id = m.exam_id and c.candidate_id = m.candidate_id
             left join selections s on s.exam_id = m.exam_id and s.revision = m.revision and s.candidate_id = m.candidate_id
             left join revision_posts rp on rp.exam_id = s.exam_id and rp.revision = s.revision and rp.post_id = s.post_id
            where m.exam_id = $1 and m.revision = $2 and m.position > $3 order by m.position limit $4`,
          [examId, r.revision, q.cursor, q.limit],
        );
        return {
          revision: r.revision,
          status: r.status,
          valid: r.status === 'PUBLISHED',
          supersededBy: await supersededBy(pool, examId, r.revision),
          count: r.count,
          digest: r.digest,
          items: rows.map((x) => ({
            position: x.position,
            rank: x.rank,
            rollNo: x.roll_no,
            name: x.name,
            normalisedX100: x.normalised_x100,
            rawX100: x.raw_x100,
            wrong: x.wrong,
            shift: x.shift,
            selection: x.post_id ? { deptId: x.dept_id, postId: x.post_id, postTitle: x.post_title } : null,
          })),
          nextCursor: rows.length === q.limit ? rows[rows.length - 1].position : null,
        };
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/merit/:rollNo`,
      summary: "One candidate's merit entry in the live revision, with the history of earlier published revisions",
      description: "For the helpdesk: why did this candidate's rank or selection change? Earlier revisions are shown with `valid:false`. The helpdesk sees the name masked (`V*** T***`).",
      tags: [TAG],
      auth: ['helpdesk', 'results_officer'],
      params: examParam.extend({ rollNo: z.string().min(3).max(32) }),
      handler: async (c) => {
        const { examId, rollNo } = c.params as { examId: string; rollNo: string };
        const live = await readable(env, examId);
        await assertRowsPresent(pool, live);
        const now = env.clock.now(examId);
        const { rows } = await pool.query(
          `select m.revision, r.status, r.reason, r.published_at, r.publish_at, m.rank, m.position, m.normalised_x100, m.raw_x100, m.wrong, m.shift, coalesce(c.name, '') as name,
                  s.dept_id, s.post_id, rp.title as post_title
             from merit m
             join revisions r on r.exam_id = m.exam_id and r.revision = m.revision and r.status in ('PUBLISHED','SUPERSEDED')
             left join candidates c on c.exam_id = m.exam_id and c.candidate_id = m.candidate_id
             left join selections s on s.exam_id = m.exam_id and s.revision = m.revision and s.candidate_id = m.candidate_id
             left join revision_posts rp on rp.exam_id = s.exam_id and rp.revision = s.revision and rp.post_id = s.post_id
            where m.exam_id = $1 and m.roll_no = $2 order by m.revision desc`,
          [examId, rollNo],
        );
        const visible = rows.filter((x) => (x.publish_at as Date).getTime() <= now.getTime());
        if (visible.length === 0) throw notFound(`no published result for roll number ${rollNo}`);
        const shape = (x: (typeof rows)[number]) => ({
          revision: x.revision,
          valid: x.status === 'PUBLISHED',
          reason: x.reason,
          publishedAt: (x.published_at as Date).toISOString(),
          rank: x.rank,
          position: x.position,
          normalisedX100: x.normalised_x100,
          rawX100: x.raw_x100,
          wrong: x.wrong,
          shift: x.shift,
          selection: x.post_id ? { deptId: x.dept_id, postId: x.post_id, postTitle: x.post_title } : null,
        });
        const name = c.principal?.role === 'helpdesk' ? maskName(visible[0].name) : visible[0].name;
        return { rollNo, name, liveRevision: live.revision, current: visible[0].revision === live.revision ? shape(visible[0]) : null, history: visible.map(shape) };
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/selections`,
      summary: 'Selected candidates per department and post for a published revision (default: the live one)',
      tags: [TAG],
      auth: ['results_officer'],
      params: examParam,
      query: z.object({ revision: z.coerce.number().int().min(1).optional(), deptId: z.string().min(1).max(64).optional() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const q = c.query as { revision?: number; deptId?: string };
        const r = await readable(env, examId, q.revision);
        await assertRowsPresent(pool, r);
        const posts = (
          await pool.query(`select post_id, dept_id, dept_name, title, vacancies from revision_posts where exam_id = $1 and revision = $2 and ($3::text is null or dept_id = $3) order by dept_id, post_id`, [examId, r.revision, q.deptId ?? null])
        ).rows;
        const sel = (
          await pool.query(
            `select s.post_id, m.roll_no, coalesce(c.name, '') as name, m.rank, m.position, m.normalised_x100
               from selections s join merit m on m.exam_id = s.exam_id and m.revision = s.revision and m.candidate_id = s.candidate_id
               left join candidates c on c.exam_id = m.exam_id and c.candidate_id = m.candidate_id
              where s.exam_id = $1 and s.revision = $2 order by m.position`,
            [examId, r.revision],
          )
        ).rows;
        const byPost = new Map<string, typeof sel>();
        for (const s of sel) byPost.set(s.post_id, [...(byPost.get(s.post_id) ?? []), s]);
        const depts = new Map<string, { deptId: string; deptName: string; posts: unknown[] }>();
        for (const p of posts) {
          const d = depts.get(p.dept_id) ?? { deptId: p.dept_id as string, deptName: p.dept_name as string, posts: [] as unknown[] };
          d.posts.push({
            postId: p.post_id,
            title: p.title,
            vacancies: p.vacancies,
            selected: (byPost.get(p.post_id) ?? []).map((s) => ({ rollNo: s.roll_no, name: s.name, rank: s.rank, position: s.position, normalisedX100: s.normalised_x100 })),
          });
          depts.set(p.dept_id, d);
        }
        return { revision: r.revision, status: r.status, valid: r.status === 'PUBLISHED', supersededBy: await supersededBy(pool, examId, r.revision), departments: [...depts.values()] };
      },
    }),

    route({
      method: 'post',
      path: `${BASE}/merit/drop`,
      summary: 'CHAOS TOOL: delete the merit and selection rows of the exam (scenario 18)',
      description: 'Admin only. The write-once triggers refuse every other delete. Publication and every merit read refuse to work from missing rows until POST /merit/rebuild has restored them.',
      tags: [TAG, 'Chaos'],
      auth: ['admin'],
      params: examParam,
      handler: async (c) => dropMerit(env, (c.params as { examId: string }).examId, c.principal!.sub),
    }),

    route({
      method: 'post',
      path: `${BASE}/merit/rebuild`,
      summary: 'Rebuild merit lists and selections from the ledger history and compare digests (scenario 18)',
      description:
        "Re-derives candidates, posts and marks from the ledger (not from this service's own tables), recomputes every non-withdrawn revision with the same pure functions as staging, compares each digest with the one sealed at staging, and restores the rows of every revision that matches. Mismatching revisions are reported and never written.",
      tags: [TAG, 'Chaos'],
      auth: ['admin'],
      params: examParam,
      handler: async (c) => rebuildMerit(env, (c.params as { examId: string }).examId),
    }),

    ...['status', 'pipeline'].map((leaf) =>
      route({
        method: 'get',
        path: `${BASE}/${leaf}`,
        summary: 'Publication pipeline state for the control room: key versions, normalisation runs, gate blockers, revisions',
        description: leaf === 'status' ? 'Same as /pipeline. NOTE: through the gateway /results/status is routed to the lookup service; use /results/pipeline there.' : 'Gateway-safe alias of /results/status.',
        tags: [TAG],
        auth: ['results_officer', 'helpdesk'],
        params: examParam,
        handler: async (c) => {
          const { examId } = c.params as { examId: string };
          const now = env.clock.now(examId);
          const [ks, runs, marks, cands, posts, revs, pre] = await Promise.all([
            pool.query(`select latest_version, final_version from key_state where exam_id = $1`, [examId]),
            pool.query(
              `select n.norm_run_id, n.key_version, n.spec_version, n.final, n.eligible, n.input_digest, n.completed_at,
                      (select count(*)::int from marks_in m where m.exam_id = n.exam_id and m.norm_run_id = n.norm_run_id) as marks_received
                 from norm_runs_seen n where n.exam_id = $1 order by n.seen_seq desc limit 5`,
              [examId],
            ),
            pool.query(`select count(*)::int as n from marks_in where exam_id = $1`, [examId]),
            pool.query(`select count(*)::int as n from candidates where exam_id = $1`, [examId]),
            pool.query(`select count(*)::int as n, coalesce(sum(vacancies), 0)::int as vacancies from posts where exam_id = $1`, [examId]),
            pool.query<RevisionRow>(`select * from revisions where exam_id = $1 order by revision`, [examId]),
            runPreflight(env, examId, null),
          ]);
          const live = revs.rows.find((r) => r.status === 'PUBLISHED' && isVisible(r, now));
          return {
            examId,
            now: now.toISOString(),
            keys: { latest: ks.rows[0]?.latest_version ?? null, final: ks.rows[0]?.final_version ?? null },
            normRuns: runs.rows.map((r) => ({
              normRunId: r.norm_run_id,
              keyVersion: r.key_version,
              specVersion: r.spec_version,
              final: r.final,
              eligible: r.eligible,
              marksReceived: r.marks_received,
              inputDigest: r.input_digest,
              completedAt: r.completed_at,
            })),
            inputs: { marks: marks.rows[0].n, candidates: cands.rows[0].n, posts: posts.rows[0].n, vacancies: posts.rows[0].vacancies },
            preflight: { ok: pre.ok, normRunId: pre.normRunId, blockers: pre.blockers, blockerDetails: pre.blockerDetails, warnings: pre.warnings },
            liveRevision: live?.revision ?? null,
            revisions: revs.rows.map((r) => manifestOf(r, now)),
          };
        },
      }),
    ),

    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: "Results self-check (RES-1..RES-6) computed from this service's database",
      tags: ['Internal'],
      auth: 'service',
      params: examParam,
      handler: async (c) => resultsInvariants(env, (c.params as { examId: string }).examId),
    }),
  ];
}
