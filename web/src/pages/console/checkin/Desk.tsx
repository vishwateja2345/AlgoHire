/* The exam-day check-in desk for one centre: scan an admit card, see the answer, and have the candidate recorded present.
   Works without a connection: a check-in that cannot be sent is kept on the device with the exam time it was made, and sent later. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  addRecent, applyPatch, dismissAttention, enqueue, isUnavailable, markWords, notMarkedRows, parseEntry, pickShift, shiftPhase, shiftSentence, syncPending, totalsFor, verdictOf,
} from '../../../lib/checkin';
import type { AttendanceAnswer, CentreBody, Entry, Pending, RollCall, RollRow, Verdict, VerifyBody } from '../../../lib/checkin';
import { api } from '../../../lib/api';
import { describeError } from '../../../lib/errors';
import { fmtHm, plural } from '../../../lib/format';
import { useApi, useStored } from '../../../lib/hooks';
import { MOCK } from '../../../lib/mockflag';
import { districtName } from '../../../lib/reference';
import { useToast } from '../../../lib/toast';
import { Btn, Field, Panel, Skeleton, Tabs } from '../../../ui/comp';
import VerifyCamera from '../../public/VerifyCamera';
import '../../public/verify.css';
import { readQrImage } from '../../public/card-qr';
import { Consequences, PanelError, useConfirmed } from '../kit';
import { useTabParam } from '../deskkit/kit';
import { AttentionList, DeviceNotice, Progress, RecentList, Result, RollTable, ShiftPicker } from './parts';
import type { Outcome } from './parts';
import { newId, useDeskLog, useExamClock, useOnline } from './store';

type TabId = 'scan' | 'roll';
const TABS = ['scan', 'roll'] as const;
const SAME_CARD_MS = 6000;

const buzz = (admit: boolean): void => {
  try {
    navigator.vibrate?.(admit ? 60 : [120, 60, 120]);
  } catch {
    /* not every browser can */
  }
};

export default function Desk({ examId, centreId, onChangeCentre }: { examId: string; centreId: string; onChangeCentre?: () => void }) {
  const base = `/api/v1/exams/${encodeURIComponent(examId)}`;
  const toast = useToast();
  const confirmed = useConfirmed();
  const online = useOnline();
  const clock = useExamClock(examId);
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((n) => n + 1), 15_000);
    return () => window.clearInterval(id);
  }, []);
  const nowMs = clock.now();

  const centre = useApi<CentreBody>(`${base}/checkin/centre/${encodeURIComponent(centreId)}`);
  const shifts = centre.data?.exam.shifts ?? [];
  const [picked, setPicked] = useState<number | null>(null);
  const shift = picked ?? pickShift(shifts, nowMs);
  const current = shifts.find((s) => s.id === shift);

  const rollPath = shift === null ? null : `${base}/attendance/roll-call?centreId=${encodeURIComponent(centreId)}&shift=${shift}`;
  const roll = useApi<RollCall>(rollPath, { pollMs: 20_000 });
  const totals = totalsFor(roll.data, shift);
  const waiting = useMemo(() => notMarkedRows(roll.data, shift), [roll.data, shift]);

  const { log, ref: logRef, update } = useDeskLog(`ph.checkin.${examId}.${centreId}`);
  const [auto, setAuto] = useStored<boolean>('ph.checkin.auto', true);
  const [tab, setTab] = useTabParam<TabId>(TABS, 'scan');

  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const [markBusy, setMarkBusy] = useState(false);
  const [camera, setCamera] = useState(false);
  const [text, setText] = useState('');
  const [typedError, setTypedError] = useState('');
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const sendingRef = useRef(false);
  const lastCard = useRef<{ token: string; at: number } | null>(null);
  const admitted = useRef<{ rollNo: string; seat?: string; at: number; entry: Entry; id: string; verdict: Verdict } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // another shift is another roll: the last answer no longer applies
  useEffect(() => {
    setOutcome({ kind: 'idle' });
    admitted.current = null;
  }, [shift]);

  const verifyBody = (kind: 'card' | 'roll', value: string | undefined, forShift: number | null | undefined) => ({
    centreId,
    ...(forShift ? { shift: forShift } : {}),
    ...(kind === 'card' ? { token: value } : { rollNo: value }),
  });
  const valueOf = (entry: Entry): string => (entry.kind === 'card' ? entry.token : entry.rollNo);

  /* ------------------------------------------------------------ keeping a check-in on the device */

  function keep(entry: Entry, at: number): void {
    const pending: Pending = { id: newId(), kind: entry.kind, at, ...(entry.kind === 'card' ? { token: entry.token } : { rollNo: entry.rollNo }), ...(shift !== null ? { shift } : {}) };
    update((l) => {
      const q = enqueue(l, pending);
      return addRecent(q.log, { id: q.id, entryId: q.id, at, ...(entry.kind === 'roll' ? { rollNo: entry.rollNo } : {}), text: 'Saved on this device' });
    });
  }

  function saveForLater(entry: Entry, at: number): void {
    keep(entry, at);
    setOutcome({ kind: 'saved', at });
    buzz(false);
  }

  /* ------------------------------------------------------------ the check at the door */

  async function recordPresent(a: { rollNo: string; seat?: string; at: number; entry: Entry; id: string; verdict: Verdict }): Promise<void> {
    try {
      const answer = await api<AttendanceAnswer>(`${base}/attendance`, {
        method: 'POST',
        body: { centreId, entries: [{ rollNo: a.rollNo, status: 'PRESENT', recordedAt: new Date(a.at).toISOString() }] },
      });
      const r = answer.results?.find((x) => x.rollNo === a.rollNo) ?? answer.results?.[0];
      const said = r ? markWords(r.result, 'PRESENT', a.at, r.reason) : { text: `Marked present at ${fmtHm(a.at)}.`, done: true };
      const line = !r || r.result === 'APPLIED' ? 'Marked present' : r.result === 'UPDATED' ? 'Already marked present' : 'Not recorded';
      update((l) => addRecent(l, { id: a.id, entryId: a.id, at: a.at, rollNo: a.rollNo, ...(a.seat ? { seat: a.seat } : {}), text: line, ...(said.done ? {} : { tone: 'bad' as const }) }));
      setOutcome({ kind: 'verdict', verdict: a.verdict, at: a.at, mark: said, canMark: false });
      admitted.current = said.done ? null : a;
      void roll.reload();
    } catch (e) {
      if (isUnavailable(e, navigator.onLine)) {
        saveForLater(a.entry, a.at);
        return;
      }
      admitted.current = a;
      setOutcome({ kind: 'verdict', verdict: a.verdict, at: a.at, mark: { text: `Not recorded. ${describeError(e).text}`, done: false }, canMark: true });
    }
  }

  async function check(entry: Entry): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setOutcome({ kind: 'checking' });
    try {
      const at = clock.now();
      const id = newId();
      if (!navigator.onLine) return saveForLater(entry, at);
      let body: VerifyBody;
      try {
        body = await api<VerifyBody>(`${base}/checkin/verify`, { method: 'POST', body: verifyBody(entry.kind, valueOf(entry), shift) });
      } catch (e) {
        if (isUnavailable(e, navigator.onLine)) return saveForLater(entry, at);
        setOutcome({ kind: 'error', error: e, again: () => void check(entry) });
        return;
      }
      const verdict = verdictOf(body, entry, { shiftLabel: current?.label });
      buzz(verdict.admit);
      if (!verdict.admit) {
        update((l) => addRecent(l, { id, entryId: id, at, ...(verdict.rollNo ? { rollNo: verdict.rollNo } : {}), text: verdict.short, tone: verdict.tone === 'warn' ? 'warn' : 'bad' }));
        setOutcome({ kind: 'verdict', verdict, at, canMark: false });
        return;
      }
      if (!body.rollNo) {
        setOutcome({ kind: 'error', error: new Error('The answer was incomplete.'), again: () => void check(entry) });
        return;
      }
      const a = { rollNo: body.rollNo, seat: body.seatNo === undefined ? undefined : String(body.seatNo), at, entry, id, verdict };
      if (!auto) {
        update((l) => addRecent(l, { id, entryId: id, at, rollNo: a.rollNo, ...(a.seat ? { seat: a.seat } : {}), text: 'Valid card, not marked present yet' }));
        admitted.current = a;
        setOutcome({ kind: 'verdict', verdict, at, canMark: true });
        return;
      }
      await recordPresent(a);
    } finally {
      inFlight.current = false;
    }
  }

  async function markNow(): Promise<void> {
    const a = admitted.current;
    if (!a || markBusy) return;
    setMarkBusy(true);
    try {
      await recordPresent(a);
    } finally {
      setMarkBusy(false);
    }
  }

  const readCode = (code: string): boolean => {
    const parsed = parseEntry(code, MOCK);
    if (!parsed.ok || parsed.entry.kind !== 'card') return false;
    const token = parsed.entry.token;
    const last = lastCard.current;
    if (last && last.token === token && Date.now() - last.at < SAME_CARD_MS) {
      last.at = Date.now(); // still in front of the camera: not a new scan
      return true;
    }
    if (inFlight.current) return true; // the next frame sees it again
    lastCard.current = { token, at: Date.now() };
    void check(parsed.entry);
    return true;
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const code = await readQrImage(file, (v) => parseEntry(v, MOCK).ok);
      const parsed = code ? parseEntry(code, MOCK) : null;
      if (!parsed || !parsed.ok) {
        setOutcome({ kind: 'error', error: new Error('No admit card QR code was found in this image. Choose a clearer picture, or enter the roll number.') });
        return;
      }
      void check(parsed.entry);
    } catch (error) {
      setOutcome({ kind: 'error', error });
    }
  };

  const submitTyped = (ev: FormEvent): void => {
    ev.preventDefault();
    const parsed = parseEntry(text, MOCK);
    if (!parsed.ok) {
      setTypedError(parsed.message);
      return;
    }
    setTypedError('');
    setText('');
    void check(parsed.entry);
    inputRef.current?.focus();
  };

  /* ------------------------------------------------------------ sending what was saved */

  async function send(): Promise<void> {
    if (sendingRef.current || !navigator.onLine) return;
    const items = logRef.current.pending;
    if (!items.length) return;
    sendingRef.current = true;
    setSending(true);
    try {
      const patch = await syncPending(items, {
        verify: (p) => api<VerifyBody>(`${base}/checkin/verify`, { method: 'POST', body: verifyBody(p.kind, p.kind === 'card' ? p.token : p.rollNo, p.shift) }),
        post: (entries) => api<AttendanceAnswer>(`${base}/attendance`, { method: 'POST', body: { centreId, entries } }),
        unavailable: (e) => isUnavailable(e, navigator.onLine),
        describe: (e) => describeError(e).text,
      });
      update((l) => applyPatch(l, patch));
      if (patch.sent) toast.ok(`${plural(patch.sent, 'saved check-in')} sent.`);
      if (patch.attention.length) toast.info(`${plural(patch.attention.length, 'saved check-in')} could not be recorded. See “Needs attention”.`);
      void roll.reload();
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (online) void sendRef.current();
  }, [online]);
  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden && navigator.onLine && logRef.current.pending.length) void sendRef.current();
    }, 30_000);
    return () => window.clearInterval(id);
  }, [logRef]);

  /* ------------------------------------------------------------ marking by hand, and closing the shift */

  async function markRow(row: RollRow): Promise<void> {
    const res = await confirmed.run(
      {
        title: `Mark ${row.rollNo} present?`,
        body: 'Use this only for a candidate who is at the centre and whose admit card cannot be scanned. Check the printed admit card and a photo identity card first.',
        confirmLabel: 'Mark present',
      },
      async () => {
        const at = clock.now();
        setRowBusy(row.rollNo);
        try {
          const answer = await api<AttendanceAnswer>(`${base}/attendance`, { method: 'POST', body: { centreId, entries: [{ rollNo: row.rollNo, status: 'PRESENT', recordedAt: new Date(at).toISOString() }] } });
          const r = answer.results?.find((x) => x.rollNo === row.rollNo) ?? answer.results?.[0];
          const said = r ? markWords(r.result, 'PRESENT', at, r.reason) : { text: `Marked present at ${fmtHm(at)}.`, done: true };
          update((l) => addRecent(l, { id: newId(), at, rollNo: row.rollNo, seat: String(row.seatNo), text: said.done ? 'Marked present by hand' : 'Not recorded', ...(said.done ? {} : { tone: 'bad' as const }) }));
          return { saved: false, said };
        } catch (e) {
          if (!isUnavailable(e, navigator.onLine)) throw e;
          keep({ kind: 'roll', rollNo: row.rollNo }, at);
          return { saved: true, said: null };
        } finally {
          setRowBusy(null);
        }
      },
      { errorPrefix: 'Could not mark the candidate present' },
    );
    if (!res.ok) return;
    if (res.value.saved) toast.info('Saved on this device. It is recorded when the connection returns.');
    else if (res.value.said) (res.value.said.done ? toast.ok : toast.info)(res.value.said.text);
    void roll.reload();
  }

  const phase = current ? shiftPhase(current, nowMs) : null;
  const notYet = totals?.notMarked ?? waiting.length;
  const cannotClose = !online
    ? 'Closing a shift needs a connection.'
    : log.pending.length
      ? `Send the ${plural(log.pending.length, 'saved check-in')} first, so that nobody who was checked in is marked absent.`
      : phase === 'upcoming'
        ? `${current?.label ?? 'This shift'} has not started yet.`
        : notYet === 0
          ? 'Nobody is waiting to be checked in for this shift.'
          : null;

  async function closeShift(): Promise<void> {
    if (shift === null || !current || !rollPath) return;
    const label = current.label;
    const res = await confirmed.run(
      {
        title: `Close ${label}?`,
        confirmLabel: `Mark ${notYet} absent`,
        tone: 'danger',
        body: (
          <Consequences
            lead={`${plural(notYet, 'candidate')} in ${label} ${notYet === 1 ? 'has' : 'have'} not been checked in.`}
            items={[
              'They will be recorded as absent.',
              'Answer sheets already received for them are held back for review.',
              'A candidate who arrives later can still be marked present.',
              'Every desk of this centre should have sent its saved check-ins first.',
            ]}
          />
        ),
      },
      async () => {
        const stamped = new Date(clock.now()).toISOString();
        const fresh = await api<RollCall>(rollPath);
        const rows = notMarkedRows(fresh, shift);
        let marked = 0;
        for (let i = 0; i < rows.length; i += 500) {
          const part = rows.slice(i, i + 500);
          const answer = await api<AttendanceAnswer>(`${base}/attendance`, { method: 'POST', body: { centreId, entries: part.map((r) => ({ rollNo: r.rollNo, status: 'ABSENT', recordedAt: stamped })) } });
          marked += (answer.results ?? []).filter((r) => r.result === 'APPLIED' || r.result === 'UPDATED').length;
        }
        return { marked, found: rows.length };
      },
      { errorPrefix: `Could not close ${label}` },
    );
    if (!res.ok) return;
    toast.ok(res.value.found === 0 ? 'Everyone had already been checked in.' : `${plural(res.value.marked, 'candidate')} marked absent for ${label}.`);
    void roll.reload();
  }

  /* ------------------------------------------------------------ the page */

  if (centre.error && !centre.data) {
    return <PanelError error={centre.error} onRetry={() => void centre.reload()} service="Exam-day check-in" missing="This exam centre is not on the roll of this examination." />;
  }
  if (!centre.data) return <Skeleton lines={6} h={22} />;
  const c = centre.data.centre;
  const district = districtName(c.district);
  const place = c.address ? (district !== '—' && !c.address.includes(district) ? `${district} · ${c.address}` : c.address) : district === '—' ? '' : district;
  const sentence = current ? shiftSentence(current, nowMs) : '';
  // with the camera open the answer sits under the preview, so it is in view while the cards are scanned
  const answer = (
    <Result
      outcome={outcome}
      markBusy={markBusy}
      onMark={() => void markNow()}
      onNext={() => {
        setOutcome({ kind: 'idle' });
        admitted.current = null;
      }}
    />
  );

  return (
    <div className="ck-desk">
      <DeviceNotice online={online} saved={log.pending.length} sending={sending} onSend={() => void send()} />

      <Panel className="ck-top">
        <div className="ck-centre">
          <div>
            <h2>{c.name}</h2>
            {place ? <p className="muted">{place}</p> : null}
          </div>
          <div className="ck-clock">
            <span className="k">Exam clock</span>
            <b>{fmtHm(nowMs)}</b>
            <span className="muted small">{clock.known ? 'IST' : 'This device’s clock'}</span>
          </div>
        </div>
        {onChangeCentre ? (
          <p className="ck-quiet small">
            <button type="button" className="linkbtn" onClick={onChangeCentre}>
              Choose another centre
            </button>
          </p>
        ) : null}
        <ShiftPicker shifts={shifts} value={shift} onChange={setPicked} />
        {sentence ? <p className="ck-sentence">{sentence}</p> : null}
        {shift !== null ? <Progress totals={totals} loading={roll.loading} failed={!!roll.error} updatedAt={roll.updatedAt} /> : null}
      </Panel>

      <Tabs<TabId>
        label="Check-in desk"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'scan', label: 'Check in' },
          { id: 'roll', label: 'Not yet checked in', count: totals?.notMarked },
        ]}
      />

      {tab === 'scan' ? (
        <div className="ck-grid">
          <div className="ck-main">
            {camera ? null : answer}
            <Panel title="Check in a candidate" icon="qr">
              <div className="ck-modes">
                <Btn icon="camera" disabled={camera} onClick={() => setCamera(true)}>
                  Scan with camera
                </Btn>
                <Btn variant="outline" icon="image" onClick={() => fileRef.current?.click()}>
                  Choose a QR image
                </Btn>
                <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => void onFile(e)} />
              </div>
              {camera ? (
                <VerifyCamera keepOpen onCode={readCode} onClose={() => setCamera(false)} onChooseImage={() => fileRef.current?.click()}>
                  {answer}
                </VerifyCamera>
              ) : null}
              <form className="ck-type" onSubmit={submitTyped} noValidate>
                <Field label="Roll number or card link" error={typedError || undefined} hint="Type the roll number printed on the admit card. A USB scanner can type the card link here.">
                  {(id) => (
                    <div className="ck-inline">
                      <input id={id} ref={inputRef} value={text} autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={300} onChange={(e) => setText(e.target.value)} />
                      <Btn type="submit" icon="search">
                        Check
                      </Btn>
                    </div>
                  )}
                </Field>
              </form>
              <label className="ck-auto">
                <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
                <span>Mark the candidate present as soon as the admit card is accepted</span>
              </label>
            </Panel>
          </div>
          <div className="ck-side">
            {log.attention.length ? (
              <Panel title="Needs attention">
                <p className="muted ck-quiet">These check-ins were saved on this device but could not be recorded. These candidates are not marked present.</p>
                <AttentionList items={log.attention} onDismiss={(id) => update((l) => dismissAttention(l, id))} />
              </Panel>
            ) : null}
            <Panel title="Recent check-ins on this device">
              <RecentList items={log.recent} />
            </Panel>
          </div>
        </div>
      ) : (
        <div className="ck-rollwrap">
          <Panel title="Not yet checked in">
            <RollTable rows={waiting} absent={totals?.absent ?? 0} busyRoll={rowBusy} onMark={(r) => void markRow(r)} />
          </Panel>
          <Panel title="Close this shift">
            <p className="ck-quiet">When the shift is over, everyone still not checked in is recorded absent.</p>
            {cannotClose ? <p className="muted ck-quiet">{cannotClose}</p> : null}
            <Btn variant="danger" disabled={!!cannotClose || confirmed.busy} busy={confirmed.busy} onClick={() => void closeShift()}>
              Close {current?.label ?? 'this shift'}
            </Btn>
          </Panel>
        </div>
      )}
    </div>
  );
}
