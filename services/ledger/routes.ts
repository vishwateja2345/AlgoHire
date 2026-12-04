import { z } from 'zod';
import { registry } from '@ph/contracts';
import { notFound, readSpans, route } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';

interface LogRow {
  seq: number;
  event_id: string;
  version: number;
  type: string;
  exam_id: string;
  occurred_at: Date;
  producer: string;
  trace_id: string;
  causation_id: string | null;
  key: string | null;
  payload: unknown;
}

/**
 * Event payloads carry personal data (names, dates of birth, phones, e-mails, photo and sheet keys) and, until the announced minute,
 * the results themselves. Only operators and the platform itself (read-model rebuilds) may read them; every other role gets the
 * envelope (type, producer, time, trace, causation, subject), which is what tracing and audits need.
 */
const PAYLOAD_ROLES = new Set<string>(['admin', 'service']);
const mayReadPayload = (role: string | undefined): boolean => role !== undefined && PAYLOAD_ROLES.has(role);

function toView(r: LogRow, upcast: boolean, full: boolean) {
  let payload = r.payload;
  let version = r.version;
  if (upcast && registry.has(r.type)) {
    try {
      payload = registry.toCurrent(r.type, r.version, r.payload);
      version = registry.get(r.type).current;
    } catch {
      /* keep the stored shape if it cannot be upcast */
    }
  }
  return { seq: r.seq, id: r.event_id, type: r.type, version, wireVersion: r.version, examId: r.exam_id, occurredAt: r.occurred_at.toISOString(), producer: r.producer, traceId: r.trace_id, causationId: r.causation_id, key: r.key, payload: full ? payload : null, ...(full ? {} : { payloadRedacted: true }) };
}

export function routes({ pool, redis }: ServiceContext): RouteDef[] {
  return [
    route({
      method: 'get',
      path: '/api/v1/history/events',
      summary: 'Replay API: events in order, upcast to the current schema, one per logical event',
      description:
        'Used by read-model rebuilds (and auditors). Events published at several versions (dual publishing) appear once, at their highest stored version, converted to the current shape. ' +
        'Payloads (personal data, unpublished results) are returned to admin and service callers only; other roles get `payload: null, payloadRedacted: true`.',
      tags: ['History'],
      auth: ['admin', 'service', 'results_officer', 'helpdesk'],
      query: z.object({
        examId: z.string(),
        types: z.string().optional(),
        afterSeq: z.coerce.number().int().default(0),
        limit: z.coerce.number().int().min(1).max(2000).default(500),
        raw: z.enum(['true', 'false']).default('false'),
      }),
      handler: async (c) => {
        const q = c.query as { examId: string; types?: string; afterSeq: number; limit: number; raw: string };
        const types = q.types ? q.types.split(',') : null;
        const { rows } = await pool.query<LogRow>(
          `select e.* from event_log e
            where e.exam_id = $1 and e.seq > $2 and ($3::text[] is null or e.type = any($3))
              and e.version = (select max(version) from event_log x where x.event_id = e.event_id)
            order by e.seq limit $4`,
          [q.examId, q.afterSeq, types, q.limit],
        );
        const full = mayReadPayload(c.principal?.role);
        return { events: rows.map((r) => toView(r, q.raw !== 'true', full)), nextAfterSeq: rows.length ? rows[rows.length - 1]!.seq : q.afterSeq };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/history/trace/:traceId',
      summary: 'Everything that happened for one trace id across services: events plus handler/request spans',
      description: 'Event payloads are shown to admin callers only (they hold personal data); other roles see the envelope and the spans.',
      tags: ['History'],
      auth: ['admin', 'helpdesk', 'controller', 'finance', 'results_officer', 'scanning_ops', 'key_expert'],
      params: z.object({ traceId: z.string().min(4).max(64) }),
      handler: async (c) => {
        const { traceId } = c.params as { traceId: string };
        const [{ rows }, spans] = await Promise.all([
          pool.query<LogRow>(`select * from event_log e where trace_id = $1 and version = (select max(version) from event_log x where x.event_id = e.event_id) order by seq limit 2000`, [traceId]),
          readSpans(redis, traceId),
        ]);
        if (rows.length === 0 && spans.length === 0) throw notFound('no events or spans for this trace id');
        const events = rows.map((r) => toView(r, false, mayReadPayload(c.principal?.role)));
        const timeline = [
          ...events.map((e) => ({ at: e.occurredAt, kind: 'event' as const, service: e.producer, name: `${e.type} v${e.wireVersion}`, id: e.id, parentId: e.causationId })),
          ...spans.map((s) => ({ at: s.startedAt, kind: s.kind, service: s.service, name: s.name, id: s.spanId, parentId: s.parentId ?? null, outcome: s.outcome, durationMs: s.durationMs, attempt: s.attempt })),
        ].sort((a, b) => a.at.localeCompare(b.at));
        return { traceId, services: [...new Set(timeline.map((t) => t.service))], timeline, events };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/history/subjects/:subjectId',
      summary: 'Journey of one subject (a candidate id) through the system, from application to result',
      tags: ['History'],
      auth: ['admin', 'helpdesk', 'results_officer'],
      params: z.object({ subjectId: z.string() }),
      query: z.object({ examId: z.string(), limit: z.coerce.number().int().min(1).max(500).default(200) }),
      handler: async (c) => {
        const { subjectId } = c.params as { subjectId: string };
        const q = c.query as { examId: string; limit: number };
        const { rows } = await pool.query<LogRow>(
          `select * from event_log e where exam_id = $1 and subjects @> array[$2]::text[] and version = (select max(version) from event_log x where x.event_id = e.event_id) order by seq limit $3`,
          [q.examId, subjectId, q.limit],
        );
        return {
          subjectId,
          steps: rows.map((r) => ({ seq: r.seq, at: r.occurred_at.toISOString(), type: r.type, producer: r.producer, traceId: r.trace_id, id: r.event_id })),
        };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/history/stats',
      summary: 'Event counts by type for an exam',
      tags: ['History'],
      auth: ['admin', 'service', 'results_officer'],
      query: z.object({ examId: z.string() }),
      handler: async (c) => {
        const { examId } = c.query as { examId: string };
        const { rows } = await pool.query(`select type, version, count(*)::int as n from event_log where exam_id = $1 group by type, version order by type, version`, [examId]);
        return { examId, byType: rows };
      },
    }),
    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Ledger self-check',
      tags: ['Internal'],
      auth: 'service',
      params: z.object({ examId: z.string() }),
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        const dup = await pool.query(`select count(*)::int as n from (select event_id, version from event_log where exam_id = $1 group by 1,2 having count(*) > 1) d`, [examId]);
        const total = await pool.query(`select count(*)::int as n from event_log where exam_id = $1`, [examId]);
        return { service: 'ledger', checks: [{ id: 'LEDGER-1', name: 'history holds each (event, version) once', ok: dup.rows[0].n === 0, detail: { events: total.rows[0].n } }] };
      },
    }),
  ];
}
