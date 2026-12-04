import { QUEUES } from '@ph/contracts';
import type { Envelope } from '@ph/contracts';
import type { Tx } from '@ph/kernel';
import { applyCardEvent } from './cards';
import type { Apply, ApplyOpts, ProjectionDeps } from './common';
import { applyCandidates, applyCentres, applyExam } from './candidates';
import { applyResultEvent } from './results';
import { applyTimeline } from './timeline';

export interface Projection {
  name: string;
  types: readonly string[];
  apply: Apply;
}

const projection = (name: string, types: readonly string[], apply: Apply): Projection => ({ name, types, apply });

export const PROJECTIONS = {
  exams: projection('exams', ['exam.created'], applyExam),
  candidates: projection('candidates', ['application.completed'], applyCandidates),
  centres: projection('centres', ['centre.upserted'], applyCentres),
  cards: projection('cards', ['card.queued', 'card.issued', 'card.invalidated', 'cards.run_progress', 'cards.run_completed'], applyCardEvent),
  results: projection('results', ['result.revision_staged', 'result.rows', 'result.published', 'result.revision_withdrawn'], applyResultEvent),
  timeline: projection('timeline', [...(QUEUES.lookupTimeline.bindings as string[])], applyTimeline),
} as const;

/** Which projections each queue feeds. The same event type can feed several (card.issued: cards + timeline). */
export const QUEUE_PROJECTIONS: Record<string, Projection[]> = {
  [QUEUES.lookupCards.name]: [PROJECTIONS.cards, PROJECTIONS.centres],
  [QUEUES.lookupResults.name]: [PROJECTIONS.exams, PROJECTIONS.candidates, PROJECTIONS.results],
  [QUEUES.lookupTimeline.name]: [PROJECTIONS.timeline],
};

/** Applies one event to the projections of a queue: THE function live consumers call. */
export async function applyForQueue(queue: string, db: Tx, deps: ProjectionDeps, env: Envelope, opts: ApplyOpts): Promise<void> {
  for (const p of QUEUE_PROJECTIONS[queue] ?? []) if (p.types.includes(env.type)) await p.apply(db, deps, env, opts);
}

/** Every event type any lookup queue binds (the types a rebuild asks the ledger for). */
export const REPLAY_TYPES: string[] = [...new Set(Object.values(QUEUE_PROJECTIONS).flat().flatMap((p) => p.types))].sort();

/**
 * Applies one event to every projection that consumes its type, exactly as the three live queues would together: THE function
 * a rebuild calls. Because both paths dispatch through QUEUE_PROJECTIONS, replay and live processing cannot drift apart.
 */
export async function applyEverywhere(db: Tx, deps: ProjectionDeps, env: Envelope, opts: ApplyOpts): Promise<void> {
  for (const queue of Object.keys(QUEUE_PROJECTIONS)) await applyForQueue(queue, db, deps, env, opts);
}
