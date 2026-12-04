import type { PayloadInput } from '@ph/contracts';
import { emit } from '@ph/kernel';
import { EVENT_BATCH, chunked } from './common';
import type { Queryable } from './common';

type SeatAssigned = PayloadInput<'seat.assigned'>;
type SeatReleased = PayloadInput<'seat.released'>;

/** seat.assigned in batches of at most 500 candidates, inside the caller's transaction (transactional outbox). */
export async function emitSeatAssigned(db: Queryable, examId: string, runId: string, kind: SeatAssigned['kind'], items: SeatAssigned['items']): Promise<number> {
  const batches = chunked(items, EVENT_BATCH);
  for (const b of batches) await emit(db, { type: 'seat.assigned', examId, key: runId, payload: { runId, kind, items: b } });
  return batches.length;
}

export async function emitSeatReleased(db: Queryable, examId: string, runId: string, items: SeatReleased['items']): Promise<number> {
  const batches = chunked(items, EVENT_BATCH);
  for (const b of batches) await emit(db, { type: 'seat.released', examId, key: runId, payload: { items: b } });
  return batches.length;
}

export async function emitRunCompleted(db: Queryable, examId: string, payload: PayloadInput<'allocation.run_completed'>): Promise<void> {
  await emit(db, { type: 'allocation.run_completed', examId, key: payload.runId, payload });
}

export async function emitCentresUpserted(db: Queryable, examId: string, items: PayloadInput<'centre.upserted'>['items']): Promise<number> {
  const batches = chunked(items, EVENT_BATCH);
  for (const b of batches) await emit(db, { type: 'centre.upserted', examId, payload: { items: b } });
  return batches.length;
}

export async function emitAlert(db: Queryable, examId: string, a: { kind: string; severity: 'info' | 'warning' | 'critical'; subject?: string; message: string; ref?: Record<string, unknown> }): Promise<void> {
  await emit(db, { type: 'ops.alert', examId, payload: { kind: a.kind, severity: a.severity, service: 'allocation', subject: a.subject ?? examId, message: a.message, ref: a.ref ?? {} } });
}
