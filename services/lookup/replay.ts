import { registry } from '@ph/contracts';
import type { Envelope } from '@ph/contracts';
import { AppError, PermanentError, envInt, serviceCall, withTx } from '@ph/kernel';
import type { Pool, Tx } from '@ph/kernel';
import { computeChecksum } from './checksum';
import type { ChecksumParts, DerivedParts } from './checksum';
import type { ProjectionDeps } from './projections/common';
import { lockRebuildExclusive } from './projections/common';
import { REPLAY_TYPES, applyEverywhere } from './projections';

/** One event as the ledger's replay API returns it (payload already upcast to the current schema). */
export interface LedgerEvent {
  seq: number;
  id: string;
  type: string;
  version: number;
  examId: string;
  occurredAt: string;
  producer: string;
  traceId: string;
  causationId?: string | null;
  key?: string | null;
  payload: unknown;
}
export interface EventSource {
  page(afterSeq: number, limit: number): Promise<{ events: LedgerEvent[]; nextAfterSeq: number }>;
}

/** The real source: GET ledger /api/v1/history/events, paginated by nextAfterSeq. */
export function ledgerSource(examId: string, serviceToken: string, types: readonly string[] = REPLAY_TYPES): EventSource {
  return {
    async page(afterSeq, limit) {
      const qs = `examId=${encodeURIComponent(examId)}&afterSeq=${afterSeq}&limit=${limit}&types=${encodeURIComponent(types.join(','))}`;
      const r = await serviceCall<{ events: LedgerEvent[]; nextAfterSeq: number }>('ledger', `/api/v1/history/events?${qs}`, serviceToken, { timeoutMs: 60_000, retries: 2 });
      return r.body;
    },
  };
}

export interface RebuildResult {
  examId: string;
  replayed: number;
  byType: Record<string, number>;
  checksum: string;
  parts: ChecksumParts;
  derived: DerivedParts;
  pages: number;
  durationMs: number;
}

const TABLES = ['timeline', 'result_revision_stats', 'result_revisions' /* cascades to result_rows */, 'card_versions', 'cards_current', 'card_runs', 'candidates', 'centres', 'exams'];

/**
 * Rebuild from history, atomically. In ONE transaction: take the exclusive rebuild lock (live handlers of this exam wait),
 * delete every projection of the exam, replay the ledger through the very projection functions the live consumers call, and
 * compute the checksum. Readers never see anything but the old state until the commit and the complete new state after it, so a
 * half-built gate can never be served; if the ledger fails half way the transaction rolls back and nothing changed.
 * Nothing is announced during a replay (no lookup.revision_ready) and no cache is touched.
 */
export async function rebuildExam(pool: Pool, deps: ProjectionDeps, examId: string, source: EventSource, opts: { pageSize?: number } = {}): Promise<RebuildResult> {
  const t0 = Date.now();
  const pageSize = opts.pageSize ?? envInt('LOOKUP_REBUILD_PAGE', 1000);
  // fail before touching anything if the ledger is unreachable
  try {
    await source.page(0, 1);
  } catch (e) {
    throw new AppError(503, 'LEDGER_UNAVAILABLE', `cannot read history from the ledger: ${(e as Error).message}`);
  }

  return withTx(
    pool,
    async (tx: Tx) => {
      const got = (await tx.query(`select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as ok`, [`lookup:rebuild-running:${examId}`])).rows[0].ok as boolean;
      if (!got) throw new AppError(409, 'REBUILD_IN_PROGRESS', `a rebuild of ${examId} is already running`);
      await lockRebuildExclusive(tx, examId);
      for (const t of TABLES) await tx.query(`delete from ${t} where exam_id = $1`, [examId]);

      const byType: Record<string, number> = {};
      let replayed = 0;
      let pages = 0;
      let after = 0;
      for (;;) {
        const page = await source.page(after, pageSize);
        pages++;
        for (const ev of page.events) {
          if (!registry.has(ev.type)) continue;
          const parsed = registry.get(ev.type).schema.safeParse(ev.payload);
          if (!parsed.success) throw new PermanentError(`ledger event ${ev.id} (${ev.type}) does not match the current schema: ${parsed.error.message.slice(0, 300)}`);
          const env: Envelope = {
            id: ev.id,
            type: ev.type,
            version: registry.get(ev.type).current,
            examId: ev.examId,
            occurredAt: ev.occurredAt,
            producer: ev.producer,
            traceId: ev.traceId,
            causationId: ev.causationId ?? null,
            key: ev.key ?? null,
            payload: parsed.data,
          };
          await applyEverywhere(tx, deps, env, { live: false });
          byType[ev.type] = (byType[ev.type] ?? 0) + 1;
          replayed++;
        }
        // read until the ledger has nothing after our cursor: a short page does not prove it is the last one
        if (page.events.length === 0 || page.nextAfterSeq <= after) break;
        after = page.nextAfterSeq;
      }
      const { checksum, parts, derived } = await computeChecksum(tx, examId);
      return { examId, replayed, byType, checksum, parts, derived, pages, durationMs: Date.now() - t0 };
    },
    { retries: 0 },
  );
}
