/* The pieces of the answer-key page: the 150-answer grid, the version picker, the objection form and the list of objections already raised. */
import { memo, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { fmtInr } from '../../lib/api';
import { fmtStamp } from '../../lib/format';
import type { IntentDoc, PaymentsDoc, RefundDoc } from '../../lib/portal';
import { Btn, ErrorNote } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { StatusTag } from './kit';
import { STATUS_TEXT, changeText, entryText, feeOutcomes, isDropped, lettersOf, refundOf, shortId, versionKind } from './answer-key-model';
import type { Batch, Change, KeyMeta, ObjStatus, Objection, Pick } from './answer-key-model';

/* ------------------------------------------------------------------ the grid */
interface GridProps {
  answers: string[];
  /** the version it is compared with: a question whose entry differs is marked "was X" */
  before?: string[];
  objected: Map<number, ObjStatus>;
  picked: Set<number>;
  canPick: boolean;
  onToggle: (q: number) => void;
}

function CellFace({ e, was }: { e: string; was?: string }) {
  if (isDropped(e)) return <span className="a drop">dropped</span>;
  const l = lettersOf(e);
  return (
    <>
      <span className={`a${l.length > 1 ? ' multi' : ''}`}>{l.length === 2 ? `${l[0]} or ${l[1]}` : l.join(', ')}</span>
      {was !== undefined ? <span className="w">was {isDropped(was) ? 'dropped' : lettersOf(was).join(', ')}</span> : null}
    </>
  );
}

/** 150 answers, ten to a row (five on a phone). With `canPick` every question is a button (one tab stop; arrow keys move). */
export const KeyGrid = memo(function KeyGrid({ answers, before, objected, picked, canPick, onToggle }: GridProps) {
  const ref = useRef<HTMLOListElement>(null);
  const [focusQ, setFocusQ] = useState(1);
  const total = answers.length;

  const onKey = (ev: KeyboardEvent, q: number) => {
    const cols = ref.current ? getComputedStyle(ref.current).gridTemplateColumns.split(' ').length || 10 : 10;
    const rowStart = q - ((q - 1) % cols);
    let n = q;
    switch (ev.key) {
      case 'ArrowRight':
        n = q + 1;
        break;
      case 'ArrowLeft':
        n = q - 1;
        break;
      case 'ArrowDown':
        n = q + cols;
        break;
      case 'ArrowUp':
        n = q - cols;
        break;
      case 'Home':
        n = ev.ctrlKey ? 1 : rowStart;
        break;
      case 'End':
        n = ev.ctrlKey ? total : Math.min(total, rowStart + cols - 1);
        break;
      default:
        return;
    }
    ev.preventDefault();
    n = Math.max(1, Math.min(total, n));
    setFocusQ(n);
    ref.current?.querySelector<HTMLButtonElement>(`[data-q="${n}"]`)?.focus();
  };

  return (
    <ol className="ak-grid" ref={ref} aria-label={`Answer key for your shift, questions 1 to ${total}`}>
      {answers.map((e, i) => {
        const q = i + 1;
        const was = before && before[i] !== undefined && before[i] !== e ? before[i] : undefined;
        const st = objected.get(q);
        const isPicked = picked.has(q);
        const blocked = !!st || isDropped(e);
        const cls = ['ak-cell', was !== undefined ? 'chg' : '', isDropped(e) ? 'drop' : '', isPicked ? 'sel' : '', st ? `obj ${st.toLowerCase()}` : ''].filter(Boolean).join(' ');
        const speech = [
          `Question ${q}: ${isDropped(e) ? 'dropped, everyone is credited' : `answer ${entryText(e)}`}.`,
          was !== undefined ? `Changed from ${entryText(was)} in this version.` : '',
          st ? `You objected to it: ${STATUS_TEXT[st]?.label ?? st}.` : '',
          canPick && !st ? (isDropped(e) ? 'It cannot be contested.' : isPicked ? 'Selected to contest. Press Space to remove it.' : 'Press Space to contest this answer.') : '',
        ]
          .filter(Boolean)
          .join(' ');
        const face = (
          <>
            <span className="n" aria-hidden="true">
              {q}
            </span>
            <span className="face" aria-hidden="true">
              <CellFace e={e} was={was} />
            </span>
            {st ? (
              <span className="s" aria-hidden="true">
                {STATUS_TEXT[st]?.label ?? st}
              </span>
            ) : null}
            {isPicked ? (
              <span className="tick" aria-hidden="true">
                <Icon name="check" size={13} stroke={2.6} />
              </span>
            ) : null}
            <span className="sr-only">{speech}</span>
          </>
        );
        return (
          <li key={q} className={cls}>
            {canPick ? (
              <button
                type="button"
                data-q={q}
                aria-pressed={isPicked}
                aria-disabled={blocked || undefined}
                tabIndex={q === focusQ ? 0 : -1}
                onFocus={() => setFocusQ(q)}
                onKeyDown={(ev) => onKey(ev, q)}
                onClick={() => {
                  if (!blocked) onToggle(q);
                }}
              >
                {face}
              </button>
            ) : (
              <div>{face}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
});

/* ------------------------------------------------------------------ version picker */
export function VersionPicker({ versions, value, latest, onChange }: { versions: KeyMeta[]; value: number; latest: number; onChange: (v: number) => void }) {
  return (
    <div className="ak-versions" role="group" aria-label="Key version">
      {versions.map((v) => (
        <button key={v.version} type="button" aria-pressed={v.version === value} onClick={() => onChange(v.version)}>
          <b>Version {v.version}</b>
          <span>{versionKind(v)}</span>
          {v.version === latest ? <em>Latest</em> : null}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ the objection form */
export interface FormIssue {
  key: string;
  message: string;
}

export function validatePicks(picks: Record<number, Pick>, key: (q: number) => string): FormIssue[] {
  const out: FormIssue[] = [];
  for (const q of Object.keys(picks).map(Number).sort((a, b) => a - b)) {
    const p = picks[q]!;
    const accepted = lettersOf(key(q));
    if (!p.claimed) out.push({ key: `ob-claim-${q}`, message: `Question ${q}: choose the answer you say is right` });
    else if (accepted.includes(p.claimed)) out.push({ key: `ob-claim-${q}`, message: `Question ${q}: ${p.claimed} is already accepted in the key; choose a different answer` });
    if (!p.reason.trim()) out.push({ key: `ob-reason-${q}`, message: `Question ${q}: say why the key is wrong` });
  }
  return out;
}

const MAX_REASON = 1000;

interface BuilderProps {
  picks: Record<number, Pick>;
  keyOf: (q: number) => string;
  options: string[];
  feePaise: number;
  issues: FormIssue[];
  showIssues: boolean;
  consent: boolean;
  busy: boolean;
  onChange: (q: number, p: Pick) => void;
  onRemove: (q: number) => void;
  onClear: () => void;
  onConsent: (v: boolean) => void;
  onSubmit: () => void;
  version: number;
}

export function ObjectionForm({ picks, keyOf, options, feePaise, issues, showIssues, consent, busy, onChange, onRemove, onClear, onConsent, onSubmit, version }: BuilderProps) {
  const qs = Object.keys(picks).map(Number).sort((a, b) => a - b);
  const n = qs.length;
  const byKey = new Map(issues.map((i) => [i.key, i.message]));
  return (
    <section className="ak-form" id="ak-form" aria-labelledby="ak-form-h">
      <div className="ak-form-head">
        <h2 id="ak-form-h">Your objections</h2>
        <button type="button" className="linkish" onClick={onClear}>
          Clear all
        </button>
      </div>
      <p className="muted small">
        Against key version {version}. For each question choose the answer you say is right and give your reason. One objection per question; look at the key, not at what you marked on your sheet.
      </p>

      <ul className="ak-picks">
        {qs.map((q) => {
          const p = picks[q]!;
          const k = keyOf(q);
          const accepted = lettersOf(k);
          const claimErr = showIssues ? byKey.get(`ob-claim-${q}`) : undefined;
          const reasonErr = showIssues ? byKey.get(`ob-reason-${q}`) : undefined;
          return (
            <li key={q} className="ak-pick">
              <fieldset>
                <legend>
                  Question {q}
                  <span className="muted"> · the key says {entryText(k)}</span>
                </legend>
                <div className={`ak-claim${claimErr ? ' err' : ''}`} id={`ob-claim-${q}`} tabIndex={-1} role="radiogroup" aria-label={`Answer you say is right for question ${q}`} aria-invalid={claimErr ? true : undefined}>
                  {options.map((o) => {
                    const same = accepted.includes(o);
                    return (
                      <label key={o} className={`ak-opt${p.claimed === o ? ' on' : ''}${same ? ' key' : ''}`}>
                        <input type="radio" name={`claim-${q}`} value={o} checked={p.claimed === o} disabled={same} onChange={() => onChange(q, { ...p, claimed: o })} />
                        <span>{o}</span>
                        {same ? <small>the key</small> : null}
                      </label>
                    );
                  })}
                </div>
                {claimErr ? <p className="ak-err">{claimErr}</p> : null}
                <label className="ak-reason" htmlFor={`ob-reason-${q}`}>
                  Why is the key wrong?
                </label>
                <textarea
                  id={`ob-reason-${q}`}
                  rows={3}
                  maxLength={MAX_REASON}
                  value={p.reason}
                  aria-invalid={reasonErr ? true : undefined}
                  aria-describedby={reasonErr ? `ob-reason-${q}-e` : `ob-reason-${q}-c`}
                  onChange={(e) => onChange(q, { ...p, reason: e.target.value })}
                />
                <div className="ak-reason-foot">
                  {reasonErr ? (
                    <p className="ak-err" id={`ob-reason-${q}-e`}>
                      {reasonErr}
                    </p>
                  ) : (
                    <span className="muted small" id={`ob-reason-${q}-c`}>
                      Name the source or rule that supports your answer.
                    </span>
                  )}
                  <span className="muted small num">
                    {p.reason.length}/{MAX_REASON}
                  </span>
                </div>
                <button type="button" className="linkish small" onClick={() => onRemove(q)}>
                  Remove question {q}
                </button>
              </fieldset>
            </li>
          );
        })}
      </ul>

      <div className="ak-total" aria-live="polite">
        <span>
          {n} question{n === 1 ? '' : 's'} × {fmtInr(feePaise)}
        </span>
        <b className="num">{fmtInr(n * feePaise)}</b>
      </div>

      <details className="ak-example">
        <summary>What you get back, in each case</summary>
        <div className="table-wrap">
          <table className="dt dense">
            <thead>
              <tr>
                <th scope="col">If the Board upholds</th>
                <th scope="col" className="r">
                  Refund
                </th>
                <th scope="col" className="r">
                  You end up paying
                </th>
              </tr>
            </thead>
            <tbody>
              {feeOutcomes(n, feePaise).map((o) => (
                <tr key={o.upheld}>
                  <td>{o.upheld === 0 ? 'none of them' : o.upheld === n ? (n === 1 ? 'it' : `all ${n}`) : `${o.upheld} of ${n}`}</td>
                  <td className="num r">{fmtInr(o.refundPaise)}</td>
                  <td className="num r">{fmtInr(o.netPaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <label className={`ak-consent check${showIssues && issues.some((i) => i.key === 'ob-consent') ? ' err' : ''}`}>
        <input id="ob-consent" type="checkbox" checked={consent} onChange={(e) => onConsent(e.target.checked)} />
        <span>
          I understand that if the Board changes the key it changes for every candidate in my shift, so my own marks may go up or down. I understand that the fee is refunded only for objections that are upheld, and that I cannot edit or withdraw these objections after I continue.
        </span>
      </label>
      {showIssues && issues.some((i) => i.key === 'ob-consent') ? <p className="ak-err">Tick the box to say you understand.</p> : null}

      <div className="ak-submit">
        <Btn icon="credit-card" busy={busy} onClick={onSubmit}>
          Pay {fmtInr(n * feePaise)} and file {n} objection{n === 1 ? '' : 's'}
        </Btn>
        <p className="muted small">The next page is the bank’s payment page. Your objections count as filed only once the payment is confirmed.</p>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ what has already been raised */
export interface BatchView {
  batch: Batch;
  rows: Objection[];
  intent?: IntentDoc;
}

function refundLine(o: Objection, r: RefundDoc | undefined, feePaise: number): ReactNode {
  if (o.status === 'UPHELD') {
    const amt = r?.amountPaise ?? o.refundPaise ?? feePaise;
    if (r?.status === 'PROCESSED') return <>Refunded {fmtInr(amt)} on {fmtStamp(r.processedAt)}. Refunded once; it will not be repeated.</>;
    if (r?.status === 'REJECTED') return <>The refund of {fmtInr(amt)} was returned by the bank; the payments desk is following it up.</>;
    if (r) return <>Refund of {fmtInr(amt)} requested {fmtStamp(r.requestedAt)}; the bank is processing it.</>;
    return <>Refund of {fmtInr(amt)} is due; it is raised automatically and will show here.</>;
  }
  if (o.status === 'REJECTED') return <>Not refunded: the key did not change.</>;
  if (o.status === 'FILED') return <>Refunded only if upheld.</>;
  return <>Nothing to refund: the fee has not been paid.</>;
}

export function BatchCard({ view, refunds, feePaise, payable, busy, onPay }: { view: BatchView; refunds?: PaymentsDoc['refunds']; feePaise: number; payable: boolean; busy: boolean; onPay: (batchId: string) => void }) {
  const { batch, rows, intent } = view;
  const awaiting = batch.status !== 'PAID' && rows.some((r) => r.status === 'AWAITING_PAYMENT');
  const refunded = rows.reduce((s, o) => s + (refundOf(o, refunds)?.status === 'PROCESSED' ? (refundOf(o, refunds)?.amountPaise ?? 0) : 0), 0);
  return (
    <article className="ak-batch" aria-labelledby={`bh-${batch.batchId}`}>
      <header>
        <h3 id={`bh-${batch.batchId}`}>
          Batch <span className="mono">{shortId(batch.batchId)}</span>
        </h3>
        <p className="muted small">
          {rows.length} question{rows.length === 1 ? '' : 's'} · {fmtInr(batch.amountPaise)} · against key version {batch.filedAgainstVersion ?? rows[0]?.filedAgainstVersion ?? '—'} · created {fmtStamp(batch.createdAt)}
        </p>
        <p className="small">
          {batch.status === 'PAID' ? (
            <>
              Paid {fmtInr(intent?.capturedAmountPaise ?? batch.amountPaise)} {batch.paidAt || intent?.capturedAt ? `on ${fmtStamp(batch.paidAt ?? intent?.capturedAt)}` : ''}
              {intent ? (
                <>
                  . Payment reference <span className="mono">{intent.id}</span>
                </>
              ) : null}
              {refunded ? (
                <>
                  . Refunded {fmtInr(refunded)}; net {fmtInr((intent?.capturedAmountPaise ?? batch.amountPaise) - refunded)}
                </>
              ) : null}
              .
            </>
          ) : (
            <>Not paid yet, so these are not filed.</>
          )}
        </p>
        {awaiting && payable ? (
          <Btn size="sm" icon="credit-card" busy={busy} onClick={() => onPay(batch.batchId)}>
            Pay {fmtInr(batch.amountPaise)} to file
          </Btn>
        ) : null}
        {awaiting && !payable ? <p className="small muted">The window has closed; ask the helpline about paying for this batch.</p> : null}
      </header>
      <div className="table-wrap">
        <table className="dt ak-otab">
          <thead>
            <tr>
              <th scope="col">Question</th>
              <th scope="col">You claimed</th>
              <th scope="col">Status</th>
              <th scope="col">Decision and refund</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => {
              const st = STATUS_TEXT[o.status] ?? { label: o.status, tone: 'doing' as const, plain: '' };
              const r = refundOf(o, refunds);
              return (
                <tr key={o.objectionId}>
                  <td data-label="Question" className="num">
                    Q{o.q}
                  </td>
                  <td data-label="You claimed">
                    <b>{o.claimed}</b>
                    <span className="muted small block ak-why">“{o.reason}”</span>
                  </td>
                  <td data-label="Status">
                    <StatusTag tone={st.tone}>{st.label}</StatusTag>
                  </td>
                  <td data-label="Decision and refund">
                    {o.note ? (
                      <p className="ak-note">{o.note}</p>
                    ) : (
                      <p className="muted small">{st.plain}</p>
                    )}
                    {o.decidedAt || o.decidedInVersion ? (
                      <p className="muted small">
                        Decided{o.decidedInVersion ? ` in key version ${o.decidedInVersion}` : ''}
                        {o.decidedAt ? ` on ${fmtStamp(o.decidedAt)}` : ''}.
                      </p>
                    ) : null}
                    <p className="small">{refundLine(o, r, feePaise)}</p>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </article>
  );
}

/* ------------------------------------------------------------------ small displays */
export function ChangeList({ changes, version, base }: { changes: Change[]; version: number; base: number | null }) {
  if (base === null) return <p className="muted">Version {version} is the first key, so there is nothing to compare it with.</p>;
  if (!changes.length) return <p className="ak-nochg">No change for your shift between version {base} and version {version}. Every answer is as it was.</p>;
  return (
    <ul className="ak-changes">
      {changes.map((c) => (
        <li key={c.q} className={c.kind === 'DROPPED' ? 'drop' : ''}>
          {changeText(c)}
        </li>
      ))}
    </ul>
  );
}

/** A failed load of the key's answers, kept apart so the page can still show everything else. */
export function KeyLoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return <ErrorNote error={error} onRetry={onRetry} title="We could not load the answers of this version" />;
}
