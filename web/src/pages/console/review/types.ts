import { shortId } from '../../../lib/format';

export type ReviewKind = 'UNREADABLE' | 'CORRUPT' | 'ABSENT_CONFLICT' | 'CONFLICTING_UPLOAD' | 'NOT_ALLOCATED';
export const KINDS: ReviewKind[] = ['UNREADABLE', 'CORRUPT', 'ABSENT_CONFLICT', 'CONFLICTING_UPLOAD', 'NOT_ALLOCATED'];

export interface KindMeta {
  label: string;
  /** one adjective-style word for tags in tight rows */
  tag: string;
  tone: 'warn' | 'bad' | 'info' | '';
  /** what the item is, in a sentence */
  what: string;
}
export const KIND_META: Record<ReviewKind, KindMeta> = {
  UNREADABLE: { label: 'Unreadable', tag: 'Unreadable', tone: 'warn', what: 'The machine could not read this sheet with certainty. A person transcribes the marks from the image.' },
  CORRUPT: { label: 'Corrupt image', tag: 'Corrupt', tone: 'bad', what: 'The uploaded file is damaged and cannot be decoded. It was quarantined; the hub has to scan the sheet again, or the sheet is voided.' },
  ABSENT_CONFLICT: { label: 'Absent but uploaded', tag: 'Absent', tone: 'bad', what: 'Attendance says this candidate was ABSENT, but an answer sheet for the roll number arrived. It is flagged, not scored, until someone decides.' },
  CONFLICTING_UPLOAD: { label: 'Conflicting upload', tag: 'Conflict', tone: 'info', what: 'A second, different image was uploaded for a roll number that already has one. The first image stays the working image until someone chooses.' },
  NOT_ALLOCATED: { label: 'No seat allocation', tag: 'No seat', tone: 'info', what: 'This roll number has no active seat allocation, so the sheet cannot be tied to a candidate.' },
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

export const holderLabel = (it: Pick<ReviewItem, 'claimedBy' | 'claimedByName'>, me: string | undefined): string => (!it.claimedBy ? '' : it.claimedBy === me ? 'You' : (it.claimedByName ?? shortId(it.claimedBy, 6)));

export function reasonText(detail: Record<string, unknown>): string {
  const r = detail.reason;
  return typeof r === 'string' ? r.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : '';
}
