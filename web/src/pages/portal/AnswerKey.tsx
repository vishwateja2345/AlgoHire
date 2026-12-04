import { useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, fmtInr, newKey } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtStamp } from '../../lib/format';
import { useAction, useApi, useDocTitle } from '../../lib/hooks';
import { useMyApplication, useMyCard } from '../../lib/portal';
import type { IntentDoc } from '../../lib/portal';
import { Alert, Btn, ErrorNote, Spinner } from '../../ui/comp';
import { PageHead } from '../../ui/shell';
import { resolveShift, useExamClock } from './kit';

interface KeyVersion {
  version: number;
  status: string;
  final?: boolean;
  objectionDeadline: string | null;
}

interface ObjectionHistory {
  objections: { objectionId: string; q: number; shift: number; status: string; note?: string; refundPaise?: number }[];
  batches: { batchId: string; status: string; amountPaise: number }[];
}

const statuses: Record<string, string> = {
  PROVISIONAL: 'Provisional', REVISED: 'Revised', FINAL: 'Final',
  AWAITING_PAYMENT: 'Awaiting payment', FILED: 'Filed', UPHELD: 'Upheld', REJECTED: 'Rejected',
};
const versionLabel = (key: KeyVersion) => `Version ${key.version} · ${key.final ? 'Final' : statuses[key.status] ?? 'Published'}`;

export default function AnswerKey() {
  useDocTitle('Answer key and objections');
  const { exam, loading: examLoading, error: examError, reload: reloadExam } = useExam();
  const ex = useExamPath();
  const nav = useNavigate();
  const now = useExamClock();
  const application = useMyApplication();
  const card = useMyCard();
  const versions = useApi<{ versions: KeyVersion[]; latestVersion: number | null }>(ex('/keys/versions'), { pollMs: 30_000 });
  const history = useApi<ObjectionHistory>(ex('/objections/me'), { pollMs: 8000 });
  const [version, setVersion] = useState<number>();
  const [shift, setShift] = useState<number>();
  const [paymentMessage, setPaymentMessage] = useState('');
  const selected = versions.data?.versions.find((key) => key.version === (version ?? versions.data?.latestVersion));
  const ownShift = resolveShift(exam, card.data?.shift)?.id;
  const selectedShift = shift ?? ownShift ?? exam?.shifts[0]?.id;
  const detail = useApi<{ shifts: Record<string, string[]> }>(selected ? ex(`/keys/versions/${selected.version}`) : null);
  const answers = selectedShift === undefined ? undefined : detail.data?.shifts[String(selectedShift)];
  const isLatest = selected?.version === versions.data?.latestVersion;
  const deadline = selected?.objectionDeadline;
  const open = Boolean(selected && isLatest && !selected.final && selected.status !== 'FINAL' && (!deadline || now < Date.parse(deadline)));

  const file = useAction(async (question: number, claimed: string, reason: string) => {
    const path = ex('/objections');
    if (!path) return;
    await api(path, { body: { questions: [{ q: question, claimed, reason }] } });
    await history.reload();
  });
  const pay = useAction(async (batchId: string) => {
    const path = ex('/payments/objection-fee');
    if (!path) return;
    setPaymentMessage('');
    const result = await api<{ intent: IntentDoc }>(path, { body: { batchId }, headers: { 'Idempotency-Key': newKey() } });
    const intent = result.intent;
    if (intent.orderId && intent.status === 'CREATED') {
      nav(`/checkout/${encodeURIComponent(intent.orderId)}?intent=${encodeURIComponent(intent.id)}&for=objection`);
    } else {
      setPaymentMessage('We’re checking your payment. The status below updates automatically.');
      await history.reload();
    }
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void file.run(Number(form.get('question')), String(form.get('answer')), String(form.get('reason')).trim());
  }

  let keyContent;
  if (examError) keyContent = <ErrorNote error={examError} onRetry={() => void reloadExam()} title="We could not load examinations" />;
  else if (versions.error && !versions.data) keyContent = <ErrorNote error={versions.error} onRetry={() => void versions.reload()} title="We could not load the answer key" />;
  else if (examLoading || versions.loading) keyContent = <Spinner label="Loading answer keys" />;
  else if (!selected) keyContent = <Alert title="No answer key has been published">Check the Board’s notices for updates.</Alert>;
  else keyContent = (
    <section className="card">
      <div className="card-body stack">
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <div className="field">
            <label htmlFor="answer-key-version">Key version</label>
            <select id="answer-key-version" value={selected.version} onChange={(event) => setVersion(Number(event.target.value))}>
              {versions.data?.versions.map((key) => <option key={key.version} value={key.version}>{versionLabel(key)}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="answer-key-shift">Examination shift</label>
            <select id="answer-key-shift" value={selectedShift ?? ''} onChange={(event) => setShift(Number(event.target.value))}>
              {exam?.shifts.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </div>
        </div>
        {detail.error ? <ErrorNote error={detail.error} onRetry={() => void detail.reload()} title="We could not load this key version" /> : null}
        {detail.loading ? <Spinner label="Loading answers" /> : null}
        {answers?.length ? (
          <details>
            <summary>View {answers.length} answers</summary>
            <ol style={{ columns: 'auto 9rem', paddingInlineStart: 30 }}>
              {answers.map((answer, index) => <li key={index}>{answer === '!' ? 'Dropped' : [...answer].join(' or ')}</li>)}
            </ol>
          </details>
        ) : null}
        {open && deadline ? <p className="muted" style={{ margin: 0 }}>Objections close on <time dateTime={deadline}>{fmtStamp(deadline)}</time>.</p> : null}
      </div>
    </section>
  );

  return (
    <>
      <PageHead title="Answer key and objections" icon="key" crumbs={[{ label: 'Candidate portal', to: '/portal' }, { label: 'Answer key and objections' }]} lede={exam?.name} />
      <div className="stack" style={{ paddingTop: 16 }}>
        {keyContent}
        {open && appEligible(application.data?.status, ownShift, selectedShift) && answers?.length ? (
          <form className="card" onSubmit={submit}>
            <div className="card-body stack">
              <h2 style={{ margin: 0 }}>File an objection</h2>
              <p style={{ margin: 0 }}>The fee is {fmtInr(exam?.objectionFeePaise ?? 10000)} per question. The Board refunds the fee for an upheld objection.</p>
              <div className="field">
                <label htmlFor="objection-question">Question number</label>
                <input id="objection-question" name="question" type="number" min={1} max={answers.length} required />
              </div>
              <div className="field">
                <label htmlFor="objection-answer">Correct answer</label>
                <select id="objection-answer" name="answer" required defaultValue="">
                  <option value="" disabled>Select an answer</option>
                  {exam?.options.map((answer) => <option key={answer}>{answer}</option>)}
                </select>
              </div>
              <div className="field">
                <label htmlFor="objection-reason">Explain your objection</label>
                <textarea id="objection-reason" name="reason" maxLength={1000} required />
              </div>
              {file.error ? <ErrorNote error={file.error} title="We could not save your objection" /> : null}
              <div><Btn type="submit" busy={file.busy}>Save objection</Btn></div>
            </div>
          </form>
        ) : null}
        {history.error && !history.data ? <ErrorNote error={history.error} onRetry={() => void history.reload()} title="We could not load your objections" /> : null}
        {history.data?.objections.length ? (
          <section className="card">
            <div className="card-body stack">
              <h2 style={{ margin: 0 }}>My objections</h2>
              <ul style={{ margin: 0, paddingInlineStart: 22 }}>
                {history.data.objections.map((item) => (
                  <li key={item.objectionId}>
                    Shift {item.shift}, question {item.q} · {statuses[item.status] ?? 'Status unavailable'}{item.refundPaise ? ` · Refund due ${fmtInr(item.refundPaise)}` : ''}
                    {item.note ? <p style={{ marginBlock: '4px 8px', overflowWrap: 'anywhere' }}>{item.note}</p> : null}
                  </li>
                ))}
              </ul>
              {history.data.batches.filter((batch) => batch.status === 'AWAITING_PAYMENT').map((batch) => (
                <div key={batch.batchId}><Btn busy={pay.busy} onClick={() => void pay.run(batch.batchId)}>Pay {fmtInr(batch.amountPaise)}</Btn></div>
              ))}
              {paymentMessage ? <Alert>{paymentMessage}</Alert> : null}
              {pay.error ? <ErrorNote error={pay.error} title="We could not start this payment" /> : null}
            </div>
          </section>
        ) : null}
      </div>
    </>
  );
}

function appEligible(status: string | undefined, ownShift: number | undefined, selectedShift: number | undefined): boolean {
  return status === 'COMPLETE' && (ownShift === undefined || ownShift === selectedShift);
}
