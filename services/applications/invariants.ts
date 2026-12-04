import type { Deps } from './deps';

export interface Check {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}

// published outbox rows are named <type>.v<version>; every version of the event is ours
const COMPLETED_ROUTING = 'application.completed.%';
const DB_GUARDS = ['applications_guard', 'applications_no_delete', 'exams_immutable', 'completed_emitted_append_only', 'roll_counters_guard'];

/**
 * Invariants computed from this service's own database (`GET /internal/exams/:examId/invariants`).
 * They re-verify what the schema's constraints and triggers promise, plus the one thing a constraint cannot see:
 * that every completion was announced exactly once (APPS-3, reconciled against the outbox).
 */
export async function invariants(d: Deps, examId: string): Promise<{ service: 'applications'; checks: Check[] }> {
  const q = <T extends object>(sql: string) => d.pool.query<T>(sql, [examId]).then((r) => r.rows[0]!);

  const exam = await q<{ n: number }>(`select count(*)::int as n from exams where id = $1`);
  const rolls = await q<{ assigned: number; max_seq: number; distinct_rolls: number; malformed: number; next: number | null }>(
    `select count(a.roll_no)::int as assigned,
            coalesce(max(a.roll_seq), 0)::int as max_seq,
            count(distinct a.roll_no)::int as distinct_rolls,
            count(*) filter (where a.roll_no is not null
                               and a.roll_no <> 'SG26' || case when a.roll_seq < 1000000 then lpad(a.roll_seq::text, 6, '0') else a.roll_seq::text end)::int as malformed,
            (select c.next from roll_counters c where c.exam_id = $1) as next
       from applications a where a.exam_id = $1`,
  );
  const fees = await q<{ complete: number; unpaid_complete: number; pending_mismatch: number; waived_mismatch: number }>(
    `select count(*) filter (where status = 'COMPLETE')::int as complete,
            count(*) filter (where status = 'COMPLETE' and (fee_status not in ('PAID', 'WAIVED', 'SEEDED') or completed_at is null))::int as unpaid_complete,
            count(*) filter (where status in ('DRAFT', 'SUBMITTED') and fee_status <> 'PENDING')::int as pending_mismatch,
            count(*) filter (where not seeded and waived <> (fee_status = 'WAIVED'))::int as waived_mismatch
       from applications where exam_id = $1`,
  );
  const ledger = await q<{ completed: number; unannounced: number; orphans: number }>(
    `select count(*) filter (where a.completed_at is not null)::int as completed,
            count(*) filter (where a.completed_at is not null and e.candidate_id is null)::int as unannounced,
            count(*) filter (where a.completed_at is null and e.candidate_id is not null)::int as orphans
       from applications a
       left join completed_emitted e on e.exam_id = a.exam_id and e.candidate_id = a.candidate_id
      where a.exam_id = $1`,
  );
  // Ledger events vs the outbox. Published outbox rows are pruned after ~24 h, so a ledger event that is gone from the outbox
  // is only a failure when it is recent. Rows still in the outbox must match the ledger exactly (same item count, no rogue events).
  const outbox = await d.pool.query<{ ledger_events: number; outbox_events: number; mismatched: number; unledgered: number; missing_recent: number; pruned: number }>(
    `with led as (
        select event_id as id, count(*)::int as n, max(emitted_at) as last_at from completed_emitted where exam_id = $1 group by event_id
     ), out as (
        select o.id, jsonb_array_length(o.body->'payload'->'items') as items
          from outbox o where o.routing_key like $2 and o.body->>'examId' = $1
     )
     select count(*) filter (where led.id is not null)::int as ledger_events,
            count(*) filter (where out.id is not null)::int as outbox_events,
            count(*) filter (where led.id is not null and out.id is not null and led.n <> out.items)::int as mismatched,
            count(*) filter (where led.id is null)::int as unledgered,
            count(*) filter (where out.id is null and led.last_at > now() - interval '12 hours')::int as missing_recent,
            count(*) filter (where led.id is not null and out.id is null)::int as pruned
       from led full join out on out.id = led.id`,
    [examId, COMPLETED_ROUTING],
  );
  const ob = outbox.rows[0]!;
  const inputs = await q<{ incomplete: number }>(
    `select count(*)::int as incomplete from applications
      where exam_id = $1 and status in ('SUBMITTED', 'COMPLETE')
        and (photo_key is null or photo_version < 1 or roll_no is null or submitted_at is null
             or not (profile ?& array['name', 'dob', 'phone', 'email', 'category', 'districtPrefs', 'postPrefs']))`,
  );
  const guards = await d.pool.query<{ n: number }>(`select count(*)::int as n from pg_trigger where not tgisinternal and tgname = any($1::text[])`, [DB_GUARDS]);

  return {
    service: 'applications',
    checks: [
      { id: 'APPS-0', name: 'the exam exists in this service', ok: exam.n === 1, detail: { examId } },
      {
        id: 'APPS-1',
        name: 'roll numbers are unique, well-formed and gap-free (counter = highest assigned + 1)',
        ok: rolls.distinct_rolls === rolls.assigned && rolls.malformed === 0 && rolls.max_seq === rolls.assigned && rolls.next === rolls.max_seq + 1,
        detail: { assigned: rolls.assigned, distinct: rolls.distinct_rolls, highest: rolls.max_seq, holes: rolls.max_seq - rolls.assigned, malformed: rolls.malformed, counterNext: rolls.next },
      },
      {
        id: 'APPS-2',
        name: 'every COMPLETE application has fee_status PAID / WAIVED / SEEDED (and drafts / submitted ones are still PENDING)',
        ok: fees.unpaid_complete === 0 && fees.pending_mismatch === 0 && fees.waived_mismatch === 0,
        detail: { complete: fees.complete, completeWithoutPaidFee: fees.unpaid_complete, unpaidStatusMismatch: fees.pending_mismatch, waivedFlagMismatch: fees.waived_mismatch },
      },
      {
        id: 'APPS-3',
        name: 'application.completed was announced exactly once per completed application (ledger reconciled with the outbox)',
        ok:
          ledger.unannounced === 0 && ledger.orphans === 0 && ob.mismatched === 0 && ob.unledgered === 0 && ob.missing_recent === 0,
        detail: {
          completedApplications: ledger.completed,
          unannounced: ledger.unannounced,
          announcedButNotCompleted: ledger.orphans,
          ledgerEvents: ob.ledger_events,
          eventsStillInOutbox: ob.outbox_events,
          itemCountMismatch: ob.mismatched,
          outboxEventsWithoutLedger: ob.unledgered,
          recentEventsMissingFromOutbox: ob.missing_recent,
          eventsAlreadyPrunedFromOutbox: ob.pruned,
        },
      },
      {
        id: 'APPS-4',
        name: 'every SUBMITTED / COMPLETE application has a roll number, a submission time, a photo and a full profile',
        ok: inputs.incomplete === 0,
        detail: { incomplete: inputs.incomplete },
      },
      { id: 'APPS-5', name: 'the database guards (status machine, immutability, no deletes) are installed', ok: guards.rows[0]!.n === DB_GUARDS.length, detail: { installed: guards.rows[0]!.n, expected: DB_GUARDS.length } },
    ],
  };
}
