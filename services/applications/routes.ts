import { z } from 'zod';
import { DISTRICTS } from '@ph/contracts';
import { STREAMED, badRequest, created, forbidden, notFound, route, unavailable } from '@ph/kernel';
import type { Ctx, RouteDef, ServiceContext } from '@ph/kernel';
import { getMine, getPhotoRef, saveDraft, submit, uploadPhoto, withdraw } from './applications';
import { notInDemoMode } from './errors';
import { CreateExamBody } from './exam';
import type { CreateExamInput } from './exam';
import { createExam, examView, listExams, requireExam } from './exams';
import { invariants } from './invariants';
import { MAX_PHOTO_BYTES, PHOTO_BUCKET } from './photo';
import { DraftProfileSchema } from './profile';
import type { DraftProfileInput } from './profile';
import { EXPORT_MAX_LIMIT, exportPage, lookupByRollNo, summary } from './queries';
import { seedApplicants } from './seed';
import type { SeedRequest } from './seed';

/* ---------------------------------------------------------------- documentation schemas (responses) */
const ShiftSchema = z.object({ id: z.number().int(), label: z.string(), date: z.string(), startTime: z.string(), endTime: z.string() });
const ExamViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  shortName: z.string(),
  year: z.number().int(),
  examDate: z.string(),
  shifts: z.array(ShiftSchema),
  applicationOpensAt: z.string(),
  applicationClosesAt: z.string(),
  applicationStatus: z.enum(['NOT_OPEN', 'OPEN', 'CLOSED']).describe("computed on the exam's own (virtual) clock"),
  feePaise: z.number().int(),
  objectionFeePaise: z.number().int(),
  questionsPerShift: z.number().int(),
  options: z.array(z.string()),
  marking: z.object({ correct: z.number().int(), wrong: z.number().int(), blank: z.number().int() }),
  createdAt: z.string(),
  now: z.string().describe("the exam's clock right now"),
});
const PhotoSchema = z.object({ key: z.string().describe('object key in bucket `photos`'), version: z.number().int(), sha256: z.string() });
const StatusEnum = z.enum(['DRAFT', 'SUBMITTED', 'COMPLETE', 'WITHDRAWN']);
const FeeStatusEnum = z.enum(['PENDING', 'PAID', 'WAIVED', 'SEEDED']);
const ApplicationViewSchema = z.object({
  examId: z.string(),
  candidateId: z.string(),
  status: StatusEnum,
  rollNo: z.string().nullable(),
  feeStatus: FeeStatusEnum,
  waived: z.boolean(),
  feeDue: z.object({ amountPaise: z.number().int() }).nullable(),
  profile: z.record(z.string(), z.unknown()),
  photo: PhotoSchema.nullable(),
  submittedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  withdrawnAt: z.string().nullable(),
  withdrawReason: z.string().nullable(),
  applicationClosesAt: z.string(),
  window: z.object({ opensAt: z.string(), closesAt: z.string(), state: z.enum(['NOT_OPEN', 'OPEN', 'CLOSED']) }),
  profileEditable: z.boolean(),
});

const ExamParams = z.object({ examId: z.string().min(1).max(64) });

const DISTRICT_CODES = DISTRICTS.map((d) => d.code) as [string, ...string[]];
const MAX_SEED_COUNT = 2_000_000;
const MAX_INDEX = 2_000_000_000;
const SeedBody = z.object({
  count: z.number().int().min(1).max(MAX_SEED_COUNT).describe('How many applicants to create (chunks of 5,000 per transaction; 900,000 is supported)'),
  seed: z.string().min(1).max(100).optional().describe('Seed of the generator (default: the exam id). Same seed => same people'),
  startIndex: z.number().int().min(0).max(MAX_INDEX).optional().describe('Index of the first applicant (default 0). Applicant #i has candidate id uuidv5(`<examId>:cand:<i>`) and roll number i+1'),
  needsRate: z.number().min(0).max(1).optional().describe('Share of applicants with ground-floor / scribe needs (default 0.03)'),
  waiverRate: z.number().min(0).max(1).optional().describe('Share of applicants that are fee-waived (default 0.08)'),
  districts: z.array(z.enum(DISTRICT_CODES)).max(DISTRICT_CODES.length).optional().describe('Restrict district preferences to these codes (default: all 30)'),
});

/** `me` endpoints belong to a candidate; the candidate id is the token subject, so there is no way to name somebody else's. */
function me(c: Ctx): string {
  const p = c.principal!;
  if (p.role !== 'candidate') throw forbidden('this endpoint acts on the signed-in candidate; staff use the console endpoints');
  return p.sub;
}

const photoContentType = (key: string): string => (key.endsWith('.png') ? 'image/png' : 'image/jpeg');

/** The routes factory never touches `ctx` while building definitions (the OpenAPI generator may call it with a stub). */
export function routes(ctx: ServiceContext): RouteDef[] {
  const demoOnly = (): void => {
    if (!ctx.cfg.demoMode) throw notInDemoMode();
  };

  return [
    /* ------------------------------------------------------------ exams */
    route({
      method: 'post',
      path: '/api/v1/exams',
      summary: 'Create an exam cycle (admin)',
      description:
        'Creates the exam and announces it with `exam.created` in the same transaction: every other service builds its exam-scoped state from that event. ' +
        'Defaults: 3 shifts (S1 examDate 09:30-12:30, S2 14:30-17:30, S3 examDate+1 09:30-12:30, IST), 150 questions, options A-D, marking +100/-25/0 (hundredths), ' +
        'fee 50000 paise, objection fee 10000 paise, window open now (exam clock) .. closes at the end of the day (IST) 30 days before examDate. 409 `EXAM_EXISTS` if the id is taken.',
      tags: ['Exams'],
      auth: ['admin'],
      body: CreateExamBody,
      response: ExamViewSchema,
      handler: async (c) => created(await createExam(ctx, c.body as CreateExamInput)),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams',
      summary: 'List exams (newest first)',
      tags: ['Exams'],
      auth: 'public',
      query: z.object({ limit: z.coerce.number().int().min(1).max(1000).default(200) }),
      response: z.array(ExamViewSchema),
      handler: async (c) => {
        const { limit } = c.query as { limit: number };
        return (await listExams(ctx.pool, limit)).map((r) => examView(r, ctx.clock.nowMs(r.id)));
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId',
      summary: 'One exam with its schedule, fees and application window state',
      description: 'Includes `applicationStatus` (NOT_OPEN / OPEN / CLOSED) and `now`, both on the exam\'s own clock.',
      tags: ['Exams'],
      auth: 'public',
      params: ExamParams,
      response: ExamViewSchema,
      handler: async (c) => {
        const { examId } = c.params as { examId: string };
        return examView(await requireExam(ctx.pool, examId), ctx.clock.nowMs(examId));
      },
    }),

    /* ------------------------------------------------------------ the candidate's own application */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/applications/me',
      summary: "The signed-in candidate's application",
      description: 'Returns a DRAFT shell with an empty profile when nothing has been saved yet (a read never creates a row).',
      tags: ['Applications'],
      auth: ['candidate'],
      params: ExamParams,
      response: ApplicationViewSchema,
      handler: async (c) => getMine(ctx, (c.params as { examId: string }).examId, me(c)),
    }),
    route({
      method: 'put',
      path: '/api/v1/exams/:examId/applications/me',
      summary: 'Save the draft application profile',
      description:
        'Fields that are sent replace the stored ones, fields that are left out keep their value, `null` clears a field; a draft may be incomplete. ' +
        'Allowed only while the application is a DRAFT and the exam clock is before `applicationClosesAt` (409 `WINDOW_CLOSED`); after submission only the photo can change (409 `ALREADY_SUBMITTED`).',
      tags: ['Applications'],
      auth: ['candidate'],
      params: ExamParams,
      body: DraftProfileSchema,
      response: ApplicationViewSchema,
      handler: async (c) => saveDraft(ctx, (c.params as { examId: string }).examId, me(c), c.body as DraftProfileInput),
    }),
    route({
      method: 'put',
      path: '/api/v1/exams/:examId/applications/me/photo',
      summary: 'Upload / replace the passport photo',
      description:
        `Raw body: a PNG or JPEG of at most ${MAX_PHOTO_BYTES} bytes (type decided by magic bytes, not by Content-Type). Stored as bucket \`photos\`, key \`<examId>/<candidateId>/v<n>.<ext>\`; \`photo_version\` grows by one per new photo. ` +
        'If the application is SUBMITTED/COMPLETE the change is announced with `application.photo_updated` (admit cards are replaced). Allowed after the window closes, until the first shift starts. ' +
        'Uploading the bytes the application already has changes nothing (`unchanged: true`), so a retried upload is harmless.',
      tags: ['Applications'],
      auth: ['candidate'],
      params: ExamParams,
      rawBody: true,
      maxBodyBytes: MAX_PHOTO_BYTES,
      response: z.object({ photo: PhotoSchema, unchanged: z.boolean() }),
      handler: async (c) => {
        const out = await uploadPhoto(ctx, (c.params as { examId: string }).examId, me(c), c.raw);
        return { photo: out.photo, unchanged: out.unchanged };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/applications/me/photo',
      summary: "Download the signed-in candidate's own photo",
      description: 'Streams the current photo. There is deliberately no endpoint that returns anybody else\'s photo.',
      tags: ['Applications'],
      auth: ['candidate'],
      params: ExamParams,
      response: 'image/png or image/jpeg',
      handler: async (c) => {
        const ref = await getPhotoRef(ctx, (c.params as { examId: string }).examId, me(c));
        if (!ref) throw notFound('no photo uploaded yet', 'NO_PHOTO');
        const etag = `"${ref.sha256}"`;
        if (c.req.header('if-none-match') === etag) {
          c.res.status(304).end();
          return STREAMED;
        }
        let stream;
        try {
          stream = await ctx.store.stream(PHOTO_BUCKET, ref.key);
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === 'NoSuchKey' || code === 'NotFound') throw notFound('the photo object is not available', 'PHOTO_UNAVAILABLE');
          throw unavailable('photo storage is temporarily unavailable', 'STORAGE_UNAVAILABLE'); // an outage is not "no photo"
        }
        c.res.setHeader('content-type', photoContentType(ref.key));
        c.res.setHeader('cache-control', 'private, no-store');
        c.res.setHeader('etag', etag);
        c.res.setHeader('x-photo-version', String(ref.version));
        stream.on('error', () => c.res.destroy());
        stream.pipe(c.res);
        return STREAMED;
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/applications/me/submit',
      summary: 'Submit the application (idempotent)',
      description:
        'Validates the whole profile and the photo, takes the next roll number from the gap-free per-exam counter, sets SUBMITTED and emits `application.submitted` - all in one transaction. ' +
        'Repeating the call (double click, retry, concurrent requests) returns the same roll number and emits nothing more. 422 `PROFILE_INCOMPLETE` lists what is missing; 409 `WINDOW_CLOSED` after the close.',
      tags: ['Applications'],
      auth: ['candidate'],
      params: ExamParams,
      response: z.object({ rollNo: z.string(), status: z.enum(['SUBMITTED', 'COMPLETE']), feeDue: z.object({ amountPaise: z.number().int() }) }),
      handler: async (c) => submit(ctx, (c.params as { examId: string }).examId, me(c)),
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/applications/me/withdraw',
      summary: 'Withdraw my application',
      description: 'SUBMITTED/COMPLETE -> WITHDRAWN and `application.withdrawn` (seat and admit card are released). Idempotent. A draft has nothing to withdraw (422 `NOT_SUBMITTED`).',
      tags: ['Applications'],
      auth: ['candidate'],
      params: ExamParams,
      body: z.object({ reason: z.string().min(1).max(500).optional() }),
      response: z.object({ candidateId: z.string(), rollNo: z.string(), status: z.literal('WITHDRAWN'), reason: z.string().nullable(), alreadyWithdrawn: z.boolean() }),
      handler: async (c) => {
        const b = c.body as { reason?: string };
        return withdraw(ctx, (c.params as { examId: string }).examId, me(c), b.reason ?? 'withdrawn by the candidate');
      },
    }),

    /* ------------------------------------------------------------ staff */
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/applications/:candidateId/withdraw',
      summary: 'Withdraw / disqualify an application (controller)',
      description: 'Same effect as the candidate\'s own withdrawal: status WITHDRAWN and `application.withdrawn`. Idempotent. 404 for an unknown candidate.',
      tags: ['Applications'],
      auth: ['controller'],
      params: z.object({ examId: z.string().min(1).max(64), candidateId: z.string().min(1).max(100) }),
      body: z.object({ reason: z.string().min(3).max(500) }),
      response: z.object({ candidateId: z.string(), rollNo: z.string(), status: z.literal('WITHDRAWN'), reason: z.string().nullable(), alreadyWithdrawn: z.boolean() }),
      handler: async (c) => {
        const p = c.params as { examId: string; candidateId: string };
        return withdraw(ctx, p.examId, p.candidateId, (c.body as { reason: string }).reason);
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/applications/summary',
      summary: 'Application counts by status and fee status',
      tags: ['Applications'],
      auth: ['controller', 'helpdesk', 'results_officer'],
      params: ExamParams,
      handler: async (c) => summary(ctx, (c.params as { examId: string }).examId),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/applications/lookup',
      summary: 'Helpdesk lookup by roll number (masked)',
      description: 'Masked name (`V*** T***`) and phone, status and roll number. No date of birth, e-mail or photo.',
      tags: ['Applications'],
      auth: ['helpdesk'],
      params: ExamParams,
      query: z.object({ rollNo: z.string().min(4).max(20) }),
      response: z.object({ rollNo: z.string(), status: StatusEnum, feeStatus: FeeStatusEnum, name: z.string().nullable(), phone: z.string().nullable(), submittedAt: z.string().nullable() }),
      handler: async (c) => {
        const found = await lookupByRollNo(ctx, (c.params as { examId: string }).examId, (c.query as { rollNo: string }).rollNo);
        if (!found) throw notFound('no application with this roll number', 'ROLL_NO_NOT_FOUND');
        return found;
      },
    }),

    /* ------------------------------------------------------------ demo / test only */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/applications/export',
      summary: 'DEMO/TEST ONLY: paged export of every application with a roll number (admin, DEMO_MODE=true)',
      description:
        'Exists for the scenario runner and the load test, which verify rankings and drive result lookups independently of the other services. ' +
        '404 when DEMO_MODE is off. Keyset-paginated by roll number: pass the previous `nextCursor` as `cursor`; `nextCursor` is null on the last page. ' +
        `\`limit\` up to ${EXPORT_MAX_LIMIT}. Each page is an index range scan (no OFFSET), so it stays fast 900,000 rows deep. Drafts have no roll number and are not included.`,
      tags: ['Demo & test'],
      auth: ['admin'],
      params: ExamParams,
      query: z.object({
        cursor: z.string().max(32).optional().describe('Last roll number of the previous page (empty = from the start)'),
        limit: z.coerce.number().int().min(1).max(EXPORT_MAX_LIMIT).default(1000),
      }),
      response: z.object({
        items: z.array(
          z.object({
            candidateId: z.string(),
            rollNo: z.string(),
            name: z.string().nullable(),
            dob: z.string().nullable(),
            category: z.string().nullable(),
            needs: z.object({ groundFloor: z.boolean(), scribe: z.boolean() }),
            districtPrefs: z.array(z.string()),
            postPrefs: z.array(z.string()),
            submittedAt: z.string().nullable(),
            status: StatusEnum,
            feeStatus: FeeStatusEnum,
          }),
        ),
        nextCursor: z.string().nullable(),
      }),
      handler: async (c) => {
        demoOnly();
        const q = c.query as { cursor?: string; limit: number };
        return exportPage(ctx, (c.params as { examId: string }).examId, q.cursor || undefined, q.limit);
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/applications/seed',
      summary: 'DEMO/TEST ONLY: seed synthetic COMPLETE applicants (admin, DEMO_MODE=true)',
      description:
        'A backdoor that BYPASSES the payment flow: creates `count` applicants with status COMPLETE and fee_status SEEDED (no `application.submitted`, no payment), announced with `application.completed` batches of 500. ' +
        'Deterministic from `seed`; applicant #i always has candidate id uuidv5(`<examId>:cand:<i>`) and roll number SG26 + (i+1), so repeating a request inserts and announces nothing twice ' +
        '(the same (seed, startIndex, count) is a no-op). Roll numbers come from the index: a range that collides with real applications is refused (409 `ROLL_RANGE_IN_USE`), ' +
        'as is one that would leave a hole in the sequence (409 `ROLL_GAP`). Set-based inserts in chunks of 5,000 rows; 900,000 applicants are supported (minutes: send smaller slices if your client times out). 404 when DEMO_MODE is off.',
      tags: ['Demo & test'],
      auth: ['admin'],
      params: ExamParams,
      body: SeedBody,
      response: z.object({
        created: z.number().int(),
        skipped: z.number().int(),
        firstRollNo: z.string(),
        lastRollNo: z.string(),
        firstCandidateId: z.string(),
        lastCandidateId: z.string(),
        durationMs: z.number().int(),
      }),
      handler: async (c) => {
        demoOnly();
        const examId = (c.params as { examId: string }).examId;
        const b = c.body as z.infer<typeof SeedBody>;
        const startIndex = b.startIndex ?? 0;
        if (startIndex + b.count > MAX_INDEX) throw badRequest(`startIndex + count must not exceed ${MAX_INDEX}`);
        if (new Set(b.districts ?? []).size !== (b.districts ?? []).length) throw badRequest('districts must be distinct');
        const req: SeedRequest = { count: b.count, seed: b.seed ?? examId, startIndex, needsRate: b.needsRate ?? 0.03, waiverRate: b.waiverRate ?? 0.08, districts: b.districts ?? [] };
        return seedApplicants(ctx, examId, req);
      },
    }),

    /* ------------------------------------------------------------ internal */
    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Applications self-check',
      description:
        'APPS-1 roll numbers unique and gap-free; APPS-2 COMPLETE implies a settled fee; APPS-3 every completion announced exactly once (ledger vs outbox); ' +
        'APPS-4 submitted applications are whole; APPS-5 database guards installed.',
      tags: ['Internal'],
      auth: 'service',
      params: ExamParams,
      handler: async (c) => invariants(ctx, (c.params as { examId: string }).examId),
    }),
  ];
}
