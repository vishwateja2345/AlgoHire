import type { Envelope, PayloadOf } from '@ph/contracts';
import { chunk } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import type { Deps } from './config';
import { releaseReason } from './domain';
import { lockCandidates, lockCentreFacts, lockForDecision } from './locks';
import { reconcile } from './reissue';
import type { Loaded } from './reissue';

/*
 * Event consumers (queue q.admitcards.inputs). Every handler runs inside the kernel's inbox transaction, so a
 * redelivered message is a no-op, and is ALSO safe for events that arrive late or out of order:
 *   - candidates:  WITHDRAWN is sticky; a photo only moves forward (higher photo.version); rows made by an
 *                  out-of-order event stay `completed = false` until application.completed arrives; the category printed
 *                  on the card comes with application.completed (a later non-empty value wins, an empty one never erases)
 *   - seats:       only a higher assignmentVersion overwrites; a release only applies to the seat it names, and (when it
 *                  says which assignment version it freed) never to a NEWER assignment of that same seat
 *   - centres:     last writer wins by the event's own timestamp, not by arrival
 * Each handler takes the locks of locks.ts FIRST (the shared centre-facts lock, then the candidates' advisory locks),
 * changes the facts, then lets the card state machine (reissue.ts) decide what happens to their cards.
 */

type HandledType = 'exam.created' | 'application.completed' | 'application.photo_updated' | 'application.withdrawn' | 'seat.assigned' | 'seat.released' | 'centre.upserted';
type Env<T extends HandledType> = Envelope<PayloadOf<T>>;

export async function handleInput(tx: Tx, deps: Deps, env: Envelope<any>): Promise<void> {
  switch (env.type) {
    case 'exam.created':
      return onExamCreated(tx, env as Env<'exam.created'>);
    case 'application.completed':
      return onApplicationCompleted(tx, deps, env as Env<'application.completed'>);
    case 'application.photo_updated':
      return onPhotoUpdated(tx, deps, env as Env<'application.photo_updated'>);
    case 'application.withdrawn':
      return onWithdrawn(tx, deps, env as Env<'application.withdrawn'>);
    case 'seat.assigned':
      return onSeatAssigned(tx, deps, env as Env<'seat.assigned'>);
    case 'seat.released':
      return onSeatReleased(tx, deps, env as Env<'seat.released'>);
    case 'centre.upserted':
      return onCentreUpserted(tx, deps, env as Env<'centre.upserted'>);
    default:
      return; // bound queue types are exhaustive; anything else is not ours
  }
}

export async function onExamCreated(tx: Tx, env: Env<'exam.created'>): Promise<void> {
  const p = env.payload;
  await tx.query(
    `insert into exam_config (exam_id, name, short_name, year, shifts) values ($1, $2, $3, $4, $5::jsonb)
     on conflict (exam_id) do update set name = excluded.name, short_name = excluded.short_name, year = excluded.year, shifts = excluded.shifts, updated_at = now()`,
    [env.examId, p.name, p.shortName, p.year, JSON.stringify(p.shifts)],
  );
}

/** application.completed: batch of up to 500 candidates. Re-sent data never downgrades a photo or revives a withdrawn candidate. */
export async function onApplicationCompleted(tx: Tx, deps: Deps, env: Env<'application.completed'>): Promise<void> {
  const byId = new Map<string, (typeof env.payload.items)[number]>();
  for (const it of env.payload.items) {
    const prev = byId.get(it.candidateId);
    if (!prev || it.photo.version >= prev.photo.version) byId.set(it.candidateId, it);
  }
  const items = [...byId.values()];
  if (items.length === 0) return;
  const ids = items.map((i) => i.candidateId);
  await lockForDecision(tx, env.examId, ids);

  const before = await tx.query(`select candidate_id, name, dob, photo_version from candidates where exam_id = $1 and candidate_id = any($2::text[])`, [env.examId, ids]);
  const old = new Map<string, { name: string; dob: string; photo_version: number }>(before.rows.map((r) => [r.candidate_id, r]));

  await tx.query(
    `insert into candidates (exam_id, candidate_id, roll_no, name, dob, photo_key, photo_sha256, photo_version, category, status, completed)
     select $1, v.candidate_id, v.roll_no, v.name, v.dob, v.photo_key, v.photo_sha, v.photo_version, v.category, 'ACTIVE', true
       from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::int[], $9::text[]) as v(candidate_id, roll_no, name, dob, photo_key, photo_sha, photo_version, category)
     on conflict (exam_id, candidate_id) do update set
        roll_no = excluded.roll_no, name = excluded.name, dob = excluded.dob, completed = true,
        category = coalesce(excluded.category, candidates.category),
        photo_key = case when excluded.photo_version > candidates.photo_version then excluded.photo_key else candidates.photo_key end,
        photo_sha256 = case when excluded.photo_version > candidates.photo_version then excluded.photo_sha256 else candidates.photo_sha256 end,
        photo_version = greatest(candidates.photo_version, excluded.photo_version),
        updated_at = now()`,
    [
      env.examId,
      ids,
      items.map((i) => i.rollNo),
      items.map((i) => i.name),
      items.map((i) => i.dob),
      items.map((i) => i.photo.key),
      items.map((i) => i.photo.sha256),
      items.map((i) => i.photo.version),
      items.map((i) => i.category.trim() || null), // an empty category is "not given": it never overwrites a known one
    ],
  );

  // candidates we already knew whose photo moved forward or whose printed details changed: their live cards need a verdict.
  // (category is deliberately not compared: the application locks it at submission, and storing it for a candidate whose card
  // was issued before the column existed must not reissue that card)
  const changedDetails = new Set<string>();
  const touched: string[] = [];
  for (const it of items) {
    const o = old.get(it.candidateId);
    if (!o) continue;
    const photoMoved = it.photo.version > o.photo_version;
    const detailsChanged = o.name !== '' && (o.name !== it.name || o.dob !== it.dob);
    if (photoMoved || detailsChanged) touched.push(it.candidateId);
    if (detailsChanged) changedDetails.add(it.candidateId);
  }
  if (touched.length) {
    await reconcile(tx, deps, env.examId, touched, { optsFor: (l: Loaded) => (changedDetails.has(l.candidateId) ? { force: 'REISSUED' } : {}) });
  }
}

export async function onPhotoUpdated(tx: Tx, deps: Deps, env: Env<'application.photo_updated'>): Promise<void> {
  const p = env.payload;
  await lockForDecision(tx, env.examId, [p.candidateId]);
  const r = await tx.query(
    `insert into candidates (exam_id, candidate_id, roll_no, photo_key, photo_sha256, photo_version, status, completed)
     values ($1, $2, $3, $4, $5, $6, 'ACTIVE', false)
     on conflict (exam_id, candidate_id) do update set photo_key = excluded.photo_key, photo_sha256 = excluded.photo_sha256,
        photo_version = excluded.photo_version, updated_at = now()
      where candidates.photo_version < excluded.photo_version
     returning candidate_id`,
    [env.examId, p.candidateId, p.rollNo, p.photo.key, p.photo.sha256, p.photo.version],
  );
  // an older or repeated photo version changes nothing; only a newer one can invalidate a card
  if (r.rowCount) await reconcile(tx, deps, env.examId, [p.candidateId]);
}

export async function onWithdrawn(tx: Tx, deps: Deps, env: Env<'application.withdrawn'>): Promise<void> {
  const p = env.payload;
  await lockForDecision(tx, env.examId, [p.candidateId]);
  await tx.query(
    `insert into candidates (exam_id, candidate_id, roll_no, status, completed) values ($1, $2, $3, 'WITHDRAWN', false)
     on conflict (exam_id, candidate_id) do update set status = 'WITHDRAWN', updated_at = now() where candidates.status <> 'WITHDRAWN'`,
    [env.examId, p.candidateId, p.rollNo],
  );
  await reconcile(tx, deps, env.examId, [p.candidateId]);
}

export async function onSeatAssigned(tx: Tx, deps: Deps, env: Env<'seat.assigned'>): Promise<void> {
  const byId = new Map<string, (typeof env.payload.items)[number]>();
  for (const it of env.payload.items) {
    const prev = byId.get(it.candidateId);
    if (!prev || it.assignmentVersion > prev.assignmentVersion) byId.set(it.candidateId, it);
  }
  const items = [...byId.values()];
  if (items.length === 0) return;
  const ids = items.map((i) => i.candidateId);
  await lockForDecision(tx, env.examId, ids);

  // only a strictly higher assignmentVersion overwrites: duplicates and late (older) events change nothing
  const applied = await tx.query(
    `insert into seats (exam_id, candidate_id, roll_no, centre_id, shift, seat_no, ground, scribe, assignment_version, released)
     select $1, v.candidate_id, v.roll_no, v.centre_id, v.shift, v.seat_no, v.ground, v.scribe, v.av, false
       from unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::int[], $7::bool[], $8::bool[], $9::int[]) as v(candidate_id, roll_no, centre_id, shift, seat_no, ground, scribe, av)
     on conflict (exam_id, candidate_id) do update set roll_no = excluded.roll_no, centre_id = excluded.centre_id, shift = excluded.shift,
        seat_no = excluded.seat_no, ground = excluded.ground, scribe = excluded.scribe, assignment_version = excluded.assignment_version,
        released = false, updated_at = now()
      where seats.assignment_version < excluded.assignment_version
     returning candidate_id`,
    [
      env.examId,
      ids,
      items.map((i) => i.rollNo),
      items.map((i) => i.centreId),
      items.map((i) => i.shift),
      items.map((i) => i.seatNo),
      items.map((i) => i.ground),
      items.map((i) => i.scribe),
      items.map((i) => i.assignmentVersion),
    ],
  );
  const changed = applied.rows.map((r) => r.candidate_id as string);
  if (changed.length) await reconcile(tx, deps, env.examId, changed);
}

export async function onSeatReleased(tx: Tx, deps: Deps, env: Env<'seat.released'>): Promise<void> {
  const byId = new Map<string, (typeof env.payload.items)[number]>();
  for (const it of env.payload.items) byId.set(it.candidateId, it);
  const items = [...byId.values()];
  if (items.length === 0) return;
  await lockForDecision(tx, env.examId, items.map((i) => i.candidateId));

  // a release only frees the seat it names: a late release of an old seat must not touch the candidate's newer seat, and (the
  // release carries the version of the assignment it freed) a late release of version N must not free the same seat re-assigned as N+1
  const freed = await tx.query(
    `update seats s set released = true, updated_at = now()
       from unnest($2::text[], $3::text[], $4::int[], $5::int[], $6::int[]) as v(candidate_id, centre_id, shift, seat_no, assignment_version)
      where s.exam_id = $1 and s.candidate_id = v.candidate_id and s.centre_id = v.centre_id and s.shift = v.shift and s.seat_no = v.seat_no and not s.released
        and (v.assignment_version is null or s.assignment_version <= v.assignment_version)
      returning s.candidate_id`,
    [env.examId, items.map((i) => i.candidateId), items.map((i) => i.centreId), items.map((i) => i.shift), items.map((i) => i.seatNo), items.map((i) => i.assignmentVersion ?? null)],
  );
  const text = new Map(items.map((i) => [i.candidateId, i.reason]));
  const changed = freed.rows.map((r) => r.candidate_id as string);
  if (changed.length) {
    await reconcile(tx, deps, env.examId, changed, {
      optsFor: (l: Loaded) => ({ seatLostAs: releaseReason(l.cand.status === 'WITHDRAWN', text.get(l.candidateId) ?? '') }),
    });
  }
}

/**
 * centre.upserted. A centre that gets cancelled, or whose printed details change, invalidates the live cards
 * of every candidate seated there (replacements follow from the seat events / the next release).
 *
 * Ordering: details are last-writer-wins by the event's own timestamp (not by arrival); CANCELLED is sticky -
 * a late "ACTIVE" can never revive a cancelled centre, and a cancellation always applies.
 *
 * Concurrency: the centre-facts lock is held EXCLUSIVE from the first read to the commit (see locks.ts), so no card can be decided
 * for this centre's candidates while it is changing, and every card decided before it started is committed and found below.
 */
export async function onCentreUpserted(tx: Tx, deps: Deps, env: Env<'centre.upserted'>): Promise<void> {
  const byId = new Map<string, (typeof env.payload.items)[number]>();
  for (const it of env.payload.items) byId.set(it.centreId, it);
  const items = [...byId.values()];
  if (items.length === 0) return;
  await lockCentreFacts(tx, env.examId, 'exclusive');
  const ids = items.map((i) => i.centreId);
  const before = await tx.query(`select centre_id, name, district, address, status from centres where exam_id = $1 and centre_id = any($2::text[])`, [env.examId, ids]);
  const old = new Map<string, { name: string; district: string; address: string; status: string }>(before.rows.map((r) => [r.centre_id, r]));

  const after = await tx.query(
    `insert into centres (exam_id, centre_id, name, district, address, status, event_at)
     select $1, v.centre_id, v.name, v.district, v.address, v.status, $7::timestamptz
       from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) as v(centre_id, name, district, address, status)
     on conflict (exam_id, centre_id) do update set
        name = case when excluded.event_at >= centres.event_at then excluded.name else centres.name end,
        district = case when excluded.event_at >= centres.event_at then excluded.district else centres.district end,
        address = case when excluded.event_at >= centres.event_at then excluded.address else centres.address end,
        status = case when centres.status = 'CANCELLED' or excluded.status = 'CANCELLED' then 'CANCELLED' else excluded.status end,
        event_at = greatest(centres.event_at, excluded.event_at), updated_at = now()
     returning centre_id, name, district, address, status`,
    [env.examId, ids, items.map((i) => i.name), items.map((i) => i.district), items.map((i) => i.address), items.map((i) => i.status), env.occurredAt],
  );

  const cancelled: string[] = [];
  const edited: string[] = [];
  for (const r of after.rows) {
    const o = old.get(r.centre_id);
    if (r.status === 'CANCELLED' && o?.status !== 'CANCELLED') cancelled.push(r.centre_id);
    else if (o && r.status === 'ACTIVE' && (o.name !== r.name || o.district !== r.district || o.address !== r.address)) edited.push(r.centre_id);
  }
  for (const [centres, force] of [
    [cancelled, undefined],
    [edited, 'REISSUED' as const],
  ] as const) {
    if (centres.length === 0) continue;
    const live = await tx.query(
      `select candidate_id from cards where exam_id = $1 and centre_id = any($2::text[]) and status in ('QUEUED','ISSUED') order by candidate_id`,
      [env.examId, centres as string[]],
    );
    for (const part of chunk(live.rows.map((r) => r.candidate_id as string), 500)) {
      await lockCandidates(tx, env.examId, part);
      await reconcile(tx, deps, env.examId, part, { optsFor: () => (force ? { force } : {}) });
    }
  }
}
