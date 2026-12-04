/**
 * Reference model of one result revision, as PURE functions: the specification that the SQL appliers
 * (INSERT .. ON CONFLICT, the received-counter trigger and the conditional STAGING -> READY update) must mirror.
 * It exists so that "rows duplicated / reordered / arriving before the header, and the count reached exactly once"
 * can be checked quickly and exhaustively, and compared with the database implementation.
 */
export interface RevisionHeader {
  kind: 'INITIAL' | 'CORRECTION';
  publishAtMs: number;
  count: number;
  digest: string;
}

export interface RevisionModel {
  header: RevisionHeader | null;
  rolls: ReadonlySet<string>;
  withdrawn: boolean;
}

export type RevisionStatus = 'STAGING' | 'READY' | 'WITHDRAWN';

export const emptyRevision = (): RevisionModel => ({ header: null, rolls: new Set(), withdrawn: false });

/** The header is sealed: the first one seen stays (a second, identical one is a no-op). */
export const stage = (m: RevisionModel, h: RevisionHeader): RevisionModel => ({ ...m, header: m.header ?? h });

/** Rows are a set keyed by roll number: duplicates are free, and rows may arrive before the header. */
export const addRows = (m: RevisionModel, rolls: readonly string[]): RevisionModel => ({ ...m, rolls: new Set([...m.rolls, ...rolls]) });

export const withdraw = (m: RevisionModel): RevisionModel => ({ ...m, withdrawn: true });

/** WITHDRAWN is absorbing; READY needs the sealed header and exactly `count` distinct rows. */
export function statusOfRevision(m: RevisionModel): RevisionStatus {
  if (m.withdrawn) return 'WITHDRAWN';
  return m.header !== null && m.rolls.size === m.header.count ? 'READY' : 'STAGING';
}

export type RevisionEvent = { type: 'staged'; header: RevisionHeader } | { type: 'rows'; rolls: string[] } | { type: 'withdrawn' };

export function applyRevisionEvent(m: RevisionModel, e: RevisionEvent): RevisionModel {
  return e.type === 'staged' ? stage(m, e.header) : e.type === 'rows' ? addRows(m, e.rolls) : withdraw(m);
}

/** How many times the revision changed from not-READY to READY while the events were applied one by one. */
export function readyTransitions(events: readonly RevisionEvent[]): number {
  let m = emptyRevision();
  let n = 0;
  let was: RevisionStatus = 'STAGING';
  for (const e of events) {
    m = applyRevisionEvent(m, e);
    const now = statusOfRevision(m);
    if (now === 'READY' && was !== 'READY') n++;
    was = now;
  }
  return n;
}
