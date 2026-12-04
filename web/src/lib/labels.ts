/*
 * Plain-language names for everything the platform calls by a technical name (services, workers, queues, events,
 * status codes). Screens show THESE. A technical name is shown only when an operator turns on "Show technical names"
 * (control room), as muted secondary text, never as the main label. Anything not listed falls back to `humanise`,
 * so a new queue or status still reads as words rather than as an identifier.
 */
import { useSyncExternalStore } from 'react';

/** 'AWAITING_PAYMENT' -> 'Awaiting payment'; 'payment.captured' -> 'Payment captured'; 'jobs.cards.render' -> 'Cards render'. */
export function humanise(code: string | null | undefined): string {
  if (!code) return '';
  const words = String(code)
    .replace(/^(q|jobs)\./, '')
    .replace(/[._:-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/* ------------------------------------------------------------------ components */
export const SERVICE_LABEL: Record<string, string> = {
  gateway: 'Web gateway',
  identity: 'Sign-in and accounts',
  applications: 'Applications',
  payments: 'Payments',
  allocation: 'Seat allocation',
  admitcards: 'Admit cards',
  scanning: 'Answer-sheet scanning',
  keys: 'Answer keys and objections',
  scoring: 'Scoring',
  results: 'Result publication',
  lookup: 'Result and admit-card lookup',
  notifications: 'SMS and WhatsApp messages',
  departments: 'Department notifications',
  ledger: 'History and audit trail',
  'payment-gateway': 'Payment gateway (simulator)',
  'sms-vendor': 'SMS vendor (simulator)',
  'whatsapp-vendor': 'WhatsApp vendor (simulator)',
  'scan-hub': 'Scanning hub (simulator)',
  'department-endpoint': 'Department server (simulator)',
  'legacy-consumer': 'Older system on the previous message format (simulator)',
  'payments-worker': 'Payments (background work)',
  'allocation-worker': 'Seat allocation (background work)',
  'cards-worker': 'Admit card generation (background work)',
  'scan-worker': 'Answer-sheet reading (background work)',
  'scoring-worker': 'Scoring (background work)',
  'results-worker': 'Result preparation (background work)',
  'notify-worker': 'Message sending (background work)',
  'dispatch-worker': 'Department delivery (background work)',
  seed: 'Demo data loader',
};

export function serviceLabel(name: string): string {
  if (SERVICE_LABEL[name]) return SERVICE_LABEL[name]!;
  const base = name.replace(/[-_](worker|api)$/, '');
  if (SERVICE_LABEL[base]) return `${SERVICE_LABEL[base]} (${/worker$/.test(name) ? 'background work' : 'front end'})`;
  return humanise(name);
}

/* ------------------------------------------------------------------ work queues */
export const QUEUE_LABEL: Record<string, string> = {
  'q.applications.payments': 'Fee payments reaching applications',
  'q.payments.inputs': 'Payment requests and exam set-up',
  'q.allocation.inputs': 'Applications and withdrawals for seat allocation',
  'q.admitcards.inputs': 'Seat and photo changes for admit cards',
  'q.scanning.inputs': 'Exam and seat updates for scanning',
  'q.keys.inputs': 'Seats and payments for objections',
  'q.scoring.keys': 'Answer-key changes for scoring',
  'q.scoring.sheets': 'Scanned sheets for scoring',
  'q.scoring.results': 'Result notices for scoring',
  'q.results.inputs': 'Marks and applications for results',
  'q.lookup.cards': 'Admit-card updates for lookup',
  'q.lookup.results': 'Result rows for lookup',
  'q.lookup.timeline': 'Candidate history for lookup',
  'q.notifications.inputs': 'Events that trigger messages',
  'q.notifications.results': 'Result messages',
  'q.departments.inputs': 'Selection changes for departments',
  'q.ledger.all': 'Audit trail (every event)',
  'q.legacy.cards': 'Admit cards in the previous message format',
  'jobs.allocation.run': 'Seat allocation runs',
  'jobs.cards.plan': 'Admit card planning',
  'jobs.cards.render': 'Admit card generation',
  'jobs.scan.read': 'Reading answer sheets',
  'jobs.scoring.rescore': 'Re-scoring sheets',
  'jobs.scoring.normalise': 'Normalising marks',
  'jobs.payments.verify': 'Payment status checks',
  'jobs.payments.refund': 'Refunds',
  'jobs.notify.plan': 'Planning messages',
  'jobs.notify.sms': 'Sending SMS',
  'jobs.notify.whatsapp': 'Sending WhatsApp messages',
  'jobs.results.stage': 'Preparing the result list',
};

/** Handles retry tiers ('<queue>.retry.5s') and the failed-message queue ('<queue>.dlq' / '.dead'). */
export function queueLabel(name: string): string {
  const retry = /^(.*)\.retry\.([^.]+)$/.exec(name);
  if (retry) return `${queueLabel(retry[1]!)}: waiting to retry (${retry[2]})`;
  const dead = /^(.*)\.(dlq|dead|dead-letter)$/.exec(name);
  if (dead) return `${queueLabel(dead[1]!)}: failed messages`;
  return QUEUE_LABEL[name] ?? humanise(name);
}

/* ------------------------------------------------------------------ events */
export const EVENT_LABEL: Record<string, string> = {
  'exam.created': 'Examination created',
  'application.submitted': 'Application submitted',
  'application.completed': 'Application completed (fee paid)',
  'application.photo_updated': 'Photograph updated',
  'application.withdrawn': 'Application withdrawn',
  'payment.captured': 'Payment received',
  'payment.waived': 'Fee waived',
  'payment.failed': 'Payment failed',
  'payment.refunded': 'Refund issued',
  'payment.disputed': 'Payment disputed',
  'centre.upserted': 'Centre added or changed',
  'seat.assigned': 'Seat assigned',
  'seat.released': 'Seat released',
  'centre.cancelled': 'Centre cancelled',
  'allocation.run_completed': 'Seat allocation finished',
  'card.queued': 'Admit card queued',
  'card.issued': 'Admit card issued',
  'card.invalidated': 'Admit card replaced or withdrawn',
  'cards.run_progress': 'Admit card release progress',
  'cards.run_completed': 'Admit card release finished',
  'batch.completed': 'Scan batch completed',
  'sheet.read': 'Answer sheet read',
  'sheet.unreadable': 'Answer sheet unreadable',
  'sheet.corrupt': 'Answer-sheet image damaged',
  'sheet.flagged': 'Answer sheet held back',
  'sheet.cleared': 'Answer sheet released',
  'sheet.voided': 'Answer sheet voided',
  'attendance.recorded': 'Attendance recorded',
  'key.version_published': 'Answer-key version published',
  'key.finalised': 'Answer key finalised',
  'objection.batch_submitted': 'Objections submitted',
  'objection.filed': 'Objections filed (fee paid)',
  'objection.decided': 'Objections decided',
  'rescore.started': 'Re-scoring started',
  'rescore.completed': 'Re-scoring finished',
  'norm.completed': 'Normalisation finished',
  'marks.published': 'Marks ready',
  'post.defined': 'Post and vacancies set',
  'result.revision_staged': 'Result revision prepared',
  'result.rows': 'Result rows delivered',
  'result.published': 'Result published',
  'result.revision_withdrawn': 'Result revision withdrawn',
  'selection.revised': 'Selection list changed',
  'lookup.revision_ready': 'Result ready for public lookup',
  'campaign.completed': 'Message campaign finished',
  'ops.alert': 'Operator alert',
};
export const eventLabel = (type: string): string => EVENT_LABEL[type] ?? humanise(type);

/* ------------------------------------------------------------------ operator alerts */
export const ALERT_LABEL: Record<string, string> = {
  ACCESSIBILITY_SHORTFALL: 'Not enough accessible seats',
  CAPACITY_SHORTFALL: 'Not enough seats for every applicant',
  CARD_RENDER_FAILED: 'Admit cards could not be produced',
  NOTIFY_CAPACITY_SHORTFALL: 'Delivery window too short for the messages to send',
  LOOKUP_DIGEST_MISMATCH: 'Result look-up does not match the published list',
  RESULTS_CORRECTION_NEEDED: 'A published result may need a correction',
  RESULTS_KEY_CHANGED_AFTER_PUBLICATION: 'Answer key changed after results were published',
  RESULTS_MERIT_DROPPED: 'Merit list dropped',
  RESULTS_STAGING_WITHDRAWN: 'Result list withdrawn: preparation took too long',
  RESULTS_STALE_NORMALISATION: 'Normalised marks are out of date',
  FINAL_NORMALISATION_REFUSED: 'Final normalisation refused',
  MALFORMED_SHEET: 'An answer sheet could not be scored',
  NOTIFY_WITHDRAWAL_AFTER_PUBLISH: 'A result revision was withdrawn after publication',
  'payment.disputed': 'Payment needs a decision',
  'payment.duplicate_charge': 'Duplicate charge refunded',
  'payment.objection_amount_unexpected': 'Objection payment of an unexpected amount',
  'payment.orphan_callback': 'Payment confirmation for an unknown payment',
  'payment.refund_over_charge': 'Refund refused: larger than the charge',
  'payment.refund_rejected': 'Refund rejected by the bank',
};
export const alertLabel = (kind: string): string => ALERT_LABEL[kind] ?? EVENT_LABEL[kind] ?? humanise(kind);

/* ------------------------------------------------------------------ status codes */
const STATUS_LABEL: Record<string, string> = {
  // application
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  COMPLETE: 'Complete',
  WITHDRAWN: 'Withdrawn',
  // payments
  CREATED: 'Started',
  PENDING: 'Waiting for the bank',
  CAPTURED: 'Paid',
  WAIVED: 'Fee waived',
  DISPUTED: 'Under review',
  DUPLICATE: 'Duplicate (refunded)',
  FAILED: 'Failed',
  EXPIRED: 'Expired',
  CHARGE: 'Charge',
  REFUND: 'Refund',
  WAIVER: 'Waiver',
  EXAM_FEE: 'Examination fee',
  OBJECTION_FEE: 'Objection fee',
  // admit cards
  NOT_RELEASED: 'Not released yet',
  QUEUED: 'In the queue',
  GENERATING: 'Being generated',
  ISSUED: 'Issued',
  READY: 'Ready',
  REPLACED: 'Replaced by a newer card',
  VALID: 'Valid',
  SUPERSEDED: 'Replaced by a newer card',
  UNKNOWN: 'Not recognised',
  // objections and keys
  AWAITING_PAYMENT: 'Awaiting payment',
  FILED: 'Filed',
  UPHELD: 'Upheld',
  REJECTED: 'Not upheld',
  PROVISIONAL: 'Provisional',
  REVISED: 'Revised',
  FINAL: 'Final',
  // results
  NOT_ANNOUNCED: 'Not announced',
  ANNOUNCED: 'Announced',
  LIVE: 'Declared',
  STAGING: 'Being prepared',
  STAGED: 'Ready to publish',
  PUBLISHED: 'Published',
  // scanning and review
  RECEIVED: 'Received',
  READ: 'Read',
  UNREADABLE: 'Could not be read',
  CORRUPT: 'Damaged image',
  FLAGGED: 'Held for review',
  VOIDED: 'Voided',
  ABSENT_CONFLICT: 'Marked absent, but a sheet arrived',
  CONFLICTING_UPLOAD: 'Two different uploads',
  OPEN: 'Open',
  RESOLVED: 'Resolved',
  // runs and messages
  RUNNING: 'Running',
  DONE: 'Finished',
  SCORED: 'Scored',
  SENT: 'Sent',
  DELIVERED: 'Delivered',
  NO_RECEIPT: 'No delivery receipt',
  ESCALATED: 'Sent another way',
  SMS: 'SMS',
  WHATSAPP: 'WhatsApp',
  INAPP: 'In the portal',
  // desks: seat allocation, admit cards, payments, messages
  ACTIVE: 'Active',
  CANCELLED: 'Cancelled',
  COMPLETED: 'Finished',
  IN_PROGRESS: 'In progress',
  PLANNING: 'Planning',
  APPLIED: 'Applied',
  UNCHANGED: 'No change',
  PROCESSED: 'Processed',
  REACHED: 'Reached',
  MATCH: 'Matches',
  MISMATCH: 'Does not match',
  FULL: 'Full allocation',
  TOPUP: 'Top-up',
  CANCEL_MOVE: 'Centre cancellation',
  RELEASE: 'Release',
  HEAL: 'Repair',
  INFO: 'For information',
  WARNING: 'Needs attention',
  CRITICAL: 'Urgent',
};
export const statusLabel = (code: string | null | undefined): string => (code ? (STATUS_LABEL[code] ?? humanise(code)) : '');

/** One call for any kind of technical name. */
export function labelOf(kind: 'service' | 'queue' | 'event' | 'status', name: string): string {
  return kind === 'service' ? serviceLabel(name) : kind === 'queue' ? queueLabel(name) : kind === 'event' ? eventLabel(name) : statusLabel(name);
}

/* ------------------------------------------------------------------ the operator's "show technical names" switch */
const KEY = 'ph.technicalNames';
const listeners = new Set<() => void>();
let current = false;
try {
  current = localStorage.getItem(KEY) === '1';
} catch {
  /* private mode */
}
export function setTechnicalNames(on: boolean): void {
  current = on;
  try {
    localStorage.setItem(KEY, on ? '1' : '0');
  } catch {
    /* private mode */
  }
  listeners.forEach((l) => l());
}
/** `const [tech, setTech] = useTechnicalNames()`: shared by every component, persisted, off by default. */
export function useTechnicalNames(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    () => current,
    () => false,
  );
  return [on, setTechnicalNames];
}
