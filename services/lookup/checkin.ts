import { DISTRICTS } from '@ph/contracts';
import type { CardReason, VersionStatus } from './cardstate';
import type { TokenClaims } from './tokens';

/**
 * Exam-day check-in: may the holder of this admit card be admitted at THIS centre (and shift)? Pure decision logic, no I/O.
 *
 * The facts come from one card_versions row, projected down to what a decision needs: the name, photo, date of birth, phone,
 * e-mail and accommodations are never loaded, so no code path here can put them in an answer. A roll number and seat leave this
 * module only for a card of the caller's own centre; for any other centre the answer carries the centre's name and district
 * (printed on the card in the invigilator's hand) and nothing else about the holder.
 */

export type CheckinDecision = 'ADMIT' | 'WRONG_CENTRE' | 'WRONG_SHIFT' | 'REPLACED' | 'WITHDRAWN' | 'NOT_RECOGNISED';

export interface ShiftFacts {
  id: number;
  label: string;
  date: string;
  startTime: string;
  endTime: string;
}
export interface CentreFacts {
  id: string;
  name: string;
  district: string;
}

export interface CardFacts {
  candidateId: string;
  rollNo: string;
  version: number;
  status: VersionStatus;
  reason: CardReason | null;
  /** when the card stopped being valid: the invalidation, or the issue of the newer card that superseded it */
  invalidatedAtMs: number | null;
  centre: CentreFacts | null;
  shift: ShiftFacts | null;
  seatNo: number | null;
}

export interface CheckinQuery {
  /** the centre the desk is checking in for */
  centreId: string;
  /** the shift the desk is checking in; when absent any shift of this centre is accepted */
  shift?: number;
}

export interface CheckinBody {
  examId: string;
  decision: CheckinDecision;
  admit: boolean;
  message: string;
  rollNo?: string;
  seatNo?: number;
  cardVersion?: number;
  centre?: { id?: string; name: string; district: string };
  shift?: ShiftFacts;
  reason?: CardReason;
  invalidatedAt?: string;
}

const DISTRICT_NAME = new Map(DISTRICTS.map((d) => [d.code, d.name]));
/** Centres are stored with a district code (D01); a person reads its name. Anything that is not a known code is kept as it is. */
export const districtLabel = (v: string): string => DISTRICT_NAME.get(v) ?? v;

export const MSG_CODE_NOT_RECOGNISED = 'This code is not a recognised admit card for this exam.';
export const MSG_ROLL_NOT_SEATED = 'This roll number is not seated at this centre.';

const REPLACED_BECAUSE: Record<CardReason, string> = {
  SEAT_CHANGED: 'the seat or centre changed',
  PHOTO_UPDATED: 'the photo was updated',
  REISSUED: 'a new card was issued',
  WITHDRAWN: 'the application was withdrawn',
};

const notRecognised = (examId: string, message: string): CheckinBody => ({ examId, decision: 'NOT_RECOGNISED', admit: false, message });

const thisCentre = (centre: CentreFacts) => ({ id: centre.id, name: centre.name, district: centre.district });
/** what the printed card of someone else's centre already shows: no id, nothing that leads to a person */
const otherCentre = (centre: CentreFacts) => ({ name: centre.name, district: centre.district });

/** TOKEN mode. A forged or unprojected token (no claims, or no card row) and a token that does not belong to its row look identical. */
export function decideByToken(examId: string, claims: TokenClaims | null, card: CardFacts | null, q: CheckinQuery): CheckinBody {
  if (!claims || !card || card.candidateId.toLowerCase() !== claims.candidateId || card.version !== claims.version) return notRecognised(examId, MSG_CODE_NOT_RECOGNISED);
  return decide(examId, card, q);
}

/**
 * ROLL mode, given the VALID card row of the roll number (null when there is none). An unknown roll number, a roll number whose
 * card is no longer valid and a roll number seated at another centre all get the same generic answer: nothing to enumerate.
 */
export function decideByRoll(examId: string, card: CardFacts | null, q: CheckinQuery): CheckinBody {
  if (!card || card.status !== 'VALID' || card.centre?.id !== q.centreId) return notRecognised(examId, MSG_ROLL_NOT_SEATED);
  return decide(examId, card, q);
}

function decide(examId: string, card: CardFacts, q: CheckinQuery): CheckinBody {
  const here = card.centre !== null && card.centre.id === q.centreId;
  if (card.status !== 'VALID') return invalid(examId, card, here);
  const { centre, shift } = card;
  // a card the read model holds no centre and shift for cannot admit anybody
  if (!centre || !shift) return notRecognised(examId, MSG_CODE_NOT_RECOGNISED);
  if (!here) {
    return {
      examId,
      decision: 'WRONG_CENTRE',
      admit: false,
      message: `This admit card is for ${centre.name}, ${centre.district}, not for this centre.`,
      centre: otherCentre(centre),
      shift,
    };
  }
  const seat = card.seatNo === null ? {} : { seatNo: card.seatNo };
  if (q.shift !== undefined && q.shift !== shift.id) {
    return {
      examId,
      decision: 'WRONG_SHIFT',
      admit: false,
      message: `This admit card is for ${shift.label} (${shift.date}, ${shift.startTime}), not the shift being checked in.`,
      rollNo: card.rollNo,
      ...seat,
      centre: thisCentre(centre),
      shift,
    };
  }
  return {
    examId,
    decision: 'ADMIT',
    admit: true,
    message: card.seatNo === null ? `Valid admit card for this centre: ${shift.label}.` : `Valid admit card for this centre: ${shift.label}, seat ${card.seatNo}.`,
    rollNo: card.rollNo,
    ...seat,
    cardVersion: card.version,
    centre: thisCentre(centre),
    shift,
  };
}

/** REPLACED (a newer card exists, or the card was invalidated) and WITHDRAWN: a roll number and seat only for this centre's cards. */
function invalid(examId: string, card: CardFacts, here: boolean): CheckinBody {
  const withdrawn = card.status === 'WITHDRAWN';
  const reason = withdrawn ? 'WITHDRAWN' : (card.reason ?? 'REISSUED');
  const body: CheckinBody = {
    examId,
    decision: withdrawn ? 'WITHDRAWN' : 'REPLACED',
    admit: false,
    message: withdrawn
      ? 'This admit card is cancelled because the application was withdrawn.'
      : `This admit card was replaced (${REPLACED_BECAUSE[reason]}); ask the candidate for the newer card.`,
  };
  if (here) {
    body.rollNo = card.rollNo;
    if (card.seatNo !== null) body.seatNo = card.seatNo;
  }
  body.cardVersion = card.version;
  if (card.centre) body.centre = here ? thisCentre(card.centre) : otherCentre(card.centre);
  if (card.shift) body.shift = card.shift;
  body.reason = reason;
  if (card.invalidatedAtMs !== null) body.invalidatedAt = new Date(card.invalidatedAtMs).toISOString();
  return body;
}

/* ------------------------------------------------------------------ rows -> facts */

const record = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export function shiftFactsOf(v: unknown): ShiftFacts | null {
  const o = record(v);
  if (!o || typeof o.id !== 'number') return null;
  const label = text(o.label);
  const date = text(o.date);
  const startTime = text(o.startTime);
  const endTime = text(o.endTime);
  return label === null || date === null || startTime === null || endTime === null ? null : { id: o.id, label, date, startTime, endTime };
}

function centreFactsOf(v: unknown): CentreFacts | null {
  const o = record(v);
  const id = text(o?.id);
  const name = text(o?.name);
  return id === null || name === null ? null : { id, name, district: districtLabel(text(o?.district) ?? '') };
}

/** The columns of a card_versions row the check-in reads; `centre`, `shift` and `seat_no` are the matching parts of `detail`. */
export interface CardRow {
  candidate_id: string;
  roll_no: string;
  version: number;
  status: VersionStatus;
  reason: string | null;
  invalidated_at: Date | null;
  superseded_at: Date | null;
  centre: unknown;
  shift: unknown;
  seat_no: unknown;
}

export function cardFactsOf(r: CardRow): CardFacts {
  const when = r.invalidated_at ?? r.superseded_at;
  return {
    candidateId: r.candidate_id,
    rollNo: r.roll_no,
    version: r.version,
    status: r.status,
    reason: r.reason as CardReason | null,
    invalidatedAtMs: when ? when.getTime() : null,
    centre: centreFactsOf(r.centre),
    shift: shiftFactsOf(r.shift),
    seatNo: typeof r.seat_no === 'number' ? r.seat_no : null,
  };
}

/* ------------------------------------------------------------------ centre facts */

export interface CentreRow {
  centre_id: string;
  name: string;
  district: string;
  address: string;
  exam_name: string | null;
  shifts: unknown;
}

export interface CheckinCentreBody {
  examId: string;
  centre: { id: string; name: string; district: string; address: string };
  exam: { name: string; shifts: ShiftFacts[] };
}

/** An exam the read model has not seen yet is named by its id with no shifts: the centre itself is still known. */
export function centreBodyOf(examId: string, r: CentreRow): CheckinCentreBody {
  const shifts = Array.isArray(r.shifts) ? r.shifts.flatMap((s) => shiftFactsOf(s) ?? []) : [];
  return { examId, centre: { id: r.centre_id, name: r.name, district: districtLabel(r.district), address: r.address }, exam: { name: r.exam_name ?? examId, shifts } };
}
