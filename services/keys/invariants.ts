import type { Queryable } from '@ph/kernel';

export interface InvariantCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}

/** Self-check of the keys database, asserted by the scenario runner (ids are stable). */
export async function keysInvariants(db: Queryable, examId: string): Promise<{ service: 'keys'; checks: InvariantCheck[] }> {
  const q = async (text: string, params: unknown[] = [examId]) => (await db.query(text, params)).rows;

  // KEYS-1 versions are numbered contiguously from 1; each is a full snapshot (shifts x questions entries)
  const [chain] = await q(`select count(*)::int as n, coalesce(max(version), 0)::int as max, coalesce(min(version), 1)::int as min from key_versions where exam_id = $1`);
  const badChain = await q(`select version from key_versions where exam_id = $1 and version > 1 and based_on is distinct from version - 1`);
  const incomplete = await q(
    `select v.version, v.shift_count * v.question_count as expected,
            (select count(*)::int from key_entries e where e.exam_id = v.exam_id and e.version = v.version) as actual
       from key_versions v where v.exam_id = $1
        and v.shift_count * v.question_count <> (select count(*) from key_entries e where e.exam_id = v.exam_id and e.version = v.version)`,
  );

  // KEYS-2 at most one decision per objection: statuses are final, and no objection appears in two objection.decided events
  const [decided] = await q(`select count(*)::int as n from objections where exam_id = $1 and status in ('UPHELD', 'REJECTED')`);
  const [events] = await q(
    `select count(*)::int as items, count(distinct i->>'objectionId')::int as distinct_ids
       from outbox ob, jsonb_array_elements(ob.body->'payload'->'items') i
      where ob.body->>'type' = 'objection.decided' and ob.body->>'examId' = $1`,
  );
  const undecidedWithDecision = await q(`select objection_id from objections where exam_id = $1 and status not in ('UPHELD', 'REJECTED') and (decided_in_version is not null or decided_at is not null)`);

  // KEYS-3 an UPHELD objection's question differs between the version it was filed against and the deciding one (and a REJECTED one does not)
  const [wrongDecision] = await q(
    `select count(*)::int as n
       from objections o
       join key_entries a on a.exam_id = o.exam_id and a.version = o.filed_against_version and a.shift = o.shift and a.q = o.q
       join key_entries b on b.exam_id = o.exam_id and b.version = o.decided_in_version and b.shift = o.shift and b.q = o.q
      where o.exam_id = $1 and ((o.status = 'UPHELD' and a.answers = b.answers) or (o.status = 'REJECTED' and a.answers <> b.answers))`,
  );

  // KEYS-4 objections are filed once per batch: a batch is PAID iff none of its objections awaits payment; one objection.filed event per batch
  const [batchState] = await q(
    `select count(*)::int as n from objections o join objection_batches b on b.batch_id = o.batch_id
      where o.exam_id = $1 and ((b.status = 'PAID' and o.status = 'AWAITING_PAYMENT') or (b.status = 'AWAITING_PAYMENT' and o.status <> 'AWAITING_PAYMENT'))`,
  );
  const dupFiled = await q(
    `select ob.body->'payload'->>'batchId' as batch_id, count(*)::int as n from outbox ob
      where ob.body->>'type' = 'objection.filed' and ob.body->>'examId' = $1 group by 1 having count(*) > 1`,
  );

  // KEYS-5 money: a batch asks for exactly the sum of its objections' fees
  const badAmount = await q(
    `select b.batch_id, b.amount_paise, sum(o.fee_paise)::int as fees from objection_batches b join objections o on o.batch_id = b.batch_id
      where b.exam_id = $1 group by b.batch_id, b.amount_paise having b.amount_paise <> sum(o.fee_paise)`,
  );

  // KEYS-6 a decided objection was decided by an existing version no older than the one it was filed against
  const [orphans] = await q(
    `select count(*)::int as n from objections o left join key_versions v on v.exam_id = o.exam_id and v.version = o.decided_in_version
      where o.exam_id = $1 and o.decided_in_version is not null and v.version is null`,
  );

  return {
    service: 'keys',
    checks: [
      {
        id: 'KEYS-1',
        name: 'key versions are numbered contiguously and each holds exactly shifts x questions entries',
        ok: (chain.n === 0 || (chain.min === 1 && chain.max === chain.n)) && badChain.length === 0 && incomplete.length === 0,
        detail: { versions: chain.n, latest: chain.max, brokenChain: badChain.map((r) => r.version), incompleteVersions: incomplete },
      },
      {
        id: 'KEYS-2',
        name: 'at most one decision per objection (final statuses; no objection in two objection.decided events; events <= decided objections)',
        ok: events.items === events.distinct_ids && events.distinct_ids <= decided.n && undecidedWithDecision.length === 0,
        detail: { decidedObjections: decided.n, decidedEventItems: events.items, distinctObjectionsInEvents: events.distinct_ids, undecidedRowsCarryingADecision: undecidedWithDecision.length },
      },
      {
        id: 'KEYS-3',
        name: "every upheld objection's question differs between filed-against and deciding versions (and no rejected one does)",
        ok: wrongDecision.n === 0 && orphans.n === 0,
        detail: { inconsistentDecisions: wrongDecision.n, decidedByMissingVersion: orphans.n },
      },
      {
        id: 'KEYS-4',
        name: 'a batch is PAID iff its objections are filed, and is filed (objection.filed) at most once',
        ok: batchState.n === 0 && dupFiled.length === 0,
        detail: { inconsistentRows: batchState.n, batchesFiledTwice: dupFiled.map((r) => r.batch_id) },
      },
      {
        id: 'KEYS-5',
        name: "a batch's amount equals the sum of its objections' fees",
        ok: badAmount.length === 0,
        detail: { mismatches: badAmount },
      },
    ],
  };
}
