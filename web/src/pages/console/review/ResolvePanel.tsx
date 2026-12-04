import type { ReactNode } from 'react';
import { fmtHm, fmtStamp } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { statusLabel } from '../../../lib/labels';
import { Btn, Field, KV } from '../../../ui/comp';
import type { ConfirmSpec } from '../kit';
import { Consequences } from '../kit';
import { Note, Tag } from './calm';
import { KIND_META, hubName, reasonText } from './types';
import type { ReviewItem } from './types';

interface SheetStatus {
  status?: string;
  shift?: number;
  hubId?: string;
  batchId?: string;
  reason?: string | null;
  readBy?: string | null;
  receivedAt?: string;
  openReviewItems?: number;
}

export interface Decision {
  body: Record<string, unknown>;
  confirm: ConfirmSpec;
  /** shown in the success toast */
  done: string;
}

/** What one decision button needs: a label, the plain-language consequence, and the request it sends. */
interface Choice {
  key: string;
  label: string;
  danger?: boolean;
  effect: ReactNode;
  decision: (note: string) => Decision;
}

function choices(it: ReviewItem, rollTo: string): Choice[] {
  const roll = it.rollNo;
  const d = (body: Record<string, unknown>, title: string, lead: ReactNode, items: ReactNode[], done: string, o: { danger?: boolean; confirm?: string } = {}): Decision => ({
    body,
    done,
    confirm: {
      title,
      tone: o.danger ? 'danger' : undefined,
      confirmLabel: o.confirm ?? 'Confirm',
      body: <Consequences lead={lead} items={items} />,
      input: o.danger ? { label: 'Why? (kept with your name in the record)', required: true, multiline: true, hint: 'This decision cannot be undone, so the reason is recorded.' } : undefined,
    },
  });
  switch (it.kind) {
    case 'ABSENT_CONFLICT':
      return [
        {
          key: 'accept',
          label: 'Accept the sheet: the candidate was present',
          effect: 'Attendance for this roll number is corrected to present, as a manual record in your name. The sheet is released and scored.',
          decision: (note) =>
            d({ decision: 'ACCEPT_SHEET', ...(note ? { note } : {}) }, `Accept the sheet of ${roll}?`, 'You are saying the candidate did sit the paper.', ['Attendance changes from absent to present (a manual record in your name).', 'The sheet is no longer held back and goes to scoring.', 'Reversing this later needs a new attendance record from the centre.'], `${roll}: sheet accepted, attendance set to present`, { confirm: 'Accept the sheet' }),
        },
        {
          key: 'reject',
          label: 'Keep absent: void the sheet',
          danger: true,
          effect: 'The sheet is voided: it is left out of scoring for good. Attendance stays absent.',
          decision: (note) =>
            d({ decision: 'REJECT_SHEET', ...(note ? { note } : {}) }, `Void the sheet of ${roll}?`, 'You are saying this sheet does not belong to a candidate who sat the paper.', ['The sheet is voided and never scored, however many times it is uploaded again.', 'Attendance stays absent.', 'This cannot be undone.'], `${roll}: sheet voided`, { danger: true, confirm: 'Void the sheet' }),
        },
      ];
    case 'CORRUPT':
      return [
        {
          key: 'rescan',
          label: 'Ask the hub to scan it again',
          effect: `The item closes but the sheet stays damaged. The result cannot be built until a good image arrives from ${it.detail.hubId ? hubName(String(it.detail.hubId)) : 'the hub'}${it.detail.batchId ? `, batch ${String(it.detail.batchId)}` : ''}.`,
          decision: (note) =>
            d({ decision: 'AWAIT_RESCAN', ...(note ? { note } : {}) }, `Ask for a new scan of ${roll}?`, 'The damaged file cannot be opened, so a new image is needed.', ['This item is closed; the sheet stays marked as damaged.', 'The final normalisation and publication will list this sheet as missing until the new image arrives and is read.', 'The hub is not messaged by this button: raise it on the hub call.'], `${roll}: new scan requested`, { confirm: 'Request a new scan' }),
        },
        {
          key: 'void',
          label: 'Void the sheet',
          danger: true,
          effect: 'The sheet is left out of scoring for good. Use this only when the candidate has no paper to scan again.',
          decision: (note) =>
            d({ decision: 'VOID', ...(note ? { note } : {}) }, `Void the sheet of ${roll}?`, 'The damaged sheet will never be scored.', ['The sheet is voided for good.', 'The candidate gets no marks for this paper.', 'This cannot be undone.'], `${roll}: sheet voided`, { danger: true, confirm: 'Void the sheet' }),
        },
      ];
    case 'CONFLICTING_UPLOAD':
      return [
        {
          key: 'first',
          label: 'Keep the first image',
          effect: 'The second image is rejected. The first stays in use and the sheet is released.',
          decision: (note) =>
            d({ keep: 'FIRST', ...(note ? { note } : {}) }, `Keep the first image of ${roll}?`, 'The second upload is not this candidate’s sheet (or is worse).', ['The second image is rejected and kept only on record.', 'The sheet is no longer held back.', 'Nothing is read again.'], `${roll}: first image kept`, { confirm: 'Keep the first' }),
        },
        {
          key: 'second',
          label: 'Keep the second image',
          effect: 'The second image replaces the first. Any earlier reading is discarded and the sheet is read again.',
          decision: (note) =>
            d({ keep: 'SECOND', ...(note ? { note } : {}) }, `Keep the second image of ${roll}?`, 'The second upload replaces the first as the sheet that counts.', ['The first image is replaced by the second.', 'The earlier reading is discarded and the new image is read by the machine again (it may come back here).', 'Marks already given for the first image are replaced.'], `${roll}: second image kept, being read again`, { confirm: 'Keep the second' }),
        },
      ];
    case 'NOT_ALLOCATED':
      return [
        {
          key: 'assign',
          label: rollTo ? `Move the sheet to ${rollTo}` : 'Assign: a seat exists now',
          effect: rollTo ? `The sheet is moved onto roll number ${rollTo} (it must have a seat and no sheet yet); this roll’s sheet is voided.` : 'Confirms the roll number now has a seat; the sheet is released and tied to the candidate.',
          decision: (note) =>
            d({ decision: 'ASSIGN', ...(rollTo ? { rollNo: rollTo } : {}), ...(note ? { note } : {}) }, rollTo ? `Move this sheet to ${rollTo}?` : `Assign the sheet of ${roll}?`, rollTo ? 'The printed roll number was wrong.' : 'You have checked that a seat exists.', rollTo ? [`The image and answers move to ${rollTo}.`, `The record under ${roll} is voided.`, 'It is refused if the target has no seat or already has a sheet.'] : ['The sheet is tied to the candidate and released.', 'It is refused if no seat exists for this roll number.'], rollTo ? `${roll}: moved to ${rollTo}` : `${roll}: assigned`, { confirm: 'Assign' }),
        },
        {
          key: 'void',
          label: 'Void the sheet',
          danger: true,
          effect: 'The sheet is left out of scoring for good.',
          decision: (note) =>
            d({ decision: 'VOID', ...(note ? { note } : {}) }, `Void the sheet of ${roll}?`, 'No candidate holds this roll number.', ['The sheet is voided for good.', 'This cannot be undone.'], `${roll}: sheet voided`, { danger: true, confirm: 'Void the sheet' }),
        },
      ];
    default:
      return [];
  }
}

export function Facts({ item, examId }: { item: ReviewItem; examId: string }) {
  const q = useApi<SheetStatus>(`/api/v1/exams/${encodeURIComponent(examId)}/sheets/${encodeURIComponent(item.rollNo)}`);
  const s = q.data;
  const hub = (item.detail.hubId as string | undefined) ?? s?.hubId;
  const batch = (item.detail.batchId as string | undefined) ?? s?.batchId;
  return (
    <KV
      items={[
        ['Roll number', <code key="r">{item.rollNo}</code>],
        ['Shift', s?.shift ? `Shift ${s.shift}` : '—'],
        ['Sheet status', s?.status ? <Tag key="st">{statusLabel(s.status)}</Tag> : '—'],
        ['Came from', hub ? `${hubName(hub)}${batch ? `, batch ${batch}` : ''}` : '—'],
        ['Received', s?.receivedAt ? fmtStamp(s.receivedAt) : '—'],
        ['Why it is here', reasonText(item.detail) || KIND_META[item.kind].label],
      ]}
    />
  );
}

/** The decision half of the workbench for every kind except transcription. */
export function DecisionPanel({
  item,
  examId,
  note,
  onNote,
  rollTo,
  onRollTo,
  disabled,
  busy,
  onDecide,
}: {
  item: ReviewItem;
  examId: string;
  note: string;
  onNote: (v: string) => void;
  rollTo: string;
  onRollTo: (v: string) => void;
  disabled: boolean;
  busy: boolean;
  onDecide: (d: Decision) => void;
}) {
  const list = choices(item, rollTo.trim().toUpperCase());
  return (
    <div className="wb-decide">
      <p className="wb-what">{KIND_META[item.kind].what}</p>
      <Facts item={item} examId={examId} />
      {item.kind === 'NOT_ALLOCATED' ? (
        <Field label="The printed roll number was wrong? Move the sheet to" hint="Leave empty to confirm this roll number as it is.">
          <input value={rollTo} onChange={(e) => onRollTo(e.target.value)} placeholder="for example SG26000000" className="mono" disabled={disabled} />
        </Field>
      ) : null}
      <Field label="Note for the record" hint="Optional here; required for decisions that cannot be undone.">
        <textarea value={note} onChange={(e) => onNote(e.target.value)} rows={2} maxLength={500} disabled={disabled} />
      </Field>
      <div className="wb-choices">
        {list.map((c) => (
          <div key={c.key} className="wb-choice">
            <Btn variant={c.danger ? 'danger' : 'primary'} disabled={disabled} busy={busy} onClick={() => onDecide(c.decision(note.trim()))}>
              {c.label}
            </Btn>
            <p>{c.effect}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

/** what a stored decision says, in words */
function said(req: Record<string, unknown>): string {
  if ('answers' in req) return 'The marks were copied from the image by hand';
  const dec = String(req.decision ?? '');
  const map: Record<string, string> = {
    ACCEPT_SHEET: 'Accepted the sheet: the candidate was present',
    REJECT_SHEET: 'Voided the sheet: the candidate stays absent',
    AWAIT_RESCAN: 'Asked the hub to scan the sheet again',
    VOID: 'Voided the sheet',
    ASSIGN: 'Assigned the sheet to a seat',
  };
  if (map[dec]) return map[dec]!;
  if ('keep' in req) return `Kept the ${String(req.keep).toLowerCase()} image`;
  return 'Closed without a decision';
}

/** A decision somebody already made, read-only. */
export function Resolution({ item, me }: { item: ReviewItem; me: string | undefined }) {
  const r = item.resolution as { request?: Record<string, unknown>; note?: string | null; at?: string } | null;
  const req = r?.request ?? {};
  return (
    <div className="wb-decide">
      <Note title="Dealt with">{said(req)}.</Note>
      <KV
        items={[
          ['Roll number', <code key="r">{item.rollNo}</code>],
          ['Kind', KIND_META[item.kind].label],
          ['Done at', item.resolvedAt ? fmtStamp(item.resolvedAt, true) : '—'],
          ['Done by', item.resolvedBy ? (item.resolvedBy === me ? 'You' : 'Another officer') : 'The system'],
          ['Note', r?.note || '—'],
        ]}
      />
    </div>
  );
}

export function ClaimBanner({ item, mine, until, me }: { item: ReviewItem; mine: boolean; until: string | null; me: string | undefined }) {
  if (mine || !item.claimedBy || item.claimedBy === me || !until) return null;
  return (
    <Note tone="warn" title={`In progress: held by ${item.claimedByName ?? 'another reviewer'}`}>
      They hold it until {fmtHm(until)} IST. You can look at it, but deciding is blocked until their hold ends or they finish.
    </Note>
  );
}
