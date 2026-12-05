import { createHash } from 'node:crypto';
import { sheetIdOf, BUCKET, readJobId } from './domain';
import type { ScanDeps } from './deps';

export interface Coverage {
  examId: string;
  asOf: string;
  presentCount: number;
  absentCount: number;
  sheetsStored: number;
  /** PRESENT candidates for whom no sheet has been stored at all */
  presentWithoutSheet: number;
  /** PRESENT candidates whose sheet is corrupt/unreadable with no open review item: a rescan was requested and has not arrived */
  presentAwaitingRescan: number;
  /** sheets stored (RECEIVED) and waiting for the machine reading */
  readPending: number;
  unreadableOpen: number;
  corruptOpen: number;
  /** open ABSENT_CONFLICT items */
  flaggedOpen: number;
  conflictOpen: number;
  notAllocatedOpen: number;
  voided: number;
  /** true only when nothing is waiting on machines or people and every PRESENT candidate has a READ (or deliberately voided) sheet */
  complete: boolean;
  reasons: string[];
}

export async function coverage(d: ScanDeps, examId: string): Promise<Coverage> {
  const [att, sh, items, present] = await Promise.all([
    d.pool.query<{ present: number; absent: number }>(
      `select count(*) filter (where status = 'PRESENT')::int as present, count(*) filter (where status = 'ABSENT')::int as absent from attendance where exam_id = $1`,
      [examId],
    ),
    d.pool.query<{ stored: number; pending: number; voided: number }>(
      `select count(*)::int as stored, count(*) filter (where status = 'RECEIVED' and not voided)::int as pending, count(*) filter (where voided)::int as voided from sheets where exam_id = $1`,
      [examId],
    ),
    d.pool.query<{ kind: string; n: number }>(`select kind, count(*)::int as n from review_items where exam_id = $1 and state <> 'RESOLVED' group by kind`, [examId]),
    d.pool.query<{ without_sheet: number; awaiting: number }>(
      `select count(*) filter (where s.sheet_id is null)::int as without_sheet,
              count(*) filter (where s.sheet_id is not null and not s.voided and s.status in ('UNREADABLE', 'CORRUPT')
                                 and not exists (select 1 from review_items r where r.exam_id = s.exam_id and r.sheet_id = s.sheet_id and r.kind in ('UNREADABLE', 'CORRUPT') and r.state <> 'RESOLVED'))::int as awaiting
         from attendance a left join sheets s on s.exam_id = a.exam_id and s.roll_no = a.roll_no
        where a.exam_id = $1 and a.status = 'PRESENT'`,
      [examId],
    ),
  ]);
  const open = (k: string) => items.rows.find((r) => r.kind === k)?.n ?? 0;
  const c: Coverage = {
    examId,
    asOf: d.clock.iso(examId),
    presentCount: att.rows[0]!.present,
    absentCount: att.rows[0]!.absent,
    sheetsStored: sh.rows[0]!.stored,
    presentWithoutSheet: present.rows[0]!.without_sheet,
    presentAwaitingRescan: present.rows[0]!.awaiting,
    readPending: sh.rows[0]!.pending,
    unreadableOpen: open('UNREADABLE'),
    corruptOpen: open('CORRUPT'),
    flaggedOpen: open('ABSENT_CONFLICT'),
    conflictOpen: open('CONFLICTING_UPLOAD'),
    notAllocatedOpen: open('NOT_ALLOCATED'),
    voided: sh.rows[0]!.voided,
    complete: false,
    reasons: [],
  };
  const why = (n: number, text: string) => n > 0 && c.reasons.push(`${n} ${text}`);
  why(c.readPending, 'stored sheets are waiting for machine reading');
  why(c.unreadableOpen, 'unreadable sheets are waiting for human transcription');
  why(c.corruptOpen, 'corrupt sheets need a decision (rescan or void)');
  why(c.flaggedOpen, 'sheets of candidates marked absent need a decision');
  why(c.conflictOpen, 'roll numbers have conflicting uploads');
  why(c.notAllocatedOpen, 'sheets belong to roll numbers with no seat allocation');
  why(c.presentWithoutSheet, 'present candidates have no sheet');
  why(c.presentAwaitingRescan, 'present candidates have a corrupt or unreadable sheet awaiting a rescan');
  c.complete = c.reasons.length === 0;
  return c;
}

export async function summary(d: ScanDeps, examId: string) {
  const [att, sheets, voided, items, batches, hubs, cov] = await Promise.all([
    d.pool.query<{ status: string; n: number }>(`select status, count(*)::int as n from attendance where exam_id = $1 group by status`, [examId]),
    d.pool.query<{ status: string; n: number }>(`select status, count(*)::int as n from sheets where exam_id = $1 group by status`, [examId]),
    d.pool.query<{ n: number }>(`select count(*)::int as n from sheets where exam_id = $1 and voided`, [examId]),
    d.pool.query<{ kind: string; state: string; n: number }>(`select kind, state, count(*)::int as n from review_items where exam_id = $1 group by kind, state`, [examId]),
    d.pool.query<{ state: string; n: number }>(`select state, count(*)::int as n from batches where exam_id = $1 group by state`, [examId]),
    d.pool.query<{ hub_id: string; batches: number; sheets: number; duplicates: number }>(
      `select b.hub_id, count(distinct b.batch_id)::int as batches,
              (select count(*)::int from sheets s where s.exam_id = b.exam_id and s.hub_id = b.hub_id) as sheets,
              (select (count(*) filter (where u.outcome = 'DUPLICATE') + coalesce(sum(u.reposts), 0))::int from uploads u where u.exam_id = b.exam_id and u.hub_id = b.hub_id) as duplicates
         from batches b where b.exam_id = $1 group by b.exam_id, b.hub_id order by b.hub_id`,
      [examId],
    ),
    coverage(d, examId),
  ]);
  const by = <T extends { n: number }>(rows: T[], key: (r: T) => string) => Object.fromEntries(rows.map((r) => [key(r), r.n]));
  const reviewByKind: Record<string, { open: number; claimed: number; resolved: number }> = {};
  for (const r of items.rows) {
    const k = (reviewByKind[r.kind] ??= { open: 0, claimed: 0, resolved: 0 });
    if (r.state === 'OPEN') k.open += r.n;
    else if (r.state === 'CLAIMED') k.claimed += r.n;
    else k.resolved += r.n;
  }
  return {
    examId,
    asOf: d.clock.iso(examId),
    attendance: { present: cov.presentCount, absent: cov.absentCount, byStatus: by(att.rows, (r) => r.status) },
    sheets: { total: cov.sheetsStored, byStatus: by(sheets.rows, (r) => r.status), voided: voided.rows[0]!.n },
    review: { openByKind: Object.fromEntries(Object.entries(reviewByKind).map(([k, v]) => [k, v.open + v.claimed])), byKind: reviewByKind },
    batches: by(batches.rows, (r) => r.state),
    hubs: hubs.rows.map((h) => ({ hubId: h.hub_id, batches: h.batches, sheetsStored: h.sheets, duplicatesIgnored: h.duplicates })),
    coverage: cov,
  };
}

export interface Check {
  id: string;
  name: string;
  ok: boolean;
  detail: Record<string, unknown>;
}

/** Self-check computed from this service's database (and the object store for a sample). */
export async function invariants(d: ScanDeps, examId: string): Promise<{ service: 'scanning'; checks: Check[] }> {
  const q = <T extends Record<string, unknown>>(sql: string, params: unknown[] = [examId]) => d.pool.query<T>(sql, params).then((r) => r.rows);
  const checks: Check[] = [];

  // SCAN-1 one sheet per roll and per sheet_id (constraints), and sheet ids are the pure function of (exam, roll)
  const dupRoll = await q<{ n: number }>(`select count(*)::int as n from (select roll_no from sheets where exam_id = $1 group by roll_no having count(*) > 1) x`);
  const dupId = await q<{ n: number }>(`select count(*)::int as n from (select sheet_id from sheets where exam_id = $1 group by sheet_id having count(*) > 1) x`);
  const idSample = await q<{ sheet_id: string; roll_no: string }>(`select sheet_id, roll_no from sheets where exam_id = $1 order by random() limit 500`);
  const badIds = idSample.filter((r) => r.sheet_id !== sheetIdOf(examId, r.roll_no)).length;
  checks.push({
    id: 'SCAN-1',
    name: 'at most one sheet per roll number and per sheet id; sheet ids derive from (exam, roll)',
    ok: dupRoll[0]!.n === 0 && dupId[0]!.n === 0 && badIds === 0,
    detail: { rollsWithSeveralSheets: dupRoll[0]!.n, sheetIdsReused: dupId[0]!.n, sampledIds: idSample.length, badSheetIds: badIds },
  });

  // SCAN-2 every stored sheet has an object (sample)
  const sample = await q<{ image_key: string }>(
    `(select image_key from sheets where exam_id = $1 order by received_at desc limit 100) union (select image_key from sheets where exam_id = $1 order by random() limit 100)`,
  );
  let missing: string[] = [];
  for (let i = 0; i < sample.length; i += 20) {
    const part = sample.slice(i, i + 20);
    const found = await Promise.all(part.map((s) => d.store.exists(BUCKET, s.image_key).catch(() => false)));
    missing = missing.concat(part.filter((_, k) => !found[k]).map((s) => s.image_key));
  }
  checks.push({ id: 'SCAN-2', name: 'every stored sheet has an image object (sample of up to 200)', ok: missing.length === 0, detail: { sampled: sample.length, missing: missing.slice(0, 10), missingCount: missing.length } });

  // SCAN-3 no READ sheet of an ABSENT candidate without a flag (open or resolved)
  const unflagged = await q<{ roll_no: string }>(
    `select s.roll_no from sheets s join attendance a on a.exam_id = s.exam_id and a.roll_no = s.roll_no
      where s.exam_id = $1 and s.status = 'READ' and not s.voided and a.status = 'ABSENT'
        and not exists (select 1 from review_items r where r.exam_id = s.exam_id and r.sheet_id = s.sheet_id and r.kind = 'ABSENT_CONFLICT') limit 20`,
  );
  checks.push({ id: 'SCAN-3', name: 'no READ sheet exists for a roll marked ABSENT without an open or resolved flag', ok: unflagged.length === 0, detail: { examples: unflagged.map((r) => r.roll_no) } });

  // SCAN-4 every sheet.read we announced refers to a stored sheet (no phantom); looked at the newest announcements.
  // Looked up by sheet id (primary key): comparing every announcement with every sheet as text was quadratic and took
  // longer than the gateway waits for an invariants answer. A sheet id that is not even a uuid cannot be stored: a phantom.
  const phantom = await q<{ roll_no: string }>(
    `select o.roll_no from (
        select body->'payload'->>'rollNo' as roll_no,
               case when body->'payload'->>'sheetId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (body->'payload'->>'sheetId')::uuid end as sheet_id
          from outbox where routing_key like 'sheet.read.v%' and body->>'examId' = $1 order by seq desc limit 5000) o
      where not exists (select 1 from sheets s where s.exam_id = $1 and s.sheet_id = o.sheet_id and s.status = 'READ' and s.responses is not null) limit 20`,
  );
  const announced = await q<{ n: number }>(`select count(*)::int as n from outbox where routing_key like 'sheet.read.v%' and body->>'examId' = $1`);
  checks.push({ id: 'SCAN-4', name: 'every announced sheet.read corresponds to a stored READ sheet (no phantom readings)', ok: phantom.length === 0, detail: { announcedInOutbox: announced[0]!.n, phantomExamples: phantom.map((r) => r.roll_no) } });

  // SCAN-5 no lost uploads: every COMPLETE session has a sheet row for its roll
  const lost = await q<{ roll_no: string }>(
    `select distinct u.roll_no from uploads u where u.exam_id = $1 and u.state = 'COMPLETE' and not exists (select 1 from sheets s where s.exam_id = u.exam_id and s.roll_no = u.roll_no) limit 20`,
  );
  const complete = await q<{ n: number }>(`select count(*)::int as n from uploads where exam_id = $1 and state = 'COMPLETE'`);
  checks.push({ id: 'SCAN-5', name: 'no lost uploads: every COMPLETE upload session has a sheet row for its roll', ok: lost.length === 0, detail: { completeSessions: complete[0]!.n, lostRolls: lost.map((r) => r.roll_no) } });

  // SCAN-6 READ sheets carry a full set of answers of the exam's length
  const n = (await q<{ questions_per_shift: number }>(`select questions_per_shift from exams where exam_id = $1`))[0]?.questions_per_shift ?? 150;
  const badRead = await q<{ n: number }>(`select count(*)::int as n from sheets where exam_id = $1 and status = 'READ' and (responses is null or length(responses) <> $2 or shift is null)`, [examId, n]);
  checks.push({ id: 'SCAN-6', name: 'every READ sheet has answers of the exam length and a shift', ok: badRead[0]!.n === 0, detail: { expectedLength: n, bad: badRead[0]!.n } });

  // SCAN-7 flagged <=> announced: a sheet with an open flag has been announced as flagged
  const silent = await q<{ roll_no: string }>(
    `select s.roll_no from sheets s where s.exam_id = $1 and not s.voided and not s.flag_announced
        and exists (select 1 from review_items r where r.exam_id = s.exam_id and r.sheet_id = s.sheet_id and r.kind in ('ABSENT_CONFLICT','CONFLICTING_UPLOAD','NOT_ALLOCATED') and r.state <> 'RESOLVED') limit 20`,
  );
  checks.push({ id: 'SCAN-7', name: 'every sheet with an open flag has been announced to scoring as flagged', ok: silent.length === 0, detail: { examples: silent.map((r) => r.roll_no) } });

  // SCAN-8 the working image of every sheet is registered (nothing stored off the books)
  const unregistered = await q<{ roll_no: string }>(
    `select s.roll_no from sheets s where s.exam_id = $1
        and not exists (select 1 from sheet_images i where i.exam_id = s.exam_id and i.roll_no = s.roll_no and i.image_sha256 = s.image_sha256 and i.image_key = s.image_key and i.role = 'WORKING') limit 20`,
  );
  checks.push({ id: 'SCAN-8', name: "every sheet's working image is registered as its single WORKING image", ok: unregistered.length === 0, detail: { examples: unregistered.map((r) => r.roll_no) } });

  // SCAN-9 every sheet still waiting to be read has its read job recorded (jobs are enqueued with the sheet, in one transaction)
  const waiting = await q<{ roll_no: string; image_sha256: string }>(
    `select roll_no, image_sha256 from sheets where exam_id = $1 and status = 'RECEIVED' and received_at > now() - interval '20 hours' order by received_at desc limit 300`,
  );
  const ids = waiting.map((w) => readJobId(examId, w.roll_no, w.image_sha256));
  const have = new Set((await q<{ id: string }>(`select id from outbox where id = any($1::uuid[])`, [ids])).map((r) => r.id));
  const jobless = waiting.filter((w) => !have.has(readJobId(examId, w.roll_no, w.image_sha256)));
  checks.push({ id: 'SCAN-9', name: 'every RECEIVED sheet has its read job in the outbox', ok: jobless.length === 0, detail: { sampled: waiting.length, jobless: jobless.slice(0, 10).map((w) => w.roll_no) } });

  // SCAN-10 batches declared complete really had every expected sheet
  const shortBatches = await q<{ hub_id: string; batch_id: string }>(
    `select b.hub_id, b.batch_id from batches b where b.exam_id = $1 and b.state = 'COMPLETE'
        and (select count(distinct u.roll_no) from uploads u where u.exam_id = b.exam_id and u.hub_id = b.hub_id and u.batch_id = b.batch_id and u.state = 'COMPLETE') < b.expected limit 20`,
  );
  checks.push({ id: 'SCAN-10', name: 'every COMPLETE batch holds at least its declared number of sheets', ok: shortBatches.length === 0, detail: { examples: shortBatches } });

  // SCAN-11 no object key is registered for two different images: nothing stored can have been overwritten by another image
  const sharedKeys = await q<{ image_key: string }>(`select image_key from sheet_images where exam_id = $1 group by image_key having count(distinct image_sha256) > 1 limit 20`);
  checks.push({ id: 'SCAN-11', name: 'no object key is registered for two different images', ok: sharedKeys.length === 0, detail: { examples: sharedKeys.map((r) => r.image_key) } });

  // SCAN-12 the bytes in the object store are the bytes that were accepted (sample): same hash as registered
  const hashSample = await q<{ image_key: string; image_sha256: string }>(`select image_key, image_sha256 from sheet_images where exam_id = $1 order by random() limit 25`);
  const altered: string[] = [];
  for (const s of hashSample) {
    const bytes = await d.store.get(BUCKET, s.image_key).catch(() => null);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== s.image_sha256) altered.push(s.image_key);
  }
  checks.push({ id: 'SCAN-12', name: 'stored objects hash to the SHA-256 they were accepted with (sample of up to 25)', ok: altered.length === 0, detail: { sampled: hashSample.length, altered: altered.slice(0, 10) } });

  return { service: 'scanning', checks };
}
