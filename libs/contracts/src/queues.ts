import { registry } from './events';

export interface QueueDef {
  name: string;
  owner: string;
  kind: 'events' | 'jobs';
  /** events queues: event types bound (all versions the registry knows, unless pinned). */
  bindings?: Array<string | { type: string; versions: number[] }>;
  /** Classic priority queue (0-9). Used where urgent work must overtake a bulk run. */
  priority?: boolean;
  prefetch: number;
  description: string;
}

export const RETRY = {
  /** Back-off tiers: a failed message waits in <queue>.retry.<i> (TTL) and is then redelivered. */
  tiersMs: [1_000, 5_000, 20_000, 60_000, 300_000],
  maxAttempts: 8,
};

const q = (d: QueueDef): QueueDef => d;

export const QUEUES = {
  /* ---------------------------------------------------------------- event queues */
  applicationsPayments: q({
    name: 'q.applications.payments',
    owner: 'applications',
    kind: 'events',
    bindings: ['payment.captured', 'payment.waived'],
    prefetch: 20,
    description: 'Marks applications complete when the fee is captured or waived.',
  }),
  paymentsInputs: q({
    name: 'q.payments.inputs',
    owner: 'payments',
    kind: 'events',
    bindings: ['exam.created', 'application.submitted', 'objection.batch_submitted', 'objection.decided'],
    prefetch: 20,
    description: 'Opens fee obligations, waivers and refunds.',
  }),
  allocationInputs: q({
    name: 'q.allocation.inputs',
    owner: 'allocation',
    kind: 'events',
    bindings: ['exam.created', 'application.completed', 'application.withdrawn'],
    prefetch: 10,
    description: 'Allocation keeps its own copy of eligible applicants.',
  }),
  admitcardsInputs: q({
    name: 'q.admitcards.inputs',
    owner: 'admitcards',
    kind: 'events',
    bindings: ['exam.created', 'application.completed', 'application.photo_updated', 'application.withdrawn', 'seat.assigned', 'seat.released', 'centre.upserted'],
    prefetch: 10,
    description: 'Admit card inputs: candidate data, photo changes, seat changes.',
  }),
  scanningInputs: q({
    name: 'q.scanning.inputs',
    owner: 'scanning',
    kind: 'events',
    bindings: ['exam.created', 'seat.assigned', 'seat.released'],
    prefetch: 10,
    description: 'Roll number to candidate/centre/shift map used to validate attendance and sheets.',
  }),
  keysInputs: q({
    name: 'q.keys.inputs',
    owner: 'keys',
    kind: 'events',
    bindings: ['exam.created', 'payment.captured', 'seat.assigned'],
    prefetch: 20,
    description: 'Objection fee confirmations and the roll number -> shift map objections need.',
  }),
  scoringKeys: q({
    name: 'q.scoring.keys',
    owner: 'scoring',
    kind: 'events',
    bindings: ['exam.created', 'key.version_published', 'key.finalised'],
    prefetch: 1,
    description: 'Key versions (ordered handling; starts the re-score saga).',
  }),
  scoringSheets: q({
    name: 'q.scoring.sheets',
    owner: 'scoring',
    kind: 'events',
    bindings: ['sheet.read', 'sheet.flagged', 'sheet.cleared', 'sheet.voided'],
    prefetch: 20,
    description: 'Sheets to score; scoring workers scale on this queue.',
  }),
  /** Added by the scoring service (optional addition): which normalisation runs results staged / published. */
  scoringResults: q({
    name: 'q.scoring.results',
    owner: 'scoring',
    kind: 'events',
    bindings: ['result.revision_staged', 'result.published'],
    prefetch: 5,
    description: 'Which normalisation runs results published: a candidate sees the normalised marks of a FINAL run only once it is published.',
  }),
  resultsInputs: q({
    name: 'q.results.inputs',
    owner: 'results',
    kind: 'events',
    bindings: ['exam.created', 'application.completed', 'post.defined', 'marks.published', 'norm.completed', 'key.version_published', 'key.finalised', 'lookup.revision_ready'],
    prefetch: 10,
    description: 'Marks, candidates and posts used to build merit lists.',
  }),
  lookupCards: q({
    name: 'q.lookup.cards',
    owner: 'lookup',
    kind: 'events',
    bindings: ['card.queued', 'card.issued', 'card.invalidated', 'cards.run_progress', 'cards.run_completed', 'centre.upserted'],
    prefetch: 20,
    description: 'Admit card status + QR verification read model.',
  }),
  lookupResults: q({
    name: 'q.lookup.results',
    owner: 'lookup',
    kind: 'events',
    bindings: ['exam.created', 'application.completed', 'result.revision_staged', 'result.rows', 'result.published', 'result.revision_withdrawn'],
    prefetch: 10,
    description: 'Result lookup read model (staged sealed until publishAt).',
  }),
  lookupTimeline: q({
    name: 'q.lookup.timeline',
    owner: 'lookup',
    kind: 'events',
    bindings: [
      'application.submitted', 'application.completed', 'payment.captured', 'payment.waived', 'payment.refunded', 'seat.assigned', 'card.issued',
      'card.invalidated', 'attendance.recorded', 'sheet.read', 'sheet.flagged', 'sheet.cleared', 'sheet.voided', 'sheet.unreadable', 'objection.filed',
      'objection.decided', 'result.published',
    ],
    prefetch: 20,
    description: 'Per-candidate timeline for the helpdesk ("where is my admit card", "why did my marks change").',
  }),
  notificationsInputs: q({
    name: 'q.notifications.inputs',
    owner: 'notifications',
    kind: 'events',
    bindings: ['exam.created', 'application.completed', 'card.issued', 'payment.refunded', 'ops.alert', 'seat.assigned'],
    prefetch: 20,
    description: 'Contacts and triggers for candidate notifications and operator alerts.',
  }),
  notificationsResults: q({
    name: 'q.notifications.results',
    owner: 'notifications',
    kind: 'events',
    bindings: ['result.rows', 'result.published', 'result.revision_withdrawn'],
    prefetch: 10,
    description: 'Result campaign targets and the publication trigger.',
  }),
  departmentsInputs: q({
    name: 'q.departments.inputs',
    owner: 'departments',
    kind: 'events',
    bindings: ['exam.created', 'selection.revised'],
    prefetch: 10,
    description: 'Selection lists to deliver to departments.',
  }),
  ledgerAll: q({
    name: 'q.ledger.all',
    owner: 'ledger',
    kind: 'events',
    bindings: ['#'],
    prefetch: 100,
    description: 'Every event of every version: the append-only history used for audit, trace and read-model rebuilds.',
  }),
  /** Fixture: an old build of a consumer that only understands card.issued v1 (scenario 17). */
  legacyCards: q({
    name: 'q.legacy.cards',
    owner: 'legacy-consumer',
    kind: 'events',
    bindings: [{ type: 'card.issued', versions: [1] }],
    prefetch: 10,
    description: 'Simulates a not-yet-upgraded consumer pinned to card.issued v1.',
  }),

  /* ---------------------------------------------------------------- job queues */
  jobsAllocation: q({ name: 'jobs.allocation.run', owner: 'allocation', kind: 'jobs', prefetch: 1, description: 'Full / top-up / cancel-move allocation operations.' }),
  jobsCardsPlan: q({ name: 'jobs.cards.plan', owner: 'admitcards', kind: 'jobs', prefetch: 1, description: 'Plans a bulk card run into chunks.' }),
  jobsCardsRender: q({
    name: 'jobs.cards.render',
    owner: 'admitcards',
    kind: 'jobs',
    priority: true,
    prefetch: 2,
    description: 'Renders admit card PDFs. Reissues use a higher priority than bulk chunks and overtake them.',
  }),
  jobsScan: q({ name: 'jobs.scan.read', owner: 'scanning', kind: 'jobs', prefetch: 4, description: 'Decode one uploaded sheet image (OMR).' }),
  jobsRescore: q({ name: 'jobs.scoring.rescore', owner: 'scoring', kind: 'jobs', prefetch: 1, description: 'Score a chunk of sheets against a key version.' }),
  jobsNormalise: q({ name: 'jobs.scoring.normalise', owner: 'scoring', kind: 'jobs', prefetch: 1, description: 'Compute normalised marks for a run.' }),
  jobsPaymentsVerify: q({ name: 'jobs.payments.verify', owner: 'payments', kind: 'jobs', prefetch: 10, description: 'Ask the gateway for the authoritative status of an intent.' }),
  jobsPaymentsRefund: q({ name: 'jobs.payments.refund', owner: 'payments', kind: 'jobs', prefetch: 10, description: 'Execute one refund (idempotent on its reference).' }),
  jobsNotifyPlan: q({ name: 'jobs.notify.plan', owner: 'notifications', kind: 'jobs', prefetch: 1, description: 'Expand a campaign into per-candidate sends.' }),
  jobsNotifySms: q({ name: 'jobs.notify.sms', owner: 'notifications', kind: 'jobs', priority: true, prefetch: 50, description: 'Send via the SMS vendor (rate limited to the vendor cap).' }),
  jobsNotifyWhatsapp: q({ name: 'jobs.notify.whatsapp', owner: 'notifications', kind: 'jobs', priority: true, prefetch: 50, description: 'Send via WhatsApp.' }),
  jobsResultsStage: q({ name: 'jobs.results.stage', owner: 'results', kind: 'jobs', prefetch: 1, description: 'Compute and stage a result revision.' }),
} as const satisfies Record<string, QueueDef>;

export type QueueKey = keyof typeof QUEUES;
export const ALL_QUEUES: QueueDef[] = Object.values(QUEUES);

/** Resolve the routing keys a queue binds (all known versions unless pinned). */
export function bindingKeys(def: QueueDef): string[] {
  if (def.kind !== 'events') return [];
  const keys: string[] = [];
  for (const b of def.bindings ?? []) {
    if (b === '#') {
      keys.push('#');
      continue;
    }
    const type = typeof b === 'string' ? b : b.type;
    const versions = typeof b === 'string' ? registry.versions(type) : b.versions;
    for (const v of versions) keys.push(registry.routingKey(type, v));
  }
  return keys;
}

export function queueByName(name: string): QueueDef {
  const d = ALL_QUEUES.find((x) => x.name === name);
  if (!d) throw new Error(`unknown queue ${name}`);
  return d;
}
