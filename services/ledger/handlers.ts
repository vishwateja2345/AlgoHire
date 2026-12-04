import { QUEUES, registry } from '@ph/contracts';
import type { ConsumerSpec } from '@ph/kernel';

/** Stores every event exactly as it travelled (raw), keyed by (event id, version). Replays are idempotent. */
export const consumers: ConsumerSpec[] = [
  {
    queue: QUEUES.ledgerAll,
    raw: true,
    inbox: false, // the unique (event_id, version) constraint is the dedupe
    handler: async (env, ctx) => {
      let subjects: string[] = [];
      if (registry.has(env.type)) {
        try {
          subjects = registry.subjectsOf(env.type, registry.toCurrent(env.type, env.version, env.payload));
        } catch {
          subjects = [];
        }
      }
      await ctx.pool.query(
        `insert into event_log (event_id, version, type, exam_id, occurred_at, producer, trace_id, causation_id, key, subjects, payload)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (event_id, version) do nothing`,
        [env.id, env.version, env.type, env.examId, env.occurredAt, env.producer, env.traceId, env.causationId ?? null, env.key ?? null, subjects.length ? subjects : null, JSON.stringify(env.payload)],
      );
    },
  },
];
