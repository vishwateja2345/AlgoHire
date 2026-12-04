import type { ReactNode } from 'react';
import { fmtHm, fmtStamp } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { Alert, Btn, Field, KV } from '../../../ui/comp';
import type { ConfirmSpec } from '../kit';
import { Consequences, JsonPeek, ShortId, StatusTag } from '../kit';
import { KIND_META, reasonText } from './types';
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
  icon?: 'check' | 'x' | 'refresh' | 'trash' | 'arrow-right';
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
      input: o.danger ? { label: 'Why? (kept in the audit trail)', required: true, multiline: true, hint: 'This decision cannot be undone, so the reason is recorded with your name.' } : undefined,
    },
  });
  switch (it.kind) {
    case 'ABSENT_CONFLICT':
      return [
        {
          key: 'accept',
          label: 'Accept the sheet: candidate was present',
          icon: 'check',
          effect: 'Attendance for this roll number is corrected to PRESENT, as a manual record in your name. The flag clears and the sheet is scored.',
          decision: (note) =>
            d({ decision: 'ACCEPT_SHEET', ...(note ? { note } : {}) }, `Accept the sheet of ${roll}?`, 'You are saying the candidate did sit the paper.', ['Attendance changes from ABSENT to PRESENT (manual record, your name).', 'The sheet is no longer flagged and goes to scoring.', 'Reversing this later needs a new attendance record from the centre.'], `${roll}: sheet accepted, attendance set to present`, { confirm: 'Accept the sheet' }),
        },
        {
          key: 'reject',
          label: 'Keep absent: void the sheet',
          icon: 'x',
          danger: true,
          effect: 'The sheet is voided: permanently left out of scoring. Attendance stays ABSENT.',
          decision: (note) =>
            d({ decision: 'REJECT_SHEET', ...(note ? { note } : {}) }, `Void the sheet of ${roll}?`, 'You are saying this sheet does not belong to a candidate who sat the paper.', ['The sheet is voided and never scored, however many times it is uploaded again.', 'Attendance stays ABSENT.', 'This cannot be undone.'], `${roll}: sheet voided`, { danger: true, confirm: 'Void the sheet' }),
        },
      ];
    case 'CORRUPT':
      return [
        {
          key: 'rescan',
          label: 'Ask the hub to scan it again',
          icon: 'refresh',
          effect: `The item closes but the sheet stays CORRUPT. The result cannot be built until a good image arrives from ${String(it.detail.hubId ?? 'the hub')}${it.detail.batchId ? `, batch ${String(it.detail.batchId)}` : ''}.`,
          decision: (note) =>
            d({ decision: 'AWAIT_RESCAN', ...(note ? { note } : {}) }, `Ask for a re-scan of ${roll}?`, 'The damaged file cannot be read, so a new image is needed.', ['This item is closed; the sheet stays CORRUPT.', 'The final normalisation and publication check will list this sheet as missing until the new image arrives and is read.', 'The hub is not messaged by this button: raise it on the hub call.'], `${roll}: re-scan requested`, { confirm: 'Request re-scan' }),
        },
        {
          key: 'void',
          label: 'Void the sheet',
          icon: 'x',
          danger: true,
          effect: 'The sheet is permanently left out of scoring. Use this only when the candidate has no paper to scan again.',
          decision: (note) =>
            d({ decision: 'VOID', ...(note ? { note } : {}) }, `Void the sheet of ${roll}?`, 'The damaged sheet will never be scored.', ['The sheet is voided for good.', 'The candidate gets no marks for this paper.', 'This cannot be undone.'], `${roll}: sheet voided`, { danger: true, confirm: 'Void the sheet' }),
        },
      ];
    case 'CONFLICTING_UPLOAD':
      return [
        {
          key: 'first',
          label: 'Keep the first image',
          icon: 'check',
          effect: 'The second image is rejected. The first stays the working image and the flag clears.',
          decision: (note) =>
            d({ keep: 'FIRST', ...(note ? { note } : {}) }, `Keep the first image of ${roll}?`, 'The second upload is not this candidate’s sheet (or is worse).', ['The second image is rejected and kept only on record.', 'The sheet is no longer flagged.', 'Nothing is re-read.'], `${roll}: first image kept`, { confirm: 'Keep the first' }),
        },
        {
          key: 'second',
          label: 'Keep the second image',
          icon: 'arrow-right',
          effect: 'The second image becomes the working image. Any earlier reading is discarded and the sheet is read again.',
          decision: (note) =>
            d({ keep: 'SECOND', ...(note ? { note } : {}) }, `Keep the second image of ${roll}?`, 'The second upload replaces the first as the sheet that counts.', ['The first image is superseded; the second becomes the working image.', 'The earlier reading is discarded and the new image is read by the machine again (it may come back here).', 'Marks already given for the first image are replaced.'], `${roll}: second image kept, re-reading`, { confirm: 'Keep the second' }),
        },
      ];
    case 'NOT_ALLOCATED':
      return [
        {
          key: 'assign',
          label: rollTo ? `Move the sheet to ${rollTo}` : 'Assign: an allocation exists now',
          icon: 'check',
          effect: rollTo ? `The sheet is re-homed onto roll number ${rollTo} (it must have an active seat and no sheet yet); this roll’s sheet is voided.` : 'Confirms the roll number now has an active seat; the flag clears and the sheet is tied to the candidate.',
          decision: (note) =>
            d({ decision: 'ASSIGN', ...(rollTo ? { rollNo: rollTo } : {}), ...(note ? { note } : {}) }, rollTo ? `Move this sheet to ${rollTo}?` : `Assign the sheet of ${roll}?`, rollTo ? 'The printed roll number was wrong.' : 'You have checked that a seat allocation exists.', rollTo ? [`The image and answers move to ${rollTo}.`, `The record under ${roll} is voided.`, 'It is refused if the target has no seat or already has a sheet.'] : ['The sheet is tied to the allocated candidate and the flag clears.', 'It refuses if no active seat exists for this roll number.'], rollTo ? `${roll}: moved to ${rollTo}` : `${roll}: assigned`, { confirm: 'Assign' }),
        },
        {
          key: 'void',
          label: 'Void the sheet',
          icon: 'x',
          danger: true,
          effect: 'The sheet is permanently left out of scoring.',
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
        ['Sheet', <ShortId key="s" id={item.sheetId} label="sheet id" />],
        ['Shift', s?.shift ? `Shift ${s.shift}` : '—'],
        ['Sheet status', s?.status ? <StatusTag key="st" status={s.status} tone={s.status === 'READ' ? 'ok' : s.status === 'UNREADABLE' || s.status === 'CORRUPT' ? 'bad' : 'warn'} /> : '—'],
        ['Came from', hub ? `${hub}${batch ? ` · ${batch}` : ''}` : '—'],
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
        <Field label="Printed roll number was wrong? Move the sheet to" hint="Leave empty to confirm this roll number as it is.">
          <input value={rollTo} onChange={(e) => onRollTo(e.target.value)} placeholder="SG26000000" className="mono" disabled={disabled} />
        </Field>
      ) : null}
      <Field label="Note for the audit trail" hint="Optional here; required for decisions that cannot be undone.">
        <textarea value={note} onChange={(e) => onNote(e.target.value)} rows={2} maxLength={500} disabled={disabled} />
      </Field>
      <div className="wb-choices">
        {list.map((c) => (
          <div key={c.key} className={`wb-choice ${c.danger ? 'danger' : ''}`}>
            <Btn variant={c.danger ? 'danger' : 'primary'} icon={c.icon} disabled={disabled} busy={busy} onClick={() => onDecide(c.decision(note.trim()))}>
              {c.label}
            </Btn>
            <p>{c.effect}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A decision somebody already made, read-only. */
export function Resolution({ item }: { item: ReviewItem }) {
  const r = item.resolution as { request?: Record<string, unknown>; note?: string | null; at?: string } | null;
  const req = r?.request ?? {};
  const what = 'answers' in req ? 'Transcribed (marks entered from the image)' : 'decision' in req ? String(req.decision).replace(/_/g, ' ').toLowerCase() : 'keep' in req ? `Kept the ${String(req.keep).toLowerCase()} image` : 'Closed automatically';
  return (
    <div className="wb-decide">
      <Alert tone="ok" title="Resolved">
        {what.charAt(0).toUpperCase() + what.slice(1)}.
      </Alert>
      <KV
        items={[
          ['Roll number', <code key="r">{item.rollNo}</code>],
          ['Kind', KIND_META[item.kind].label],
          ['Resolved at', item.resolvedAt ? fmtStamp(item.resolvedAt, true) : '—'],
          ['Resolved by', item.resolvedBy ? <ShortId key="b" id={item.resolvedBy} label="user id" /> : 'system'],
          ['Note', r?.note || '—'],
        ]}
      />
      <JsonPeek data={item.resolution} label="What was sent and stored" />
    </div>
  );
}

export function ClaimBanner({ item, mine, until, me }: { item: ReviewItem; mine: boolean; until: string | null; me: string | undefined }) {
  if (mine || !item.claimedBy || item.claimedBy === me || !until) return null;
  return (
    <Alert tone="warn" title={`In progress: held by ${item.claimedByName ?? 'another reviewer'}`}>
      They claimed it until {fmtHm(until)} IST. You can look at it, but deciding is blocked until their claim lapses or they finish.
    </Alert>
  );
}
