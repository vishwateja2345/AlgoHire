import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { chunk, conflict, created, emit, forbidden, notFound, route, stableStringify, withTx } from '@ph/kernel';
import type { Clock, Ctx, Logger, Pool, Tx, RouteDef } from '@ph/kernel';
import type { PayloadInput } from '@ph/contracts';
import { DEPARTMENT_COUNT } from '@ph/contracts';
import { AppError } from '@ph/kernel';
import { generateDepartments, targetVacancies } from './generate';
import { departmentsInvariants } from './invariants';
import { signature } from './signing';
import { validateWebhookUrl } from './url';

export interface DepartmentsEnv {
  pool: Pool;
  clock: Clock;
  log: Logger;
  demoMode: boolean;
}

const examParam = z.object({ examId: z.string().min(1).max(100).describe('exam id') });
const deptParam = examParam.extend({ deptId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).describe('department id, e.g. dept-07') });
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PostBody = z.object({ postId: z.string().regex(idPattern).describe('post id, unique in the exam, e.g. dept-07-P1'), title: z.string().min(1).max(200), vacancies: z.number().int().min(0).max(1_000_000) });
const BASE = '/api/v1/exams/:examId/departments';
const TAG = 'Departments';

type PostDefinedItem = PayloadInput<'post.defined'>['items'][number];

/** A department may only see its own pages: another department's id answers 404, never 403 (existence is not leaked). */
function ownDepartment(c: Ctx, deptId: string): void {
  const p = c.principal!;
  if (p.role === 'department' && p.deptId !== deptId) throw notFound('no such department');
}

interface UpsertResult {
  created: boolean;
  secret: string | null;
  posts: Array<{ postId: string; title: string; vacancies: number }>;
  announced: PostDefinedItem[];
}

/**
 * Creates or updates a department and its posts and returns the post.defined items that actually changed (new post, new
 * title / vacancies, or a renamed department changes every one of its posts). The secret is minted once, on create.
 */
async function upsertDepartment(tx: Tx, env: DepartmentsEnv, o: { examId: string; deptId: string; name: string; webhookUrl?: string | null; posts: Array<{ postId: string; title: string; vacancies: number }> }): Promise<UpsertResult> {
  const now = env.clock.now(o.examId);
  const existing = (await tx.query(`select name from departments where exam_id = $1 and dept_id = $2 for update`, [o.examId, o.deptId])).rows[0] as { name: string } | undefined;
  let secret: string | null = null;
  if (!existing) {
    secret = randomBytes(32).toString('hex');
    await tx.query(`insert into departments (exam_id, dept_id, name, webhook_url, secret, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)`, [o.examId, o.deptId, o.name, o.webhookUrl ?? null, secret, now]);
  } else {
    await tx.query(`update departments set name = $3, webhook_url = coalesce($4, webhook_url), updated_at = $5 where exam_id = $1 and dept_id = $2`, [o.examId, o.deptId, o.name, o.webhookUrl ?? null, now]);
  }
  const have = new Map(
    (await tx.query(`select post_id, dept_id, title, vacancies from posts where exam_id = $1 and post_id = any($2::text[])`, [o.examId, o.posts.map((p) => p.postId)])).rows.map((r) => [r.post_id as string, r as { dept_id: string; title: string; vacancies: number }]),
  );
  for (const p of o.posts) {
    const h = have.get(p.postId);
    if (h && h.dept_id !== o.deptId) throw conflict(`post ${p.postId} already belongs to department ${h.dept_id}`, 'POST_OWNED_BY_OTHER_DEPARTMENT');
  }
  const renamed = existing !== undefined && existing.name !== o.name;
  const changed = new Map<string, { postId: string; title: string; vacancies: number }>();
  for (const p of o.posts) {
    const h = have.get(p.postId);
    if (!h || h.title !== p.title || h.vacancies !== p.vacancies) changed.set(p.postId, p);
  }
  if (o.posts.length) {
    await tx.query(
      `insert into posts (exam_id, post_id, dept_id, title, vacancies)
       select $1::text, t.post_id, $2::text, t.title, t.vacancies from unnest($3::text[], $4::text[], $5::int[]) as t(post_id, title, vacancies)
       on conflict (exam_id, post_id) do update set title = excluded.title, vacancies = excluded.vacancies`,
      [o.examId, o.deptId, o.posts.map((p) => p.postId), o.posts.map((p) => p.title), o.posts.map((p) => p.vacancies)],
    );
  }
  if (renamed) {
    for (const r of (await tx.query(`select post_id, title, vacancies from posts where exam_id = $1 and dept_id = $2`, [o.examId, o.deptId])).rows) {
      if (!changed.has(r.post_id)) changed.set(r.post_id, { postId: r.post_id, title: r.title, vacancies: r.vacancies });
    }
  }
  const all = (await tx.query(`select post_id, title, vacancies from posts where exam_id = $1 and dept_id = $2 order by post_id`, [o.examId, o.deptId])).rows.map((r) => ({ postId: r.post_id as string, title: r.title as string, vacancies: r.vacancies as number }));
  return {
    created: !existing,
    secret,
    posts: all,
    announced: [...changed.values()].map((p) => ({ postId: p.postId, deptId: o.deptId, deptName: o.name, title: p.title, vacancies: p.vacancies })),
  };
}

async function announce(tx: Tx, examId: string, items: PostDefinedItem[]): Promise<void> {
  for (const part of chunk(items, 500)) await emit(tx, { type: 'post.defined', examId, payload: { items: part } });
}

export function routes(env: DepartmentsEnv): RouteDef[] {
  const { pool } = env;
  return [
    route({
      method: 'put',
      path: `${BASE}/:deptId`,
      summary: 'Create or update a recruiting department and its posts (emits post.defined)',
      description:
        'Upsert. The HMAC webhook secret is created ONCE, on first creation, and is returned only in that response (use rotate-secret afterwards). ' +
        'A post id can belong to one department only. post.defined is emitted for the posts that actually changed.',
      tags: [TAG],
      auth: ['admin', 'results_officer'],
      params: deptParam,
      body: z.object({
        name: z.string().min(1).max(200),
        webhookUrl: z.string().max(2_000).nullable().optional().describe("the department's endpoint that receives signed notifications"),
        posts: z.array(PostBody).max(500).default([]).refine((l) => new Set(l.map((p) => p.postId)).size === l.length, 'duplicate postId'),
      }),
      handler: async (c) => {
        const { examId, deptId } = c.params as { examId: string; deptId: string };
        const b = c.body as { name: string; webhookUrl?: string | null; posts: Array<{ postId: string; title: string; vacancies: number }> };
        const url = b.webhookUrl ? validateWebhookUrl(b.webhookUrl, { demoMode: env.demoMode }) : null;
        const out = await withTx(pool, async (tx) => {
          const r = await upsertDepartment(tx, env, { examId, deptId, name: b.name, webhookUrl: url, posts: b.posts });
          await announce(tx, examId, r.announced);
          return r;
        });
        const body = { examId, deptId, name: b.name, created: out.created, ...(out.secret ? { secret: out.secret, secretNote: 'shown once; store it now (rotate-secret issues a new one)' } : {}), posts: out.posts, postsAnnounced: out.announced.length };
        return out.created ? created(body) : body;
      },
    }),

    route({
      method: 'post',
      path: `${BASE}/generate`,
      summary: 'DEMO: generate the recruiting departments and their posts (emits one post.defined batch)',
      description:
        'Departments dept-01.. named from the reference list, POSTS_PER_DEPT posts each, vacancies summing exactly to `totalVacancies` (default 3,200, or scaled from `targetCandidates`; at least one per post). ' +
        'Deterministic for a seed. Secrets of newly created departments are returned here (once); existing departments keep theirs.',
      tags: [TAG],
      auth: ['admin'],
      params: examParam,
      body: z.object({
        count: z.number().int().min(1).max(DEPARTMENT_COUNT).default(DEPARTMENT_COUNT),
        seed: z.string().max(100).optional(),
        totalVacancies: z.number().int().min(1).max(10_000_000).optional(),
        targetCandidates: z.number().int().min(1).max(100_000_000).optional().describe('scale vacancies like 3,200 per 9 lakh applicants'),
      }),
      handler: async (c) => {
        if (!env.demoMode) throw forbidden('department generation is a demo tool (DEMO_MODE is off)');
        const { examId } = c.params as { examId: string };
        const b = c.body as { count: number; seed?: string; totalVacancies?: number; targetCandidates?: number };
        const total = targetVacancies({ totalVacancies: b.totalVacancies, targetCandidates: b.targetCandidates, posts: b.count * 2 });
        const gen = generateDepartments({ count: b.count, seed: b.seed ?? examId, totalVacancies: total });
        const out = await withTx(env.pool, async (tx) => {
          const results = [];
          const items: PostDefinedItem[] = [];
          for (const d of gen) {
            const r = await upsertDepartment(tx, env, { examId, deptId: d.deptId, name: d.name, posts: d.posts });
            items.push(...r.announced);
            results.push({ deptId: d.deptId, name: d.name, created: r.created, secret: r.secret ?? undefined, posts: r.posts });
          }
          await announce(tx, examId, items);
          return { results, announced: items.length };
        });
        return created({ examId, seed: b.seed ?? examId, totalVacancies: total, departments: out.results, postsAnnounced: out.announced });
      },
    }),

    route({
      method: 'get',
      path: BASE,
      summary: 'List departments with their posts, vacancies and notification progress (never secrets)',
      tags: [TAG],
      auth: ['results_officer', 'helpdesk'],
      params: examParam,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const deps = (await pool.query(`select dept_id, name, webhook_url, created_at from departments where exam_id = $1 order by dept_id`, [examId])).rows;
        const posts = (await pool.query(`select dept_id, post_id, title, vacancies from posts where exam_id = $1 order by post_id`, [examId])).rows;
        const feed = (await pool.query(`select dept_id, count(*)::int as entries, max(revision)::int as latest_revision, max(seq)::int as head_seq from feed where exam_id = $1 group by dept_id`, [examId])).rows;
        const del = (
          await pool.query(
            `select dept_id, count(*) filter (where state = 'PENDING')::int as pending, count(*) filter (where state = 'DELIVERED')::int as delivered, count(*) filter (where state = 'DEAD')::int as dead
               from deliveries where exam_id = $1 group by dept_id`,
            [examId],
          )
        ).rows;
        return {
          examId,
          departments: deps.map((d) => {
            const mine = posts.filter((p) => p.dept_id === d.dept_id);
            const f = feed.find((x) => x.dept_id === d.dept_id);
            const x = del.find((y) => y.dept_id === d.dept_id);
            return {
              deptId: d.dept_id,
              name: d.name,
              webhookUrl: d.webhook_url,
              createdAt: d.created_at.toISOString(),
              posts: mine.map((p) => ({ postId: p.post_id, title: p.title, vacancies: p.vacancies })),
              vacancies: mine.reduce((a, p) => a + p.vacancies, 0),
              feed: { entries: f?.entries ?? 0, latestRevision: f?.latest_revision ?? null, headSeq: f?.head_seq ?? 0 },
              deliveries: { pending: x?.pending ?? 0, delivered: x?.delivered ?? 0, dead: x?.dead ?? 0 },
            };
          }),
        };
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/:deptId/webhook`,
      summary: "The address on file for the department's server (never the secret)",
      description: 'Lets a department see where its notifications go before and after a result is published. `webhookUrl` is null until an address has been registered.',
      tags: [TAG],
      auth: ['department', 'admin', 'results_officer'],
      params: deptParam,
      handler: async (c) => {
        const { examId, deptId } = c.params as { examId: string; deptId: string };
        ownDepartment(c, deptId);
        const row = (await pool.query(`select webhook_url, updated_at from departments where exam_id = $1 and dept_id = $2`, [examId, deptId])).rows[0] as { webhook_url: string | null; updated_at: Date } | undefined;
        if (!row) throw notFound('no such department');
        return { examId, deptId, webhookUrl: row.webhook_url, updatedAt: row.updated_at.toISOString() };
      },
    }),

    route({
      method: 'put',
      path: '/api/v1/departments/me/webhook',
      summary: "Set my department's webhook endpoint for an exam",
      description: 'The secret is never returned here. Notifications that were waiting for an endpoint are retried at once.',
      tags: [TAG],
      auth: ['department'],
      body: z.object({ examId: z.string().min(1).max(100), url: z.string().min(1).max(2_000) }),
      handler: async (c) => {
        const b = c.body as { examId: string; url: string };
        const deptId = c.principal!.deptId;
        if (!deptId) throw forbidden('this account has no department');
        const url = validateWebhookUrl(b.url, { demoMode: env.demoMode });
        const now = env.clock.now(b.examId);
        const out = await withTx(pool, async (tx) => {
          const u = await tx.query(`update departments set webhook_url = $3, updated_at = $4 where exam_id = $1 and dept_id = $2`, [b.examId, deptId, url, now]);
          if (u.rowCount !== 1) return null;
          // a new endpoint: whatever is waiting should not sit out an old back-off
          await tx.query(`update deliveries set next_attempt_at = $3 where exam_id = $1 and dept_id = $2 and state = 'PENDING' and next_attempt_at > $3`, [b.examId, deptId, now]);
          return { deptId, examId: b.examId, webhookUrl: url };
        });
        if (!out) throw notFound('your department is not registered for this exam');
        return out;
      },
    }),

    route({
      method: 'post',
      path: `${BASE}/:deptId/rotate-secret`,
      summary: "Issue a new webhook secret for a department (returned once; the old one stops working immediately)",
      tags: [TAG],
      auth: ['admin'],
      params: deptParam,
      handler: async (c) => {
        const { examId, deptId } = c.params as { examId: string; deptId: string };
        const secret = randomBytes(32).toString('hex');
        const u = await pool.query(`update departments set secret = $3, updated_at = $4 where exam_id = $1 and dept_id = $2`, [examId, deptId, secret, env.clock.now(examId)]);
        if (u.rowCount !== 1) throw notFound('no such department');
        return { examId, deptId, secret, secretNote: 'shown once; deliveries from now on are signed with it' };
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/:deptId/selection`,
      summary: 'The CURRENT selection list of a department (last published revision); older revisions show as invalid',
      description: '403 NOT_PUBLISHED until the first revision has been published. `?revision=n` returns an earlier revision with `valid:false` and the revision that replaced it.',
      tags: [TAG],
      auth: ['department', 'admin', 'results_officer'],
      params: deptParam,
      query: z.object({ revision: z.coerce.number().int().min(1).optional() }),
      handler: async (c) => {
        const { examId, deptId } = c.params as { examId: string; deptId: string };
        const q = c.query as { revision?: number };
        ownDepartment(c, deptId);
        const entries = (await pool.query(`select seq, revision, kind, reason, body, created_at from feed where exam_id = $1 and dept_id = $2 order by revision`, [examId, deptId])).rows;
        if (entries.length === 0) throw new AppError(403, 'NOT_PUBLISHED', 'no selection list has been published for this department yet');
        const latest = entries[entries.length - 1];
        const row = q.revision === undefined ? latest : entries.find((e) => e.revision === q.revision);
        if (!row) throw notFound(`no revision ${q.revision} in this department's feed`);
        const valid = row.revision === latest.revision;
        return {
          examId,
          deptId,
          department: row.body.department,
          revision: row.revision,
          valid,
          supersededByRevision: valid ? null : latest.revision,
          kind: row.kind,
          reason: row.reason,
          publishedAt: row.body.publishedAt,
          digest: row.body.digest,
          seq: row.seq,
          posts: row.body.posts,
          history: entries.map((e) => ({ revision: e.revision, seq: e.seq, kind: e.kind, reason: e.reason, valid: e.revision === latest.revision })),
        };
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/:deptId/feed`,
      summary: 'Pull API: every notification of this department in order, each signed (catch up after downtime and verify)',
      description:
        'Each entry carries `rawBody` (the exact signed bytes), `timestamp` and `signature` = v1=hex(HMAC-SHA256(secret, timestamp + "." + rawBody)), so the department verifies a pulled entry with the same code it uses for webhooks (see signing.ts). ' +
        '`headSeq` is the newest seq: if it is higher than the last one you applied, keep paging with afterSeq.',
      tags: [TAG],
      auth: ['department', 'admin'],
      params: deptParam,
      query: z.object({ afterSeq: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(100) }),
      handler: async (c) => {
        const { examId, deptId } = c.params as { examId: string; deptId: string };
        const q = c.query as { afterSeq: number; limit: number };
        ownDepartment(c, deptId);
        const dept = (await pool.query(`select secret from departments where exam_id = $1 and dept_id = $2`, [examId, deptId])).rows[0] as { secret: string } | undefined;
        const head = (await pool.query(`select coalesce(max(seq), 0)::int as head from feed where exam_id = $1 and dept_id = $2`, [examId, deptId])).rows[0].head as number;
        if (!dept && head === 0) throw notFound('no such department');
        const rows = (
          await pool.query(
            `select f.seq, f.event_id, f.kind, f.revision, f.reason, f.body, f.created_at, d.state, d.attempts, d.delivered_at, d.last_status, d.last_error
               from feed f join deliveries d on d.exam_id = f.exam_id and d.dept_id = f.dept_id and d.seq = f.seq
              where f.exam_id = $1 and f.dept_id = $2 and f.seq > $3 order by f.seq limit $4`,
            [examId, deptId, q.afterSeq, q.limit],
          )
        ).rows;
        const timestamp = Math.floor(env.clock.nowMs(examId) / 1000);
        return {
          examId,
          deptId,
          headSeq: head,
          nextAfterSeq: rows.length ? rows[rows.length - 1].seq : q.afterSeq,
          hasMore: rows.length > 0 && rows[rows.length - 1].seq < head,
          entries: rows.map((r) => {
            const rawBody = stableStringify(r.body);
            return {
              seq: r.seq,
              eventId: r.event_id,
              kind: r.kind,
              revision: r.revision,
              reason: r.reason,
              createdAt: r.created_at.toISOString(),
              timestamp,
              signature: dept ? signature(dept.secret, timestamp, rawBody) : null,
              rawBody,
              body: r.body,
              delivery: { state: r.state, attempts: r.attempts, deliveredAt: r.delivered_at?.toISOString() ?? null, lastStatus: r.last_status, lastError: r.last_error },
            };
          }),
        };
      },
    }),

    route({
      method: 'get',
      path: `${BASE}/:deptId/deliveries`,
      summary: 'Delivery state of every notification: attempts, next attempt, last status and error',
      tags: [TAG],
      auth: ['department', 'admin'],
      params: deptParam,
      query: z.object({ state: z.enum(['PENDING', 'DELIVERED', 'DEAD']).optional(), afterSeq: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(100) }),
      handler: async (c) => {
        const { examId, deptId } = c.params as { examId: string; deptId: string };
        const q = c.query as { state?: string; afterSeq: number; limit: number };
        ownDepartment(c, deptId);
        const { rows } = await pool.query(
          `select d.seq, f.revision, f.event_id, d.state, d.attempts, d.first_due_at, d.next_attempt_at, d.last_status, d.last_error, d.delivered_at
             from deliveries d join feed f on f.exam_id = d.exam_id and f.dept_id = d.dept_id and f.seq = d.seq
            where d.exam_id = $1 and d.dept_id = $2 and d.seq > $3 and ($4::text is null or d.state = $4) order by d.seq limit $5`,
          [examId, deptId, q.afterSeq, q.state ?? null, q.limit],
        );
        return {
          examId,
          deptId,
          deliveries: rows.map((r) => ({
            seq: r.seq,
            revision: r.revision,
            eventId: r.event_id,
            state: r.state,
            attempts: r.attempts,
            firstDueAt: r.first_due_at.toISOString(),
            nextAttemptAt: r.state === 'PENDING' ? r.next_attempt_at.toISOString() : null,
            lastStatus: r.last_status,
            lastError: r.last_error,
            deliveredAt: r.delivered_at?.toISOString() ?? null,
          })),
        };
      },
    }),

    route({
      method: 'post',
      path: `${BASE}/:deptId/deliveries/retry-dead`,
      summary: 'Revive DEAD deliveries of a department (fresh 72 h horizon), e.g. after its endpoint was repaired',
      tags: [TAG],
      auth: ['admin'],
      params: deptParam,
      handler: async (c) => {
        const { examId, deptId } = c.params as { examId: string; deptId: string };
        const now = env.clock.now(examId);
        const u = await pool.query(`update deliveries set state = 'PENDING', first_due_at = $3, next_attempt_at = $3, last_error = null where exam_id = $1 and dept_id = $2 and state = 'DEAD'`, [examId, deptId, now]);
        return { examId, deptId, revived: u.rowCount ?? 0 };
      },
    }),

    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: "Departments self-check (DEPT-1..DEPT-4) computed from this service's database",
      tags: ['Internal'],
      auth: 'service',
      params: examParam,
      handler: async (c) => departmentsInvariants(pool, (c.params as { examId: string }).examId),
    }),
  ];
}
