import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api';
import { useExamPath } from '../../lib/exam';
import { asArray } from '../../lib/extract';
import { fmtCount, fmtEta } from '../../lib/format';
import { useDocTitle, useQuery } from '../../lib/hooks';
import { Alert, Btn, Empty, Field, KV, Panel, Skeleton, Timeline } from '../../ui/comp';
import type { TimelineItem } from '../../ui/comp';
import { ConsoleHead } from '../../ui/shell';
import { ExamGate, PanelBoundary, PanelError, StatusGuide, StatusTag, copyText, fmtLong, plainText, relTime, useTick } from './kit';
import type { GuideRow } from './kit';
import './helpdesk.css';

/* ------------------------------------------------------------------ what the lookup service says (services/lookup/routes.ts, GET timeline/:rollNo) */
interface Entry {
  at: string;
  kind: string;
  title: string;
  detail: Record<string, any>;
  traceId?: string;
}
interface CardStatus {
  state: 'NOT_RELEASED' | 'QUEUED' | 'GENERATING' | 'READY' | 'REPLACED' | string;
  version?: number;
  position?: { ordinal: number; aheadOfYou: number; runDone: number; runTotal: number; etaSeconds: number };
  centre?: { id?: string; name?: string; district?: string; address?: string } | null;
  shift?: { label?: string; date?: string; startTime?: string; endTime?: string } | null;
  seatNo?: number;
  accommodations?: { groundFloor?: boolean; scribe?: boolean } | null;
  issuedAt?: string;
  reason?: string;
  message?: string;
}
interface Doc {
  rollNo: string;
  candidate: { candidateId: string; name: string };
  card: CardStatus;
  result: { state: 'NOT_ANNOUNCED' | 'ANNOUNCED' | 'LIVE' | string; revision: number | null };
  answers?: { whereIsMyAdmitCard?: string; whyDidMyMarksChange?: string };
  count: number;
  entries: Entry[];
}

const ROLL = /^[A-Za-z0-9-]{3,24}$/;

const BAD = new Set(['CARD_INVALIDATED', 'SHEET_FLAGGED', 'SHEET_VOIDED', 'SHEET_UNREADABLE']);
const RUN_WORD: Record<string, string> = { FULL: 'the allotment run', TOPUP: 'a top-up run', CANCEL_MOVE: 'a centre cancellation' };
const REASON: Record<string, string> = { SEAT_CHANGED: 'seat or centre changed', PHOTO_UPDATED: 'photo updated', WITHDRAWN: 'application withdrawn', REISSUED: 'replaced by a newer card' };

/** the extra line under a timeline title, in plain words, from the fields the service attaches */
function describe(e: Entry): ReactNode {
  const d = e.detail ?? {};
  switch (e.kind) {
    case 'APPLICATION_SUBMITTED':
      return d.waiverClaim?.category ? `Roll number ${d.rollNo ?? ''} issued. Waiver claimed: ${String(d.waiverClaim.category).replace(/_/g, ' ')}.` : d.rollNo ? `Roll number ${d.rollNo} issued.` : null;
    case 'SEAT_ASSIGNED':
    case 'SEAT_MOVED':
      return [d.run ? `By ${RUN_WORD[d.run] ?? 'an allotment run'}` : null, d.fallback ? 'placed in the fallback district because the preferred ones were full' : null].filter(Boolean).join('; ') || null;
    case 'CARD_ISSUED':
      return d.urgent ? 'Produced through the priority lane, ahead of the bulk release.' : null;
    case 'CARD_INVALIDATED':
      return `Why: ${REASON[d.reason] ?? String(d.reason ?? '').toLowerCase().replace(/_/g, ' ')}. Its QR code shows “replaced” from this moment.`;
    case 'SHEET_FLAGGED':
      return d.detail ? plainText(String(d.detail)) : null;
    case 'RESULT_PUBLISHED':
      return typeof d.changedCount === 'number' && d.changedCount > 0 ? `${fmtCount(d.changedCount)} candidates’ results changed in this revision` : null;
    default:
      return null;
  }
}

function HelpdeskDesk() {
  useDocTitle('Helpdesk');
  const ex = useExamPath();
  const [sp, setSp] = useSearchParams();
  const roll = (sp.get('roll') ?? '').trim().toUpperCase();
  const [text, setText] = useState(roll);
  const [bad, setBad] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setText(roll), [roll]);
  useEffect(() => {
    if (!roll) input.current?.focus();
  }, [roll]);

  const q = useQuery<Doc>(async (signal) => api<Doc>(ex(`/timeline/${encodeURIComponent(roll)}?limit=300`) ?? '', { signal }), [roll, ex('')], { enabled: ROLL.test(roll) && !!ex(''), pollMs: 20_000 });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = text.trim().toUpperCase();
    if (!ROLL.test(v)) {
      setBad('A roll number is letters and digits, for example SG26000123.');
      input.current?.focus();
      return;
    }
    setBad(null);
    setSp(
      (prev) => {
        const n = new URLSearchParams(prev);
        n.set('roll', v);
        return n;
      },
      { replace: false },
    );
    if (v === roll) void q.reload();
  };

  return (
    <div className="kit-page hd-page stack">
      <ConsoleHead
        title="Helpdesk"
        lede="Look a candidate up by roll number to see what has happened to their application, in order, and to answer the two questions candidates ask most."
      />
      <Alert tone="info" title="What you can and cannot see here">
        Names are masked (for example “V*** G***”). This desk never shows a date of birth, phone number or e-mail, so do not ask a caller for them: candidates prove who they are on the public pages. Nothing about a result is shown before its announced minute, not even to staff.
      </Alert>
      <Panel dense>
        <form className="hd-form" onSubmit={submit}>
          <Field label="Roll number" error={bad ?? undefined}>
            {(id) => <input id={id} ref={input} className="mono" value={text} onChange={(e) => setText(e.target.value.toUpperCase())} placeholder="SG26000123" autoComplete="off" spellCheck={false} maxLength={24} />}
          </Field>
          <Btn type="submit" busy={q.loading}>
            Look up
          </Btn>
        </form>
      </Panel>

      {!roll ? (
        <Empty title="Enter the caller’s roll number">
          You will see their timeline, plain-language answers for “where is my admit card?” and “why did my marks change?”, and exactly what the candidate sees on their own page.
        </Empty>
      ) : q.loading && !q.data ? (
        <Panel dense>
          <Skeleton lines={6} h={18} />
        </Panel>
      ) : q.error && !q.data ? (
        <PanelError error={q.error} service="Candidate history" missing={`No candidate holds roll number ${roll}. Check the digits with the caller; roll numbers look like SG26000123.`} onRetry={() => void q.reload()} />
      ) : q.data ? (
        <PanelBoundary what="The candidate’s timeline">
          <Result doc={q.data} stale={!!q.error} />
        </PanelBoundary>
      ) : null}
    </div>
  );
}

/* ================================================================== one candidate */

function Result({ doc, stale }: { doc: Doc; stale: boolean }) {
  const entries = useMemo(() => asArray<Entry>(doc, 'entries'), [doc]);
  const [newest, setNewest] = useState(false);
  const shown = useMemo(() => (newest ? [...entries].reverse() : entries), [entries, newest]);
  const lastAt = entries.length ? entries[entries.length - 1]!.at : null;
  const items: TimelineItem[] = shown.map((e) => ({
    when: <Stamp at={e.at} />,
    what: e.title,
    more: describe(e),
    state: BAD.has(e.kind) ? 'bad' : e.at === lastAt ? 'now' : 'done',
  }));

  return (
    <div className="hd-grid">
      <div className="stack">
        {stale ? <Alert tone="warn">Showing the last timeline we read; we are reconnecting.</Alert> : null}
        <Panel
          title="Timeline"
          dense
          actions={
            <Btn size="sm" variant="ghost" onClick={() => setNewest(!newest)} title="Reverse the order of the timeline">
              {newest ? 'Newest first' : 'Oldest first'}
            </Btn>
          }
        >
          {shown.length ? (
            <div className="hd-tl">
              <Timeline items={items} />
            </div>
          ) : (
            <Empty title="Nothing recorded yet">Events appear here as the application moves along.</Empty>
          )}
          <p className="muted small" style={{ margin: '12px 0 0' }}>
            The highlighted marker is the latest event; red ones stopped being valid or need attention.
          </p>
        </Panel>
        <details className="kit-more">
          <summary>More details: what the candidate sees, and what each admit-card status means</summary>
          <div className="stack">
            <CardAsSeen card={doc.card} />
            <StatusGuide label="Admit card statuses" rows={guideRows(doc.card.state)} />
          </div>
        </details>
      </div>

      <div className="stack">
        <Panel dense>
          <div className="hd-who">
            <div>
              <span className="k">Roll number</span>
              <b className="mono">{doc.rollNo}</b>
            </div>
            <div>
              <span className="k">Candidate</span>
              <b>{doc.candidate.name}</b>
              <span className="muted small"> name masked</span>
            </div>
          </div>
        </Panel>
        <Answer
          title="Where is my admit card?"
          text={doc.answers?.whereIsMyAdmitCard ?? fallbackCard(doc.card)}
          note="Worked out from the candidate’s own timeline and card record."
        />
        <Answer
          title="Why did my marks change?"
          text={doc.answers?.whyDidMyMarksChange ?? fallbackMarks(doc)}
          note={doc.result.state === 'LIVE' ? `Result revision ${doc.result.revision ?? '—'} is declared.` : doc.result.state === 'ANNOUNCED' ? 'The result is announced but not yet declared. Nothing about it is shown to anyone, staff included, until the announced minute.' : 'No result has been announced.'}
        />
      </div>
    </div>
  );
}

/** relative and absolute time of one event */
function Stamp({ at }: { at: string }) {
  useTick();
  return (
    <>
      {fmtLong(at, true)} <span className="muted">· {relTime(at)}</span>
    </>
  );
}

function Answer({ title, text, note }: { title: string; text: string; note?: string }) {
  const [done, setDone] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <Panel title={title} dense>
      <div className="stack-sm">
        <blockquote className="hd-answer">{text}</blockquote>
        <div className="row" style={{ gap: 10 }}>
          <Btn
            size="sm"
            variant="outline"
            onClick={() =>
              void copyText(text).then((ok) => {
                if (!ok) return;
                setDone(true);
                window.clearTimeout(timer.current);
                timer.current = window.setTimeout(() => setDone(false), 1800);
              })
            }
          >
            {done ? 'Copied' : 'Copy the answer'}
          </Btn>
          <span className="sr-only" role="status" aria-live="polite">
            {done ? 'Answer copied to the clipboard' : ''}
          </span>
          {note ? <span className="muted small">{note}</span> : null}
        </div>
      </div>
    </Panel>
  );
}

const fallbackCard = (c: CardStatus): string => c.message ?? 'No admit card information is available for this candidate yet.';
function fallbackMarks(d: Doc): string {
  if (d.result.state !== 'LIVE') return 'Results are not published yet.';
  const last = [...d.entries].reverse().find((e) => e.kind === 'RESULT_PUBLISHED');
  return last ? `${last.title}.` : 'No result is recorded for this candidate in the published revision.';
}

/* the same status the candidate gets on their own admit-card page and on the public status tool */
function CardAsSeen({ card }: { card: CardStatus }) {
  const rows: Array<[ReactNode, ReactNode]> = [];
  if (card.version) rows.push(['Version', `v${card.version}`]);
  if (card.position) {
    rows.push(['Place in the queue', `${fmtCount(card.position.ordinal)} of ${fmtCount(card.position.runTotal)}`]);
    rows.push(['Ahead of them', `${fmtCount(card.position.aheadOfYou)} cards, about ${fmtEta(card.position.etaSeconds).replace(/^about /, '')}`]);
  }
  if (card.centre?.name) rows.push(['Centre', `${card.centre.name}${card.centre.district ? `, ${card.centre.district}` : ''}`]);
  if (card.shift?.label) rows.push(['Shift', `${card.shift.label}${card.shift.date ? `, ${card.shift.date}` : ''}${card.shift.startTime ? ` at ${card.shift.startTime}` : ''}`]);
  if (card.seatNo !== undefined) rows.push(['Seat', String(card.seatNo)]);
  if (card.accommodations && (card.accommodations.groundFloor || card.accommodations.scribe)) rows.push(['Arrangements', [card.accommodations.groundFloor ? 'ground floor' : '', card.accommodations.scribe ? 'scribe' : ''].filter(Boolean).join(' and ')]);
  if (card.issuedAt) rows.push(['Issued', fmtLong(card.issuedAt)]);
  return (
    <Panel title="What the candidate sees" dense>
      <div className="stack-sm">
        <div className="row" style={{ gap: 8 }}>
          <StatusTag status={card.state} />
          <span className="muted small">same wording as their own admit-card page and the public status tool</span>
        </div>
        {card.message ? <p style={{ margin: 0 }}>{card.message}</p> : null}
        {rows.length ? <KV table items={rows} /> : null}
        {card.reason ? <p className="muted small" style={{ margin: 0 }}>Reason recorded: {REASON[card.reason] ?? card.reason.toLowerCase().replace(/_/g, ' ')}.</p> : null}
      </div>
    </Panel>
  );
}

function guideRows(state: string): GuideRow[] {
  return [
    { status: 'Not released yet', means: 'Admit cards are not out yet, or the application was withdrawn.', next: 'If cards were announced for today, check the admit card desk; otherwise tell the caller when they will be released.', current: state === 'NOT_RELEASED' },
    { status: 'In the queue', means: 'The card is waiting in the queue; its place and an estimate are shown.', next: 'Read out the place and the estimate. Nothing for the caller to do; do not raise a new request.', current: state === 'QUEUED' },
    { status: 'Being generated', means: 'Their turn has come; the card is being produced now.', next: 'Ask the caller to refresh in a minute.', current: state === 'GENERATING' },
    { status: 'Ready', means: 'The card is produced and valid; its QR code verifies.', next: 'Tell the caller to download it from the candidate corner and print it.', current: state === 'READY' },
    { status: 'Replaced by a newer card', means: 'The old card is no longer valid because the seat, centre or photo changed. A new card is coming.', next: 'Tell the caller not to use the old printout. Quote the new place in the queue; it goes ahead of the bulk release.', current: state === 'REPLACED' },
  ];
}



export default function Helpdesk() {
  return (
    <ExamGate>
      <HelpdeskDesk />
    </ExamGate>
  );
}
