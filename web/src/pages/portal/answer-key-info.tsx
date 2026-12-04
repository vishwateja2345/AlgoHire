/* The words around the answer key: the objection window, whose paper this is, what the fee does, how objections are decided. */
import { fmtInr } from '../../lib/api';
import { fmtDay } from '../../lib/format';
import type { ShiftInfo } from '../../lib/exam';
import { Countdown, Note, fmtWhen, istMs, leftText } from './kit';
import { latestOf, versionKind } from './answer-key-model';
import type { KeyList, ObjWindow } from './answer-key-model';

/** Where the objection window stands, on the examination's clock, with what is left of it. */
export function WindowPanel({ list, win, now, lastExamEnd, feePaise }: { list: KeyList | undefined; win: ObjWindow; now: number; lastExamEnd: number | null; feePaise: number }) {
  const latest = latestOf(list);
  const head =
    win.state === 'none' ? 'No answer key has been published yet' : win.state === 'open' ? 'Objections are open' : win.state === 'closed' ? 'Objections are closed' : 'The answer key is final';
  const urgent = win.state === 'open' && win.deadlineMs !== null && win.deadlineMs - now < 86_400_000;
  return (
    <section className="ak-status" aria-labelledby="ak-status-h">
      <div className="main">
        <h2 id="ak-status-h">{head}</h2>
        {win.state === 'none' ? (
          <p>
            The Board publishes a provisional key after the examination. When it does, this page shows the key for your own paper and you can object to any answer you believe is wrong. The page updates by itself; you do not need to refresh it.
          </p>
        ) : null}
        {win.state === 'open' && latest ? (
          <p>
            Key version {latest.version} is the {versionKind(latest).toLowerCase()} key. You can contest any answer on your paper {win.deadlineMs ? 'until the closing time' : 'until the Board declares the key final'}. Each question can be contested once, and an objection is filed only when its fee is paid.
          </p>
        ) : null}
        {win.state === 'closed' && latest ? (
          <p>
            The window for key version {latest.version} closed {fmtWhen(win.deadlineMs)}. The Board now decides the objections it received, then publishes a revised key or declares this one final. You can still read every version of the key below.
          </p>
        ) : null}
        {win.state === 'final' && latest ? (
          <p>
            Key version {latest.version} was declared final {fmtWhen(latest.finalisedAt)}. Objections are closed and the key will not change again. Results are computed against it.
          </p>
        ) : null}
      </div>
      {win.state === 'none' ? (
        <dl className="facts">
          {lastExamEnd ? (
            <div>
              <dt>The examination ends</dt>
              <dd>{fmtWhen(lastExamEnd)}</dd>
            </div>
          ) : null}
          <div>
            <dt>Objection fee</dt>
            <dd>
              {fmtInr(feePaise)} a question, <span className="muted">refunded if upheld</span>
            </dd>
          </div>
        </dl>
      ) : win.state === 'open' && win.deadlineMs ? (
        <dl className="facts">
          <div>
            <dt>Objections close</dt>
            <dd>{fmtWhen(win.deadlineMs)}</dd>
          </div>
          <div className={urgent ? 'urgent' : ''}>
            <dt>Time left</dt>
            <dd>
              <Countdown to={win.deadlineMs} now={now} past="closed" />
              <span className="muted small block">{leftText(win.deadlineMs - now)} on the examination’s clock</span>
            </dd>
          </div>
        </dl>
      ) : null}
    </section>
  );
}

/** Whose paper this is: the key is shown for the candidate's own shift only. */
export function PaperStrip({ shift, source }: { shift: ShiftInfo | undefined; source?: string }) {
  if (!shift) {
    return (
      <Note title="Your question paper is not known yet">
        Each shift sat a different paper, and your paper is the shift of your seat. It is known once a seat has been allotted to you. This page shows the key of your own paper only, so there is nothing to show until then.
      </Note>
    );
  }
  return (
    <p className="ak-paper">
      <b>Your question paper: {shift.label}</b>, held {fmtDay(istMs(shift.date, shift.startTime))}, {shift.startTime}
      {shift.endTime ? `–${shift.endTime}` : ''} IST. The key below is for your own paper only, taken from your seat allotment{source === 'card' ? ' (your admit card)' : ''}. Other shifts sat different questions.
    </p>
  );
}

/** What the fee does, with one worked example: what is paid, what comes back, what it comes to. */
export function FeeExplainer({ feePaise, open }: { feePaise: number; open?: boolean }) {
  const fee = fmtInr(feePaise);
  return (
    <details className="ak-fees" open={open}>
      <summary>
        <span>How objection fees work</span>
      </summary>
      <div className="body">
        <ul className="ak-rules">
          <li>
            You pay <b>{fee}</b> for each question you contest, in one payment, when you file.
          </li>
          <li>
            If the Board changes the key for that question (a different answer, a second answer accepted, or the question dropped) the objection is <b>upheld</b> and its {fee} is refunded to the payment method you used, once.
          </li>
          <li>
            If the key for that question stays as it was, the objection is <b>rejected</b> and the {fee} is not refunded.
          </li>
          <li>
            For example, you file 3 questions and pay <b>{fmtInr(3 * feePaise)}</b>. If the Board upholds 2 of them, {fmtInr(2 * feePaise)} is refunded and you end up paying <b>{fee}</b>.
          </li>
          <li>
            A change to the key applies to <b>every candidate who sat your paper</b>, not only to you. Your own marks, and your rank, may go up or down.
          </li>
        </ul>
      </div>
    </details>
  );
}
