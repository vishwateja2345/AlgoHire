import { z } from 'zod';
import { QUEUES } from '@ph/contracts';
import { STREAMED, accepted, conflict, counter, notFound, route, unavailable, withLock } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { healRun } from './heal';
import { depsOf } from './handlers';
import { computeInvariants } from './invariants';
import { startRun } from './planner';
import { repairIssuedCard } from './render';

const downloads = counter('ph_cards_downloads_total', 'Admit card download attempts', ['outcome']);

const ExamParams = z.object({ examId: z.string().min(1).describe('exam id') });
const RunParams = z.object({ examId: z.string().min(1), runId: z.string().min(1) });
const CandidateParams = z.object({ examId: z.string().min(1), candidateId: z.string().min(1) });

const RunView = z
  .object({
    runId: z.string(),
    examId: z.string(),
    kind: z.enum(['RELEASE', 'HEAL']),
    healedRunId: z.string().nullable(),
    state: z.enum(['PLANNING', 'RUNNING', 'COMPLETED']),
    planned: z.number().int().describe('cards the planner created for this run'),
    total: z.number().int().describe('cards the run still owes: planned minus those cancelled before they were issued'),
    done: z.number().int(),
    failed: z.number().int().describe('cards parked as permanently failed (need an operator)'),
    cancelled: z.number().int(),
    pending: z.number().int(),
    percent: z.number(),
    ratePerSec: z.number().describe('smoothed render throughput (EWMA) in cards per second'),
    avgRatePerSec: z.number().describe('cards done / wall-clock seconds since the run was opened'),
    etaSeconds: z.number().int().nullable(),
    etaAt: z.string().nullable().describe('estimated completion on the exam clock'),
    createdAt: z.string(),
    completedAt: z.string().nullable(),
    durationMs: z.number().int().nullable(),
    requestedBy: z.string().nullable(),
  })
  .describe('progress of one card run');

interface RunRow {
  run_id: string;
  exam_id: string;
  kind: 'RELEASE' | 'HEAL';
  healed_run_id: string | null;
  state: 'PLANNING' | 'RUNNING' | 'COMPLETED';
  total: number;
  done: number;
  failed: number;
  cancelled: number;
  rate_ewma: number;
  created_at: Date;
  completed_at: Date | null;
  requested_by: string | null;
}

function runView(r: RunRow, clockNowMs: number) {
  const total = r.total - r.cancelled;
  const pending = Math.max(0, total - r.done - r.failed);
  const rate = Math.round(r.rate_ewma * 100) / 100;
  const etaSeconds = r.state === 'COMPLETED' ? 0 : rate > 0 && r.state === 'RUNNING' ? Math.ceil(pending / rate) : null;
  // wall-clock durations (real elapsed time, not the movable exam clock)
  const elapsedSec = ((r.completed_at ?? new Date()).getTime() - r.created_at.getTime()) / 1000;
  return {
    runId: r.run_id,
    examId: r.exam_id,
    kind: r.kind,
    healedRunId: r.healed_run_id,
    state: r.state,
    planned: r.total,
    total,
    done: r.done,
    failed: r.failed,
    cancelled: r.cancelled,
    pending,
    percent: total === 0 ? 100 : Math.round(((r.done + r.failed) / total) * 1000) / 10,
    ratePerSec: r.state === 'COMPLETED' ? 0 : rate,
    avgRatePerSec: elapsedSec > 0 ? Math.round((r.done / elapsedSec) * 100) / 100 : 0,
    etaSeconds,
    etaAt: etaSeconds !== null && r.state !== 'COMPLETED' ? new Date(clockNowMs + etaSeconds * 1000).toISOString() : null,
    createdAt: r.created_at.toISOString(),
    completedAt: r.completed_at ? r.completed_at.toISOString() : null,
    durationMs: r.completed_at ? r.completed_at.getTime() - r.created_at.getTime() : null,
    requestedBy: r.requested_by,
  };
}

const etagMatches = (header: string | undefined, etag: string): boolean => {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
};

const isNotFound = (e: unknown): boolean => {
  const code = (e as { code?: string })?.code;
  return code === 'NoSuchKey' || code === 'NotFound';
};

export function routes(ctx: ServiceContext): RouteDef[] {
  const deps = depsOf(ctx);
  const pool = ctx.pool;
  const summaryCache = new Map<string, { at: number; value: unknown }>();

  return [
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/cards/release',
      summary: 'Release admit cards (plan and generate every missing card)',
      description:
        'Starts a run: the planner queues a card for every candidate who has a seat and no live card at the current seat/photo, in roll-number order, and the render workers generate the PDFs in the background. ' +
        'Idempotent and resumable: releasing again only plans what is missing (so it doubles as gap healing); while a planner is active a second call returns that same run.',
      tags: ['Admit cards (ops)'],
      auth: ['controller'],
      params: ExamParams,
      body: z.object({}).passthrough(),
      response: z.object({ runId: z.string(), state: z.literal('PLANNING'), alreadyPlanning: z.boolean() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const exam = await pool.query(`select 1 from exam_config where exam_id = $1`, [examId]);
        if (!exam.rowCount) throw conflict('the exam timetable (exam.created) has not reached the admit card service yet', 'EXAM_NOT_READY');
        const r = await startRun(deps, examId, 'RELEASE', c.principal!.sub);
        return accepted({ runId: r.runId, state: 'PLANNING', alreadyPlanning: !r.created });
      },
    }),

    route({
      method: 'post',
      path: '/api/v1/exams/:examId/cards/runs/:runId/heal',
      summary: 'Heal a run: re-plan what is missing and re-queue what is stuck',
      description:
        'Parks nothing and loses nothing: cards of the exam that failed permanently are replaced by fresh ones, every QUEUED card whose job may have been lost is re-queued immediately (ignoring the sweeper age), ' +
        'and a new planner run (kind HEAL) creates cards for candidates who are missing one. Safe to repeat.',
      tags: ['Admit cards (ops)'],
      auth: ['controller'],
      params: RunParams,
      body: z.object({}).passthrough(),
      response: z.object({ runId: z.string(), healedRunId: z.string(), alreadyPlanning: z.boolean(), replacedFailed: z.number().int(), requeued: z.number().int() }),
      handler: async (c) => {
        const { examId, runId } = c.params as { examId: string; runId: string };
        const run = await pool.query(`select 1 from card_runs where run_id = $1 and exam_id = $2`, [runId, examId]);
        if (!run.rowCount) throw notFound('no such card run');
        return accepted({ ...(await healRun(deps, examId, runId, c.principal!.sub)), healedRunId: runId });
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/cards/runs',
      summary: 'List card runs of an exam (newest first)',
      tags: ['Admit cards (ops)'],
      auth: ['controller', 'helpdesk'],
      params: ExamParams,
      query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
      response: z.object({ runs: z.array(RunView) }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const { limit } = c.query as { limit: number };
        const { rows } = await pool.query<RunRow>(`select * from card_runs where exam_id = $1 order by created_at desc limit $2`, [examId, limit]);
        return { runs: rows.map((r) => runView(r, deps.clock.nowMs(examId))) };
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/cards/runs/:runId',
      summary: 'Progress of one card run (counts, smoothed rate, ETA)',
      tags: ['Admit cards (ops)'],
      auth: ['controller', 'helpdesk'],
      params: RunParams,
      response: RunView,
      handler: async (c) => {
        const { examId, runId } = c.params as { examId: string; runId: string };
        const { rows } = await pool.query<RunRow>(`select * from card_runs where run_id = $1 and exam_id = $2`, [runId, examId]);
        if (!rows[0]) throw notFound('no such card run');
        return runView(rows[0], deps.clock.nowMs(examId));
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/cards/summary',
      summary: 'Card counts by status, failures, and a queue-depth hint',
      description: 'Cached for two seconds per exam so dashboards can poll without loading the database.',
      tags: ['Admit cards (ops)'],
      auth: ['controller', 'helpdesk'],
      params: ExamParams,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const hit = summaryCache.get(examId);
        if (hit && Date.now() - hit.at < 2_000) return hit.value;
        const [byStatus, queued, runs, outbox, depth] = await Promise.all([
          pool.query(`select status, count(*)::int as n from cards where exam_id = $1 group by status`, [examId]),
          pool.query(
            `select count(*) filter (where failed_at is null)::int as waiting, count(*) filter (where failed_at is not null)::int as failed,
                    count(*) filter (where failed_at is null and urgent)::int as urgent_waiting
               from cards where exam_id = $1 and status = 'QUEUED'`,
            [examId],
          ),
          pool.query(`select count(*) filter (where state <> 'COMPLETED')::int as open, count(*)::int as total from card_runs where exam_id = $1`, [examId]),
          pool.query(`select count(*)::int as n from outbox where published_at is null and routing_key = $1`, [QUEUES.jobsCardsRender.name]),
          deps.signals?.renderQueue?.() ?? Promise.resolve(null),
        ]);
        const counts: Record<string, number> = { QUEUED: 0, ISSUED: 0, SUPERSEDED: 0, WITHDRAWN: 0 };
        for (const r of byStatus.rows) counts[r.status as string] = r.n as number;
        const value = {
          examId,
          cards: counts,
          live: counts.QUEUED! + counts.ISSUED!,
          queued: { waiting: queued.rows[0]!.waiting, parkedFailed: queued.rows[0]!.failed, urgentWaiting: queued.rows[0]!.urgent_waiting },
          runs: { open: runs.rows[0]!.open, total: runs.rows[0]!.total },
          queueDepthHint: { renderJobsReady: depth?.messages ?? null, renderConsumers: depth?.consumers ?? null, renderJobsInOutbox: outbox.rows[0]!.n },
        };
        summaryCache.set(examId, { at: Date.now(), value });
        return value;
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/cards/candidates/:candidateId',
      summary: "History of one candidate's admit cards (every version, token and status)",
      description: 'For the helpdesk: why is this card invalid, which version is live, what is its token. Never exposes the PDF.',
      tags: ['Admit cards (ops)'],
      auth: ['helpdesk', 'controller'],
      params: CandidateParams,
      handler: async (c) => {
        const { examId, candidateId } = c.params as { examId: string; candidateId: string };
        const [cand, seat, versions] = await Promise.all([
          pool.query(`select roll_no, status, completed, photo_version from candidates where exam_id = $1 and candidate_id = $2`, [examId, candidateId]),
          pool.query(`select centre_id, shift, seat_no, ground, scribe, assignment_version, released from seats where exam_id = $1 and candidate_id = $2`, [examId, candidateId]),
          pool.query(
            `select version, status, token, object_key, run_id, ordinal, urgent, centre_id, shift, seat_no, ground, scribe, assignment_version, photo_version,
                    fail_count, last_error, failed_at, size_bytes, created_at, issued_at, invalidated_at, reason
               from cards where exam_id = $1 and candidate_id = $2 order by version desc`,
            [examId, candidateId],
          ),
        ]);
        if (!cand.rowCount && !versions.rowCount) throw notFound('no such candidate');
        const iso = (d: Date | null) => (d ? d.toISOString() : null);
        return {
          candidateId,
          candidate: cand.rows[0] ? { rollNo: cand.rows[0].roll_no, status: cand.rows[0].status, photoVersion: cand.rows[0].photo_version } : null,
          seat: seat.rows[0]
            ? { centreId: seat.rows[0].centre_id, shift: seat.rows[0].shift, seatNo: seat.rows[0].seat_no, ground: seat.rows[0].ground, scribe: seat.rows[0].scribe, assignmentVersion: seat.rows[0].assignment_version, released: seat.rows[0].released }
            : null,
          liveVersion: versions.rows.find((v) => v.status === 'QUEUED' || v.status === 'ISSUED')?.version ?? null,
          versions: versions.rows.map((v) => ({
            version: v.version,
            status: v.status,
            token: v.token,
            runId: v.run_id,
            ordinal: v.ordinal,
            urgent: v.urgent,
            seat: { centreId: v.centre_id, shift: v.shift, seatNo: v.seat_no, ground: v.ground, scribe: v.scribe, assignmentVersion: v.assignment_version },
            photoVersion: v.photo_version,
            objectKey: v.object_key,
            sizeBytes: v.size_bytes,
            failCount: v.fail_count,
            lastError: v.last_error,
            parkedFailed: v.failed_at !== null,
            createdAt: iso(v.created_at),
            issuedAt: iso(v.issued_at),
            invalidatedAt: iso(v.invalidated_at),
            reason: v.reason,
          })),
        };
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/exams/:examId/cards/me/download',
      summary: 'Download my admit card (PDF)',
      description:
        "Streams the signed-in candidate's own current admit card. 200 application/pdf with ETag \"<token>\" and `Cache-Control: private, max-age=60` (If-None-Match -> 304); " +
        '409 CARD_NOT_READY with {state, ordinal, runDone, runTotal} while the card is still being generated; 404 when there is no card for this candidate. ' +
        'The candidate is always the token subject: there is no way to name another candidate. (The status page is served by the lookup service.)',
      tags: ['Admit cards'],
      auth: ['candidate'],
      params: ExamParams,
      response: 'application/pdf',
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const candidateId = c.principal!.sub;
        const { rows } = await pool.query(
          `select candidate_id, version, status, token, object_key, ordinal, run_id, roll_no, centre_id, shift, seat_no, ground, scribe,
                  photo_key, photo_sha256, issue_stamp
             from cards where exam_id = $1 and candidate_id = $2 order by version desc limit 1`,
          [examId, candidateId],
        );
        const card = rows[0];

        if (card?.status === 'ISSUED') {
          const etag = `"${card.token}"`;
          const headers = { ETag: etag, 'Cache-Control': 'private, max-age=60', Vary: 'Authorization' };
          if (etagMatches(c.req.header('if-none-match'), etag)) {
            downloads.inc({ outcome: 'not_modified' });
            c.res.status(304).set(headers).end();
            return STREAMED;
          }
          let pdf: Buffer;
          try {
            pdf = await ctx.store.get(deps.buckets.cards, card.object_key);
          } catch (e) {
            if (!isNotFound(e)) throw unavailable('your admit card is temporarily unavailable, please retry', 'CARD_STORAGE_UNAVAILABLE');
            // the issued PDF is gone from storage: rebuild the identical bytes from the card's own snapshot (one rebuild at a time per card)
            const rebuilt = await withLock(ctx.redis, `card-repair:${examId}:${card.token}`, 30_000, () => repairIssuedCard(deps, examId, card));
            if (!rebuilt) throw unavailable('your admit card is being restored, please retry in a moment', 'CARD_RESTORING');
            downloads.inc({ outcome: 'repaired' });
            pdf = rebuilt;
          }
          downloads.inc({ outcome: 'ok' });
          const safeRoll = String(card.roll_no).replace(/[^A-Za-z0-9_-]/g, '');
          c.res
            .status(200)
            .set({
              ...headers,
              'Content-Type': 'application/pdf',
              'Content-Length': String(pdf.length),
              'Content-Disposition': `attachment; filename="admit-card-${safeRoll}.pdf"`,
              'X-Card-Version': String(card.version),
              'X-Content-Type-Options': 'nosniff',
            })
            .end(pdf);
          return STREAMED;
        }

        // not downloadable: say where the card is (or that there is none)
        const cand = await pool.query(`select status from candidates where exam_id = $1 and candidate_id = $2`, [examId, candidateId]);
        if (!card && (!cand.rows[0] || cand.rows[0].status === 'WITHDRAWN')) {
          downloads.inc({ outcome: 'not_found' });
          throw notFound('no admit card for this candidate', 'NO_ADMIT_CARD');
        }
        if (card && cand.rows[0]?.status === 'WITHDRAWN') {
          downloads.inc({ outcome: 'not_found' });
          throw notFound('no admit card for this candidate', 'NO_ADMIT_CARD');
        }
        downloads.inc({ outcome: 'not_ready' });
        if (card?.status === 'QUEUED') {
          let runDone: number | null = null;
          let runTotal: number | null = null;
          if (card.run_id) {
            const r = (await pool.query(`select done, total, cancelled from card_runs where run_id = $1`, [card.run_id])).rows[0];
            if (r) {
              runDone = r.done;
              runTotal = r.total - r.cancelled;
            }
          }
          throw conflict('your admit card is being generated', 'CARD_NOT_READY', {
            state: 'QUEUED',
            ordinal: card.ordinal ?? null,
            runDone,
            runTotal,
            // same definition as the lookup status page (aheadOfYou), so the two never show a candidate different numbers
            ahead: card.ordinal != null && runDone != null ? Math.max(0, card.ordinal - runDone) : null,
            urgent: card.run_id === null,
          });
        }
        const anyRun = await pool.query(`select 1 from card_runs where exam_id = $1 limit 1`, [examId]);
        throw conflict(anyRun.rowCount ? 'your admit card has not been queued yet' : 'admit cards have not been released yet', 'CARD_NOT_READY', {
          state: anyRun.rowCount ? 'PENDING' : 'NOT_RELEASED',
          ordinal: null,
          runDone: null,
          runTotal: null,
        });
      },
    }),

    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Admit card self-check (CARD-1 .. CARD-8)',
      tags: ['Internal'],
      auth: 'service',
      params: ExamParams,
      handler: async (c) => computeInvariants(deps, (c.params as { examId: string }).examId),
    }),
  ];
}
