/* /portal/answer-key: the Board's key for the candidate's own paper, and the objections they can raise against it.

   The key is shown for the candidate's own shift only (the keys service takes the paper from the seat allotment, not from the request).
   Questions are picked on the grid, each gets a claimed answer and a reason, the total is shown (N x fee), and "file" saves the batch
   (POST objections) and goes on to pay (POST payments/objection-fee, Idempotency-Key stable per batch) at the bank's page. An objection
   is FILED only when the payment is captured; the decision, its note and the refund are shown exactly as the services report them. */
import { useCallback, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, api, apiFull, fmtInr, newKey } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { useApi, useDocTitle } from '../../lib/hooks';
import { useMyApplication, useMyCard, useMyPayments } from '../../lib/portal';
import type { IntentDoc } from '../../lib/portal';
import { Btn, ErrorNote, Skeleton } from '../../ui/comp';
import { PageHead } from '../../ui/shell';
import { KeyGrid, GridLegend } from './answer-key-grid';
import { FeeExplainer, PaperStrip, WindowPanel } from './answer-key-info';
import { changeSummary, diffEntries, isDropped, latestOf, objectedMap, objectionWindow, summariseObjections, useDraft, useKeys, versionKind } from './answer-key-model';
import type { ObjectionsDoc } from './answer-key-model';
import { BatchCard, ChangeList, KeyLoadError, ObjectionForm, VersionPicker, validatePicks } from './answer-key-parts';
import type { BatchView, FormIssue } from './answer-key-parts';
import { ErrorSummary, Live, Note, ServerError, fmtWhen, useExamClock, useExamShifts, useOwnShift } from './kit';
import './answer-key.css';

const byTimeDesc = (a: { createdAt?: string }, b: { createdAt?: string }): number => String(b.createdAt).localeCompare(String(a.createdAt));

export default function AnswerKey() {
  useDocTitle('Answer key and objections');
  const { exam, loading: examLoading, error: examError, reload: reloadExam } = useExam();
  const ex = useExamPath();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const now = useExamClock();
  const app = useMyApplication();
  const card = useMyCard();
  const keys = useKeys();
  const list = keys.list.data;
  const objs = useApi<ObjectionsDoc>(ex('/objections/me'), { pollMs: (d) => (summariseObjections(d).awaiting > 0 ? 4000 : 20_000) });
  const pay = useMyPayments(30_000);
  const own = useOwnShift(card.data, { objectionShift: objs.data?.objections[0]?.shift });
  const { last } = useExamShifts();

  /* ---------------------------------------------------------------- which key, which paper */
  const win = objectionWindow(list, now);
  const versions = useMemo(() => [...(list?.versions ?? [])].sort((a, b) => a.version - b.version), [list]);
  const latest = latestOf(list);
  const [chosen, setChosen] = useState<number | null>(null);
  const [compare, setCompare] = useState<number | null>(null);
  const version = chosen !== null && versions.some((v) => v.version === chosen) ? chosen : (latest?.version ?? null);
  const meta = versions.find((v) => v.version === version);
  const base = version !== null && compare !== null && compare < version && versions.some((v) => v.version === compare) ? compare : version !== null && versions.some((v) => v.version === version - 1) ? version - 1 : null;
  const shiftId = own.shift?.id;
  const answers = version !== null && shiftId !== undefined ? keys.details[version]?.shifts[String(shiftId)] : undefined;
  const baseAnswers = base !== null && shiftId !== undefined ? keys.details[base]?.shifts[String(shiftId)] : undefined;
  const changes = useMemo(() => diffEntries(baseAnswers, answers), [baseAnswers, answers]);
  const keyFailed = version !== null ? keys.failed[version] : undefined;

  /* ---------------------------------------------------------------- what is selected */
  const roll = app.data?.rollNo ?? null;
  const [picks, setPicks] = useDraft(roll, version);
  const objected = useMemo(() => objectedMap(objs.data, shiftId), [objs.data, shiftId]);
  const mine = summariseObjections(objs.data);
  const eligible = !!own.shift && !!app.data && app.data.status !== 'WITHDRAWN';
  const isLatest = !!meta && !!latest && meta.version === latest.version;
  const canPick = win.state === 'open' && isLatest && eligible && !!answers;
  const livePicks = useMemo(() => {
    const out: typeof picks = {};
    for (const [q, p] of Object.entries(picks)) if (!objected.has(Number(q)) && !isDropped(answers?.[Number(q) - 1])) out[Number(q)] = p;
    return out;
  }, [picks, objected, answers]);
  const pickedSet = useMemo(() => new Set(Object.keys(livePicks).map(Number)), [livePicks]);
  const n = pickedSet.size;
  const feePaise = exam?.objectionFeePaise ?? 10_000;

  const toggle = useCallback(
    (q: number) => {
      const next = { ...livePicks };
      if (next[q]) delete next[q];
      else next[q] = { claimed: '', reason: '' };
      setPicks(next);
    },
    [livePicks, setPicks],
  );

  /* ---------------------------------------------------------------- filing and paying */
  const [consent, setConsent] = useState(false);
  const [showIssues, setShowIssues] = useState(false);
  const [focusKey, setFocusKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);
  const batchKeys = useRef(new Map<string, string>());
  const formRef = useRef<HTMLDivElement>(null);

  const issues: FormIssue[] = useMemo(() => [...validatePicks(livePicks, (q) => answers?.[q - 1] ?? ''), ...(consent ? [] : [{ key: 'ob-consent', message: 'Tick the box to say you understand what a key change means' }])], [livePicks, answers, consent]);

  /** Creates (or returns) the payment for a batch and goes to the bank, or says what is happening instead. */
  const startPayment = async (batchId: string): Promise<void> => {
    const path = ex('/payments/objection-fee');
    if (!path) return;
    const k = batchKeys.current.get(batchId) ?? newKey();
    batchKeys.current.set(batchId, k);
    const r = await apiFull<{ intent: IntentDoc; message?: string }>(path, { body: { batchId }, headers: { 'Idempotency-Key': k } });
    const it = r.data.intent;
    if (r.status === 202) {
      setNote(r.data.message ?? 'payment pending verification: do not pay again');
    } else if (it.orderId && (it.status === 'CREATED' || it.status === 'PENDING')) {
      nav(`/checkout/${encodeURIComponent(it.orderId)}?intent=${encodeURIComponent(it.id)}&for=objection`);
      return;
    }
    await Promise.all([objs.reload(), pay.reload()]);
  };

  const file = async () => {
    setError(null);
    setPayError(null);
    setNote(null);
    setShowIssues(true);
    if (issues.length) {
      setFocusKey((k) => k + 1);
      return;
    }
    const path = ex('/objections');
    if (!path || version === null || shiftId === undefined) return;
    setBusy(true);
    try {
      const questions = Object.keys(livePicks)
        .map(Number)
        .sort((a, b) => a - b)
        .map((q) => ({ q, claimed: livePicks[q]!.claimed, reason: livePicks[q]!.reason.trim() }));
      const r = await api<{ batchId: string }>(path, { body: { expectedKeyVersion: version, expectedShift: shiftId, questions } });
      setPicks({});
      setConsent(false);
      setShowIssues(false);
      await objs.reload();
      try {
        await startPayment(r.batchId);
      } catch (e) {
        setPayError(e);
      }
    } catch (e) {
      setError(e);
      if (e instanceof ApiError && ['OBJECTION_KEY_CHANGED', 'OBJECTION_SHIFT_CHANGED', 'KEY_FINAL', 'OBJECTION_WINDOW_CLOSED'].includes(e.code)) void keys.list.reload();
    } finally {
      setBusy(false);
    }
  };

  const payBatch = async (batchId: string) => {
    setPayBusy(true);
    setPayError(null);
    setNote(null);
    try {
      await startPayment(batchId);
    } catch (e) {
      setPayError(e);
    } finally {
      setPayBusy(false);
    }
  };

  const goToBank = (it: IntentDoc) => nav(`/checkout/${encodeURIComponent(it.orderId!)}?intent=${encodeURIComponent(it.id)}&for=objection`);

  const goTo = (key: string) => {
    const el = document.getElementById(key);
    if (el) {
      el.focus();
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };
  const showForm = () => {
    formRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    document.getElementById('ak-form-h')?.focus();
  };

  /* ---------------------------------------------------------------- what has been raised */
  const batchViews: BatchView[] = useMemo(() => {
    const rows = objs.data?.objections ?? [];
    return [...(objs.data?.batches ?? [])].sort(byTimeDesc).map((batch) => ({
      batch,
      rows: rows.filter((o) => o.batchId === batch.batchId).sort((a, b) => a.q - b.q),
      intent: [...(pay.data?.intents ?? [])].filter((i) => i.purpose === 'OBJECTION_FEE' && i.refId === batch.batchId).sort(byTimeDesc)[0],
    }));
  }, [objs.data, pay.data]);

  const fromBank = sp.get('from') === 'bank';
  const bankResult = sp.get('result');

  /* ---------------------------------------------------------------- render */
  const head = (
    <PageHead
      title="Answer key and objections"
      crumbs={[{ label: 'Candidate portal', to: '/portal' }, { label: 'Answer key and objections' }]}
      lede={exam ? `${exam.name}. The Board’s key to your own question paper, and the objections you can raise against it.` : undefined}
    />
  );

  if (examError && !exam) {
    return (
      <div className="akp">
        {head}
        <div className="ak-body">
          <ErrorNote error={examError} onRetry={() => void reloadExam()} title="We could not load the examination" />
        </div>
      </div>
    );
  }

  const keyReady = list !== undefined;
  const noKey = keyReady && versions.length === 0;
  return (
    <div className="akp">
      {head}
      <div className="ak-body">
        {fromBank ? <BankReturn result={bankResult} awaiting={mine.awaiting} onDismiss={() => setSp({}, { replace: true })} /> : null}

        {keys.list.error && !list ? (
          <ErrorNote error={keys.list.error} onRetry={() => void keys.list.reload()} title="We could not load the answer key" />
        ) : !keyReady || examLoading ? (
          <Skeleton lines={5} h={20} />
        ) : (
          <WindowPanel list={list} win={win} now={now} lastExamEnd={last} feePaise={feePaise} />
        )}
        {keys.list.error && list ? (
          <Note tone="warn">
            Showing the last key we could read; we are reconnecting.
          </Note>
        ) : null}

        {keyReady && !noKey ? <PaperStrip shift={own.shift} source={own.source} /> : null}

        {keyReady && !noKey && version !== null && latest && own.shift ? (
          <section className="ak-keysec" aria-labelledby="ak-key-h">
            <header className="ak-keyhead">
              <h2 id="ak-key-h">The key for your paper</h2>
              <VersionPicker versions={versions} value={version} latest={latest.version} onChange={(v) => {
                setChosen(v);
                setCompare(null);
              }} />
            </header>
            {meta ? (
              <p className="ak-vmeta">
                Version {meta.version}, {versionKind(meta).toLowerCase()}, published {fmtWhen(meta.publishedAt)}.
                {meta.reason ? (
                  <>
                    {' '}
                    The Board’s reason: <q>{meta.reason}</q>
                  </>
                ) : null}
              </p>
            ) : null}

            {base !== null && version > 1 ? (
              <div className="ak-diff">
                <div className="ak-diff-head">
                  <h3>What changed on your paper</h3>
                  {versions.length > 2 ? (
                    <label className="ak-cmp">
                      <span>Compared with</span>
                      <select value={base} onChange={(e) => setCompare(Number(e.target.value))}>
                        {versions.filter((v) => v.version < version).map((v) => (
                          <option key={v.version} value={v.version}>
                            Version {v.version}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <span className="muted small">Compared with version {base}</span>
                  )}
                </div>
                {baseAnswers && answers ? (
                  <>
                    {changes.length ? <p className="small muted">Version {version} changes {changeSummary(changes)} on your paper.</p> : null}
                    <ChangeList changes={changes} version={version} base={base} />
                  </>
                ) : keyFailed ? null : (
                  <Skeleton lines={2} h={14} />
                )}
              </div>
            ) : null}

            {keyFailed ? (
              <KeyLoadError error={keyFailed} onRetry={() => keys.retry(version)} />
            ) : answers ? (
              <>
                {canPick ? (
                  <p className="ak-how">
                    Select the questions you want to contest. Press <kbd>Space</kbd> or <kbd>Enter</kbd> on a question to select it; the arrow keys move between questions. Nothing is charged until you file.
                  </p>
                ) : win.state === 'open' && !isLatest ? (
                  <Note>You are reading an earlier version. Objections are raised against the latest key, version {latest.version}. Switch to it to select questions.</Note>
                ) : win.state === 'open' && !eligible ? (
                  <Note>Objections are raised from a candidate’s own account, for the paper of their seat. This account has no seat in this examination.</Note>
                ) : null}
                <KeyGrid answers={answers} before={baseAnswers} objected={objected} picked={pickedSet} canPick={canPick} onToggle={toggle} />
                <GridLegend canPick={canPick} comparing={!!baseAnswers && changes.length > 0} />
                {canPick ? (
                  <div className="ak-selbar" role="status">
                    {n ? (
                      <>
                        <span>
                          <b>
                            {n} question{n === 1 ? '' : 's'} selected
                          </b>{' '}
                          · {n} × {fmtInr(feePaise)} = <b>{fmtInr(n * feePaise)}</b>
                        </span>
                        <Btn size="sm" variant="outline" onClick={showForm}>
                          Give your answers and reasons
                        </Btn>
                      </>
                    ) : (
                      <span className="muted">No question selected yet.</span>
                    )}
                  </div>
                ) : null}
              </>
            ) : (
              <div className="ak-skel" aria-hidden="true">
                <Skeleton lines={6} h={26} />
              </div>
            )}
          </section>
        ) : null}

        {canPick && n > 0 ? (
          <div ref={formRef}>
            <ErrorSummary items={showIssues ? issues : []} focusKey={focusKey} onGo={goTo} />
            <ObjectionForm
              picks={livePicks}
              keyOf={(q) => answers?.[q - 1] ?? ''}
              options={exam?.options ?? ['A', 'B', 'C', 'D']}
              feePaise={feePaise}
              issues={issues}
              showIssues={showIssues}
              consent={consent}
              busy={busy}
              version={version ?? 0}
              onChange={(q, p) => setPicks({ ...livePicks, [q]: p })}
              onRemove={(q) => toggle(q)}
              onClear={() => setPicks({})}
              onConsent={setConsent}
              onSubmit={() => void file()}
            />
            {error ? (
              <ServerError error={error} title="Your objections were not filed">
                {error instanceof ApiError && ['OBJECTION_KEY_CHANGED', 'OBJECTION_SHIFT_CHANGED'].includes(error.code) ? (
                  <Btn
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setChosen(null);
                      setError(null);
                      void keys.list.reload();
                    }}
                  >
                    Read the latest key
                  </Btn>
                ) : null}
              </ServerError>
            ) : null}
          </div>
        ) : null}

        {keyReady ? <FeeExplainer feePaise={feePaise} open={win.state === 'open' && mine.total === 0} /> : null}

        {keyReady && (!noKey || batchViews.length > 0) ? (
          <section className="ak-mine-sec" aria-labelledby="ak-obj-h">
            <h2 id="ak-obj-h">Your objections</h2>
            {objs.error && !objs.data ? <ErrorNote error={objs.error} onRetry={() => void objs.reload()} title="We could not load your objections" /> : null}
            {objs.error && objs.data ? (
              <Note tone="warn">
                Showing the last list we could read; we are reconnecting. If you have just paid, do not pay again: this list updates by itself.
              </Note>
            ) : null}
            {note ? (
              <Note tone="warn" title="Payment pending verification: do not pay again">
                {note}. The bank has not yet confirmed the payment to the Board. Your objections are filed as soon as it does; this page checks every few seconds.
              </Note>
            ) : null}
            {payError ? <ServerError error={payError} title="We could not start the payment" /> : null}
            {objs.data === undefined && !objs.error ? (
              <Skeleton lines={3} h={18} />
            ) : batchViews.length ? (
              <div className="ak-batches">
                {batchViews.map((v) => (
                  <BatchCard key={v.batch.batchId} view={v} refunds={pay.data?.refunds} feePaise={feePaise} payable={win.state === 'open'} busy={payBusy} onPay={(id) => void payBatch(id)} onBank={goToBank} />
                ))}
              </div>
            ) : !objs.error ? (
              <p className="ak-none">
                You have not objected to any question.{win.state === 'open' ? ' To object, select the question on the grid above.' : win.state === 'none' ? ' When the key is published you can object here.' : ''}
              </p>
            ) : null}
          </section>
        ) : null}
      </div>
      <Live text={canPick ? `${n} question${n === 1 ? '' : 's'} selected` : ''} />
    </div>
  );
}

/** What the bank's page left behind, in one calm paragraph. */
function BankReturn({ result, awaiting, onDismiss }: { result: string | null; awaiting: number; onDismiss: () => void }) {
  const dismiss = (
    <button type="button" className="linkish" onClick={onDismiss}>
      Dismiss
    </button>
  );
  if (result === 'success') {
    return awaiting > 0 ? (
      <Note title="You paid at the bank">
        Your objections are filed as soon as the bank confirms the payment to the Board, usually within a few seconds. This page updates by itself. Do not pay again. {dismiss}
      </Note>
    ) : (
      <Note title="Payment confirmed">
        The bank confirmed your payment and your objections are filed. The Board decides them when it publishes the revised key. {dismiss}
      </Note>
    );
  }
  if (result === 'fail') {
    return (
      <Note tone="warn" title="The payment did not go through">
        The bank reported the payment as failed, so nothing was charged and your objections are saved but not filed. Pay again from the list below, before the window closes. {dismiss}
      </Note>
    );
  }
  return (
    <Note title="You left the bank’s page without paying">
      Nothing was charged. Your objections are saved but not filed until you pay. {dismiss}
    </Note>
  );
}
