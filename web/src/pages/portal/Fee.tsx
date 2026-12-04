/* /portal/fee: pay the examination fee, watch it being confirmed, keep the receipt.

   POST payments/fee answers 201 (an order exists at the bank: go and pay), 202 (the bank did not answer in time: the payment is
   PENDING, do NOT pay again, we keep checking) or 200 (an existing payment: already paid, waived, under review or waiting at the bank).
   The page therefore never decides anything itself: it asks for the candidate's payments, shows them as they are, and polls while one is open. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { apiFull, fmtInr, newKey } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtHms, fmtStamp } from '../../lib/format';
import { useApi, useDocTitle } from '../../lib/hooks';
import { notifyAppChanged, useMyApplication, useMyPayments } from '../../lib/portal';
import type { IntentDoc, LedgerDoc, PaymentsDoc, RefundDoc } from '../../lib/portal';
import { waiverLabel } from './application-model';
import { Alert, Badge, Btn, CopyButton, ErrorNote, LinkBtn, SectionTitle, Skeleton, Spinner } from '../../ui/comp';
import { Emblem } from '../../ui/graphics';
import { Icon } from '../../ui/Icon';
import { BOARD, HELPLINE, PageHead } from '../../ui/shell';
import { Countdown, HOW_CONFIRMED, Live, ServerError, StatusTag, fmtMoney, fmtWhen, humanize, intentStatus, useExamClock } from './kit';
import './fee.css';

const LIVE = ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED'];
const byTime = (a: IntentDoc, b: IntentDoc): number => String(a.createdAt).localeCompare(String(b.createdAt)) || (a.attempt ?? 0) - (b.attempt ?? 0);

type Mode = 'loading' | 'error' | 'draft' | 'withdrawn' | 'paid' | 'waived' | 'disputed' | 'unknown' | 'verifying' | 'atbank' | 'due' | 'settled';

/* ------------------------------------------------------------------ page */
export default function Fee() {
  useDocTitle('Fee and receipts');
  const ex = useExamPath();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const fromBank = sp.get('from') === 'bank';
  const bankResult = sp.get('result');
  const { exam } = useExam();
  const app = useMyApplication();
  const clock = useExamClock();
  const policy = useApi<{ waiverCategories?: string[]; amountPaise?: number }>(ex('/payments/policy'));

  const isOpen = (d?: PaymentsDoc): boolean => !!d && (d.intents.some((i) => i.purpose === 'EXAM_FEE' && (i.status === 'CREATED' || i.status === 'PENDING')) || d.obligations.some((o) => o.purpose === 'EXAM_FEE' && o.status === 'IN_PROGRESS'));
  const pay = useMyPayments((d) => (isOpen(d) ? 3000 : null));

  const doc = pay.data;
  const feeIntents = useMemo(() => (doc?.intents ?? []).filter((i) => i.purpose === 'EXAM_FEE').sort(byTime), [doc]);
  const live = feeIntents.find((i) => LIVE.includes(i.status));
  const last = feeIntents[feeIntents.length - 1];
  const obligation = doc?.obligations.find((o) => o.purpose === 'EXAM_FEE');
  const a = app.data;
  const profile = a?.profile;
  const claim = profile?.waiverClaim ?? null;
  const amount = obligation?.amountPaise ?? a?.feeDue?.amountPaise ?? exam?.feePaise ?? 0;
  const bankPaid = fromBank && bankResult === 'success';

  const mode: Mode = (() => {
    if (a === undefined || (doc === undefined && !pay.error)) return 'loading';
    if (doc === undefined) return 'error';
    if (!a || a.status === 'DRAFT') return 'draft';
    if (a.status === 'WITHDRAWN') return 'withdrawn';
    if (live?.status === 'CAPTURED') return 'paid';
    if (live?.status === 'WAIVED' || a.feeStatus === 'WAIVED') return 'waived';
    if (live?.status === 'DISPUTED') return 'disputed';
    if (live && (live.status === 'CREATED' || live.status === 'PENDING')) {
      if (!live.orderId) return 'unknown';
      return live.status === 'PENDING' || bankPaid ? 'verifying' : 'atbank';
    }
    if (a.status === 'COMPLETE') return 'settled';
    return 'due';
  })();

  /* a payment that has just become real: tell the portal rail and the dashboard, once */
  const told = useRef(false);
  useEffect(() => {
    if ((mode === 'paid' || mode === 'waived') && !told.current) {
      told.current = true;
      notifyAppChanged();
    }
  }, [mode]);

  /* how many times we have asked while waiting, for the "checked" line */
  const [checks, setChecks] = useState(0);
  useEffect(() => {
    if (pay.updatedAt && (mode === 'unknown' || mode === 'verifying' || mode === 'atbank')) setChecks((n) => n + 1);
  }, [pay.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------------------------------------------------------------- paying */
  const key = useRef(newKey());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [pendingNote, setPendingNote] = useState<string | null>(null);

  const toBank = (i: IntentDoc) => nav(`/checkout/${encodeURIComponent(i.orderId!)}?intent=${encodeURIComponent(i.id)}&for=fee`);

  const payNow = async () => {
    setBusy(true);
    setError(null);
    setPendingNote(null);
    try {
      const r = await apiFull<{ intent: IntentDoc; message?: string }>(ex('/payments/fee')!, { method: 'POST', headers: { 'Idempotency-Key': key.current } });
      key.current = newKey();
      const it = r.data.intent;
      if (r.status === 202) {
        setPendingNote(r.data.message ?? 'payment pending verification – do not pay again');
        await pay.reload();
      } else if (it.orderId && it.status === 'CREATED') {
        toBank(it);
      } else {
        await pay.reload();
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const head = (
    <PageHead
      title={mode === 'paid' || mode === 'waived' || mode === 'settled' ? 'Examination fee' : 'Pay your examination fee'}
      icon="credit-card"
      crumbs={[{ label: 'Candidate portal', to: '/portal' }, { label: 'Fee and receipts' }]}
      lede={exam ? `${exam.name}. The fee is ${fmtInr(exam.feePaise)} and is paid once.` : undefined}
    />
  );

  if (mode === 'loading') {
    return (
      <div className="feep">
        {head}
        <div className="fee-body">
          <Skeleton lines={5} h={20} />
        </div>
      </div>
    );
  }

  const closes = Date.parse(a?.window?.closesAt ?? a?.applicationClosesAt ?? exam?.applicationClosesAt ?? '');
  const claimInPolicy = claim && policy.data?.waiverCategories ? policy.data.waiverCategories.includes(claim.category) : null;

  return (
    <div className="feep">
      {head}
      <div className="fee-body">
        {pay.error && doc ? (
          <Alert tone="warn" icon="wifi">
            Showing the last good copy of your payments; we are reconnecting. If you have just paid, do not pay again: this page updates by itself.
          </Alert>
        ) : null}

        {fromBank && mode !== 'paid' && mode !== 'waived' ? <BankReturn result={bankResult} mode={mode} /> : null}

        {mode === 'error' ? (
          <>
            <ErrorNote error={pay.error} onRetry={() => void pay.reload()} title="We could not load your payments" />
            <Alert tone="warn" title="If you have already paid, do not pay again">
              The payments service did not answer, so we cannot show your payment status right now. Nothing has been changed. Try again in a minute, or call {HELPLINE}.
            </Alert>
          </>
        ) : null}

        {mode === 'draft' ? (
          <Alert tone="info" title="There is nothing to pay yet">
            The fee falls due when you submit your application. <Link to="/portal/application">Go to your application</Link>.
          </Alert>
        ) : null}
        {mode === 'withdrawn' ? (
          <Alert tone="info" title="Your application was withdrawn">
            No fee is due. Your payment history is below.
          </Alert>
        ) : null}

        {mode === 'due' ? (
          <section className="card accent sun fee-pay" aria-labelledby="fee-due-h">
            <div className="fee-pay-main">
              <h2 id="fee-due-h">Amount due</h2>
              <p className="fee-amount">{fmtInr(amount)}</p>
              <p className="muted">
                Examination fee{exam ? `, ${exam.shortName}` : ''}. Roll number <span className="mono">{a?.rollNo}</span>.
              </p>
              {last && (last.status === 'FAILED' || last.status === 'EXPIRED') ? (
                <Alert tone="warn" title={last.status === 'FAILED' ? 'Your last payment attempt failed' : 'Your last payment attempt expired'}>
                  {fmtStamp(last.createdAt)}: {last.failReason ?? intentStatus(last.status).plain} You can try again; the first attempt does not count.
                </Alert>
              ) : null}
              {error ? <ServerError error={error} title="We could not start the payment" /> : null}
              <div className="row">
                <Btn size="lg" variant="cta" iconRight="arrow-right" busy={busy} onClick={() => void payNow()}>
                  {last && (last.status === 'FAILED' || last.status === 'EXPIRED') ? `Try again: pay ${fmtInr(amount)}` : `Pay ${fmtInr(amount)}`}
                </Btn>
              </div>
              <p className="fee-fine">
                You are taken to the bank’s payment page and brought back here when you finish. This page confirms the payment by itself; you do not need to do anything else.
                {Number.isFinite(closes) ? (
                  <>
                    {' '}
                    Applications close {fmtWhen(closes)} (<Countdown to={closes} now={clock} />). Pay early: your application is complete only when the fee is paid or waived, and only complete applications are allotted a seat.
                  </>
                ) : null}
              </p>
            </div>
            <FeeSummary amount={amount} exam={exam?.shortName} claim={claim} />
          </section>
        ) : null}

        {(mode === 'due' || mode === 'draft') && claim ? <ClaimNote claim={claim} inPolicy={claimInPolicy} cats={policy.data?.waiverCategories} /> : null}

        {mode === 'atbank' && live ? (
          <section className="card accent sun fee-pay" aria-labelledby="fee-bank-h">
            <div className="fee-pay-main">
              <h2 id="fee-bank-h">Your payment is waiting at the bank</h2>
              <p className="fee-amount">{fmtInr(live.amountPaise)}</p>
              <p>
                The bank holds an order for this payment, started {fmtStamp(live.createdAt)}. It has not been paid. Continue at the bank to finish; you will not be charged twice.
              </p>
              <div className="row">
                <Btn size="lg" variant="cta" iconRight="arrow-right" onClick={() => toBank(live)}>
                  Continue to the bank
                </Btn>
              </div>
            </div>
            <FeeSummary amount={live.amountPaise} exam={exam?.shortName} claim={claim} />
          </section>
        ) : null}

        {mode === 'unknown' && live ? <Pending intent={live} note={pendingNote} checks={checks} at={pay.updatedAt} unknownOrder /> : null}
        {mode === 'verifying' && live ? <Pending intent={live} note={null} checks={checks} at={pay.updatedAt} bankPaid={bankPaid} /> : null}

        {mode === 'disputed' && live ? (
          <Alert tone="warn" title="Your payment is under review: do not pay again">
            <p>
              The bank sent us a message and then, when we asked it directly, its own records did not agree (for example the message said paid and the status check said failed, or the amounts differ). We do not guess with your money, so nothing was marked paid or failed. A finance officer decides, and you will be told by message.
            </p>
            <p className="muted small">
              Payment reference <span className="mono">{live.id}</span> <CopyButton text={live.id} label="Copy" /> · helpline {HELPLINE}
            </p>
          </Alert>
        ) : null}

        {mode === 'settled' ? (
          <Alert tone="ok" title="Your application is complete">
            No payment is recorded against it on this exam’s ledger, so there is nothing to pay.
          </Alert>
        ) : null}

        {(mode === 'paid' || mode === 'waived') && live ? <Confirmation intent={live} waived={mode === 'waived'} claim={claim} exam={exam?.name} closes={closes} /> : null}
        {mode === 'waived' && !live ? <Alert tone="ok" title="Your fee is waived">No payment is due.</Alert> : null}

        {live && (mode === 'unknown' || mode === 'verifying' || mode === 'atbank' || mode === 'disputed' || mode === 'paid') ? <IntentTrack intent={live} bankPaid={bankPaid} /> : null}

        {(mode === 'paid' || mode === 'waived') && live ? (
          <Receipt intent={live} doc={doc!} name={profile?.name ?? ''} rollNo={a?.rollNo ?? ''} exam={exam?.name ?? ''} waived={mode === 'waived'} claim={claim} feePaise={exam?.feePaise ?? live.amountPaise} />
        ) : null}

        {doc ? <Duplicates doc={doc} /> : null}
        {doc ? <History doc={doc} /> : null}
        {doc ? <Ledger doc={doc} /> : null}

        <aside className="fee-how" aria-labelledby="fee-how-h">
          <h2 id="fee-how-h">How a payment is confirmed</h2>
          <p>{HOW_CONFIRMED}</p>
          <p className="muted small">
            One payment per fee: while a payment is open or settled you cannot start another, and a new one is possible only after the bank says the last one failed or expired. If a duplicate payment ever reaches the bank, it is recorded and refunded automatically.
          </p>
        </aside>
      </div>
      <Live text={mode === 'paid' ? 'Payment confirmed.' : mode === 'verifying' ? 'Confirming your payment with the bank.' : mode === 'unknown' ? 'Payment pending verification. Do not pay again.' : ''} />
    </div>
  );
}

/* ------------------------------------------------------------------ pieces */

function BankReturn({ result, mode }: { result: string | null; mode: Mode }) {
  if (result === 'success') {
    return (
      <Alert tone="info" title="You paid at the bank">
        We are confirming it with the bank now. This takes a few seconds, and your receipt appears here by itself. Do not pay again.
      </Alert>
    );
  }
  if (result === 'fail') {
    return (
      <Alert tone="warn" title="The payment did not go through">
        The bank reported the payment as failed, so nothing was charged. {mode === 'due' ? 'You can try again below.' : 'We are checking the bank’s record before you can try again.'}
      </Alert>
    );
  }
  return (
    <Alert tone="info" title="You left the bank’s page without paying">
      Nothing was charged. {mode === 'atbank' ? 'Your order is still open at the bank: continue below to finish it.' : 'You can pay when you are ready.'}
    </Alert>
  );
}

/** The fee as a short bill: what it is, what is taken off, what is payable. */
function FeeSummary({ amount, exam, claim }: { amount: number; exam?: string; claim: { category: string } | null }) {
  return (
    <div className="fee-sum">
      <h3>Fee summary</h3>
      <dl>
        <div>
          <dt>Examination fee{exam ? ` (${exam})` : ''}</dt>
          <dd>{fmtMoney(amount)}</dd>
        </div>
        {claim ? (
          <div>
            <dt>Waiver claimed: {waiverLabel(claim.category)}</dt>
            <dd className="muted">not applied</dd>
          </div>
        ) : null}
        <div className="total">
          <dt>Total payable</dt>
          <dd>{fmtMoney(amount)}</dd>
        </div>
      </dl>
      <p className="muted small">The Board adds nothing to this amount.</p>
    </div>
  );
}

/** What became of a fee-waiver claim, in the words of the fee policy. */
function ClaimNote({ claim, inPolicy, cats }: { claim: { category: string; certificateNo: string }; inPolicy: boolean | null; cats?: string[] }) {
  return (
    <Alert tone={inPolicy === false ? 'warn' : 'info'} title="Your fee waiver claim">
      <p>
        You claimed a waiver as <b>{waiverLabel(claim.category)}</b> (certificate {claim.certificateNo}).{' '}
        {inPolicy === false
          ? `The fee policy waives ${cats?.map(waiverLabel).join(', ') ?? 'other categories'}, not this one, so the fee is due.`
          : inPolicy === true
            ? 'This category is waived by the fee policy, so the claim is applied as soon as your application is processed. If the fee is still due after a few minutes, call the helpline and quote your roll number.'
            : 'It is decided against the fee policy when you submit; if it is not applied, the fee is due.'}
      </p>
    </Alert>
  );
}

/** Pending: either the bank did not answer when we started (no order yet) or the bank has the order and we are confirming. */
function Pending({ intent, note, checks, at, unknownOrder, bankPaid }: { intent: IntentDoc; note: string | null; checks: number; at: number | null; unknownOrder?: boolean; bankPaid?: boolean }) {
  return (
    <section className="fee-pending" aria-labelledby="fee-pend-h" aria-live="polite">
      <div className="head">
        <Icon name="hourglass" size={22} />
        <div>
          <h2 id="fee-pend-h">{unknownOrder ? 'Payment pending verification: do not pay again' : bankPaid ? 'Payment received at the bank: confirming' : 'We are confirming your payment with the bank'}</h2>
          <p>
            {unknownOrder
              ? 'The bank did not answer in time when we started your payment, so we do not know whether an order exists. We keep asking with the same request, so you cannot be charged twice. Paying again could.'
              : 'The bank has your payment. Money is recorded only when the bank confirms it to us directly; until then this page shows it as pending. Do not pay again.'}
          </p>
          {unknownOrder && (note ?? intent.message) ? <p className="muted small">The service said: “{note ?? intent.message}”</p> : null}
        </div>
      </div>
      <p className="fee-checked">
        <Spinner />
        <span>
          Checking every few seconds{at ? `. Last checked ${fmtHms(at)} IST` : ''}
          {checks > 1 ? `, check ${checks}` : ''}.
        </span>
      </p>
      <p className="muted small">
        Payment reference <span className="mono">{intent.id}</span> <CopyButton text={intent.id} label="Copy" />. If this is still pending after ten minutes, call {HELPLINE} and quote it.
      </p>
    </section>
  );
}

/** Created -> Pending -> Captured: where this payment is. */
function IntentTrack({ intent, bankPaid }: { intent: IntentDoc; bankPaid: boolean }) {
  const s = intent.status;
  type St = 'done' | 'now' | 'todo' | 'bad';
  const settled = s === 'CAPTURED' || s === 'DISPUTED' || s === 'DUPLICATE' || s === 'WAIVED';
  const middle: St = s === 'FAILED' || s === 'EXPIRED' ? 'bad' : settled ? 'done' : s === 'PENDING' || (s === 'CREATED' && bankPaid) || !intent.orderId ? 'now' : 'todo';
  const steps: Array<{ label: string; sub: ReactNode; st: St }> = [
    { label: 'Created', sub: `Order opened ${fmtStamp(intent.createdAt)}`, st: s === 'CREATED' && !bankPaid && intent.orderId ? 'now' : 'done' },
    { label: s === 'FAILED' ? 'Failed' : s === 'EXPIRED' ? 'Expired' : 'Pending', sub: s === 'FAILED' || s === 'EXPIRED' ? intentStatus(s).plain : 'The bank has been asked to confirm', st: middle },
    { label: s === 'DISPUTED' ? 'Under review' : 'Captured', sub: s === 'DISPUTED' ? 'Finance is deciding' : 'Confirmed by the bank and recorded', st: s === 'CAPTURED' || s === 'DUPLICATE' ? 'done' : s === 'DISPUTED' ? 'now' : 'todo' },
  ];
  return (
    <section className="fee-track" aria-labelledby="fee-track-h">
      <h2 id="fee-track-h">Where this payment is</h2>
      <ol>
        {steps.map((x) => (
          <li key={x.label} className={x.st}>
            <span className="node" aria-hidden="true">
              {x.st === 'done' ? <Icon name="check" size={14} stroke={2.8} /> : x.st === 'bad' ? <Icon name="x" size={14} stroke={2.8} /> : null}
            </span>
            <b>{x.label}</b>
            <small>{x.sub}</small>
            <span className="sr-only">{x.st === 'done' ? 'Done' : x.st === 'now' ? 'Current step' : x.st === 'bad' ? 'Stopped here' : 'Not reached'}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** The confirmation page, bookmarkable: it is simply this page once the ledger says paid. */
function Confirmation({ intent, waived, claim, exam, closes }: { intent: IntentDoc; waived: boolean; claim: { category: string; certificateNo: string } | null; exam?: string; closes: number }) {
  return (
    <div className="no-print">
      <section className="pp-confirm fee-confirm" aria-labelledby="fee-ok-h">
        <Icon name="check-circle" size={26} />
        <div>
          <h2 id="fee-ok-h">{waived ? 'Your fee is waived' : 'Payment received'}</h2>
          <p>{waived ? `Waiver accepted${claim ? `: ${waiverLabel(claim.category)}, certificate ${claim.certificateNo}` : ''}. Nothing is due.` : `${fmtInr(intent.capturedAmountPaise ?? intent.amountPaise)} paid for ${exam ?? 'the examination fee'}.`}</p>
          <p className="muted small">
            Payment reference <span className="mono">{intent.id}</span> <CopyButton text={intent.id} label="Copy" /> · {waived ? 'recorded' : 'paid'} {fmtStamp(intent.capturedAt ?? intent.createdAt)}
          </p>
        </div>
      </section>
      <section className="fee-next" aria-labelledby="fee-next-h">
        <h2 id="fee-next-h">What happens next</h2>
        <ol>
          <li>
            <b>Your application is complete</b> and you are in the pool for seat allotment{Number.isFinite(closes) ? ` after applications close (${fmtWhen(closes)})` : ''}.
          </li>
          <li>
            <b>Your admit card</b> appears on the <Link to="/portal/admit-card">admit card page</Link> once seats are allotted and cards are generated. The page updates by itself.
          </li>
          <li>
            <b>Keep your receipt.</b> You can print it below or save it as a PDF from the print dialog. Questions: {HELPLINE}.
          </li>
        </ol>
      </section>
    </div>
  );
}

/** A receipt printed from the ledger: the numbers on it are the ledger's own. */
function Receipt({ intent, doc, name, rollNo, exam, waived, claim, feePaise }: { intent: IntentDoc; doc: PaymentsDoc; name: string; rollNo: string; exam: string; waived: boolean; claim: { category: string } | null; feePaise: number }) {
  const line = doc.ledger.find((l) => l.intentId === intent.id && l.kind === (waived ? 'WAIVER' : 'CHARGE'));
  const no = (line?.id ?? intent.id).replace(/-/g, '').slice(0, 10).toUpperCase();
  const when = intent.capturedAt ?? line?.createdAt ?? intent.createdAt;
  const fee = waived ? feePaise : intent.amountPaise;
  const total = waived ? 0 : (intent.capturedAmountPaise ?? intent.amountPaise);
  const micro = `${BOARD} · ParikshaHub · `.repeat(14);
  return (
    <>
      <div className="fee-print-actions no-print">
        <Btn variant="outline" icon="print" onClick={() => window.print()}>
          Print receipt or save as PDF
        </Btn>
        <span className="muted small">In the print dialog choose “Save as PDF”.</span>
      </div>
      <article className="doc pp-doc fee-receipt" aria-labelledby="fee-rc-h">
        <div className="pp-micro top" aria-hidden="true">
          {micro}
        </div>
        <header>
          <Emblem size={56} />
          <div>
            <p className="b">{BOARD}</p>
            <h2 id="fee-rc-h">{waived ? 'Fee waiver receipt' : 'Examination fee receipt'}</h2>
            <p className="muted small">{exam}</p>
          </div>
          <div className="r">
            <span className="k">Receipt no.</span>
            <b className="mono">R-{no}</b>
          </div>
        </header>
        <dl className="rc-grid">
          <div>
            <dt>Candidate</dt>
            <dd>{name || '—'}</dd>
          </div>
          <div>
            <dt>Roll number</dt>
            <dd className="mono">{rollNo || '—'}</dd>
          </div>
          <div>
            <dt>Date</dt>
            <dd>{fmtStamp(when)}</dd>
          </div>
          <div>
            <dt>Payment reference</dt>
            <dd className="mono small">{intent.id}</dd>
          </div>
          {intent.orderId ? (
            <div>
              <dt>Bank order</dt>
              <dd className="mono small">{intent.orderId}</dd>
            </div>
          ) : null}
          <div>
            <dt>Status</dt>
            <dd>{waived ? `Waived${claim ? ` (${waiverLabel(claim.category)})` : ''}` : 'Paid in full, confirmed by the bank'}</dd>
          </div>
        </dl>
        <table className="rc-lines">
          <thead>
            <tr>
              <th scope="col">Description</th>
              <th scope="col" className="r">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Examination fee</td>
              <td className="r num">{fmtMoney(fee)}</td>
            </tr>
            {waived ? (
              <tr>
                <td>Fee waiver</td>
                <td className="r num">−{fmtInr(fee)}</td>
              </tr>
            ) : null}
          </tbody>
          <tfoot>
            <tr>
              <td>Total paid</td>
              <td className="r num">{fmtMoney(total)}</td>
            </tr>
          </tfoot>
        </table>
        <p className="rc-foot muted small">
          Generated from the Board’s ledger{line ? ` (entry ${line.ref})` : ''}. It needs no signature. Verify it by calling {HELPLINE} with the payment reference.
        </p>
        <div className="pp-micro bottom" aria-hidden="true">
          {micro}
        </div>
      </article>
    </>
  );
}

/** A duplicate payment, in plain words: what happened and that the net charge is one fee. */
function Duplicates({ doc }: { doc: PaymentsDoc }) {
  const dups = doc.intents.filter((i) => i.purpose === 'EXAM_FEE' && i.status === 'DUPLICATE');
  if (!dups.length) return null;
  const refund = (d: IntentDoc): RefundDoc | undefined => doc.refunds.find((r) => r.reason === 'DUPLICATE_CHARGE' && (r.refundRef === `dup:${d.id}` || r.refundRef.endsWith(d.id)));
  return (
    <>
      {dups.map((d) => {
        const r = refund(d);
        return (
          <Alert key={d.id} tone="info" title="A second payment was taken, and returned to you">
            <p>
              On {fmtStamp(d.capturedAt ?? d.createdAt)} the bank took {fmtInr(d.capturedAmountPaise ?? d.amountPaise)} again for the same fee, after your first payment had already been recorded. The money really moved, so it is shown here; it is refunded automatically, once.{' '}
              {r ? (r.status === 'PROCESSED' ? `The refund was processed ${fmtStamp(r.processedAt)}.` : r.status === 'PENDING' ? 'The refund has been requested and is not processed yet; it is retried until it is, and issued exactly once.' : 'The refund was rejected by the bank; finance has been alerted.') : 'The refund is being arranged.'} Net charged: one fee.
            </p>
          </Alert>
        );
      })}
    </>
  );
}

const PURPOSE: Record<string, string> = { EXAM_FEE: 'Examination fee', OBJECTION_FEE: 'Objection fee' };

function History({ doc }: { doc: PaymentsDoc }) {
  const rows = [...doc.intents].sort((a, b) => byTime(b, a));
  if (!rows.length) return null;
  return (
    <section className="fee-sec" aria-labelledby="fee-hist-h">
      <SectionTitle id="fee-hist-h">Payment history</SectionTitle>
      <div className="table-wrap">
        <table className="dt">
          <thead>
            <tr>
              <th scope="col">Started</th>
              <th scope="col">For</th>
              <th scope="col">Attempt</th>
              <th scope="col" className="r">
                Amount
              </th>
              <th scope="col">Status</th>
              <th scope="col">Reference</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((i) => {
              const st = intentStatus(i.status);
              return (
                <tr key={i.id}>
                  <td className="nowrap">{fmtStamp(i.createdAt)}</td>
                  <td>{PURPOSE[i.purpose] ?? humanize(i.purpose)}</td>
                  <td className="num">{i.attempt ?? 1}</td>
                  <td className="r num">{fmtMoney(i.amountPaise)}</td>
                  <td>
                    <StatusTag tone={st.tone}>{st.label}</StatusTag>
                    <div className="small muted fee-why">{i.failReason ?? st.plain}</div>
                  </td>
                  <td className="mono small">{i.id}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const KIND: Record<string, { label: string; tone?: 'ok' | 'warn' | 'info' }> = { CHARGE: { label: 'Charge', tone: 'info' }, REFUND: { label: 'Refund', tone: 'ok' }, WAIVER: { label: 'Waiver', tone: 'ok' } };

function Ledger({ doc }: { doc: PaymentsDoc }) {
  const lines: LedgerDoc[] = [...doc.ledger].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || String(a.createdAt).localeCompare(String(b.createdAt)));
  const charged = doc.totals?.chargedPaise ?? lines.filter((l) => l.kind === 'CHARGE').reduce((s, l) => s + l.amountPaise, 0);
  const refunded = doc.totals?.refundedPaise ?? lines.filter((l) => l.kind === 'REFUND').reduce((s, l) => s - l.amountPaise, 0);
  return (
    <section className="fee-sec" aria-labelledby="fee-led-h">
      <SectionTitle id="fee-led-h">Ledger</SectionTitle>
      <p className="muted small">The ledger is the Board’s record of money: charges, refunds and waivers, one line each, never edited.</p>
      {lines.length ? (
        <div className="table-wrap">
          <table className="dt">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Entry</th>
                <th scope="col">For</th>
                <th scope="col" className="r">
                  Amount
                </th>
                <th scope="col">Ledger reference</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id}>
                  <td className="nowrap">{fmtStamp(l.createdAt)}</td>
                  <td>
                    <Badge tone={KIND[l.kind]?.tone}>{KIND[l.kind]?.label ?? humanize(l.kind)}</Badge>
                  </td>
                  <td>
                    {PURPOSE[l.purpose ?? ''] ?? '—'}
                    {l.reason ? <span className="muted small"> · {humanize(l.reason)}</span> : null}
                  </td>
                  <td className="r num">{fmtMoney(l.amountPaise)}</td>
                  <td className="mono small">{l.ref}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3}>Net paid by you (charges less refunds)</td>
                <td className="r num">{fmtMoney(charged - refunded)}</td>
                <td className="small muted">
                  {fmtMoney(charged)} charged, {fmtMoney(refunded)} refunded
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      ) : (
        <p className="fee-none">No money has been recorded for you yet. A line is added when a payment is confirmed, refunded or waived.</p>
      )}
      <div className="row fee-links no-print">
        <LinkBtn to="/portal/notifications" variant="ghost" size="sm" icon="bell">
          Messages about payments
        </LinkBtn>
      </div>
    </section>
  );
}
