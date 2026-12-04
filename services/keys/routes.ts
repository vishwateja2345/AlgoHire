import { z } from 'zod';
import { badRequest, conflict, created, notFound, route, withTx } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { finalVersionNumber, getVersion, latestVersion, loadExam, loadSnapshot, lockExamExclusive, mapVersion } from './db';
import { keysInvariants } from './invariants';
import { generateDemoKey, snapshotToRecord } from './keysets';
import { createObjectionBatch, decideFiled } from './objections';
import type { Deps } from './objections';
import { diffVersions, finaliseVersion, publishVersion, toView } from './versions';
import type { VersionView } from './versions';

const P = '/api/v1/exams/:examId';
const examParams = z.object({ examId: z.string().min(1) });
const versionParams = z.object({ examId: z.string().min(1), v: z.coerce.number().int().min(1) });
const Iso = z.iso.datetime({ offset: true });

const PublishBody = z.object({
  basedOn: z.number().int().min(1).optional().describe('the version this change builds on; must be the latest (409 STALE_BASE otherwise)'),
  shifts: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .describe('FULL key of every shift: {"1": [150 entries], "2": [...], ...}; entries are "B", "AC" (any accepted) or "!" (dropped). Required for the first version.'),
  changes: z
    .array(z.object({ shift: z.number().int().min(1).max(9), q: z.number().int().min(1), answers: z.string().min(1).max(8).optional(), drop: z.boolean().optional() }))
    .optional()
    .describe('point changes: a new answer ("answers": "C"), several accepted answers ("AC") or "drop": true'),
  status: z.enum(['PROVISIONAL', 'REVISED']).optional(),
  reason: z.string().trim().min(3).max(500),
  objectionDeadline: Iso.optional().describe('objections to this version are accepted until this instant (exam clock)'),
  force: z.boolean().optional().describe('publish a newer version although the latest one is already final (its finalisation stays on record)'),
});

const ObjectionBody = z.object({
  expectedKeyVersion: z.number().int().positive().optional().describe('The key version the candidate reviewed. A newer version returns 409.'),
  expectedShift: z.number().int().positive().optional().describe('The shift shown on the form. The service checks it against the assigned seat.'),
  questions: z
    .array(z.object({ q: z.number().int().min(1), claimed: z.string().min(1).max(4), reason: z.string().trim().min(1).max(1000) }))
    .min(1)
    .max(200),
});

/** Candidates read the key to object to it; who in the committee published it is not their business. */
const forAudience = (v: VersionView, role: string | undefined): VersionView | Omit<VersionView, 'createdBy'> => {
  if (role !== 'candidate') return v;
  const { createdBy: _hidden, ...rest } = v;
  return rest;
};

const encodeCursor = (seq: number) => Buffer.from(String(seq)).toString('base64url');
const decodeCursor = (c: string | undefined): number => {
  if (!c) return 0;
  const n = Number(Buffer.from(c, 'base64url').toString());
  if (!Number.isInteger(n) || n < 0) throw badRequest('bad cursor', undefined, 'BAD_CURSOR');
  return n;
};

export function routes(ctx: ServiceContext): RouteDef[] {
  const { pool } = ctx;
  const deps: Deps = { clock: ctx.clock };

  return [
    /* ------------------------------------------------------------------ answer keys */
    route({
      method: 'post',
      path: `${P}/keys/versions/generate-demo`,
      summary: 'Generate a deterministic provisional answer key for all shifts (demo / scenario convenience)',
      description: 'Creates version 1 (PROVISIONAL) from a seed: the same seed always gives the same key; about 4% of the questions accept two answers. Refused when a version already exists.',
      tags: ['Keys'],
      auth: ['admin'],
      params: examParams,
      body: z.object({ seed: z.union([z.string().min(1), z.number()]), objectionDeadline: Iso.optional(), reason: z.string().trim().min(3).optional() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as { seed: string | number; objectionDeadline?: string; reason?: string };
        const out = await withTx(pool, async (tx) => {
          await lockExamExclusive(tx, examId);
          if (await latestVersion(tx, examId)) throw conflict('a key version already exists for this exam', 'KEY_EXISTS');
          const exam = await loadExam(tx, examId);
          const snap = generateDemoKey(String(b.seed), exam);
          return publishVersion(tx, deps, {
            examId,
            createdBy: c.principal!.sub,
            shifts: snapshotToRecord(snap),
            reason: b.reason ?? `demo provisional key (seed ${b.seed})`,
            objectionDeadline: b.objectionDeadline,
          });
        });
        return created({ examId, ...out });
      },
    }),

    route({
      method: 'post',
      path: `${P}/keys/versions`,
      summary: 'Publish answer key version n+1 (all shifts at once)',
      description:
        'Creates and publishes the next version atomically: a full snapshot of every shift, a list of what changed, and the key.version_published event, in one transaction. ' +
        'A REVISED version also decides every FILED objection (upheld iff the question changed). 409 STALE_BASE when `basedOn` is not the latest version; 409 KEY_FINAL when the latest version is final unless `force` is set; 422 NO_EFFECTIVE_CHANGES when nothing differs.',
      tags: ['Keys'],
      auth: ['key_expert'],
      params: examParams,
      body: PublishBody,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as z.infer<typeof PublishBody>;
        const out = await withTx(pool, (tx) => publishVersion(tx, deps, { examId, createdBy: c.principal!.sub, ...b }));
        return created({ examId, ...out });
      },
    }),

    route({
      method: 'post',
      path: `${P}/keys/versions/:v/finalise`,
      summary: 'Declare the latest key version final (idempotent)',
      description: 'Only the latest version can be finalised. Emits key.finalised once; objections still FILED against it are decided now (nothing changed => rejected).',
      tags: ['Keys'],
      auth: ['key_expert'],
      params: versionParams,
      handler: async (c) => {
        const { examId, v } = c.params as { examId: string; v: number };
        return withTx(pool, (tx) => finaliseVersion(tx, deps, examId, v)).then((r) => ({ examId, ...r }));
      },
    }),

    route({
      method: 'get',
      path: `${P}/keys/versions`,
      summary: 'List key versions',
      description: 'Any authenticated role (candidates need the provisional key to object).',
      tags: ['Keys'],
      auth: 'any',
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const { rows } = await pool.query(
          `select v.*, (select count(*)::int from key_changes k where k.exam_id = v.exam_id and k.version = v.version) as change_count
             from key_versions v where v.exam_id = $1 order by v.version`,
          [examId],
        );
        const versions = rows.map((r) => ({ ...forAudience(toView(mapVersion(r)), c.principal?.role), changeCount: r.change_count as number }));
        return { examId, latestVersion: versions.length ? versions[versions.length - 1]!.version : null, finalVersion: await finalVersionNumber(pool, examId), versions };
      },
    }),

    route({
      method: 'get',
      path: `${P}/keys/versions/:v`,
      summary: 'One key version: metadata, the full key of every shift, and what it changed',
      tags: ['Keys'],
      auth: 'any',
      params: versionParams,
      handler: async (c) => {
        const { examId, v } = c.params as { examId: string; v: number };
        const row = await getVersion(pool, examId, v);
        if (!row) throw notFound(`key version ${v} does not exist`, 'NO_SUCH_VERSION');
        const [snap, changes] = await Promise.all([
          loadSnapshot(pool, examId, v),
          pool.query(`select shift, q, before, after from key_changes where exam_id = $1 and version = $2 order by shift, q`, [examId, v]),
        ]);
        return { ...forAudience(toView(row), c.principal?.role), shifts: snapshotToRecord(snap), changes: changes.rows };
      },
    }),

    route({
      method: 'get',
      path: `${P}/keys/versions/:v/diff`,
      summary: 'Changes between two key versions (default: against the version this one is based on)',
      tags: ['Keys'],
      auth: 'any',
      params: versionParams,
      query: z.object({ from: z.coerce.number().int().min(1).optional() }),
      handler: async (c) => {
        const { examId, v } = c.params as { examId: string; v: number };
        const { from } = c.query as { from?: number };
        const row = await getVersion(pool, examId, v);
        if (!row) throw notFound(`key version ${v} does not exist`, 'NO_SUCH_VERSION');
        const base = from ?? row.basedOn;
        if (base === null || base === undefined) throw badRequest('version 1 has no base; pass ?from=', undefined, 'NO_BASE');
        if (!(await getVersion(pool, examId, base))) throw notFound(`key version ${base} does not exist`, 'NO_SUCH_VERSION');
        return { examId, from: base, to: v, changes: await diffVersions(pool, examId, base, v) };
      },
    }),

    /* ------------------------------------------------------------------ objections */
    route({
      method: 'post',
      path: `${P}/objections`,
      summary: 'File objections to questions of your own paper (then pay the fee)',
      description:
        'The paper (shift) comes from your seat, not from the request. One objection per question; at most the latest PROVISIONAL/REVISED version, before its objection deadline. ' +
        'Returns the batch to pay for: POST /api/v1/exams/:examId/payments/objection-fee {batchId}. The objections are FILED when the payment is captured. Repeating an identical request returns the same batch (200).',
      tags: ['Objections'],
      auth: ['candidate'],
      params: examParams,
      body: ObjectionBody,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as z.infer<typeof ObjectionBody>;
        const run = () => withTx(pool, (tx) => createObjectionBatch(tx, deps, { examId, candidateId: c.principal!.sub, ...b }));
        let r;
        try {
          r = await run();
        } catch (e) {
          if ((e as { code?: string }).code !== '23505') throw e;
          r = await run(); // lost a race with an identical request: the second pass replays it
        }
        const body = {
          batchId: r.batchId,
          amountPaise: r.amountPaise,
          shift: r.shift,
          rollNo: r.rollNo,
          questions: r.questions,
          filedAgainstVersion: r.filedAgainstVersion,
          status: r.status,
          replayed: !r.created,
          next: `pay via POST /api/v1/exams/${examId}/payments/objection-fee {batchId}`,
        };
        return r.created ? created(body) : body;
      },
    }),

    route({
      method: 'get',
      path: `${P}/objections/me`,
      summary: 'My objections, their batches and decisions',
      tags: ['Objections'],
      auth: ['candidate'],
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const sub = c.principal!.sub;
        const [objs, batches] = await Promise.all([
          pool.query(
            `select objection_id, batch_id, shift, q, claimed, reason, status, fee_paise, filed_against_version, decided_in_version, decided_at, note, created_at
               from objections where exam_id = $1 and candidate_id = $2 order by q`,
            [examId, sub],
          ),
          pool.query(`select batch_id, status, amount_paise, filed_against_version, created_at, paid_at from objection_batches where exam_id = $1 and candidate_id = $2 order by created_at`, [examId, sub]),
        ]);
        return {
          examId,
          objections: objs.rows.map((r) => ({
            objectionId: r.objection_id,
            batchId: r.batch_id,
            shift: r.shift,
            q: r.q,
            claimed: r.claimed,
            reason: r.reason,
            status: r.status,
            filedAgainstVersion: r.filed_against_version,
            decidedInVersion: r.decided_in_version,
            decidedAt: r.decided_at?.toISOString() ?? null,
            note: r.note,
            refundPaise: r.status === 'UPHELD' ? r.fee_paise : 0,
            createdAt: r.created_at.toISOString(),
          })),
          batches: batches.rows.map((r) => ({
            batchId: r.batch_id,
            status: r.status,
            amountPaise: r.amount_paise,
            filedAgainstVersion: r.filed_against_version,
            createdAt: r.created_at.toISOString(),
            paidAt: r.paid_at?.toISOString() ?? null,
          })),
        };
      },
    }),

    route({
      method: 'get',
      path: `${P}/objections/summary`,
      summary: 'Objection counts by status, paper and question (which questions are contested)',
      tags: ['Objections'],
      auth: ['key_expert'],
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const [byStatus, byShift, byQuestion, people, money] = await Promise.all([
          pool.query(`select status, count(*)::int as n from objections where exam_id = $1 group by status`, [examId]),
          pool.query(`select shift, status, count(*)::int as n from objections where exam_id = $1 group by shift, status order by shift`, [examId]),
          pool.query(
            `select shift, q, count(*)::int as total,
                    count(*) filter (where status = 'AWAITING_PAYMENT')::int as awaiting_payment, count(*) filter (where status = 'FILED')::int as filed,
                    count(*) filter (where status = 'UPHELD')::int as upheld, count(*) filter (where status = 'REJECTED')::int as rejected
               from objections where exam_id = $1 group by shift, q order by total desc, shift, q limit 50`,
            [examId],
          ),
          pool.query(`select count(distinct candidate_id)::int as n from objections where exam_id = $1`, [examId]),
          pool.query(`select status, count(*)::int as batches, coalesce(sum(amount_paise), 0)::bigint as paise from objection_batches where exam_id = $1 group by status`, [examId]),
        ]);
        const statusCounts: Record<string, number> = { AWAITING_PAYMENT: 0, FILED: 0, UPHELD: 0, REJECTED: 0 };
        for (const r of byStatus.rows) statusCounts[r.status] = r.n;
        const shifts: Record<string, Record<string, number>> = {};
        for (const r of byShift.rows) (shifts[String(r.shift)] ??= {})[r.status] = r.n;
        return {
          examId,
          total: Object.values(statusCounts).reduce((a, b) => a + b, 0),
          candidates: people.rows[0].n,
          byStatus: statusCounts,
          byShift: shifts,
          mostContested: byQuestion.rows.map((r) => ({ shift: r.shift, q: r.q, total: r.total, awaitingPayment: r.awaiting_payment, filed: r.filed, upheld: r.upheld, rejected: r.rejected })),
          batches: money.rows.map((r) => ({ status: r.status, batches: r.batches, amountPaise: Number(r.paise) })),
        };
      },
    }),

    route({
      method: 'get',
      path: `${P}/objections`,
      summary: 'Objections for expert review',
      tags: ['Objections'],
      auth: ['key_expert'],
      params: examParams,
      query: z.object({
        status: z.enum(['AWAITING_PAYMENT', 'FILED', 'UPHELD', 'REJECTED']).optional(),
        shift: z.coerce.number().int().min(1).max(9).optional(),
        q: z.coerce.number().int().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        cursor: z.string().optional(),
      }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const f = c.query as { status?: string; shift?: number; q?: number; limit: number; cursor?: string };
        const after = decodeCursor(f.cursor);
        const { rows } = await pool.query(
          `select seq, objection_id, batch_id, candidate_id, roll_no, shift, q, claimed, reason, status, filed_against_version, decided_in_version, decided_at, note, created_at
             from objections
            where exam_id = $1 and seq > $2 and ($3::text is null or status = $3) and ($4::int is null or shift = $4) and ($5::int is null or q = $5)
            order by seq limit $6`,
          [examId, after, f.status ?? null, f.shift ?? null, f.q ?? null, f.limit + 1],
        );
        const page = rows.slice(0, f.limit);
        return {
          examId,
          items: page.map((r) => ({
            objectionId: r.objection_id,
            batchId: r.batch_id,
            candidateId: r.candidate_id,
            rollNo: r.roll_no,
            shift: r.shift,
            q: r.q,
            claimed: r.claimed,
            reason: r.reason,
            status: r.status,
            filedAgainstVersion: r.filed_against_version,
            decidedInVersion: r.decided_in_version,
            decidedAt: r.decided_at?.toISOString() ?? null,
            note: r.note,
            createdAt: r.created_at.toISOString(),
          })),
          nextCursor: rows.length > f.limit ? encodeCursor(page[page.length - 1]!.seq) : null,
        };
      },
    }),

    route({
      method: 'post',
      path: `${P}/objections/decide`,
      summary: 'Decide every FILED objection against a key version (idempotent)',
      description:
        'Normally automatic (a REVISED version or a finalisation decides). This re-runs the decision for the objections still FILED, against `keyVersion` (default: the latest). ' +
        'UPHELD iff the contested question differs between the version the objection was filed against and `keyVersion`. Each objection is decided exactly once; with nothing FILED this is a no-op.',
      tags: ['Objections'],
      auth: ['key_expert'],
      params: examParams,
      body: z.object({ keyVersion: z.number().int().min(1).optional() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const { keyVersion } = c.body as { keyVersion?: number };
        return withTx(pool, async (tx) => {
          await lockExamExclusive(tx, examId);
          const latest = await latestVersion(tx, examId);
          if (!latest) throw conflict('no answer key has been published yet', 'NO_KEY_PUBLISHED');
          const v = keyVersion ?? latest.version;
          if (!(await getVersion(tx, examId, v))) throw notFound(`key version ${v} does not exist`, 'NO_SUCH_VERSION');
          return { examId, ...(await decideFiled(tx, deps, examId, v)) };
        });
      },
    }),

    /* ------------------------------------------------------------------ internal */
    route({
      method: 'get',
      path: '/internal/exams/:examId/keys/latest',
      summary: 'Authoritative latest and final key versions (scoring cross-checks it before a final normalisation)',
      tags: ['Internal'],
      auth: 'service',
      params: examParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const latest = await latestVersion(pool, examId);
        return { examId, latestVersion: latest?.version ?? null, finalVersion: await finalVersionNumber(pool, examId), latestIsFinal: latest?.finalisedAt != null };
      },
    }),

    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Keys self-check (KEYS-1..5)',
      tags: ['Internal'],
      auth: 'service',
      params: examParams,
      handler: async (c) => keysInvariants(pool, (c.params as { examId: string }).examId),
    }),
  ];
}

