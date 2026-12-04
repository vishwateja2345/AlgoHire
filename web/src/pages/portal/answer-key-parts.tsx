/* The pieces of the answer-key page: the version picker, the objection form and the list of objections already raised.
   (The 150-answer grid is in answer-key-grid.tsx.) */
import type { ReactNode } from 'react';
import { fmtInr } from '../../lib/api';
import { fmtStamp } from '../../lib/format';
import type { IntentDoc, PaymentsDoc, RefundDoc } from '../../lib/portal';
import { Btn, ErrorNote } from '../../ui/comp';
import { StatusTag, refNo } from './kit';
import { changeText, entryText, feeOutcomes, lettersOf, refundOf, statusText, versionKind } from './answer-key-model';
import type { Batch, Change, KeyMeta, Objection, Pick } from './answer-key-model';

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
        <h2 id="ak-form-h" tabIndex={-1}>Your answers and reasons</h2>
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
          I understand that if the Board changes the key for a question, the change applies to every candidate who sat my paper, so my own marks may go up or down. I understand that the fee is refunded only for objections that are upheld, and that I cannot edit or withdraw these objections after I continue.
        </span>
      </label>
      {showIssues && issues.some((i) => i.key === 'ob-consent') ? <p className="ak-err">Tick the box to say you understand.</p> : null}

      <div className="ak-submit">
        <Btn busy={busy} onClick={onSubmit}>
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
  if (o.status === 'REJECTED') return <>Not refunded: the objection was rejected because the key for this question did not change.</>;
  if (o.status === 'FILED') return <>Refunded only if upheld.</>;
  return <>Nothing to refund: the fee has not been paid.</>;
}

export function BatchCard({ view, refunds, feePaise, payable, busy, onPay, onBank }: { view: BatchView; refunds?: PaymentsDoc['refunds']; feePaise: number; payable: boolean; busy: boolean; onPay: (batchId: string) => void; onBank?: (intent: IntentDoc) => void }) {
  const { batch, rows, intent } = view;
  const awaiting = batch.status !== 'PAID' && rows.some((r) => r.status === 'AWAITING_PAYMENT');
  const refunded = rows.reduce((s, o) => s + (refundOf(o, refunds)?.status === 'PROCESSED' ? (refundOf(o, refunds)?.amountPaise ?? 0) : 0), 0);
  // what the payments service says about the payment for this batch decides which action is offered
  // the payments service marks an intent PENDING as soon as the bank holds an order for it; without an order the bank never answered
  const open = !!intent && (intent.status === 'PENDING' || intent.status === 'CREATED');
  const verifying = awaiting && !!intent && ((open && !intent.orderId) || intent.status === 'DISPUTED');
  const atBank = awaiting && open && !!intent?.orderId;
  return (
    <article className="ak-batch" aria-labelledby={`bh-${batch.batchId}`}>
      <header>
        <h3 id={`bh-${batch.batchId}`}>
          {rows.length === 1 ? 'Objection to 1 question' : `Objections to ${rows.length} questions`}
          <span className="qs">{rows.map((r) => `Q${r.q}`).join(', ')}</span>
        </h3>
        <p className="muted small">
          {fmtInr(batch.amountPaise)} · against key version {batch.filedAgainstVersion ?? rows[0]?.filedAgainstVersion ?? '—'} · saved {fmtStamp(batch.createdAt)} · reference {refNo(batch.batchId)}
        </p>
        <p className="small">
          {batch.status === 'PAID' ? (
            <>
              Paid {fmtInr(intent?.capturedAmountPaise ?? batch.amountPaise)} {batch.paidAt || intent?.capturedAt ? `on ${fmtStamp(batch.paidAt ?? intent?.capturedAt)}` : ''}
              {intent ? <>. Payment reference {refNo(intent.id)}</> : null}
              {refunded ? (
                <>
                  . Refunded {fmtInr(refunded)}; net {fmtInr((intent?.capturedAmountPaise ?? batch.amountPaise) - refunded)}
                </>
              ) : null}
              .
            </>
          ) : verifying ? (
            <b>{intent?.status === 'DISPUTED' ? 'Your payment is under review by the Board’s finance desk.' : 'Payment pending verification.'} Do not pay again; these are filed as soon as the bank confirms the payment.</b>
          ) : atBank ? (
            <>A payment for this batch is open at the bank and has not been confirmed to the Board yet. If you have already paid, these are filed as soon as it is. If you have not, continue at the bank. You cannot be charged twice for one order.</>
          ) : (
            <>Not paid yet, so these are not filed. Nothing has been charged.</>
          )}
        </p>
        {awaiting && payable && !verifying ? (
          atBank && onBank && intent ? (
            <Btn size="sm" onClick={() => onBank(intent)}>
              Continue to the bank
            </Btn>
          ) : (
            <Btn size="sm" busy={busy} onClick={() => onPay(batch.batchId)}>
              Pay {fmtInr(batch.amountPaise)} to file
            </Btn>
          )
        ) : null}
        {awaiting && !payable && !verifying ? <p className="small muted">The objection window has closed, so this batch can no longer be filed. Nothing was charged. If you think this is wrong, call the helpline.</p> : null}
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
              const st = statusText(o.status);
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
