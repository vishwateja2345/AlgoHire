import { QUEUES } from '@ph/contracts';
import type { PayloadOf } from '@ph/contracts';
import type { ConsumerSpec, Tx } from '@ph/kernel';
import type { ScanDeps } from './deps';
import { handleReadJob } from './reader';
import { attachSeat, reannounceRead, reconcileFlags } from './sheetstate';
import type { SheetRow } from './sheetstate';

/**
 * Seat events build the roll -> (candidate, centre, shift) map used to validate attendance and sheets.
 *
 *  seat.assigned   applied only when its assignmentVersion is newer than the stored one (replays, duplicates and
 *                  late older moves are no-ops).
 *  seat.released   carries no version. It deactivates the roll only if the roll's CURRENT active seat is exactly the
 *                  released one (a release for a seat the candidate was already moved away from is stale). If it
 *                  overtakes the assignment it releases, it leaves a tombstone (inactive row, version -1,
 *                  release_seat = that seat) which swallows exactly that one assignment when it arrives.
 */

const SEAT_KEY_SQL = `(excluded.centre_id || '/' || excluded.shift || '/' || excluded.seat_no)`;

async function applyAssigned(tx: Tx, examId: string, p: PayloadOf<'seat.assigned'>): Promise<string[]> {
  const best = new Map<string, PayloadOf<'seat.assigned'>['items'][number]>();
  for (const i of p.items) {
    const cur = best.get(i.rollNo);
    if (!cur || i.assignmentVersion > cur.assignmentVersion) best.set(i.rollNo, i);
  }
  const items = [...best.values()];
  if (items.length === 0) return [];
  await tx.query(
    `insert into roll_map (exam_id, roll_no, candidate_id, centre_id, shift, seat_no, assignment_version, active, release_seat)
     select $1, t.roll_no, t.candidate_id, t.centre_id, t.shift, t.seat_no, t.version, true, null
       from unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::int[], $7::int[]) as t(roll_no, candidate_id, centre_id, shift, seat_no, version)
     on conflict (exam_id, roll_no) do update
        set candidate_id = excluded.candidate_id, centre_id = excluded.centre_id, shift = excluded.shift, seat_no = excluded.seat_no,
            assignment_version = excluded.assignment_version,
            active = not (roll_map.release_seat is not null and roll_map.release_seat = ${SEAT_KEY_SQL}),
            release_seat = null, updated_at = now()
      where roll_map.assignment_version < excluded.assignment_version`,
    [examId, items.map((i) => i.rollNo), items.map((i) => i.candidateId), items.map((i) => i.centreId), items.map((i) => i.shift), items.map((i) => i.seatNo), items.map((i) => i.assignmentVersion)],
  );
  return items.map((i) => i.rollNo);
}

async function applyReleased(tx: Tx, examId: string, p: PayloadOf<'seat.released'>): Promise<string[]> {
  const items = [...new Map(p.items.map((i) => [i.rollNo, i])).values()];
  if (items.length === 0) return [];
  await tx.query(
    `insert into roll_map (exam_id, roll_no, candidate_id, centre_id, shift, seat_no, assignment_version, active, release_seat)
     select $1, t.roll_no, t.candidate_id, t.centre_id, t.shift, t.seat_no, -1, false, t.centre_id || '/' || t.shift || '/' || t.seat_no
       from unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::int[]) as t(roll_no, candidate_id, centre_id, shift, seat_no)
     on conflict (exam_id, roll_no) do update
        set active = false, release_seat = null, updated_at = now()
      where roll_map.active and roll_map.centre_id = excluded.centre_id and roll_map.shift = excluded.shift and roll_map.seat_no = excluded.seat_no`,
    [examId, items.map((i) => i.rollNo), items.map((i) => i.candidateId), items.map((i) => i.centreId), items.map((i) => i.shift), items.map((i) => i.seatNo)],
  );
  return items.map((i) => i.rollNo);
}

/**
 * After the seat map changed, READ sheets of those rolls are re-evaluated (map first, sheet locks second):
 * a NOT_ALLOCATED flag clears when the allocation arrives late, and the sheet is announced again with its
 * now-known candidate; a released seat flags the sheet.
 */
async function reconcileRolls(tx: Tx, examId: string, rolls: string[], nowIso: string): Promise<void> {
  // lock by key only (see attendance.ts: a status predicate would skip a sheet a reader is just marking READ)
  const sheets = (await tx.query<SheetRow>(`select * from sheets where exam_id = $1 and roll_no = any($2::text[]) order by roll_no for update`, [examId, rolls])).rows.filter((s) => s.status === 'READ' && !s.voided);
  for (const s of sheets) {
    let cur = await attachSeat(tx, s);
    if (s.candidate_id === null && cur.candidate_id !== null) cur = await reannounceRead(tx, cur, nowIso);
    await reconcileFlags(tx, cur, nowIso);
  }
}

export function consumers(d: ScanDeps): ConsumerSpec[] {
  return [
    {
      queue: QUEUES.scanningInputs,
      name: 'scanning.inputs',
      handler: async (env, ctx) => {
        const tx = ctx.db;
        const nowIso = d.clock.iso(env.examId);
        if (env.type === 'exam.created') {
          const p = env.payload as PayloadOf<'exam.created'>;
          await tx.query(`insert into exams (exam_id, questions_per_shift) values ($1, $2) on conflict (exam_id) do update set questions_per_shift = excluded.questions_per_shift`, [env.examId, p.questionsPerShift]);
        } else if (env.type === 'seat.assigned') {
          const rolls = await applyAssigned(tx, env.examId, env.payload as PayloadOf<'seat.assigned'>);
          await reconcileRolls(tx, env.examId, rolls, nowIso);
        } else if (env.type === 'seat.released') {
          const rolls = await applyReleased(tx, env.examId, env.payload as PayloadOf<'seat.released'>);
          await reconcileRolls(tx, env.examId, rolls, nowIso);
        }
      },
    },
    {
      // OMR reading is CPU work and calls the object store: no surrounding transaction (the state change is a
      // conditional UPDATE, so redelivery is harmless) and it only runs in worker processes, which scale out.
      queue: QUEUES.jobsScan,
      name: 'scanning.read',
      inbox: false,
      runOn: 'worker',
      handler: async (env) => {
        await handleReadJob(d, env.payload);
      },
    },
  ];
}
