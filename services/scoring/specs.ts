import { randomUUID } from 'node:crypto';
import { QUEUES } from '@ph/contracts';
import { enqueue } from '@ph/kernel';
import type { Queryable, Tx } from '@ph/kernel';
import { DEFAULT_NORM_SPEC, parseNormSpec } from '@ph/domain';
import type { NormSpec } from '@ph/domain';
import { badRequest } from '@ph/kernel';
import { lockNorm } from './db';
import type { Deps } from './db';

export async function ensureDefaultSpec(db: Queryable, deps: Deps, examId: string): Promise<void> {
  await db.query(
    `insert into norm_specs (exam_id, version, spec, reason, created_by, created_at)
     values ($1, 1, $2, 'default specification: z-score, population SD, 2 decimals, no overrides', 'system', $3) on conflict do nothing`,
    [examId, JSON.stringify(DEFAULT_NORM_SPEC), deps.clock.iso(examId)],
  );
}

/** Version 1 is the default specification; it is stored on first use, reads never write (they see it as virtual). */
export async function latestSpecVersion(db: Queryable, _deps: Deps, examId: string): Promise<number> {
  return ((await db.query(`select max(version)::int as v from norm_specs where exam_id = $1`, [examId])).rows[0].v as number | null) ?? 1;
}

export interface SpecView {
  version: number;
  spec: NormSpec;
  reason: string;
  createdBy: string;
  createdAt: string | null;
}

const virtualDefault = (): SpecView => ({ version: 1, spec: DEFAULT_NORM_SPEC, reason: 'default specification: z-score, population SD, 2 decimals, no overrides', createdBy: 'system', createdAt: null });

export async function getSpec(db: Queryable, examId: string, version: number): Promise<SpecView | null> {
  const r = (await db.query(`select version, spec, reason, created_by, created_at from norm_specs where exam_id = $1 and version = $2`, [examId, version])).rows[0];
  if (!r) return version === 1 ? virtualDefault() : null;
  return { version: r.version, spec: r.spec as NormSpec, reason: r.reason, createdBy: r.created_by, createdAt: (r.created_at as Date).toISOString() };
}

export async function listSpecs(db: Queryable, _deps: Deps, examId: string): Promise<SpecView[]> {
  const { rows } = await db.query(`select version, spec, reason, created_by, created_at from norm_specs where exam_id = $1 order by version`, [examId]);
  if (rows.length === 0) return [virtualDefault()];
  return rows.map((r) => ({ version: r.version as number, spec: r.spec as NormSpec, reason: r.reason as string, createdBy: r.created_by as string, createdAt: (r.created_at as Date).toISOString() }));
}

/** Version n+1 of the normalisation specification. The spec is validated and completed with defaults; a reason is mandatory. */
export async function createSpec(db: Tx, deps: Deps, a: { examId: string; spec: unknown; reason: string; createdBy: string }): Promise<{ version: number; spec: NormSpec }> {
  const parsed = parseNormSpec(a.spec);
  if (!parsed.ok) throw badRequest('invalid normalisation spec', parsed.errors, 'INVALID_SPEC');
  await lockNorm(db, a.examId);
  await ensureDefaultSpec(db, deps, a.examId);
  const version = (await db.query(`select max(version)::int + 1 as v from norm_specs where exam_id = $1`, [a.examId])).rows[0].v as number;
  await db.query(`insert into norm_specs (exam_id, version, spec, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6)`, [
    a.examId,
    version,
    JSON.stringify(parsed.spec),
    a.reason,
    a.createdBy,
    deps.clock.iso(a.examId),
  ]);
  return { version, spec: parsed.spec };
}

/**
 * Creates a normalisation run and its job in ONE transaction. At most one run per (key version, spec version,
 * kind) can be in flight (partial unique index): asking again while it runs returns the same run.
 */
export async function startNormRun(
  db: Queryable,
  deps: Deps,
  a: { examId: string; keyVersion: number; specVersion?: number; final: boolean; trigger: 'RESCORE' | 'MANUAL'; createdBy: string },
): Promise<{ normRunId: string; created: boolean; specVersion: number }> {
  await ensureDefaultSpec(db, deps, a.examId); // the run references a stored spec row (FK)
  const specVersion = a.specVersion ?? (await latestSpecVersion(db, deps, a.examId));
  const normRunId = randomUUID();
  const ins = await db.query(
    `insert into norm_runs (norm_run_id, exam_id, key_version, spec_version, final, state, trigger, created_by, created_at)
     values ($1, $2, $3, $4, $5, 'RUNNING', $6, $7, $8)
     on conflict (exam_id, key_version, spec_version, final) where state = 'RUNNING' do nothing returning norm_run_id`,
    [normRunId, a.examId, a.keyVersion, specVersion, a.final, a.trigger, a.createdBy, deps.clock.iso(a.examId)],
  );
  if (ins.rowCount === 0) {
    const cur = await db.query(`select norm_run_id from norm_runs where exam_id = $1 and key_version = $2 and spec_version = $3 and final = $4 and state = 'RUNNING'`, [a.examId, a.keyVersion, specVersion, a.final]);
    return { normRunId: cur.rows[0].norm_run_id, created: false, specVersion };
  }
  await enqueue(db, { queue: QUEUES.jobsNormalise, examId: a.examId, payload: { normRunId }, key: normRunId });
  return { normRunId, created: true, specVersion };
}
