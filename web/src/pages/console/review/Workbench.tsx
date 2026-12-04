import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ApiError, api } from '../../../lib/api';
import { fmtCount } from '../../../lib/format';
import { useQuery } from '../../../lib/hooks';
import { useSession } from '../../../lib/session';
import { useToast } from '../../../lib/toast';
import { Alert, Btn, Empty, Field } from '../../../ui/comp';
import { Icon } from '../../../ui/Icon';
import { Consequences, useConfirmed } from '../kit';
import { RuleLine, Stamp, noteExamNow, useExamNow } from '../deskkit/kit';
import { AnswerGrid } from './AnswerGrid';
import type { GridHandle } from './AnswerGrid';
import { QueueList } from './QueueList';
import { ClaimBanner, DecisionPanel, Resolution } from './ResolvePanel';
import type { Decision } from './ResolvePanel';
import { SheetViewer } from './SheetViewer';
import { KIND_META, QUESTIONS, readMachine, sheetRect } from './types';
import type { Cell, ReviewItem, ReviewKind, ReviewPage } from './types';

interface Draft {
  values: Cell[];
  verified: Set<number>;
  cursor: number;
  shift: number | '';
  note: string;
  rollTo: string;
}
const newDraft = (): Draft => ({ values: Array<Cell>(QUESTIONS).fill(''), verified: new Set(), cursor: 0, shift: '', note: '', rollTo: '' });

type Lease = { status: 'idle' | 'claiming' | 'mine' | 'other' | 'gone' | 'error'; until?: string; by?: string; message?: string };

const CLAIM_MS = 10 * 60_000;
const tpKey = (examId: string, sub: string | undefined) => `ph.review.tp.${examId}.${sub ?? 'anon'}`;
function readTp(key: string): { count: number; since: number | null } {
  try {
    const v = JSON.parse(sessionStorage.getItem(key) ?? 'null') as { count: number; since: number | null } | null;
    return v ?? { count: 0, since: null };
  } catch {
    return { count: 0, since: null };
  }
}

const isTyping = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
};

/**
 * The review workbench: the queue on the left, the sheet image and the transcription grid (or the decision for the other kinds)
 * on the right. Keyboard first: N/P walk the queue, the grid takes arrows and A-D, Enter submits. Every item is claimed for ten
 * minutes the moment it is opened so two people never transcribe the same sheet.
 */
export function Workbench({ examId, counts, onChanged }: { examId: string; counts: Partial<Record<ReviewKind, number>> | null; onChanged?: () => void }) {
  const { session } = useSession();
  const me = session?.sub;
  const toast = useToast();
  const { run, busy } = useConfirmed();
  const now = useExamNow(5000);
  const base = `/api/v1/exams/${encodeURIComponent(examId)}`;

  const [mode, setMode] = useState<'UNRESOLVED' | 'RESOLVED'>('UNRESOLVED');
  const [kind, setKind] = useState<ReviewKind | 'ALL'>('ALL');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [lease, setLease] = useState<Lease>({ status: 'idle' });
  const [, bump] = useState(0);
  const drafts = useRef(new Map<string, Draft>());
  const gridRef = useRef<GridHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  const lastActive = useRef(Date.now());
  const goneItem = useRef<ReviewItem | null>(null);
  const [tp, setTp] = useState(() => readTp(tpKey(examId, me)));
  useEffect(() => setTp(readTp(tpKey(examId, me))), [examId, me]);

  /* ---------------------------------------------------------------- the list */
  const q = useQuery<ReviewPage>(
    async (signal) => {
      if (mode === 'UNRESOLVED') return api<ReviewPage>(`${base}/review/items?state=UNRESOLVED&limit=300`, { signal });
      let all: ReviewItem[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 6; i++) {
        const p: ReviewPage = await api<ReviewPage>(`${base}/review/items?state=RESOLVED&limit=500${cursor ? `&cursor=${cursor}` : ''}`, { signal });
        all = all.concat(p.items);
        cursor = p.nextCursor;
        if (!cursor) break;
      }
      return { items: all.reverse(), nextCursor: cursor };
    },
    [examId, mode],
    { pollMs: mode === 'UNRESOLVED' ? 10_000 : null },
  );
  const items = q.data?.items;
  const shown = useMemo(() => (items ?? []).filter((i) => kind === 'ALL' || i.kind === kind), [items, kind]);
  const found = shown.find((i) => i.id === selectedId) ?? (items ?? []).find((i) => i.id === selectedId) ?? null;
  if (found) goneItem.current = found;
  const gone = !!selectedId && !found && !!goneItem.current && goneItem.current.id === selectedId && !!items;
  const item = found ?? (gone ? goneItem.current : null);
  const derivedCounts = useMemo(() => {
    if (counts) return counts;
    const c: Partial<Record<ReviewKind, number>> = {};
    for (const i of items ?? []) c[i.kind] = (c[i.kind] ?? 0) + 1;
    return c;
  }, [counts, items]);

  /* ---------------------------------------------------------------- selection and claim */
  useEffect(() => {
    // open the first item by itself, and the next one when the current one disappears
    if (!selectedId && shown.length) setSelectedId(shown[0]!.id);
  }, [selectedId, shown]);
  useEffect(() => {
    setSelectedId(null);
    goneItem.current = null;
  }, [mode, examId, kind]);

  const doClaim = useCallback(
    async (id: string, quiet = false): Promise<void> => {
      try {
        const v = await api<ReviewItem>(`${base}/review/items/${id}/claim`, { method: 'POST' });
        if (v.claimExpiresAt) noteExamNow(Date.parse(v.claimExpiresAt) - CLAIM_MS); // the claim lasts ten exam-clock minutes from now: a free reading of the clock
        setLease({ status: 'mine', until: v.claimExpiresAt ?? undefined });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'CLAIMED_BY_OTHER') {
          const d = (e.details ?? {}) as { claimedBy?: string; claimExpiresAt?: string };
          setLease({ status: 'other', until: d.claimExpiresAt, by: d.claimedBy });
        } else if (e instanceof ApiError && e.code === 'ALREADY_RESOLVED') {
          setLease({ status: 'gone', message: 'Someone resolved this item a moment ago.' });
          void q.reload();
        } else if (!quiet) setLease({ status: 'error', message: e instanceof Error ? e.message : 'Could not claim this item.' });
      }
    },
    [base, q],
  );
  useEffect(() => {
    if (!selectedId || mode !== 'UNRESOLVED') {
      setLease({ status: 'idle' });
      return;
    }
    setLease({ status: 'claiming' });
    void doClaim(selectedId);
    lastActive.current = Date.now();
    window.setTimeout(() => gridRef.current?.focus(), 60);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, mode]);

  // keep the claim while somebody is actually working on the item
  useEffect(() => {
    if (lease.status !== 'mine' || !selectedId) return;
    const id = window.setInterval(() => {
      const left = lease.until ? Date.parse(lease.until) - Date.now() : 0;
      if (Date.now() - lastActive.current < 5 * 60_000 && left < 3 * 60_000) void doClaim(selectedId, true);
    }, 20_000);
    return () => window.clearInterval(id);
  }, [lease.status, lease.until, selectedId, doClaim]);

  /* ---------------------------------------------------------------- the draft of the open item */
  const draft = selectedId ? (drafts.current.get(selectedId) ?? null) : null;
  const edit = useCallback(
    (fn: (d: Draft) => void) => {
      if (!selectedId) return;
      const d = drafts.current.get(selectedId) ?? newDraft();
      fn(d);
      drafts.current.set(selectedId, d);
      lastActive.current = Date.now();
      bump((n) => n + 1);
    },
    [selectedId],
  );
  const d = draft ?? newDraft();
  const machine = useMemo(() => (item ? readMachine(item.detail) : null), [item]);
  const entered = d.values.filter((v) => v !== '').length;
  const complete = entered === QUESTIONS;
  const lowLeft = machine ? [...machine.low].filter((i) => !d.verified.has(i)).length : 0;
  const mineOrFree = lease.status === 'mine' || lease.status === 'error' || lease.status === 'claiming';
  const editable = !!item && mode === 'UNRESOLVED' && !gone && mineOrFree && lease.status !== 'claiming';

  /* ---------------------------------------------------------------- after a decision */
  const afterResolved = useCallback(
    (id: string, message: string) => {
      toast.ok(message);
      const idx = shown.findIndex((i) => i.id === id);
      const next = shown[idx + 1] ?? shown[idx - 1] ?? null;
      q.mutate((p) => (p ? { ...p, items: p.items.filter((i) => i.id !== id) } : p));
      drafts.current.delete(id);
      goneItem.current = null;
      setSelectedId(next?.id ?? null);
      const key = tpKey(examId, me);
      const cur = readTp(key);
      const nextTp = { count: cur.count + 1, since: cur.since ?? Date.now() };
      try {
        sessionStorage.setItem(key, JSON.stringify(nextTp));
      } catch {
        /* storage can be blocked */
      }
      setTp(nextTp);
      onChanged?.();
    },
    [examId, me, onChanged, q, shown, toast],
  );
  const onResolveError = useCallback(
    (e: unknown) => {
      if (!(e instanceof ApiError)) return;
      if (e.code === 'ALREADY_RESOLVED' || e.code === 'SHEET_STATE_CHANGED' || e.code === 'IMAGE_CHANGED') void q.reload();
      if (e.code === 'CLAIMED_BY_OTHER') setLease({ status: 'other', by: (e.details as { claimedBy?: string } | undefined)?.claimedBy, until: (e.details as { claimExpiresAt?: string } | undefined)?.claimExpiresAt });
      if (e.code === 'SHIFT_REQUIRED') edit((x) => (x.shift = x.shift || 1));
    },
    [edit, q],
  );

  const submit = useCallback(async () => {
    if (!item || item.kind !== 'UNREADABLE' || !editable) return;
    const first = d.values.findIndex((v) => v === '');
    if (first >= 0) {
      toast.info(`Question ${first + 1} is still empty. Every question needs an answer, a blank or a double mark.`);
      edit((x) => (x.cursor = first));
      gridRef.current?.focus();
      return;
    }
    const blank = d.values.filter((v) => v === '-').length;
    const multi = d.values.filter((v) => v === '*').length;
    const differs = machine ? d.values.filter((v, i) => machine.answers[i] !== '?' && v !== machine.answers[i]).length : 0;
    const res = await run(
      {
        title: `Submit the transcription of ${item.rollNo}?`,
        confirmLabel: 'Submit transcription',
        body: (
          <Consequences
            lead="You are entering the marks of this sheet by hand."
            items={[
              <>
                <b>{QUESTIONS - blank - multi}</b> answers, <b>{blank}</b> blank, <b>{multi}</b> marked more than once (a double mark counts as blank).
              </>,
              machine ? (
                <>
                  <b>{differs}</b> differ from what the machine read{lowLeft ? <>; <b>{lowLeft}</b> doubtful cells you did not check</> : ''}.
                </>
              ) : (
                'There was no machine reading to compare with.'
              ),
              'The sheet becomes READ (read by a person) and goes to scoring like any other reading.',
              'A transcription cannot be edited afterwards.',
            ]}
          />
        ),
      },
      () =>
        api<ReviewItem>(`${base}/review/items/${item.id}/resolve`, {
          method: 'POST',
          body: { answers: d.values.join(''), ...(typeof item.detail.imageSha256 === 'string' ? { imageSha256: item.detail.imageSha256 } : {}), ...(d.shift ? { shift: d.shift } : {}), ...(d.note.trim() ? { note: d.note.trim() } : {}) },
        }),
      { errorPrefix: 'Could not submit' },
    );
    if (res.ok) afterResolved(item.id, `${item.rollNo}: transcription submitted`);
    else onResolveError(res.error);
  }, [afterResolved, base, d, edit, editable, item, lowLeft, machine, onResolveError, run, toast]);

  const decide = useCallback(
    async (dec: Decision) => {
      if (!item || !editable) return;
      const res = await run(dec.confirm, (reason) => api<ReviewItem>(`${base}/review/items/${item.id}/resolve`, { method: 'POST', body: { ...dec.body, ...(reason ? { note: reason } : {}) } }), { errorPrefix: 'Could not record the decision' });
      if (res.ok) afterResolved(item.id, dec.done);
      else onResolveError(res.error);
    },
    [afterResolved, base, editable, item, onResolveError, run],
  );

  /* ---------------------------------------------------------------- keyboard */
  const step = useCallback(
    (delta: number) => {
      if (!shown.length) return;
      const i = Math.max(0, shown.findIndex((x) => x.id === selectedId));
      const n = shown[Math.max(0, Math.min(shown.length - 1, i + delta))];
      if (n) setSelectedId(n.id);
    },
    [selectedId, shown],
  );
  const onRootKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement;
    if ((e.key === 'n' || e.key === 'N') && !isTyping(t)) {
      e.preventDefault();
      step(1);
    } else if ((e.key === 'p' || e.key === 'P') && !isTyping(t)) {
      e.preventDefault();
      step(-1);
    } else if (e.key === 'Enter' && item?.kind === 'UNREADABLE' && !isTyping(t) && (t.closest('[role="grid"]') || t === root.current || t.closest('.wb-stage'))) {
      e.preventDefault();
      void submit();
    }
  };

  /* ---------------------------------------------------------------- images */
  const imagePath = item ? (item.imageUrl ?? `${base}/sheets/${encodeURIComponent(item.rollNo)}/image`) : null;
  const secondSha = item?.kind === 'CONFLICTING_UPLOAD' && typeof item.detail.secondSha256 === 'string' ? item.detail.secondSha256 : null;
  const secondPath = imagePath && secondSha ? `${imagePath}${imagePath.includes('?') ? '&' : '?'}sha256=${secondSha}` : null;
  const focus = item?.kind === 'UNREADABLE' ? sheetRect(d.cursor) : null;

  /* ---------------------------------------------------------------- throughput */
  const elapsedH = tp.since ? (Date.now() - tp.since) / 3_600_000 : 0;
  const perHour = tp.count >= 3 && elapsedH >= 2 / 60 ? Math.round(tp.count / elapsedH) : null;
  const position = item ? shown.findIndex((x) => x.id === item.id) + 1 : 0;
  const leftSecs = lease.until ? Math.max(0, Math.round((Date.parse(lease.until) - now) / 1000)) : 0;
  const needShift = item?.kind === 'UNREADABLE' && (d.shift !== '' || String(item.detail.reason ?? '').startsWith('ROLL_MISMATCH'));

  return (
    <div className="wb" ref={root} tabIndex={-1} onKeyDown={onRootKey}>
      <div className="wb-top">
        <RuleLine icon="scale">
          <b>Scoring does not wait for these sheets</b> unless the result must include them: the finality check lists every unresolved sheet, and the final normalisation and publication stay blocked until the queue is clear.
        </RuleLine>
        <p className="wb-tp" aria-live="polite">
          <Icon name="check-circle" size={15} /> Resolved this session <b>{fmtCount(tp.count)}</b>
          {perHour !== null ? <span> · about {fmtCount(perHour)} an hour</span> : null}
        </p>
      </div>

      <div className="wb-body">
        <QueueList
          items={items}
          counts={derivedCounts}
          kind={kind}
          onKind={setKind}
          selectedId={selectedId}
          onSelect={setSelectedId}
          me={me}
          error={q.error}
          onRetry={() => void q.reload()}
          truncated={!!q.data?.nextCursor}
          mode={mode}
          onMode={setMode}
        />

        <section className="wb-work" aria-label="Open item">
          {!item ? (
            <Empty icon="inbox" title={items && items.length === 0 ? 'Nothing to review' : 'Choose an item'}>
              {items && items.length === 0 ? 'Every sheet that needed a person has been dealt with. Scoring and the finality check will see it within seconds.' : 'Pick a sheet from the queue, or press N for the next one.'}
            </Empty>
          ) : (
            <>
              <header className="wb-itemhead">
                <div className="wb-ih-main">
                  <code className="roll">{item.rollNo}</code>
                  <span className={`wb-tag ${KIND_META[item.kind].tone}`}>{KIND_META[item.kind].label}</span>
                  {position ? (
                    <span className="muted small">
                      {position} of {fmtCount(shown.length)}
                    </span>
                  ) : null}
                </div>
                <div className="wb-ih-nav">
                  <Btn size="sm" variant="ghost" icon="arrow-left" onClick={() => step(-1)} disabled={position <= 1} aria-label="Previous item (P)" title="Previous (P)">
                    <span className="hide-sm">Previous</span> <kbd>P</kbd>
                  </Btn>
                  <Btn size="sm" variant="ghost" iconRight="arrow-right" onClick={() => step(1)} disabled={!position || position >= shown.length} aria-label="Next item (N)" title="Next (N)">
                    <span className="hide-sm">Next</span> <kbd>N</kbd>
                  </Btn>
                </div>
                <p className="wb-ih-sub">
                  {mode === 'UNRESOLVED' ? 'Waiting since' : 'Arrived'} <Stamp at={item.createdAt} inline />
                </p>
              </header>

              {mode === 'UNRESOLVED' ? (
                lease.status === 'mine' ? (
                  <p className="wb-lease" aria-live="polite">
                    <Icon name="lock" size={14} /> Yours for {leftSecs >= 60 ? `${Math.floor(leftSecs / 60)} min ${leftSecs % 60} s` : `${leftSecs} s`}. Working on it extends the claim.
                  </p>
                ) : lease.status === 'claiming' ? (
                  <p className="wb-lease">Claiming this item…</p>
                ) : null
              ) : null}
              {gone ? (
                <Alert tone="warn" title="This item is no longer in the queue">
                  {lease.message ?? 'Somebody resolved it, or it cleared by itself.'} Your entries here were not sent.{' '}
                  <button type="button" className="linkbtn" onClick={() => step(1)}>
                    Go to the next item
                  </button>
                </Alert>
              ) : null}
              {lease.status === 'other' ? <ClaimBanner item={{ ...item, claimedBy: lease.by ?? item.claimedBy, claimedByName: item.claimedByName }} mine={false} until={lease.until ?? item.claimExpiresAt} me={me} /> : null}
              {lease.status === 'error' ? (
                <Alert tone="warn" title="Could not claim this item">
                  {lease.message} You can still look; deciding may be refused if someone else holds it.
                </Alert>
              ) : null}

              <div className={`wb-cols kind-${item.kind}`}>
                <div className="wb-imgcol">
                  <SheetViewer
                    key={`${item.id}-a`}
                    title={item.kind === 'CONFLICTING_UPLOAD' ? 'First image (working)' : item.kind === 'CORRUPT' ? 'Quarantined upload' : 'Scanned sheet'}
                    path={imagePath}
                    filename={`sheet-${item.rollNo}.png`}
                    focus={focus}
                    hint={item.kind === 'UNREADABLE' ? 'The outline follows the question you are on.' : undefined}
                  />
                </div>
                <div className="wb-side">
                  {mode === 'RESOLVED' ? (
                    <Resolution item={item} />
                  ) : item.kind === 'UNREADABLE' ? (
                    <>
                      <AnswerGrid
                        ref={gridRef}
                        values={d.values}
                        machine={machine}
                        verified={d.verified}
                        cursor={d.cursor}
                        disabled={!editable}
                        onCursor={(c) => edit((x) => (x.cursor = c))}
                        onSet={(qn, v) =>
                          edit((x) => {
                            x.values[qn] = v;
                            if (v !== '') x.verified.add(qn);
                            else x.verified.delete(qn);
                          })
                        }
                        onAccept={() =>
                          edit((x) => {
                            machine?.answers.forEach((a, i) => {
                              if (x.values[i] === '' && a !== '?') x.values[i] = a as Cell;
                            });
                          })
                        }
                        onClear={() =>
                          edit((x) => {
                            x.values = Array<Cell>(QUESTIONS).fill('');
                            x.verified = new Set();
                            x.cursor = 0;
                          })
                        }
                      />
                      <div className="wb-submit">
                        {needShift ? (
                          <Field label="Shift printed on the sheet" hint="The sheet’s own header could not be read, so the shift is needed.">
                            <select value={d.shift} onChange={(e) => edit((x) => (x.shift = e.target.value ? Number(e.target.value) : ''))} disabled={!editable}>
                              <option value="">Choose…</option>
                              {[1, 2, 3].map((s) => (
                                <option key={s} value={s}>
                                  Shift {s}
                                </option>
                              ))}
                            </select>
                          </Field>
                        ) : null}
                        <Field label="Note for the audit trail" hint="Optional.">
                          <input value={d.note} onChange={(e) => edit((x) => (x.note = e.target.value))} maxLength={500} disabled={!editable} />
                        </Field>
                        <div className="row">
                          <Btn icon="check" onClick={() => void submit()} disabled={!editable || !complete || (needShift && !d.shift)} busy={busy}>
                            Submit transcription <kbd>Enter</kbd>
                          </Btn>
                          {!complete ? (
                            <span className="muted small">
                              {QUESTIONS - entered} still empty (<kbd>U</kbd> jumps to the next)
                            </span>
                          ) : null}
                        </div>
                        <p className="wb-note">Submitting marks the sheet READ by a person and sends the answers to scoring exactly like a machine reading. A double mark counts as blank.</p>
                      </div>
                    </>
                  ) : (
                    <>
                      {item.kind === 'CONFLICTING_UPLOAD' && secondPath ? <SheetViewer key={`${item.id}-b`} title="Second image (new upload)" path={secondPath} filename={`sheet-${item.rollNo}-second.png`} /> : null}
                      <DecisionPanel
                        item={item}
                        examId={examId}
                        note={d.note}
                        onNote={(v) => edit((x) => (x.note = v))}
                        rollTo={d.rollTo}
                        onRollTo={(v) => edit((x) => (x.rollTo = v))}
                        disabled={!editable}
                        busy={busy}
                        onDecide={(dec) => void decide(dec)}
                      />
                    </>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      </div>
      <p className="wb-foot muted small">
        Decisions are final once saved and carry your name. The list refreshes every 10 seconds; the sheet you have open stays open.
      </p>
    </div>
  );
}
