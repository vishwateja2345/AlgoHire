/* What each platform queue is for. Mirrors libs/contracts/src/queues.ts (the web workspace cannot import it): the live depths,
   rates and consumers always come from the API; this table only adds the declared prefetch and a sentence of explanation. */
import type { StageId } from './stages';
import { WORKER_OF } from './stages';

export interface QueueMeta {
  name: string;
  owner: string;
  kind: 'events' | 'jobs';
  /** consumers hold at most this many unacknowledged messages each */
  prefetch: number;
  priority?: boolean;
  /** an event queue whose consumers run in the worker deployment (heavy work that scales on its own) */
  worker?: boolean;
  stage: StageId | null;
  what: string;
}

const q = (name: string, owner: string, kind: QueueMeta['kind'], prefetch: number, stage: StageId | null, what: string, priority = false, worker = false): QueueMeta => ({ name, owner, kind, prefetch, stage, what, priority, worker });

/** In pipeline order, heavy job queues before the event queues of the same stage. */
export const QUEUE_META: QueueMeta[] = [
  q('q.applications.payments', 'applications', 'events', 20, 'fees', 'Marks applications complete when the fee is captured or waived.'),
  q('jobs.payments.verify', 'payments', 'jobs', 10, 'fees', 'Asks the gateway for the authoritative status of a payment.'),
  q('jobs.payments.refund', 'payments', 'jobs', 10, 'fees', 'Executes one refund; safe to repeat because it is keyed by its reference.'),
  q('q.payments.inputs', 'payments', 'events', 20, 'fees', 'Opens fee obligations, waivers and refunds.'),
  q('jobs.allocation.run', 'allocation', 'jobs', 1, 'allocation', 'Full, top-up and cancel-and-move allocation operations.'),
  q('q.allocation.inputs', 'allocation', 'events', 10, 'allocation', 'Allocation keeps its own copy of eligible applicants.'),
  q('jobs.cards.plan', 'admitcards', 'jobs', 1, 'cards', 'Plans a bulk card run into chunks.'),
  q('jobs.cards.render', 'admitcards', 'jobs', 2, 'cards', 'Renders admit card PDFs; a reissued card overtakes bulk chunks.', true),
  q('q.admitcards.inputs', 'admitcards', 'events', 10, 'cards', 'Candidate data, photo changes and seat changes for cards.'),
  q('q.lookup.cards', 'lookup', 'events', 20, 'cards', 'Admit card status and QR verification read model.'),
  q('q.legacy.cards', 'legacy-consumer', 'events', 10, 'cards', 'Fixture: an old build that only understands card.issued v1.'),
  q('q.scanning.inputs', 'scanning', 'events', 10, 'exam', 'Roll number to candidate, centre and shift map used to validate attendance and sheets.'),
  q('jobs.scan.read', 'scanning', 'jobs', 4, 'scanning', 'Decodes one uploaded sheet image (OMR).'),
  q('q.keys.inputs', 'keys', 'events', 20, 'scoring', 'Objection fee confirmations and the roll number to shift map objections need.'),
  q('q.scoring.keys', 'scoring', 'events', 1, 'scoring', 'Key versions, handled in order; starts the re-score.'),
  q('q.scoring.sheets', 'scoring', 'events', 20, 'scoring', 'Sheets to score; scoring workers scale on this queue.', false, true),
  q('q.scoring.results', 'scoring', 'events', 5, 'scoring', 'Which normalisation runs results staged or published.'),
  q('jobs.scoring.rescore', 'scoring', 'jobs', 1, 'scoring', 'Scores a chunk of sheets against a key version.'),
  q('jobs.scoring.normalise', 'scoring', 'jobs', 1, 'scoring', 'Computes normalised marks for a run.'),
  q('jobs.results.stage', 'results', 'jobs', 1, 'results', 'Computes and stages (seals) a result revision.'),
  q('q.results.inputs', 'results', 'events', 10, 'results', 'Marks, candidates and posts used to build merit lists.'),
  q('q.lookup.results', 'lookup', 'events', 10, 'results', 'Result lookup read model; staged results stay sealed until the minute.'),
  q('q.lookup.timeline', 'lookup', 'events', 20, null, 'Per-candidate timeline for the helpdesk.'),
  q('jobs.notify.plan', 'notifications', 'jobs', 1, 'notifications', 'Expands a campaign into per-candidate sends.'),
  q('jobs.notify.sms', 'notifications', 'jobs', 50, 'notifications', 'Sends through the SMS vendor, rate limited to its cap.', true),
  q('jobs.notify.whatsapp', 'notifications', 'jobs', 50, 'notifications', 'Sends through WhatsApp.', true),
  q('q.notifications.inputs', 'notifications', 'events', 20, 'notifications', 'Contacts and triggers for candidate notifications and operator alerts.'),
  q('q.notifications.results', 'notifications', 'events', 10, 'notifications', 'Result campaign targets and the publication trigger.'),
  q('q.departments.inputs', 'departments', 'events', 10, 'departments', 'Selection lists to deliver to departments.'),
  q('q.ledger.all', 'ledger', 'events', 100, null, 'Every event of every version: the append-only history.'),
];

const BY_NAME = new Map(QUEUE_META.map((m) => [m.name, m]));
export const queueMeta = (name: string): QueueMeta | undefined => BY_NAME.get(name);

/** `jobs.cards.render.retry.2` / `.dlq` -> `jobs.cards.render` */
export const mainQueueOf = (name: string): string => name.replace(/\.dlq$/, '').replace(/\.retry\.\d+$/, '');

/** The deployment that consumes a queue: job queues (and the sheet-scoring queue) run on the owner's worker deployment, other event queues on the owner service. */
export function consumerOf(m: QueueMeta): string {
  if (m.kind === 'jobs' || m.worker) return Object.entries(WORKER_OF).find(([, svc]) => svc === m.owner)?.[0] ?? m.owner;
  return m.owner;
}
