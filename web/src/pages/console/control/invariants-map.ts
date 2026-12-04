/* The ten invariants of the assessment, and which service-owned checks (PAY-1, ALLOC-1 ...) are the evidence for each.
   The ids are the ones the services report from /internal/exams/:examId/invariants; a check the services add later still
   shows up (under its prefix, or under "supporting checks") instead of silently disappearing. */

export interface InvariantDef {
  n: number;
  title: string;
  /** the assessment's wording */
  statement: string;
  ids: string[];
  /** shown under the statement when the checks cover only part of it */
  note?: string;
}

const range = (prefix: string, from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}-${from + i}`);

export const INVARIANTS: InvariantDef[] = [
  {
    n: 1,
    title: 'One fee, one refund',
    statement: 'No applicant is charged the exam fee more than once, and an upheld objection is refunded exactly once.',
    ids: [...range('PAY', 1, 5), ...range('KEYS', 2, 5), 'APPS-2'],
  },
  {
    n: 2,
    title: 'No centre overfilled',
    statement: 'No centre and shift is ever allocated more candidates than it has seats.',
    ids: ['ALLOC-1', 'ALLOC-4', 'ALLOC-5', 'ALLOC-8'],
  },
  {
    n: 3,
    title: 'One seat, repeatable',
    statement: 'Each candidate holds exactly one seat. Running the allocation again on the same data gives exactly the same result.',
    ids: ['ALLOC-2', 'ALLOC-3', 'ALLOC-6', 'ALLOC-7'],
  },
  {
    n: 4,
    title: 'No sheet lost or scored twice',
    statement: 'No answer sheet is lost, or scored twice, however many times it is uploaded.',
    ids: [...range('SCAN', 1, 7), ...range('SCAN', 9, 12), 'SCORE-1', 'SCORE-6'],
  },
  {
    n: 5,
    title: 'Every mark is traceable',
    statement: 'Every mark traces back to its sheet image, the answer key version and the normalisation version that produced it.',
    ids: ['SCORE-2', 'SCORE-4', 'SCORE-5', 'SCAN-8'],
  },
  {
    n: 6,
    title: 'Published only when complete, and not early',
    statement: 'A result is published only when every sheet has been scored against the final key. Nobody sees any result before the announced minute.',
    ids: ['KEYS-1', 'SCORE-3', 'SCORE-7', 'RES-5', 'RES-6', 'LOOK-1', 'LOOK-3', 'LOOK-6', 'NOTIF-5'],
  },
  {
    n: 7,
    title: 'Corrections are numbered revisions',
    statement: 'A published result never changes silently. Every correction is a new, numbered revision with a reason, visible to the candidate and to the departments affected.',
    ids: [...range('RES', 1, 4), ...range('DEPT', 1, 4), 'LOOK-8'],
  },
  {
    n: 8,
    title: 'Replaced means invalid, everywhere',
    statement: 'An admit card or selection that has been replaced or withdrawn shows as invalid everywhere, including in its QR code.',
    ids: ['CARD-1', 'CARD-2', 'CARD-3', 'CARD-5', 'CARD-7', 'LOOK-2', 'LOOK-4', 'LOOK-5', 'LOOK-7'],
  },
  {
    n: 9,
    title: 'Notified once per channel',
    statement: 'Every candidate is notified of their result through at least one channel, and no candidate gets the same notification twice on the same channel.',
    ids: ['NOTIF-1', 'NOTIF-2', 'NOTIF-3', 'NOTIF-4', 'NOTIF-6', 'NOTIF-7'],
  },
  {
    n: 10,
    title: 'Nobody sees another candidate\u2019s data',
    statement: 'No one sees another candidate\u2019s personal details, photo or answer sheet.',
    ids: ['IDEN-2'],
    note: 'Enforced per request: every service answers 404 for a record that is not yours. No stored data can prove that, so the only data check is that hub, centre and department accounts carry their scope.',
  },
];

/** service that owns each check prefix */
export const SERVICE_OF_PREFIX: Record<string, string> = {
  IDEN: 'identity',
  APPS: 'applications',
  PAY: 'payments',
  ALLOC: 'allocation',
  CARD: 'admitcards',
  SCAN: 'scanning',
  KEYS: 'keys',
  SCORE: 'scoring',
  RES: 'results',
  LOOK: 'lookup',
  NOTIF: 'notifications',
  DEPT: 'departments',
  LEDGER: 'ledger',
};

export const prefixOf = (id: string): string => id.split('-')[0] ?? id;
export const serviceOfCheck = (id: string): string | undefined => SERVICE_OF_PREFIX[prefixOf(id)];

/** the checks each service reports today; used only to say how many checks could not run when a service is unreachable */
export const EXPECTED_CHECKS: Record<string, string[]> = {
  identity: range('IDEN', 1, 3),
  applications: range('APPS', 0, 5),
  payments: range('PAY', 1, 5),
  allocation: range('ALLOC', 1, 8),
  admitcards: range('CARD', 1, 8),
  scanning: range('SCAN', 1, 12),
  keys: range('KEYS', 1, 5),
  scoring: range('SCORE', 1, 7),
  results: range('RES', 1, 6),
  lookup: range('LOOK', 1, 8),
  notifications: range('NOTIF', 1, 7),
  departments: range('DEPT', 1, 4),
  ledger: ['LEDGER-1'],
};

const FALLBACK: Record<string, number> = { PAY: 1, ALLOC: 2, SCAN: 4, SCORE: 5, KEYS: 6, RES: 7, LOOK: 8, NOTIF: 9, DEPT: 7, CARD: 8, IDEN: 10 };
const EXPLICIT = new Map<string, number>(INVARIANTS.flatMap((d) => d.ids.map((id) => [id, d.n] as [string, number])));

/** the numbered invariant a check is evidence for, or null for a supporting check (roll number hygiene, outbox bookkeeping ...) */
export function invariantOfCheck(id: string): number | null {
  const explicit = EXPLICIT.get(id);
  if (explicit !== undefined) return explicit;
  // brand-new ids of a known prefix stay visible under the invariant their family protects
  if (id.startsWith('APPS-') || id.startsWith('LEDGER-')) return null;
  if (id.startsWith('CARD-')) return null;
  return FALLBACK[prefixOf(id)] ?? null;
}

/** services whose checks feed an invariant (so an unreachable one makes it unconfirmable) */
export function ownersOf(def: InvariantDef): string[] {
  return [...new Set(def.ids.map(serviceOfCheck).filter((s): s is string => !!s))];
}
