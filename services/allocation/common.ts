import { DISTRICTS } from '@ph/contracts';
import { AppError, TransientError, conflict, unavailable } from '@ph/kernel';
import type { Clock, Queryable, Tx } from '@ph/kernel';

export type { Tx, Queryable };

export type RunKind = 'FULL' | 'TOPUP' | 'CANCEL_MOVE';

/** Everything an operation needs besides the transaction (injected so tests can use their own clock). */
export interface OpDeps {
  clock: Clock;
  /** Real-time durations only (never a business decision). */
  now?: () => number;
}

/** Rows per bulk statement keep parameter arrays and trigger transition tables moderate (tests shrink it to cut runs into many chunks). */
export const tuning = { writeChunk: Number(process.env.ALLOC_WRITE_CHUNK ?? 20_000) };
/** Items per emitted seat.assigned / seat.released event. */
export const EVENT_BATCH = 500;

/** Advisory-lock namespace of the allocation service (first key of the two-int form, so it cannot clash with the kernel's locks). */
const LOCK_NS = 7104;

/** Another operation holds the exam lock. Consumers retry it with back-off; HTTP callers get a 503. */
export class AllocationBusy extends TransientError {
  constructor(examId: string) {
    super(`an allocation operation is already running for exam ${examId}`);
  }
}

/** HTTP view of low-level failures: another operation is running (503) or the database refused to break an invariant (409). */
export const httpError = (e: unknown): never => {
  if (e instanceof AllocationBusy) throw unavailable(e.message, 'ALLOCATION_BUSY');
  const code = (e as { code?: string }).code;
  if (code === '23514' || code === '23505' || code === '23503') throw conflict((e as Error).message, 'INVARIANT_VIOLATION');
  throw e;
};

export type LockMode = 'block' | 'try' | { timeoutMs: number };

/**
 * Serialises every state-changing allocation operation of one exam (FULL, TOPUP, CANCEL_MOVE, withdrawals,
 * capacity changes) with pg_advisory_xact_lock(hashtext(examId)): the lock is held until the transaction ends,
 * so a crash releases it together with the rolled-back work.
 */
export async function lockExam(tx: Queryable, examId: string, mode: LockMode = 'block'): Promise<void> {
  if (mode === 'try') {
    const r = await tx.query<{ ok: boolean }>('select pg_try_advisory_xact_lock($1, hashtext($2)) as ok', [LOCK_NS, examId]);
    if (!r.rows[0]!.ok) throw new AllocationBusy(examId);
    return;
  }
  if (mode === 'block') {
    await tx.query('select pg_advisory_xact_lock($1, hashtext($2))', [LOCK_NS, examId]);
    return;
  }
  await tx.query(`set local lock_timeout = '${Math.max(1, Math.floor(mode.timeoutMs))}ms'`);
  try {
    await tx.query('select pg_advisory_xact_lock($1, hashtext($2))', [LOCK_NS, examId]);
  } catch (e) {
    if ((e as { code?: string }).code === '55P03') throw new AllocationBusy(examId);
    throw e;
  } finally {
    await tx.query(`set local lock_timeout = 0`).catch(() => undefined);
  }
}

/** A business rule that makes an operation impossible (reported on the run, never retried). */
export class OpRejected extends AppError {
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(status, code, message, details);
    this.name = 'OpRejected';
  }
}

/** Test hook: lets a test fail (or SIGKILL) an operation after N bulk chunks. */
type FaultHook = (point: string, n: number) => void | Promise<void>;
let faultHook: FaultHook | null = null;
export const setFaultHook = (h: FaultHook | null): void => {
  faultHook = h;
};
export const fault = async (point: string, n = 0): Promise<void> => {
  if (faultHook) await faultHook(point, n);
};

export const districtCodes = new Map<string, string>();
for (const d of DISTRICTS) {
  districtCodes.set(d.code.toLowerCase(), d.code);
  districtCodes.set(d.name.toLowerCase(), d.code);
}
/** District preferences arrive as codes; names are accepted too and mapped to the code. Unknown values are kept as given. */
export const normaliseDistrict = (v: string): string => {
  const t = v.trim();
  return districtCodes.get(t.toLowerCase()) ?? t;
};

export const slotKey = (centreId: string, shift: number): string => `${centreId}#${shift}`;

export function chunked<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size) as T[]);
  return out;
}
