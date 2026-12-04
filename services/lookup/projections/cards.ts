import type { Envelope, PayloadOf } from '@ph/contracts';
import { PermanentError } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { PUT_IF_NEWER } from '../cache';
import type { CandidateCards, CardFact, CardReason, DerivedVersion, IssuedFacts, RunProgress, VersionFacts } from '../cardstate';
import { TokenConflictError, applyFact, canonicalJson, derive, emptyCandidate, mergeRun } from '../cardstate';
import { buildVerifyBody } from '../cardstatus';
import type { Apply, ApplyOpts, ProjectionDeps } from './common';
import { iso, lockCards, lockRebuildShared, ms } from './common';

interface Loaded {
  cards: CandidateCards;
  /** rev of each stored token row, to detect which rows really changed */
  stored: Map<string, string>;
  storedCurrent: string | null;
}

const fingerprint = (v: DerivedVersion): string => canonicalJson([v.status, v.issuedAtMs, v.invalidatedAtMs, v.supersededAtMs, v.reason, v.issued]);
const currentFingerprint = (c: ReturnType<typeof derive>['current']): string => canonicalJson(c);

/** Loads everything stored about these candidates' cards (versions + the queue fact kept in cards_current). */
async function load(db: Tx, examId: string, ids: string[]): Promise<Map<string, Loaded>> {
  const out = new Map<string, Loaded>();
  const [v, c] = await Promise.all([
    db.query(`select token, candidate_id, roll_no, version, issued_at, invalidated_at, reason, detail from card_versions where exam_id = $1 and candidate_id = any($2::text[])`, [examId, ids]),
    db.query(`select candidate_id, roll_no, ordinal, run_id, queued_at from cards_current where exam_id = $1 and candidate_id = any($2::text[])`, [examId, ids]),
  ]);
  for (const r of c.rows) {
    const queue = r.queued_at && r.run_id !== null && r.ordinal !== null ? { atMs: r.queued_at.getTime() as number, runId: r.run_id as string, ordinal: r.ordinal as number } : null;
    out.set(r.candidate_id, { cards: { candidateId: r.candidate_id, rollNo: r.roll_no, versions: new Map(), queue }, stored: new Map(), storedCurrent: null });
  }
  for (const r of v.rows) {
    let l = out.get(r.candidate_id);
    if (!l) out.set(r.candidate_id, (l = { cards: emptyCandidate(r.candidate_id, r.roll_no), stored: new Map(), storedCurrent: null }));
    const facts: VersionFacts = {
      token: r.token,
      version: r.version,
      issued: (r.detail as IssuedFacts | null) ?? null,
      invalidation: r.invalidated_at ? { atMs: r.invalidated_at.getTime(), reason: r.reason as CardReason } : null,
    };
    l.cards.versions.set(r.version, facts);
  }
  for (const l of out.values()) {
    const d = derive(l.cards);
    for (const dv of d.versions) l.stored.set(dv.token, fingerprint(dv));
    l.storedCurrent = currentFingerprint(d.current);
  }
  return out;
}

/** Folds facts into the stored state of each affected candidate and writes back only what changed. */
export async function applyCardFacts(db: Tx, deps: ProjectionDeps, examId: string, facts: readonly CardFact[], opts: ApplyOpts): Promise<{ changedCandidates: number }> {
  if (facts.length === 0) return { changedCandidates: 0 };
  const byCandidate = new Map<string, CardFact[]>();
  for (const f of facts) byCandidate.set(f.candidateId, [...(byCandidate.get(f.candidateId) ?? []), f]);
  const loaded = await load(db, examId, [...byCandidate.keys()]);

  const upd: DerivedRow[] = [];
  const ins: DerivedRow[] = [];
  const cur: CurrentRow[] = [];
  for (const [candidateId, fs] of byCandidate) {
    const before = loaded.get(candidateId);
    let state = before?.cards ?? emptyCandidate(candidateId, fs[0]!.rollNo);
    try {
      for (const f of fs) state = applyFact(state, f);
    } catch (e) {
      if (e instanceof TokenConflictError) throw new PermanentError(e.message);
      throw e;
    }
    const d = derive(state);
    let changed = false;
    for (const dv of d.versions) {
      const was = before?.stored.get(dv.token);
      if (was === fingerprint(dv)) continue;
      changed = true;
      (was === undefined ? ins : upd).push({ candidateId, rollNo: state.rollNo, dv });
    }
    const cf = currentFingerprint(d.current);
    if (changed || cf !== before?.storedCurrent) {
      cur.push({ candidateId, rollNo: state.rollNo, c: d.current });
    }
  }
  const touched = new Set([...upd, ...ins].map((r) => r.candidateId).concat(cur.map((r) => r.candidateId)));

  // rows that stop being VALID first, then brand-new rows (the partial unique index sees at most one VALID per candidate)
  const revs = new Map<string, number>();
  if (upd.length) for (const r of await updateVersions(db, examId, upd)) revs.set(r.token, r.rev);
  if (ins.length) for (const r of await insertVersions(db, examId, ins)) revs.set(r.token, r.rev);
  if (cur.length) await upsertCurrent(db, examId, cur);

  if (opts.live && deps.redis) await refreshVerifyCache(db, deps, examId, [...upd, ...ins], revs);
  return { changedCandidates: touched.size };
}

interface DerivedRow {
  candidateId: string;
  rollNo: string;
  dv: DerivedVersion;
}
interface CurrentRow {
  candidateId: string;
  rollNo: string;
  c: ReturnType<typeof derive>['current'];
}

const versionColumns = (rows: DerivedRow[]) => [
  rows.map((r) => r.dv.token),
  rows.map((r) => r.candidateId),
  rows.map((r) => r.rollNo),
  rows.map((r) => r.dv.version),
  rows.map((r) => iso(r.dv.issuedAtMs)),
  rows.map((r) => iso(r.dv.invalidatedAtMs)),
  rows.map((r) => iso(r.dv.supersededAtMs)),
  rows.map((r) => r.dv.reason),
  rows.map((r) => r.dv.issued?.centre.name ?? null),
  rows.map((r) => r.dv.issued?.centre.district ?? null),
  rows.map((r) => r.dv.issued?.shift.label ?? null),
  rows.map((r) => r.dv.issued?.shift.date ?? null),
  rows.map((r) => r.dv.issued?.shift.startTime ?? null),
  rows.map((r) => (r.dv.issued ? JSON.stringify(r.dv.issued) : null)),
];

const UNNEST_VERSIONS = `unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::timestamptz[], $7::timestamptz[], $8::timestamptz[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[])
  as u(token, candidate_id, roll_no, version, issued_at, invalidated_at, superseded_at, reason, centre_name, district, shift_label, shift_date, shift_start, detail)`;

async function updateVersions(db: Tx, examId: string, rows: DerivedRow[]): Promise<Array<{ token: string; rev: number }>> {
  const { rows: out } = await db.query(
    `update card_versions cv set issued_at = u.issued_at, invalidated_at = u.invalidated_at, superseded_at = u.superseded_at, reason = u.reason,
            centre_name = u.centre_name, district = u.district, shift_label = u.shift_label, shift_date = u.shift_date, shift_start = u.shift_start,
            detail = u.detail::jsonb, rev = nextval('card_versions_rev_seq'), updated_at = now()
       from ${UNNEST_VERSIONS}
      where cv.exam_id = $1 and cv.token = u.token
      returning cv.token, cv.rev`,
    [examId, ...versionColumns(rows)],
  );
  return out;
}

async function insertVersions(db: Tx, examId: string, rows: DerivedRow[]): Promise<Array<{ token: string; rev: number }>> {
  const { rows: out } = await db.query(
    `insert into card_versions (token, exam_id, candidate_id, roll_no, version, issued_at, invalidated_at, superseded_at, reason, centre_name, district, shift_label, shift_date, shift_start, detail)
     select u.token, $1, u.candidate_id, u.roll_no, u.version, u.issued_at, u.invalidated_at, u.superseded_at, u.reason, u.centre_name, u.district, u.shift_label, u.shift_date, u.shift_start, u.detail::jsonb
       from ${UNNEST_VERSIONS}
     returning token, rev`,
    [examId, ...versionColumns(rows)],
  );
  return out;
}

async function upsertCurrent(db: Tx, examId: string, rows: CurrentRow[]): Promise<void> {
  const j = (x: unknown) => (x === null ? null : JSON.stringify(x));
  await db.query(
    `insert into cards_current (exam_id, candidate_id, roll_no, state, version, token, ordinal, run_id, queued_at, centre, shift, seat_no, accommodations, issued_at, invalidated_at, reason)
     select $1, u.candidate_id, u.roll_no, u.state, u.version, u.token, u.ordinal, u.run_id, u.queued_at, u.centre::jsonb, u.shift::jsonb, u.seat_no, u.accommodations::jsonb, u.issued_at, u.invalidated_at, u.reason
       from unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::text[], $7::int[], $8::text[], $9::timestamptz[], $10::text[], $11::text[], $12::int[], $13::text[], $14::timestamptz[], $15::timestamptz[], $16::text[])
         as u(candidate_id, roll_no, state, version, token, ordinal, run_id, queued_at, centre, shift, seat_no, accommodations, issued_at, invalidated_at, reason)
     on conflict (exam_id, candidate_id) do update set
       roll_no = excluded.roll_no, state = excluded.state, version = excluded.version, token = excluded.token, ordinal = excluded.ordinal, run_id = excluded.run_id,
       queued_at = excluded.queued_at, centre = excluded.centre, shift = excluded.shift, seat_no = excluded.seat_no, accommodations = excluded.accommodations,
       issued_at = excluded.issued_at, invalidated_at = excluded.invalidated_at, reason = excluded.reason, updated_at = now()`,
    [
      examId,
      rows.map((r) => r.candidateId),
      rows.map((r) => r.rollNo),
      rows.map((r) => r.c.state),
      rows.map((r) => r.c.version),
      rows.map((r) => r.c.token),
      rows.map((r) => r.c.ordinal),
      rows.map((r) => r.c.runId),
      rows.map((r) => iso(r.c.queuedAtMs)),
      rows.map((r) => j(r.c.centre)),
      rows.map((r) => j(r.c.shift)),
      rows.map((r) => r.c.seatNo),
      rows.map((r) => j(r.c.accommodations)),
      rows.map((r) => iso(r.c.issuedAtMs)),
      rows.map((r) => iso(r.c.invalidatedAtMs ?? null)),
      rows.map((r) => r.c.reason),
    ],
  );
}

/**
 * A QR scan must reflect a change the moment it is projected (above all "this card is no longer valid"). Every token whose row just
 * changed is written through to the verify cache together with its row revision (a global sequence); a reader that fetched an older row
 * earlier cannot overwrite it (see PUT_IF_NEWER). The token carries no exam id, so if two exams ever share one the most recent change
 * wins, in the cache and in the database lookup alike. Best effort and the last step of the handler: a Redis failure never fails the
 * projection (the cache TTL is 5 s).
 */
async function refreshVerifyCache(db: Tx, deps: ProjectionDeps, examId: string, rows: DerivedRow[], revs: Map<string, number>): Promise<void> {
  if (rows.length === 0 || !deps.redis) return;
  try {
    const name = (await db.query(`select name from exams where exam_id = $1`, [examId])).rows[0]?.name ?? null;
    const pipe = deps.redis.pipeline();
    for (const r of rows) {
      const i = r.dv.issued;
      const body = buildVerifyBody(
        {
          version: r.dv.version,
          status: r.dv.status,
          issuedAtMs: r.dv.issuedAtMs,
          invalidatedAtMs: r.dv.invalidatedAtMs,
          supersededAtMs: r.dv.supersededAtMs,
          reason: r.dv.reason,
          centreName: i?.centre.name ?? null,
          district: i?.centre.district ?? null,
          shiftLabel: i?.shift.label ?? null,
          shiftDate: i?.shift.date ?? null,
          shiftStart: i?.shift.startTime ?? null,
        },
        name,
      );
      pipe.eval(PUT_IF_NEWER, 1, `verify:${r.dv.token}`, String(revs.get(r.dv.token) ?? 1), JSON.stringify(body), '5000');
    }
    await pipe.exec();
  } catch (e) {
    deps.log?.debug({ err: (e as Error).message }, 'verify cache refresh skipped');
  }
}

async function applyRun(db: Tx, examId: string, runId: string, inc: RunProgress): Promise<void> {
  const cur = (await db.query(`select total, done, failed, rate_per_sec, state from card_runs where exam_id = $1 and run_id = $2 for update`, [examId, runId])).rows[0];
  const merged = mergeRun(cur ? { total: cur.total, done: cur.done, failed: cur.failed, ratePerSec: cur.rate_per_sec, state: cur.state } : null, inc);
  await db.query(
    `insert into card_runs (exam_id, run_id, total, done, failed, rate_per_sec, state) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (exam_id, run_id) do update set total = excluded.total, done = excluded.done, failed = excluded.failed, rate_per_sec = excluded.rate_per_sec, state = excluded.state, updated_at = now()`,
    [examId, runId, merged.total, merged.done, merged.failed, merged.ratePerSec ?? 0, merged.state],
  );
}

/** card.queued / card.issued / card.invalidated / cards.run_progress / cards.run_completed -> cards projection. */
export const applyCardEvent: Apply = async (db, deps, env: Envelope, opts) => {
  await lockRebuildShared(db, env.examId, opts);
  await lockCards(db, env.examId, opts);
  switch (env.type) {
    case 'card.queued': {
      const p = env.payload as PayloadOf<'card.queued'>;
      const at = ms(env.occurredAt, 'card.queued occurredAt');
      await applyCardFacts(
        db,
        deps,
        env.examId,
        p.items.map((i): CardFact => ({ kind: 'queued', candidateId: i.candidateId, rollNo: i.rollNo, queue: { atMs: at, runId: p.runId, ordinal: i.ordinal } })),
        opts,
      );
      return;
    }
    case 'card.issued': {
      const p = env.payload as PayloadOf<'card.issued'>;
      await applyCardFacts(
        db,
        deps,
        env.examId,
        p.items.map(
          (i): CardFact => ({
            kind: 'issued',
            candidateId: i.candidateId,
            rollNo: i.rollNo,
            version: i.version,
            token: i.token,
            issued: {
              atMs: ms(i.issuedAt, 'card.issued issuedAt'),
              centre: i.centre,
              shift: i.shift,
              seatNo: i.seatNo,
              accommodations: i.accommodations,
              runId: i.runId,
              photoVersion: i.photoVersion,
              urgent: i.urgent,
            },
          }),
        ),
        opts,
      );
      return;
    }
    case 'card.invalidated': {
      const p = env.payload as PayloadOf<'card.invalidated'>;
      await applyCardFacts(
        db,
        deps,
        env.examId,
        p.items.map((i): CardFact => ({ kind: 'invalidated', candidateId: i.candidateId, rollNo: i.rollNo, version: i.version, token: i.token, invalidation: { atMs: ms(i.invalidatedAt, 'card.invalidated invalidatedAt'), reason: i.reason } })),
        opts,
      );
      return;
    }
    case 'cards.run_progress': {
      const p = env.payload as PayloadOf<'cards.run_progress'>;
      await applyRun(db, env.examId, p.runId, { total: p.total, done: p.done, failed: p.failed, ratePerSec: p.ratePerSec, state: p.state });
      return;
    }
    case 'cards.run_completed': {
      const p = env.payload as PayloadOf<'cards.run_completed'>;
      await applyRun(db, env.examId, p.runId, { total: p.total, done: p.done, failed: p.failed, ratePerSec: null, state: 'COMPLETED' });
      return;
    }
    default:
      return;
  }
};
