import { z } from 'zod';
import { defineEvent, EventRegistry } from './registry';

/* ------------------------------------------------------------------ shared shapes */
const Shift = z.number().int().min(1).max(9);
const Needs = z.object({ groundFloor: z.boolean(), scribe: z.boolean() });
const PhotoRef = z.object({ key: z.string(), version: z.number().int(), sha256: z.string() });
const SeatRef = z.object({ centreId: z.string(), shift: Shift, seatNo: z.number().int() });
const batch = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });
const candidateIds = (p: { items: Array<{ candidateId: string }> }) => p.items.map((i) => i.candidateId);

export const CandidateRecord = z.object({
  candidateId: z.string(),
  rollNo: z.string(),
  name: z.string(),
  dob: z.string(), // YYYY-MM-DD
  phone: z.string(),
  email: z.string(),
  category: z.string(),
  needs: Needs,
  districtPrefs: z.array(z.string()).min(1).max(3),
  postPrefs: z.array(z.string()),
  submittedAt: z.string(),
  photo: PhotoRef,
  waived: z.boolean(),
});
export type CandidateRecord = z.infer<typeof CandidateRecord>;

export const ShiftInfo = z.object({
  id: Shift,
  label: z.string(),
  date: z.string(),
  startTime: z.string(),
  endTime: z.string(),
});

/** Explains, per candidate, why marks differ from the previous key / normalisation. */
export const Explain = z.object({
  prev: z.object({ keyVersion: z.number().int(), specVersion: z.number().int(), rawX100: z.number().int(), normalisedX100: z.number().int() }),
  rawDeltaX100: z.number().int(),
  normalisedDeltaX100: z.number().int(),
  reasons: z.array(
    z.object({
      q: z.number().int(),
      kind: z.enum(['ANSWER_CHANGED', 'ALTERNATE_ACCEPTED', 'DROPPED']),
      before: z.string(),
      after: z.string(),
      yourAnswer: z.string(),
      deltaX100: z.number().int(),
    }),
  ),
  normalisation: z
    .object({
      shift: Shift,
      prevShiftMean: z.number(),
      prevShiftSd: z.number(),
      shiftMean: z.number(),
      shiftSd: z.number(),
      prevOverallMean: z.number(),
      prevOverallSd: z.number(),
      overallMean: z.number(),
      overallSd: z.number(),
    })
    .nullable(),
});
export type Explain = z.infer<typeof Explain>;

export const MarkItem = z.object({
  candidateId: z.string(),
  rollNo: z.string(),
  shift: Shift,
  sheetId: z.string(),
  imageKey: z.string(),
  imageSha256: z.string(),
  rawX100: z.number().int(),
  correct: z.number().int(),
  wrong: z.number().int(),
  blank: z.number().int(),
  bonus: z.number().int(),
  normalisedX100: z.number().int(),
  explain: Explain.nullable(),
});
export type MarkItem = z.infer<typeof MarkItem>;

const SelectionRef = z.object({ deptId: z.string(), postId: z.string(), postTitle: z.string() });
export const ResultRow = z.object({
  candidateId: z.string(),
  rollNo: z.string(),
  name: z.string(),
  shift: Shift,
  rank: z.number().int(),
  position: z.number().int(),
  normalisedX100: z.number().int(),
  rawX100: z.number().int(),
  correct: z.number().int(),
  wrong: z.number().int(),
  blank: z.number().int(),
  sheetId: z.string(),
  imageKey: z.string(),
  keyVersion: z.number().int(),
  specVersion: z.number().int(),
  selection: SelectionRef.nullable(),
  change: z
    .object({
      prevRevision: z.number().int(),
      prevRank: z.number().int().nullable(),
      prevNormalisedX100: z.number().int().nullable(),
      prevSelection: SelectionRef.nullable(),
    })
    .nullable(),
  explain: Explain.nullable(),
});
export type ResultRow = z.infer<typeof ResultRow>;

/* ------------------------------------------------------------------ card.issued: versioned */
const CardIssuedItemV1 = z.object({
  candidateId: z.string(),
  rollNo: z.string(),
  version: z.number().int(),
  token: z.string(),
  objectKey: z.string(),
  centre: z.string(),
  shift: Shift,
  seatNo: z.number().int(),
  issuedAt: z.string(),
});
const CardIssuedItemV2 = z.object({
  candidateId: z.string(),
  rollNo: z.string(),
  version: z.number().int(),
  token: z.string(),
  objectKey: z.string(),
  runId: z.string().nullable(),
  centre: z.object({ id: z.string(), name: z.string(), district: z.string(), address: z.string() }),
  shift: ShiftInfo,
  seatNo: z.number().int(),
  accommodations: Needs,
  photoVersion: z.number().int(),
  urgent: z.boolean(),
  issuedAt: z.string(),
});
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/* ------------------------------------------------------------------ catalogue */
export const eventTable = {
  /* ---- exams & applications */
  'exam.created': defineEvent({
    type: 'exam.created',
    producer: 'applications',
    description: 'A new exam cycle exists. Every service creates its exam-scoped state from this event.',
    schema: z.object({
      name: z.string(),
      shortName: z.string(),
      year: z.number().int(),
      shifts: z.array(ShiftInfo).min(1),
      applicationOpensAt: z.string(),
      applicationClosesAt: z.string(),
      feePaise: z.number().int(),
      objectionFeePaise: z.number().int(),
      questionsPerShift: z.number().int(),
      options: z.array(z.string()),
      marking: z.object({ correct: z.number().int(), wrong: z.number().int(), blank: z.number().int() }),
    }),
  }),
  'application.submitted': defineEvent({
    type: 'application.submitted',
    producer: 'applications',
    description: 'A candidate submitted an application and now owes the fee (or claims a waiver).',
    schema: z.object({
      candidateId: z.string(),
      rollNo: z.string(),
      name: z.string(),
      submittedAt: z.string(),
      waiverClaim: z.object({ category: z.string(), certificateNo: z.string() }).nullable(),
    }),
    subjects: (p) => [p.candidateId],
  }),
  'application.completed': defineEvent({
    type: 'application.completed',
    producer: 'applications',
    description: 'Application is complete (fee paid or waived). Carries everything downstream services need about the candidate.',
    schema: batch(CandidateRecord),
    bulk: true,
    subjects: candidateIds,
  }),
  'application.photo_updated': defineEvent({
    type: 'application.photo_updated',
    producer: 'applications',
    description: 'A candidate replaced their photo; any admit card built from the old photo must be replaced.',
    schema: z.object({ candidateId: z.string(), rollNo: z.string(), photo: PhotoRef, updatedAt: z.string() }),
    subjects: (p) => [p.candidateId],
  }),
  'application.withdrawn': defineEvent({
    type: 'application.withdrawn',
    producer: 'applications',
    description: 'An application was withdrawn or disqualified; its seat and admit card must be released.',
    schema: z.object({ candidateId: z.string(), rollNo: z.string(), reason: z.string() }),
    subjects: (p) => [p.candidateId],
  }),

  /* ---- payments */
  'payment.captured': defineEvent({
    type: 'payment.captured',
    producer: 'payments',
    description: 'Money was captured for an intent. Emitted exactly once per intent.',
    schema: z.object({
      intentId: z.string(),
      purpose: z.enum(['EXAM_FEE', 'OBJECTION_FEE']),
      candidateId: z.string(),
      refId: z.string().nullable(),
      amountPaise: z.number().int(),
      gatewayRef: z.string(),
      capturedAt: z.string(),
    }),
    subjects: (p) => [p.candidateId],
  }),
  'payment.waived': defineEvent({
    type: 'payment.waived',
    producer: 'payments',
    description: 'The exam fee was waived for an eligible applicant.',
    schema: z.object({ candidateId: z.string(), reason: z.string(), policyVersion: z.number().int(), waivedAt: z.string() }),
    subjects: (p) => [p.candidateId],
  }),
  'payment.failed': defineEvent({
    type: 'payment.failed',
    producer: 'payments',
    description: 'The gateway reported a definitive failure for an intent; the candidate may start a new attempt.',
    schema: z.object({ intentId: z.string(), candidateId: z.string(), purpose: z.enum(['EXAM_FEE', 'OBJECTION_FEE']), reason: z.string() }),
    subjects: (p) => [p.candidateId],
  }),
  'payment.refunded': defineEvent({
    type: 'payment.refunded',
    producer: 'payments',
    description: 'A refund was issued. Emitted exactly once per refund reference.',
    schema: z.object({
      refundRef: z.string(),
      candidateId: z.string(),
      refId: z.string().nullable(),
      reason: z.enum(['OBJECTION_UPHELD', 'DUPLICATE_CHARGE']),
      amountPaise: z.number().int(),
      gatewayRef: z.string(),
      refundedAt: z.string(),
    }),
    subjects: (p) => [p.candidateId],
  }),
  'payment.disputed': defineEvent({
    type: 'payment.disputed',
    producer: 'payments',
    description: 'Callback and status query disagree in a way that cannot be resolved automatically; finance must review.',
    schema: z.object({ intentId: z.string(), candidateId: z.string(), detail: z.string() }),
    subjects: (p) => [p.candidateId],
  }),

  /* ---- allocation */
  'centre.upserted': defineEvent({
    type: 'centre.upserted',
    producer: 'allocation',
    description: 'Centres were created or changed (capacity, status).',
    bulk: true,
    schema: batch(
      z.object({
        centreId: z.string(),
        name: z.string(),
        district: z.string(),
        address: z.string(),
        seatsPerShift: z.number().int(),
        groundSeats: z.number().int(),
        scribeSlots: z.number().int(),
        status: z.enum(['ACTIVE', 'CANCELLED']),
      }),
    ),
  }),
  'seat.assigned': defineEvent({
    type: 'seat.assigned',
    producer: 'allocation',
    description: 'Candidates hold a seat (new or moved). assignmentVersion increases on every move.',
    bulk: true,
    schema: z.object({
      runId: z.string(),
      kind: z.enum(['FULL', 'TOPUP', 'CANCEL_MOVE', 'MANUAL']),
      items: z.array(
        z.object({
          candidateId: z.string(),
          rollNo: z.string(),
          centreId: z.string(),
          shift: Shift,
          seatNo: z.number().int(),
          ground: z.boolean(),
          scribe: z.boolean(),
          assignmentVersion: z.number().int(),
          fallback: z.boolean(),
          previous: SeatRef.nullable(),
        }),
      ),
    }),
    subjects: candidateIds,
  }),
  'seat.released': defineEvent({
    type: 'seat.released',
    producer: 'allocation',
    description: 'A seat was freed (withdrawal, or the candidate could not be re-seated after a centre cancellation / full replacement).',
    bulk: true,
    schema: batch(
      z.object({
        candidateId: z.string(),
        rollNo: z.string(),
        centreId: z.string(),
        shift: Shift,
        seatNo: z.number().int(),
        reason: z.string(),
        /** version of the released assignment: a consumer ignores a release older than the assignment it holds (reordering) */
        assignmentVersion: z.number().int().optional(),
      }),
    ),
    subjects: candidateIds,
  }),
  'centre.cancelled': defineEvent({
    type: 'centre.cancelled',
    producer: 'allocation',
    description: 'A centre cancelled; its candidates are being moved by a CANCEL_MOVE operation.',
    schema: z.object({ centreId: z.string(), reason: z.string(), operationId: z.string(), affected: z.number().int() }),
  }),
  'allocation.run_completed': defineEvent({
    type: 'allocation.run_completed',
    producer: 'allocation',
    description: 'An allocation operation finished. Digests make runs comparable: same input => same output digest.',
    schema: z.object({
      runId: z.string(),
      kind: z.enum(['FULL', 'TOPUP', 'CANCEL_MOVE']),
      seed: z.string(),
      inputDigest: z.string(),
      outputDigest: z.string(),
      assigned: z.number().int(),
      unallocated: z.number().int(),
      fallbackCount: z.number().int(),
      moved: z.number().int(),
      durationMs: z.number().int(),
    }),
  }),

  /* ---- admit cards */
  'card.queued': defineEvent({
    type: 'card.queued',
    producer: 'admitcards',
    description: 'Cards are waiting for generation; ordinal is the candidate position in the run (for "where is mine").',
    bulk: true,
    schema: z.object({ runId: z.string(), items: z.array(z.object({ candidateId: z.string(), rollNo: z.string(), ordinal: z.number().int() })) }),
    subjects: candidateIds,
  }),
  'card.issued': defineEvent({
    type: 'card.issued',
    producer: 'admitcards',
    description: 'Admit cards were generated and stored. v2 carries structured centre and shift (v1: plain strings).',
    current: 2,
    bulk: true,
    schema: batch(CardIssuedItemV2),
    history: { 1: batch(CardIssuedItemV1) },
    upcast: {
      1: (p: z.infer<ReturnType<typeof batch<typeof CardIssuedItemV1>>>) => ({
        items: p.items.map((i) => ({
          candidateId: i.candidateId,
          rollNo: i.rollNo,
          version: i.version,
          token: i.token,
          objectKey: i.objectKey,
          runId: null,
          centre: { id: slug(i.centre), name: i.centre, district: '', address: '' },
          shift: { id: i.shift, label: `Shift ${i.shift}`, date: '', startTime: '', endTime: '' },
          seatNo: i.seatNo,
          accommodations: { groundFloor: false, scribe: false },
          photoVersion: 0,
          urgent: false,
          issuedAt: i.issuedAt,
        })),
      }),
    },
    downcast: {
      2: (p: z.infer<ReturnType<typeof batch<typeof CardIssuedItemV2>>>) => ({
        items: p.items.map((i) => ({
          candidateId: i.candidateId,
          rollNo: i.rollNo,
          version: i.version,
          token: i.token,
          objectKey: i.objectKey,
          centre: i.centre.name,
          shift: i.shift.id,
          seatNo: i.seatNo,
          issuedAt: i.issuedAt,
        })),
      }),
    },
    subjects: candidateIds,
  }),
  'card.invalidated': defineEvent({
    type: 'card.invalidated',
    producer: 'admitcards',
    description: 'A card version is no longer valid (replaced or withdrawn). Its QR code must show invalid everywhere.',
    bulk: true,
    schema: batch(
      z.object({
        candidateId: z.string(),
        rollNo: z.string(),
        version: z.number().int(),
        token: z.string(),
        reason: z.enum(['SEAT_CHANGED', 'PHOTO_UPDATED', 'WITHDRAWN', 'REISSUED']),
        invalidatedAt: z.string(),
      }),
    ),
    subjects: candidateIds,
  }),
  'cards.run_progress': defineEvent({
    type: 'cards.run_progress',
    producer: 'admitcards',
    description: 'Throttled progress of a bulk card run (lookup shows "your card is N-th in the queue").',
    schema: z.object({
      runId: z.string(),
      total: z.number().int(),
      done: z.number().int(),
      failed: z.number().int(),
      ratePerSec: z.number(),
      state: z.enum(['RUNNING', 'COMPLETED']),
    }),
  }),
  'cards.run_completed': defineEvent({
    type: 'cards.run_completed',
    producer: 'admitcards',
    description: 'Every candidate of the run has a valid card.',
    schema: z.object({ runId: z.string(), total: z.number().int(), done: z.number().int(), failed: z.number().int(), durationMs: z.number().int() }),
  }),

  /* ---- scanning */
  'batch.completed': defineEvent({
    type: 'batch.completed',
    producer: 'scanning',
    description: 'A hub batch has every declared sheet stored.',
    schema: z.object({ hubId: z.string(), batchId: z.string(), expected: z.number().int(), stored: z.number().int(), duplicatesIgnored: z.number().int() }),
  }),
  /*
   * sheet.* events (producer: scanning) - how a consumer (scoring) must read them
   * ----------------------------------------------------------------------------
   * Every sheet.read / sheet.flagged / sheet.cleared / sheet.voided of one sheet (same sheetId) carries `rev`: a
   * per-sheet revision that only ever increases and is shared by those four types. Events can arrive duplicated, late
   * or out of order, so a consumer keeps the highest `rev` it has applied per sheet and ignores anything lower:
   *   - the reading (responses, shift, imageSha256...) is the sheet.read with the highest rev;
   *   - sheet.flagged / sheet.cleared are ONE register: the one with the highest rev decides "flagged" vs "clear",
   *     independently of the reading (a sheet can be read first and flagged right after, or flagged before it is read);
   *   - sheet.voided is final;
   *   - a sheet is scorable only while it has a reading AND its flag register is not "flagged" AND it is not voided.
   * The same sheetId may be announced by sheet.read again with a higher rev: when a reviewer replaces the working image
   * (keep SECOND), or when the candidate became known after the sheet was read (late seat allocation). Upsert by sheetId.
   * `rev` is optional in the schema only so that events written before it existed still validate; without it fall back
   * to arrival order. sheet.unreadable / sheet.corrupt do not carry it (they never make a sheet scorable).
   */
  'sheet.read': defineEvent({
    type: 'sheet.read',
    producer: 'scanning',
    description:
      'A sheet was decoded by machine or transcribed by a human. Source of truth for scoring. `rev` (optional) is the per-sheet revision shared with sheet.flagged/cleared/voided: apply an event only if its rev is higher than the last one applied for that sheet.',
    schema: z.object({
      sheetId: z.string(),
      candidateId: z.string(),
      rollNo: z.string(),
      /** the shift printed on the sheet (the paper that was answered); allocation may differ - scanning records the mismatch */
      shift: Shift,
      responses: z.string(),
      imageKey: z.string(),
      imageSha256: z.string(),
      readBy: z.enum(['OMR', 'HUMAN']),
      hubId: z.string(),
      reviewId: z.string().nullable(),
      /**
       * Per-sheet event revision, shared by sheet.read / sheet.flagged / sheet.cleared / sheet.voided (see the note above):
       * strictly increases with every announcement about this sheet. Apply an event only when `rev` is higher than the
       * last one applied for the same sheetId; absent (older producers / replays) means "use arrival order".
       */
      rev: z.number().int().optional(),
    }),
    subjects: (p) => [p.candidateId],
  }),
  'sheet.unreadable': defineEvent({
    type: 'sheet.unreadable',
    producer: 'scanning',
    description: 'Machine reading failed; the sheet is in the human review queue.',
    schema: z.object({ sheetId: z.string(), rollNo: z.string(), reviewId: z.string(), reason: z.string() }),
  }),
  'sheet.corrupt': defineEvent({
    type: 'sheet.corrupt',
    producer: 'scanning',
    description: 'The uploaded bytes are not a valid image; quarantined and a rescan is requested.',
    schema: z.object({ sheetId: z.string(), rollNo: z.string(), hubId: z.string(), batchId: z.string(), reason: z.string(), imageKey: z.string() }),
  }),
  'sheet.flagged': defineEvent({
    type: 'sheet.flagged',
    producer: 'scanning',
    description: 'A sheet must not be scored until a human decides (absent candidate, conflicting upload...).',
    schema: z.object({
      sheetId: z.string(),
      candidateId: z.string(),
      rollNo: z.string(),
      reason: z.enum(['ABSENT_CONFLICT', 'CONFLICTING_UPLOAD', 'NOT_ALLOCATED']),
      detail: z.string(),
      /** per-sheet revision, see the note above sheet.read; the highest rev among flagged/cleared decides whether the sheet is flagged */
      rev: z.number().int().optional(),
    }),
    subjects: (p) => [p.candidateId],
  }),
  'sheet.cleared': defineEvent({
    type: 'sheet.cleared',
    producer: 'scanning',
    description: 'A flag was resolved in favour of the sheet; it may be scored again.',
    /** `rev`: per-sheet revision, see the note above sheet.read */
    schema: z.object({ sheetId: z.string(), candidateId: z.string(), rollNo: z.string(), rev: z.number().int().optional() }),
    subjects: (p) => [p.candidateId],
  }),
  'sheet.voided': defineEvent({
    type: 'sheet.voided',
    producer: 'scanning',
    description: 'A sheet is permanently excluded from scoring.',
    /** `rev`: per-sheet revision, see the note above sheet.read */
    schema: z.object({ sheetId: z.string(), candidateId: z.string(), rollNo: z.string(), reason: z.string(), rev: z.number().int().optional() }),
    subjects: (p) => [p.candidateId],
  }),
  'attendance.recorded': defineEvent({
    type: 'attendance.recorded',
    producer: 'scanning',
    description: 'Effective attendance changed. Last write wins by recordedAt (device time), not by arrival.',
    bulk: true,
    schema: z.object({
      centreId: z.string(),
      items: z.array(z.object({ candidateId: z.string(), rollNo: z.string(), shift: Shift, status: z.enum(['PRESENT', 'ABSENT']), recordedAt: z.string() })),
    }),
    subjects: candidateIds,
  }),

  /* ---- keys & objections */
  'key.version_published': defineEvent({
    type: 'key.version_published',
    producer: 'keys',
    description:
      'A full answer key set (all shifts) became available. answers[q-1] is the accepted options joined ("B", "AC") or "!" for a dropped question.',
    schema: z.object({
      version: z.number().int(),
      status: z.enum(['PROVISIONAL', 'REVISED']),
      basedOn: z.number().int().nullable(),
      shifts: z.record(z.string(), z.array(z.string())),
      changes: z.array(z.object({ shift: Shift, q: z.number().int(), before: z.string(), after: z.string() })),
      reason: z.string(),
      publishedAt: z.string(),
    }),
  }),
  'key.finalised': defineEvent({
    type: 'key.finalised',
    producer: 'keys',
    description: 'This key version is final: results may be published against it and no further revision is expected.',
    schema: z.object({ version: z.number().int(), finalisedAt: z.string() }),
  }),
  'objection.batch_submitted': defineEvent({
    type: 'objection.batch_submitted',
    producer: 'keys',
    description: 'A candidate filed objections to N questions and owes N x objection fee.',
    schema: z.object({
      batchId: z.string(),
      candidateId: z.string(),
      rollNo: z.string(),
      shift: Shift,
      questions: z.array(z.number().int()),
      amountPaise: z.number().int(),
    }),
    subjects: (p) => [p.candidateId],
  }),
  'objection.filed': defineEvent({
    type: 'objection.filed',
    producer: 'keys',
    description: 'Objection fees were paid; the objections are now open for expert review.',
    bulk: true,
    schema: z.object({
      batchId: z.string(),
      items: z.array(z.object({ objectionId: z.string(), candidateId: z.string(), rollNo: z.string(), shift: Shift, q: z.number().int(), claimed: z.string() })),
    }),
    subjects: candidateIds,
  }),
  'objection.decided': defineEvent({
    type: 'objection.decided',
    producer: 'keys',
    description: 'Objections were decided against a key version. An upheld objection earns exactly one refund.',
    bulk: true,
    schema: z.object({
      keyVersion: z.number().int(),
      items: z.array(
        z.object({
          objectionId: z.string(),
          batchId: z.string(),
          candidateId: z.string(),
          shift: Shift,
          q: z.number().int(),
          upheld: z.boolean(),
          refundPaise: z.number().int(),
          note: z.string(),
        }),
      ),
    }),
    subjects: candidateIds,
  }),

  /* ---- scoring */
  'rescore.started': defineEvent({
    type: 'rescore.started',
    producer: 'scoring',
    description: 'Scoring against a key version started (initial or because the key changed).',
    schema: z.object({ runId: z.string(), keyVersion: z.number().int(), total: z.number().int(), reason: z.string() }),
  }),
  'rescore.completed': defineEvent({
    type: 'rescore.completed',
    producer: 'scoring',
    description: 'Every eligible sheet has a score for the key version.',
    schema: z.object({ runId: z.string(), keyVersion: z.number().int(), scored: z.number().int(), durationMs: z.number().int() }),
  }),
  'norm.completed': defineEvent({
    type: 'norm.completed',
    producer: 'scoring',
    description: 'A normalisation run finished for (key version, normalisation spec version).',
    schema: z.object({
      normRunId: z.string(),
      keyVersion: z.number().int(),
      specVersion: z.number().int(),
      final: z.boolean(),
      inputDigest: z.string(),
      eligible: z.number().int(),
      stats: z.object({
        overall: z.object({ n: z.number().int(), mean: z.number(), sd: z.number() }),
        shifts: z.record(z.string(), z.object({ n: z.number().int(), mean: z.number(), sd: z.number() })),
      }),
    }),
  }),
  'marks.published': defineEvent({
    type: 'marks.published',
    producer: 'scoring',
    description: 'Per-candidate marks for a normalisation run. Every mark names its sheet image, key version and spec version.',
    bulk: true,
    schema: z.object({ normRunId: z.string(), keyVersion: z.number().int(), specVersion: z.number().int(), final: z.boolean(), items: z.array(MarkItem) }),
    subjects: candidateIds,
  }),

  /* ---- departments */
  'post.defined': defineEvent({
    type: 'post.defined',
    producer: 'departments',
    description: 'Posts (vacancies) of a department.',
    bulk: true,
    schema: batch(z.object({ postId: z.string(), deptId: z.string(), deptName: z.string(), title: z.string(), vacancies: z.number().int() })),
  }),

  /* ---- results */
  'result.revision_staged': defineEvent({
    type: 'result.revision_staged',
    producer: 'results',
    description: 'A numbered result revision was computed and sealed. It is invisible until publishAt.',
    schema: z.object({
      revision: z.number().int(),
      previousRevision: z.number().int().nullable(),
      kind: z.enum(['INITIAL', 'CORRECTION']),
      publishAt: z.string(),
      normRunId: z.string(),
      keyVersion: z.number().int(),
      specVersion: z.number().int(),
      count: z.number().int(),
      digest: z.string(),
      reason: z.string(),
      changedCount: z.number().int(),
    }),
  }),
  'result.rows': defineEvent({
    type: 'result.rows',
    producer: 'results',
    description: 'A page of rows of a staged revision (merit rank, marks, selection, explanation).',
    bulk: true,
    schema: z.object({ revision: z.number().int(), page: z.number().int(), items: z.array(ResultRow) }),
    subjects: candidateIds,
  }),
  'result.published': defineEvent({
    type: 'result.published',
    producer: 'results',
    description: 'A revision went live. Emitted at the announced minute; lookups flip on the time itself, not on this event.',
    schema: z.object({
      revision: z.number().int(),
      kind: z.enum(['INITIAL', 'CORRECTION']),
      publishAt: z.string(),
      publishedAt: z.string(),
      count: z.number().int(),
      digest: z.string(),
      reason: z.string(),
      changedCount: z.number().int(),
    }),
  }),
  'result.revision_withdrawn': defineEvent({
    type: 'result.revision_withdrawn',
    producer: 'results',
    description: 'A staged (never published) revision was withdrawn; it must never become visible.',
    schema: z.object({ revision: z.number().int(), reason: z.string() }),
  }),
  'selection.revised': defineEvent({
    type: 'selection.revised',
    producer: 'results',
    description: 'Selected candidates of one department for a published revision, with the delta against the previous revision.',
    schema: z.object({
      revision: z.number().int(),
      deptId: z.string(),
      kind: z.enum(['INITIAL', 'REVISION']),
      reason: z.string(),
      digest: z.string(),
      /** exam-clock instant the revision was recorded as published (same value as result.published.publishedAt); optional addition by results/departments */
      publishedAt: z.string().optional(),
      posts: z.array(
        z.object({
          postId: z.string(),
          title: z.string(),
          vacancies: z.number().int(),
          selected: z.array(z.object({ rollNo: z.string(), candidateId: z.string(), name: z.string(), rank: z.number().int(), normalisedX100: z.number().int() })),
          added: z.array(z.string()),
          removed: z.array(z.string()),
        }),
      ),
    }),
  }),

  /* ---- lookup / notifications / ops */
  'lookup.revision_ready': defineEvent({
    type: 'lookup.revision_ready',
    producer: 'lookup',
    description: 'The read model holds every row of a staged revision and can serve it at publishAt.',
    schema: z.object({ revision: z.number().int(), count: z.number().int(), digest: z.string() }),
  }),
  'campaign.completed': defineEvent({
    type: 'campaign.completed',
    producer: 'notifications',
    description: 'Every target of a notification campaign was reached on at least one channel.',
    schema: z.object({
      campaignId: z.string(),
      kind: z.string(),
      targets: z.number().int(),
      byChannel: z.record(z.string(), z.number().int()),
      fallbacks: z.number().int(),
      durationMs: z.number().int(),
    }),
  }),
  'ops.alert': defineEvent({
    type: 'ops.alert',
    producer: 'any',
    description: 'Somebody must look at this (corrupt sheet, DLQ growth, payment dispute, capacity shortfall...).',
    schema: z.object({
      kind: z.string(),
      severity: z.enum(['info', 'warning', 'critical']),
      service: z.string(),
      subject: z.string(),
      message: z.string(),
      ref: z.record(z.string(), z.unknown()).default({}),
    }),
  }),
} as const;

export const registry = new EventRegistry(eventTable);
export const EVENTS = eventTable;
export type EventType = keyof typeof eventTable;
export type PayloadOf<T extends EventType> = z.infer<(typeof eventTable)[T]['schema']>;
export type PayloadInput<T extends EventType> = z.input<(typeof eventTable)[T]['schema']>;
