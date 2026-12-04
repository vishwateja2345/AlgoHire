import { rollNoOf } from '@ph/contracts';

export { rollNoOf };

/** `SG26` - everything in front of the six zero-padded digits. */
export const ROLL_PREFIX = rollNoOf(0).slice(0, -6);

const ROLL_RE = new RegExp(`^${ROLL_PREFIX}(\\d{6,10})$`);

/** Inverse of rollNoOf: roll numbers sort numerically by this value (lexicographic order breaks past 999,999). */
export function rollSeqOf(rollNo: string): number | null {
  const m = ROLL_RE.exec(rollNo);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 2_147_483_647 ? n : null;
}

export const isRollNo = (s: string): boolean => rollSeqOf(s) !== null;
