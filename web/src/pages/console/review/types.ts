import { humanise } from '../../../lib/labels';

export type ReviewKind = 'UNREADABLE' | 'CORRUPT' | 'ABSENT_CONFLICT' | 'CONFLICTING_UPLOAD' | 'NOT_ALLOCATED';
export const KINDS: ReviewKind[] = ['UNREADABLE', 'CORRUPT', 'ABSENT_CONFLICT', 'CONFLICTING_UPLOAD', 'NOT_ALLOCATED'];

export interface KindMeta {
  label: string;
  /** a short word for the tag in a tight row of the queue */
  tag: string;
  /** how many of them, as a phrase: "118 could not be read" */
  count: (n: number) => string;
  /** what the item is, in a sentence */
  what: string;
}
const n0 = (n: number): string => n.toLocaleString('en-IN');
export const KIND_META: Record<ReviewKind, KindMeta> = {
  UNREADABLE: { label: 'Could not be read', tag: 'Could not be read', count: (n) => `${n0(n)} could not be read`, what: 'The machine could not read this sheet with certainty. A person copies the marks from the image.' },
  CORRUPT: { label: 'Damaged image', tag: 'Damaged image', count: (n) => `${n0(n)} damaged ${n === 1 ? 'image' : 'images'}`, what: 'The uploaded file is damaged and cannot be opened. It was set aside; the hub has to scan the sheet again, or the sheet is voided.' },
  ABSENT_CONFLICT: { label: 'Absent but uploaded', tag: 'Marked absent', count: (n) => `${n0(n)} marked absent but with a sheet`, what: 'Attendance says this candidate was absent, but an answer sheet for the roll number arrived. It is held back and not scored until someone decides.' },
  CONFLICTING_UPLOAD: { label: 'Two uploads', tag: 'Two uploads', count: (n) => `${n0(n)} with two different uploads`, what: 'A second, different image was uploaded for a roll number that already has one. The first image stays in use until someone chooses.' },
  NOT_ALLOCATED: { label: 'No seat on record', tag: 'No seat', count: (n) => `${n0(n)} with no seat on record`, what: 'This roll number has no seat allocation, so the sheet cannot be tied to a candidate.' },
};

export interface ReviewItem {
  id: string;
  examId: string;
  kind: ReviewKind;
  state: 'OPEN' | 'CLAIMED' | 'RESOLVED';
  rollNo: string;
  sheetId: string;
  claimedBy: string | null;
  /** a display name when the service provides one; otherwise only the id is known */
  claimedByName?: string;
  claimExpiresAt: string | null;
  detail: Record<string, unknown>;
  resolution: Record<string, unknown> | null;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  imageUrl?: string;
}

export interface ReviewPage {
  items: ReviewItem[];
  nextCursor: string | null;
}

export const QUESTIONS = 150;
export const COLS = 15;
export const ROWS = 10;
/** the printed sheet has five columns of 30 questions; the grid shows each as three columns of ten */
export const PER_PRINTED_COLUMN = 30;

/** cell values: '' not entered, A-D, '-' blank, '*' marked more than once */
export type Cell = '' | 'A' | 'B' | 'C' | 'D' | '-' | '*';
export const isAnswer = (c: string): c is Cell => /^[A-D*-]$/.test(c);

export interface MachineReading {
  /** one char per question: A-D, '-', '*', or '?' where the machine gave up */
  answers: string[];
  /** 0-based indexes of the questions the machine was unsure of */
  low: Set<number>;
  confidence: number | null;
}

/** The service may attach what the machine read to an unreadable item (`detail.machine`, `.guess` ...); accept the likely spellings and ignore the rest. */
export function readMachine(detail: Record<string, unknown> | null | undefined): MachineReading | null {
  if (!detail) return null;
  const src = (detail.machine ?? detail.machineReading ?? detail.guess ?? detail.reading) as unknown;
  const answersRaw = typeof src === 'string' ? src : (src as { answers?: unknown; responses?: unknown } | undefined)?.answers ?? (src as { responses?: unknown } | undefined)?.responses ?? (typeof detail.responses === 'string' ? detail.responses : undefined);
  const text = Array.isArray(answersRaw) ? answersRaw.join('') : typeof answersRaw === 'string' ? answersRaw : '';
  if (text.length !== QUESTIONS) return null;
  const obj = (typeof src === 'object' && src !== null ? src : {}) as { lowConfidence?: unknown; low?: unknown; uncertain?: unknown; confidence?: unknown };
  const lowList = [obj.lowConfidence, obj.low, obj.uncertain].find((x) => Array.isArray(x)) as number[] | undefined;
  const low = new Set<number>((lowList ?? []).map((n) => Number(n) - 1).filter((n) => Number.isInteger(n) && n >= 0 && n < QUESTIONS));
  text.split('').forEach((ch, i) => {
    if (ch === '?') low.add(i);
  });
  const conf = typeof obj.confidence === 'number' ? obj.confidence : null;
  return { answers: text.split(''), low, confidence: conf };
}

/** question index (0-based) -> grid position, ten rows by fifteen columns, reading down each column */
export const cellPos = (q: number): { col: number; row: number } => ({ col: Math.floor(q / ROWS), row: q % ROWS });
/** the image is five columns of 30 rows: where question q sits on the 600 x 1100 sheet (same geometry as the OMR codec) */
export function sheetRect(q: number): { x: number; y: number; w: number; h: number } {
  const col = Math.floor(q / PER_PRINTED_COLUMN);
  const row = q % PER_PRINTED_COLUMN;
  return { x: 40 + col * 104 - 12, y: 150 + row * 30, w: 108, h: 30 };
}

/** a hub is written as people say it: "Hub 04" */
export const hubName = (id: string | null | undefined): string => (id ? humanise(id) : '');

/** who holds an item: "You", a person's name when the service gives one, otherwise just "Another reviewer" (a person's id is never shown) */
export const holderLabel = (it: Pick<ReviewItem, 'claimedBy' | 'claimedByName'>, me: string | undefined): string => (!it.claimedBy ? '' : it.claimedBy === me ? 'You' : (it.claimedByName ?? 'Another reviewer'));

/** the machine's reason codes, in words a reviewer can act on (the code itself is never shown) */
const REASONS: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [/^AMBIGUOUS_ROWS=(\d+)/, (m) => `${m[1]} rows had marks the machine could not tell apart`],
  [/^HEADER_CHECKSUM_FAILED/, () => 'The roll number block at the top of the sheet could not be read'],
  [/^FIDUCIAL_NOT_SOLID(?: corner=(\d))?/, (m) => `A corner marker was unclear${m[1] ? ` (corner ${m[1]})` : ''}, so the sheet could not be lined up`],
  [/^FAINT_MARKS(?: rows=(\d+))?/, (m) => (m[1] ? `The marks were too faint in ${m[1]} rows` : 'The marks were too faint')],
  [/^SKEW_TOO_LARGE/, () => 'The sheet was scanned at too steep an angle'],
  [/^ROLL_MISMATCH(?: printed=(\S+))?/, (m) => (m[1] ? `The roll number printed on the sheet (${m[1]}) is not the one it was uploaded for` : 'The roll number printed on the sheet is not the one it was uploaded for')],
  [/^TRUNCATED_PNG/, () => 'The file ends too early to be an image'],
  [/^INVALID_PNG_SIGNATURE/, () => 'The file is not an image'],
  [/^CRC_FAILURE/, () => 'The file is damaged'],
  [/^ATTENDANCE_ABSENT/, () => 'Attendance marks the candidate absent'],
  [/^SEAT_RELEASED/, () => 'The seat was released'],
  [/^NO_ALLOCATION/, () => 'No seat was ever allocated for this roll number'],
  [/^WRONG_ANSWER_COUNT/, () => 'The reading had the wrong number of answers'],
];
export function reasonText(detail: Record<string, unknown>): string {
  const r = detail.reason;
  if (typeof r !== 'string' || !r) return '';
  for (const [re, say] of REASONS) {
    const m = re.exec(r);
    if (m) return say(m);
  }
  return humanise(r);
}
