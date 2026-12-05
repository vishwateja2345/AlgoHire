import { z } from 'zod';
import { STREAMED, Reply, badRequest, forbidden, notFound, route } from '@ph/kernel';
import type { Ctx, RouteDef, ServiceContext } from '@ph/kernel';
import { buildCardStatus } from './cardstatus';
import { candidateById, candidateByRoll, cardOfCandidate, cardVersionsOf, checkinCardByRoll, checkinCardByToken, checkinCentre, timelineRows } from './cardsview';
import { MSG_CODE_NOT_RECOGNISED, MSG_ROLL_NOT_SEATED, centreBodyOf, decideByRoll, decideByToken } from './checkin';
import type { CheckinBody } from './checkin';
import { computeChecksum } from './checksum';
import { enrichTimeline, explainCard } from './explain';
import { lookupInvariants } from './invariants';
import { readmodelStatus } from './readmodel';
import { ledgerSource, rebuildExam } from './replay';
import { explainMarksChange } from './resultdoc';
import { ROLL_RE as ROLL_FORMAT, checkDob, isCalendarDate, maskName, normaliseRoll } from './security';
import { LookupService } from './service';
import { verifyToken } from './tokens';
import { EXAM_WIDE, rollKey } from './timelinemap';

export type LookupCtx = Pick<ServiceContext, 'cfg' | 'log' | 'pool' | 'redis' | 'clock'>;

const examId = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).describe('Exam id');
const examParams = z.object({ examId });
const rollNo = z.string().regex(/^[A-Za-z0-9-]{3,24}$/).describe('Roll number, e.g. SG26000001 (case-insensitive)');
const dob = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Date of birth, YYYY-MM-DD');
const NO_STORE = { 'cache-control': 'no-store' };

/** Writes a pre-serialised JSON body (hot paths skip the framework's JSON.stringify of a fresh object). */
function sendJson(c: Ctx, status: number, body: string, headers: Record<string, string> = NO_STORE): typeof STREAMED {
  const res = c.res;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  for (const k in headers) res.setHeader(k, headers[k]!);
  res.end(body);
  return STREAMED;
}

const rateLimited = (c: Ctx) =>
  sendJson(c, 429, JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please wait a minute and try again.' } }), { 'retry-after': '60', ...NO_STORE });
/** Before the announced minute NOTHING about any result leaves this process: no data, no cacheable headers, and nothing is cached. */
const notYetPublished = (c: Ctx, publishAt: string | null) =>
  sendJson(c, 425, JSON.stringify({ code: 'NOT_YET_PUBLISHED', publishAt, error: { code: 'NOT_YET_PUBLISHED', message: 'Results have not been published yet.', details: { publishAt } } }));
/** One answer for an unknown roll number AND for a wrong date of birth: nothing to enumerate. */
const noMatch = () => notFound('No matching candidate. Check the roll number and date of birth.');
const checkedDob = (v: string): string => {
  if (!isCalendarDate(v)) throw badRequest('dob is not a valid calendar date (YYYY-MM-DD)');
  return v;
};

/** A desk of a centre works for that centre only; scanning operations and administrators may work for any. */
function ownCentre(c: Ctx, centreId: string): void {
  const p = c.principal!;
  if (p.role === 'centre' && p.centreId !== centreId) throw forbidden(`this account belongs to centre ${p.centreId ?? '(none)'}, not ${centreId}`);
}

const CheckinVerifyBody = z
  .object({
    centreId: z.string().min(1).max(32).describe('The centre whose door this is'),
    shift: z.number().int().min(1).max(9).optional().describe('The shift being checked in; when absent any shift of this centre is accepted'),
    token: z.string().min(1).max(128).optional().describe('The token in the admit card QR code (the last part of its link)'),
    rollNo: z.string().min(1).max(32).optional().describe('A roll number typed in for a card that cannot be scanned'),
  })
  .strict()
  .refine((b) => (b.token === undefined) !== (b.rollNo === undefined), { message: 'send exactly one of token or rollNo' });

const services = new WeakMap<object, LookupService>();
export function serviceFor(ctx: LookupCtx): LookupService {
  let s = services.get(ctx);
  if (!s) services.set(ctx, (s = new LookupService({ pool: ctx.pool, redis: ctx.redis ?? null, clock: ctx.clock, qrSecret: ctx.cfg?.qrSecret, log: ctx.log })));
  return s;
}

export function routes(ctx: LookupCtx): RouteDef[] {
  const svc = serviceFor(ctx);
  const { pool } = ctx;

  /* ---------------------------------------------------------------- results */
  const resultReply = (c: Ctx, out: Awaited<ReturnType<LookupService['lookupPublic']>>) => {
    switch (out.kind) {
      case 'ok':
        return sendJson(c, 200, out.body);
      case 'not_yet':
        return notYetPublished(c, out.publishAt);
      case 'rate_limited':
        return rateLimited(c);
      case 'no_result':
        c.res.setHeader('cache-control', 'no-store');
        throw notFound('No result is recorded for this roll number.', 'RESULT_NOT_FOUND');
      case 'not_found':
        c.res.setHeader('cache-control', 'no-store');
        throw noMatch();
    }
  };

  const publicCardStatus = async (c: Ctx, exam: string, roll: string, birth: string | undefined) => {
    if (!(await svc.limiter.allowIp(c.req.ip ?? 'unknown'))) return rateLimited(c);
    c.res.setHeader('cache-control', 'no-store');
    const cand = await candidateByRoll(pool, exam, roll);
    if (birth !== undefined) {
      if (svc.limiter.isLocked(exam, roll)) return rateLimited(c);
      if (!cand || !checkDob(ctx.cfg.qrSecret, roll, birth, cand.dobHash)) {
        await svc.limiter.recordFailure(exam, roll);
        throw noMatch();
      }
      const { view, run } = await cardOfCandidate(pool, exam, cand.candidateId);
      return buildCardStatus(exam, view, run, 'full');
    }
    // roll number alone proves nothing: state and queue position only, never where the candidate sits; unknown rolls look unreleased
    if (!cand) return buildCardStatus(exam, null, null, 'public');
    const { view, run } = await cardOfCandidate(pool, exam, cand.candidateId);
    return buildCardStatus(exam, view, run, 'public');
  };

  return [
    /* -------------------------------------------------------------- QR verification */
    route({
      method: 'get',
      path: '/api/v1/verify/:token',
      summary: 'Verify an admit card QR token (public)',
      description:
        'Checks the HMAC signature of the token, then looks the card version up in the read model. Returns whether the card is still valid ' +
        'and where/when it admits someone. Contains no personal data (no name, roll number or photo). A bad signature, or a token whose card.issued ' +
        'event has not been projected yet, answers {valid:false,status:"UNKNOWN"}. A replaced or withdrawn card answers SUPERSEDED / WITHDRAWN immediately.',
      tags: ['Lookup', 'Public'],
      auth: 'public',
      params: z.object({ token: z.string().min(1).max(128).describe('Token printed in the admit card QR code') }),
      response: 'VerifyBody: {valid, status: VALID|SUPERSEDED|WITHDRAWN|UNKNOWN, cardVersion?, examName?, centre?:{name,district}, shift?:{label,date,startTime}, issuedAt?, invalidatedAt?, reason?}',
      handler: async (c) => sendJson(c, 200, await svc.verify((c.params as { token: string }).token)),
    }),

    /* -------------------------------------------------------------- exam-day check-in */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/checkin/centre/:centreId',
      summary: 'The centre and the shifts a check-in desk works with',
      description:
        'What the check-in desk shows in its header: the centre (name, district, address) and the exam with its shifts, from this service\'s own read model. ' +
        'A centre account may ask about its own centre only (403 otherwise); scanning operations and administrators may ask about any.',
      tags: ['Lookup', 'Exam-day check-in'],
      auth: ['centre', 'scanning_ops'],
      params: z.object({ examId, centreId: z.string().min(1).max(32) }),
      response: '{examId, centre:{id,name,district,address}, exam:{name, shifts:[{id,label,date,startTime,endTime}]}}',
      handler: async (c) => {
        const p = c.params as { examId: string; centreId: string };
        ownCentre(c, p.centreId);
        c.res.setHeader('cache-control', 'no-store');
        const row = await checkinCentre(pool, p.examId, p.centreId);
        if (!row) throw notFound('This centre is not known for this examination.', 'CENTRE_NOT_FOUND');
        return centreBodyOf(p.examId, row);
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/checkin/verify',
      summary: 'May the holder of this admit card be admitted at this centre and shift?',
      description:
        'Exam-day check-in. Send the token read from the QR code, or a roll number for a card that cannot be scanned. The answer is always 200 with a decision: ' +
        'ADMIT, WRONG_CENTRE, WRONG_SHIFT, REPLACED, WITHDRAWN or NOT_RECOGNISED (a refusal is an answer, not an error). It is read from the read model at the moment of the request and is never cached, ' +
        'so a card replaced a second ago is already REPLACED. Marking the candidate present is a separate call to POST /api/v1/exams/:examId/attendance. ' +
        'Privacy: the answer never contains a name, photo, date of birth, phone, e-mail or accommodations. A roll number and seat appear only for a card of the caller\'s own centre; ' +
        'for a card of another centre the answer names that centre (as the printed card does) and nothing about its holder. In roll-number mode an unknown roll number, a card that is no longer valid and a roll number seated elsewhere all get the same answer. ' +
        'A centre account may check in for its own centre only (403). Each account is limited to 600 requests a minute.',
      tags: ['Lookup', 'Exam-day check-in'],
      auth: ['centre', 'scanning_ops'],
      params: examParams,
      body: CheckinVerifyBody,
      response:
        'CheckinVerifyBody: {examId, decision: ADMIT|WRONG_CENTRE|WRONG_SHIFT|REPLACED|WITHDRAWN|NOT_RECOGNISED, admit, message, rollNo?, seatNo?, cardVersion?, centre?:{id?,name,district}, shift?:{id,label,date,startTime,endTime}, reason?, invalidatedAt?}',
      handler: async (c) => {
        const { examId: exam } = c.params as { examId: string };
        const b = c.body as { centreId: string; shift?: number; token?: string; rollNo?: string };
        ownCentre(c, b.centreId);
        if (!(await svc.limiter.allowCheckin(c.principal!.sub))) return rateLimited(c);
        c.res.setHeader('cache-control', 'no-store');
        const q = { centreId: b.centreId, ...(b.shift === undefined ? {} : { shift: b.shift }) };
        let body: CheckinBody;
        if (b.token !== undefined) {
          const claims = verifyToken(ctx.cfg.qrSecret, b.token);
          // a forged token never reaches the database
          body = claims ? decideByToken(exam, claims, await checkinCardByToken(pool, exam, b.token), q) : { examId: exam, decision: 'NOT_RECOGNISED', admit: false, message: MSG_CODE_NOT_RECOGNISED };
        } else {
          const roll = normaliseRoll(b.rollNo!);
          body = ROLL_FORMAT.test(roll) ? decideByRoll(exam, await checkinCardByRoll(pool, exam, roll), q) : { examId: exam, decision: 'NOT_RECOGNISED', admit: false, message: MSG_ROLL_NOT_SEATED };
        }
        return body;
      },
    }),

    /* -------------------------------------------------------------- admit card status */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/cards/me/status',
      summary: 'My admit card status (candidate)',
      description:
        'Where is my admit card: NOT_RELEASED, QUEUED / GENERATING (with position, people ahead and ETA), READY (version, centre, shift, seat, verification token, download link) ' +
        'or REPLACED (the previous card was invalidated, a new one is coming). Served from this service\'s own read model; works while the admit card service is down.',
      tags: ['Lookup', 'Admit cards'],
      auth: ['candidate'],
      params: examParams,
      handler: async (c) => {
        const exam = (c.params as { examId: string }).examId;
        c.res.setHeader('cache-control', 'no-store');
        const { view, run } = await cardOfCandidate(pool, exam, c.principal!.sub);
        return buildCardStatus(exam, view, run, 'owner');
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/cards/status',
      summary: 'Admit card status by roll number (+ date of birth) (public)',
      description:
        'Without `dob`: only the card state and queue position (the seat is never shown). With a valid `dob`: the candidate\'s own centre, shift and seat as well. ' +
        'Unknown roll number and wrong date of birth give the identical 404. Rate limited per IP and per roll number. Prefer POST /cards/lookup so the date of birth stays out of URLs and logs.',
      tags: ['Lookup', 'Admit cards', 'Public'],
      auth: 'public',
      params: examParams,
      query: z.object({ rollNo, dob: dob.optional() }),
      handler: async (c) => {
        const q = c.query as { rollNo: string; dob?: string };
        return publicCardStatus(c, (c.params as { examId: string }).examId, normaliseRoll(q.rollNo), q.dob === undefined ? undefined : checkedDob(q.dob));
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/cards/lookup',
      summary: 'Admit card status by roll number (+ date of birth), body variant (public)',
      description: 'Same as GET /cards/status but the identity proof travels in the request body.',
      tags: ['Lookup', 'Admit cards', 'Public'],
      auth: 'public',
      params: examParams,
      body: z.object({ rollNo, dob: dob.optional() }),
      handler: async (c) => {
        const b = c.body as { rollNo: string; dob?: string };
        return publicCardStatus(c, (c.params as { examId: string }).examId, normaliseRoll(b.rollNo), b.dob === undefined ? undefined : checkedDob(b.dob));
      },
    }),

    /* -------------------------------------------------------------- results */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/results/status',
      summary: 'Is the result live? (public)',
      description:
        'NOT_ANNOUNCED, ANNOUNCED (reveals only the announced minute) or LIVE (a revision is visible right now, with its number and publication instant). ' +
        'Evaluated against the exam clock on every call; cheap enough to be polled by millions of visitors (cacheable for one second).',
      tags: ['Lookup', 'Results', 'Public'],
      auth: 'public',
      params: examParams,
      response: 'ResultsStatus: {state: NOT_ANNOUNCED|ANNOUNCED|LIVE, publishAt?, revision?, publishedAt?}',
      handler: async (c) => {
        const status = await svc.status((c.params as { examId: string }).examId);
        return new Reply(200, status, { 'cache-control': 'public, max-age=1' });
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/results/notifications',
      summary: 'Result notifications for the public notice board (public)',
      description:
        'One entry per result revision that is visible right now (READY and the exam clock has reached its announced minute), newest first: ' +
        '"Result Notification" for the initial revision, "Supplementary Result Notification" for corrections (see `kind`). ' +
        'Before the first minute `items` is empty. STAGING and WITHDRAWN revisions never appear, and the announced minute of a revision that is not live yet is never revealed. ' +
        '`publishedAt` is the instant the revision became visible (equal to `publishAt`). No authentication; cached in-process for 2 s, keyed by the visible revision set.',
      tags: ['Lookup', 'Results', 'Public'],
      auth: 'public',
      params: examParams,
      response: 'Notifications: {items: [{revision, kind: INITIAL|CORRECTION, publishedAt, publishAt, reason, changedCount, keyVersion, specVersion, count}]}',
      handler: async (c) => sendJson(c, 200, await svc.notifications((c.params as { examId: string }).examId), { 'cache-control': 'public, max-age=2' }),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/results/stats',
      summary: 'Result statistics for the public results page (public)',
      description:
        'Summary of the highest VISIBLE revision, for the page that explains a result: {revision, publishedAt, candidates, mean, sd, max, min, histogram, shifts, overall, cutoffs}. ' +
        'Same gate as every result endpoint: before the announced minute (or while the revision is not READY) 425 {code:"NOT_YET_PUBLISHED", publishAt} and no data at all, never cached. ' +
        'UNITS: everything is in hundredths of a mark like `normalisedX100` (`mean` and `sd` are fractional hundredths); `meanMarks` / `sdMarks` repeat them in marks, 2 dp. ' +
        'WHICH MARKS: top-level `mean, sd, max, min` and `histogram` are NORMALISED marks; `shifts[]` ({shift, n, mean, sd}, per `marks.shift`) and `overall` ({mean, sd}) are RAW marks, population sd, ' +
        'the inputs of (raw - shift.mean) / shift.sd * overall.sd + overall.mean. `histogram` = fixed 5-mark buckets, half-open [from, to) in hundredths, contiguous over the observed range, counts add up to `candidates`. ' +
        '`cutoffs` = per (deptId, postId) of the rows with a selection: `selected`, the largest rank among them (`lastSelectedRank`) and the smallest normalised marks among them (`lastSelectedNormalisedX100`). ' +
        'Computed once when the revision became READY and read by primary key; cached in-process for 5 s keyed by the highest visible revision. No authentication.',
      tags: ['Lookup', 'Results', 'Public'],
      auth: 'public',
      params: examParams,
      response:
        'ResultStats: {revision, publishedAt, candidates, mean, sd, meanMarks, sdMarks, max, min, histogram:[{from,to,count}], shifts:[{shift,n,mean,sd,meanMarks,sdMarks}], overall:{mean,sd,meanMarks,sdMarks}, cutoffs:[{deptId,postId,postTitle,selected,lastSelectedRank,lastSelectedNormalisedX100}]}',
      handler: async (c) => {
        const out = await svc.stats((c.params as { examId: string }).examId);
        return out.kind === 'ok' ? sendJson(c, 200, out.body, { 'cache-control': 'public, max-age=5' }) : notYetPublished(c, out.publishAt);
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/results/lookup',
      summary: 'Look up a result by roll number and date of birth (public)',
      description:
        'A revision is visible iff it is READY and the exam clock has reached its announced minute; this is evaluated on every request, nothing flips at the minute. ' +
        'Before it: 425 {code:"NOT_YET_PUBLISHED", publishAt} and no result data at all. After it: the candidate\'s document from the highest visible revision, ' +
        'with the history of earlier visible revisions (reason, marks, rank, per-candidate change) and the explanation of what changed. ' +
        'Unknown roll number and wrong date of birth give the identical 404 (constant-time comparison). Rate limited per IP; repeated wrong proofs lock the roll number for a while. ' +
        'Served from Redis or an in-process cache. Concurrent cold misses for the same visible revision set share indexed database reads. Works with scoring, results, cards and payments stopped.',
      tags: ['Lookup', 'Results', 'Public'],
      auth: 'public',
      params: examParams,
      body: z.object({ rollNo, dob }),
      response: 'LookupBody: {rollNo,name,revision,publishedAt,kind,keyVersion,specVersion,marks,rank,selection,revisions[],explain,sheet:{available}}',
      handler: async (c) => {
        const b = c.body as { rollNo: string; dob: string };
        return resultReply(c, await svc.lookupPublic((c.params as { examId: string }).examId, normaliseRoll(b.rollNo), checkedDob(b.dob), c.req.ip ?? 'unknown'));
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/results/me',
      summary: 'My result (candidate)',
      description: 'The same document as the public lookup for the signed-in candidate (the token subject is the proof of identity; only their own roll number is ever read). 425 before the announced minute.',
      tags: ['Lookup', 'Results'],
      auth: ['candidate'],
      params: examParams,
      handler: async (c) => resultReply(c, await svc.lookupCandidate((c.params as { examId: string }).examId, c.principal!.sub)),
    }),

    /* -------------------------------------------------------------- timeline (helpdesk) */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/timeline/me',
      summary: 'My timeline (candidate)',
      description: 'Everything that happened to my application, fee, seat, admit card, answer sheet, objections and result, oldest first, in plain language.',
      tags: ['Lookup', 'Timeline'],
      auth: ['candidate'],
      params: examParams,
      query: z.object({ limit: z.coerce.number().int().min(1).max(1000).default(300) }),
      handler: async (c) => {
        const exam = (c.params as { examId: string }).examId;
        c.res.setHeader('cache-control', 'no-store');
        const cand = await candidateById(pool, exam, c.principal!.sub);
        const entries = await visibleTimeline(svc, exam, c.principal!.sub, cand?.rollNo ?? null, (c.query as { limit: number }).limit);
        return { rollNo: cand?.rollNo ?? null, count: entries.length, entries };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/timeline/:rollNo',
      summary: 'Timeline of one candidate for the helpdesk',
      description:
        'The helpdesk view for "where is my admit card" and "why did my marks change": the candidate\'s timeline (name masked as V*** T***, no date of birth, phone or e-mail) ' +
        'plus an `answers` section with a plain-language summary of the current admit card state and, once a result is visible, the marks-change explanation. ' +
        'Nothing about a result is shown before its announced minute, not even to staff.',
      tags: ['Lookup', 'Timeline', 'Helpdesk'],
      auth: ['helpdesk'],
      params: z.object({ examId, rollNo }),
      query: z.object({ limit: z.coerce.number().int().min(1).max(1000).default(300) }),
      handler: async (c) => {
        const p = c.params as { examId: string; rollNo: string };
        const roll = normaliseRoll(p.rollNo);
        const cand = await candidateByRoll(pool, p.examId, roll);
        if (!cand) throw notFound('unknown roll number');
        const [entries, card, versions, docs] = await Promise.all([
          visibleTimeline(svc, p.examId, cand.candidateId, roll, (c.query as { limit: number }).limit),
          cardOfCandidate(pool, p.examId, cand.candidateId),
          cardVersionsOf(pool, p.examId, cand.candidateId),
          svc.visibleDocs(p.examId, roll),
        ]);
        const status = await svc.status(p.examId);
        return {
          rollNo: roll,
          candidate: { candidateId: cand.candidateId, name: maskName(cand.name) },
          // accessibility needs are the candidate's own business: the helpdesk sees where the card is, not why a seat was chosen
          card: withoutAccommodations(buildCardStatus(p.examId, card.view, card.run, 'full')),
          result: { state: status.state, revision: status.revision ?? null },
          answers: {
            whereIsMyAdmitCard: explainCard(card.view, versions, card.run),
            whyDidMyMarksChange: status.state === 'LIVE' ? (explainMarksChange(docs) ?? 'No result is recorded for this candidate in the published revision.') : 'Results are not published yet.',
          },
          count: entries.length,
          entries,
        };
      },
    }),

    /* -------------------------------------------------------------- operations */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/readmodel/status',
      summary: 'Read-model status',
      description: 'Per-projection counts, last applied message per consumer, result revision states (READY / received / count / visible) and card run progress.',
      tags: ['Lookup', 'Operations'],
      auth: ['results_officer'],
      params: examParams,
      handler: async (c) => readmodelStatus(svc, (c.params as { examId: string }).examId),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/readmodel/checksum',
      summary: 'Read-model checksum',
      description:
        'Digest over cards_current, card_versions, result_revisions metadata and result_rows (count + digest per revision). It depends only on WHICH events were applied, ' +
        'not on their order or timing, so a rebuild from history must reproduce it exactly. Purely derived tables (result_revision_stats, the statistics behind /results/stats) ' +
        'are listed under `derived` and are NOT part of the checksum; the invariants endpoint (LOOK-8) recomputes them from the rows.',
      tags: ['Lookup', 'Operations'],
      auth: ['results_officer'],
      params: examParams,
      handler: async (c) => {
        const exam = (c.params as { examId: string }).examId;
        return { examId: exam, ...(await snapshotChecksum(svc, exam)) };
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/readmodel/rebuild',
      summary: 'Rebuild the read model from history (admin)',
      description:
        'In ONE transaction: delete every projection of the exam, replay the ledger (GET /api/v1/history/events, paginated) through the same projection functions the live consumers use, ' +
        'and compute the checksum. Lookups keep being served from the old state until the commit, and from the complete new state after it; a half-built gate is never visible. ' +
        'Running it twice, or after live operation, yields the identical checksum. Nothing is announced during the replay.',
      tags: ['Lookup', 'Operations'],
      auth: ['admin'],
      params: examParams,
      handler: async (c) => {
        const exam = (c.params as { examId: string }).examId;
        const before = await snapshotChecksum(svc, exam);
        const r = await rebuildExam(pool, { qrSecret: ctx.cfg.qrSecret, redis: null, log: ctx.log }, exam, ledgerSource(exam, ctx.cfg.serviceToken));
        svc.gate.invalidate(exam);
        return { examId: exam, replayed: r.replayed, byType: r.byType, checksum: r.checksum, checksumBefore: before.checksum, unchanged: before.checksum === r.checksum, pages: r.pages, durationMs: r.durationMs, parts: r.parts, derived: r.derived };
      },
    }),
    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Lookup self-check (LOOK-1 .. LOOK-7)',
      tags: ['Internal'],
      auth: 'service',
      params: examParams,
      handler: async (c) => lookupInvariants(svc, (c.params as { examId: string }).examId),
    }),
  ];
}

async function snapshotChecksum(svc: LookupService, examId: string) {
  const c = await svc.d.pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await computeChecksum(c, examId);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

const withoutAccommodations = <T extends { accommodations?: unknown }>(card: T): Omit<T, 'accommodations'> => {
  const { accommodations: _hidden, ...rest } = card;
  return rest;
};

/** Timeline of a candidate; exam-wide "result published" entries only count once their revision is actually visible. */
async function visibleTimeline(svc: LookupService, examId: string, candidateId: string, roll: string | null, limit: number) {
  const keys = [candidateId, EXAM_WIDE, ...(roll ? [rollKey(roll)] : [])];
  const [rows, g] = await Promise.all([timelineRows(svc.d.pool, examId, keys, limit), svc.gateNow(examId)]);
  const visible = new Set(g.vis.map((v) => v.revision));
  return enrichTimeline(rows.filter((r) => r.kind !== 'RESULT_PUBLISHED' || visible.has(r.detail.revision))).map((r) => ({ at: r.at, kind: r.kind, title: r.title, detail: r.detail, traceId: r.traceId }));
}
