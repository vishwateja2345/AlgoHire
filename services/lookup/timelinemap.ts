/**
 * Event -> timeline entries, as a pure function. One entry per (event, candidate, kind): batch events that mention a
 * candidate several times (objections) are folded into one entry, so (source event id, candidate, kind) is a natural
 * idempotency key. Candidate key: the candidate uuid, 'roll:<rollNo>' when the event only carries a roll number
 * (resolved at read time, so projecting never depends on another projection), or '*' for exam-wide entries.
 */
export interface TimelineEntry {
  candidateId: string;
  at: Date;
  kind: string;
  title: string;
  detail: Record<string, unknown>;
}

export interface TimelineSource {
  id: string;
  type: string;
  occurredAt: string;
  payload: any;
}

export const EXAM_WIDE = '*';
export const rollKey = (rollNo: string): string => `roll:${rollNo}`;

const money = (paise: number): string => `₹${(paise / 100).toFixed(2)}`;
const REASONS: Record<string, string> = {
  SEAT_CHANGED: 'seat changed',
  PHOTO_UPDATED: 'photo updated',
  WITHDRAWN: 'application withdrawn',
  REISSUED: 're-issued',
  OBJECTION_UPHELD: 'objection upheld',
  DUPLICATE_CHARGE: 'duplicate charge',
  ABSENT_CONFLICT: 'marked absent but a sheet was uploaded',
  CONFLICTING_UPLOAD: 'conflicting uploads',
  NOT_ALLOCATED: 'roll number not allocated to this centre',
};
const why = (r: string): string => REASONS[r] ?? r.toLowerCase().replace(/_/g, ' ');

function when(s: unknown, fallback: Date): Date {
  const d = typeof s === 'string' ? new Date(s) : fallback;
  return Number.isNaN(d.getTime()) ? fallback : d;
}

export function mapTimeline(ev: TimelineSource, centreName: (centreId: string) => string): TimelineEntry[] {
  const occurred = new Date(ev.occurredAt);
  const p = ev.payload;
  const one = (candidateId: string, at: Date, kind: string, title: string, detail: Record<string, unknown> = {}): TimelineEntry[] => [{ candidateId, at, kind, title, detail }];

  switch (ev.type) {
    case 'application.submitted':
      return one(p.candidateId, when(p.submittedAt, occurred), 'APPLICATION_SUBMITTED', p.waiverClaim ? 'Application submitted (fee waiver claimed)' : 'Application submitted', {
        rollNo: p.rollNo,
        waiverClaim: p.waiverClaim ? { category: p.waiverClaim.category } : null,
      });
    case 'application.completed':
      return p.items.map((i: any) => ({
        candidateId: i.candidateId,
        at: occurred,
        kind: 'APPLICATION_COMPLETED',
        title: i.waived ? 'Application completed (fee waived)' : 'Application completed (fee paid)',
        detail: { rollNo: i.rollNo, waived: i.waived },
      }));
    case 'payment.captured': {
      const what = p.purpose === 'EXAM_FEE' ? 'Exam fee' : 'Objection fee';
      return one(p.candidateId, when(p.capturedAt, occurred), 'PAYMENT_CAPTURED', `${what} of ${money(p.amountPaise)} received`, { intentId: p.intentId, purpose: p.purpose, amountPaise: p.amountPaise, refId: p.refId });
    }
    case 'payment.waived':
      return one(p.candidateId, when(p.waivedAt, occurred), 'PAYMENT_WAIVED', `Exam fee waived (${p.reason})`, { reason: p.reason, policyVersion: p.policyVersion });
    case 'payment.refunded':
      return one(p.candidateId, when(p.refundedAt, occurred), 'PAYMENT_REFUNDED', `Refund of ${money(p.amountPaise)} issued (${why(p.reason)})`, { refundRef: p.refundRef, amountPaise: p.amountPaise, reason: p.reason, refId: p.refId });
    case 'seat.assigned':
      return p.items.map((i: any): TimelineEntry => {
        const to = `${centreName(i.centreId)} (shift ${i.shift}, seat ${i.seatNo})`;
        const moved = i.previous !== null;
        const from = moved ? `${centreName(i.previous.centreId)} (shift ${i.previous.shift}, seat ${i.previous.seatNo})` : '';
        return {
          candidateId: i.candidateId,
          at: occurred,
          kind: moved ? 'SEAT_MOVED' : 'SEAT_ASSIGNED',
          title: moved ? `Seat moved from ${from} to ${to}` : `Seat assigned: ${to}`,
          detail: { centreId: i.centreId, shift: i.shift, seatNo: i.seatNo, assignmentVersion: i.assignmentVersion, run: p.kind, fallback: i.fallback, previous: i.previous },
        };
      });
    case 'card.issued':
      return p.items.map((i: any): TimelineEntry => {
        const place = i.centre.district ? `${i.centre.name}, ${i.centre.district}` : i.centre.name;
        const slot = i.shift.date ? `${i.shift.label} (${i.shift.date} ${i.shift.startTime})` : i.shift.label;
        return {
          candidateId: i.candidateId,
          at: when(i.issuedAt, occurred),
          kind: 'CARD_ISSUED',
          title: `Admit card v${i.version} issued – ${place}, ${slot}, seat ${i.seatNo}`,
          detail: { version: i.version, centre: { id: i.centre.id, name: i.centre.name, district: i.centre.district }, shift: { label: i.shift.label, date: i.shift.date, startTime: i.shift.startTime }, seatNo: i.seatNo, urgent: i.urgent },
        };
      });
    case 'card.invalidated':
      return p.items.map((i: any) => ({
        candidateId: i.candidateId,
        at: when(i.invalidatedAt, occurred),
        kind: 'CARD_INVALIDATED',
        title: `Admit card v${i.version} invalidated – ${why(i.reason)}`,
        detail: { version: i.version, reason: i.reason },
      }));
    case 'attendance.recorded':
      return p.items.map((i: any) => ({
        candidateId: i.candidateId,
        at: when(i.recordedAt, occurred),
        kind: 'ATTENDANCE',
        title: `Marked ${i.status} at ${centreName(p.centreId)} (shift ${i.shift})`,
        detail: { centreId: p.centreId, shift: i.shift, status: i.status },
      }));
    case 'sheet.read':
      return one(p.candidateId, occurred, 'SHEET_READ', `Answer sheet received and ${p.readBy === 'OMR' ? 'read by machine' : 'transcribed by a human reviewer'}`, { sheetId: p.sheetId, shift: p.shift, readBy: p.readBy, hubId: p.hubId });
    case 'sheet.flagged':
      return one(p.candidateId, occurred, 'SHEET_FLAGGED', `Answer sheet held for review: ${why(p.reason)}`, { sheetId: p.sheetId, reason: p.reason, detail: p.detail });
    case 'sheet.cleared':
      return one(p.candidateId, occurred, 'SHEET_CLEARED', 'The hold on the answer sheet was released; it will be scored', { sheetId: p.sheetId });
    case 'sheet.voided':
      return one(p.candidateId, occurred, 'SHEET_VOIDED', `Answer sheet excluded from scoring: ${p.reason}`, { sheetId: p.sheetId, reason: p.reason });
    case 'sheet.unreadable':
      return one(rollKey(p.rollNo), occurred, 'SHEET_UNREADABLE', 'Answer sheet could not be read by machine; sent for human review', { sheetId: p.sheetId, reviewId: p.reviewId, reason: p.reason });
    case 'objection.filed': {
      const by = new Map<string, any[]>();
      for (const i of p.items) by.set(i.candidateId, [...(by.get(i.candidateId) ?? []), i]);
      return [...by.entries()].map(([candidateId, items]): TimelineEntry => {
        const qs = items.map((i) => i.q).sort((a: number, b: number) => a - b);
        return { candidateId, at: occurred, kind: 'OBJECTION_FILED', title: `Objection filed for ${qs.length} question${qs.length === 1 ? '' : 's'}: ${qs.map((q: number) => `Q${q}`).join(', ')}`, detail: { batchId: p.batchId, questions: qs } };
      });
    }
    case 'objection.decided': {
      const by = new Map<string, any[]>();
      for (const i of p.items) by.set(i.candidateId, [...(by.get(i.candidateId) ?? []), i]);
      return [...by.entries()].map(([candidateId, items]): TimelineEntry => {
        const sorted = [...items].sort((a, b) => a.q - b.q);
        const refund = sorted.reduce((s: number, i: any) => s + i.refundPaise, 0);
        const text = sorted.map((i: any) => `Q${i.q} ${i.upheld ? 'upheld' : 'rejected'}`).join(', ');
        return {
          candidateId,
          at: occurred,
          kind: 'OBJECTION_DECIDED',
          title: `Objections decided against key v${p.keyVersion}: ${text}${refund > 0 ? `; refund ${money(refund)}` : ''}`,
          detail: { keyVersion: p.keyVersion, decisions: sorted.map((i: any) => ({ q: i.q, upheld: i.upheld, refundPaise: i.refundPaise, note: i.note })) },
        };
      });
    }
    case 'result.published':
      return one(EXAM_WIDE, when(p.publishedAt, occurred), 'RESULT_PUBLISHED', `Result revision ${p.revision} (${p.kind.toLowerCase()}) published: ${p.reason}`, {
        revision: p.revision,
        kind: p.kind,
        publishAt: p.publishAt,
        count: p.count,
        changedCount: p.changedCount,
        reason: p.reason,
      });
    default:
      return [];
  }
}
