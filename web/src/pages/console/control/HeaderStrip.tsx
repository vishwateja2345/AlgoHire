/* The header strip: what this room is, the EXAM CLOCK and the controls to tell the system what time it is. */
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { fmtDay, fmtDur, fmtHms, fmtStamp, fromIstInput, toIstInput } from '../../../lib/format';
import { Btn } from '../../../ui/comp';
import { useAsk } from '../../../ui/dialog';
import { Icon } from '../../../ui/Icon';
import { useControl, useTick } from './data';
import type { OpsResult } from './data';
import type { ClockResp } from './types';
import { JumpNav } from './StatusBar';
import { OpResult, Tag } from './widgets';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export const fmtOffset = (ms: number): string => (ms === 0 ? 'none' : `${ms > 0 ? '+' : '−'}${fmtDur(Math.abs(ms) / 1000)}`);

/** every way to move the exam clock, each behind a confirmation that says what will happen */
export function useClockActions() {
  const { examId, exam, perform, refreshAll, clock } = useControl();
  const ask = useAsk();
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<(OpsResult<ClockResp> & { at: number }) | null>(null);
  const name = exam?.shortName || examId || 'this exam';

  const act = useCallback(
    async (spec: { title: string; body: ReactNode; confirmLabel: string; action: string; payload: Record<string, unknown>; reason: string }) => {
      if (!examId) return;
      const a = await ask({ title: spec.title, body: spec.body, confirmLabel: spec.confirmLabel, input: { label: 'Reason, kept in the activity log', initial: spec.reason } });
      if (!a.ok) return;
      setBusy(true);
      const r = await perform<ClockResp>({
        target: `exam clock of ${name}`,
        action: spec.action,
        reason: a.value || undefined,
        method: 'POST',
        path: '/api/v1/ops/clock',
        body: { examId, ...spec.payload },
        summary: (d) => `the exam clock reads ${fmtStamp(d.now, true)} (offset ${fmtOffset(d.offsetMs)})`,
      });
      setLast({ ...r, at: Date.now() });
      setBusy(false);
      refreshAll();
    },
    [ask, examId, name, perform, refreshAll],
  );

  const advance = useCallback(
    (ms: number, label: string) =>
      act({
        title: `Move the exam clock forward by ${label}?`,
        confirmLabel: `Move forward ${label}`,
        action: `advance ${label}`,
        reason: `operator: advance ${label}`,
        payload: { advanceMs: ms },
        body: (
          <>
            Every service reads this clock for <b>{name}</b>: the results gate, deadlines, retry back-offs and late callbacks that fall due in the next {label} will all become due now. Real time does not change and other exams keep their own clock.
            {ms >= DAY ? ' A whole day also makes every pending department delivery and day-late callback due at once.' : ''}
          </>
        ),
      }),
    [act, name],
  );

  const jumpTo = useCallback(
    (inputValue: string) => {
      const at = fromIstInput(inputValue);
      if (!at) return Promise.resolve();
      const diff = Date.parse(at) - Date.now();
      return act({
        title: 'Jump the exam clock?',
        confirmLabel: 'Jump to this time',
        action: `jump to ${fmtStamp(at)}`,
        reason: `operator: jump to ${fmtStamp(at)}`,
        payload: { setTo: at },
        body: (
          <>
            Set the exam clock of <b>{name}</b> to <b>{fmtStamp(at)}</b>, which is {fmtOffset(diff)} from real time. Moving backwards is allowed but does not undo anything that already happened.
          </>
        ),
      });
    },
    [act, name],
  );

  const reset = useCallback(
    () =>
      act({
        title: 'Return the exam clock to real time?',
        confirmLabel: 'Reset to real time',
        action: 'reset to real time',
        reason: 'operator: reset clock',
        payload: { reset: true },
        body: (
          <>
            Services read real time again for <b>{name}</b>. Work that an earlier jump already triggered is not undone.
            {clock.data && clock.data.offsetMs !== 0 ? <> The clock is now {fmtOffset(clock.data.offsetMs)} from real time.</> : null}
          </>
        ),
      }),
    [act, name, clock.data],
  );

  return { advance, jumpTo, reset, busy, last };
}

export default function HeaderStrip({ onActivity }: { onActivity: () => void }) {
  const { exam, examId, clock, isAdmin, actions, refreshAll } = useControl();
  const tick = useTick();
  const { advance, jumpTo, reset, busy, last } = useClockActions();
  const offset = clock.data?.offsetMs ?? 0;
  const virtual = tick + offset;
  const [jump, setJump] = useState('');
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched && clock.data) setJump(toIstInput(Date.now() + clock.data.offsetMs));
  }, [clock.data, touched]);
  useEffect(() => setTouched(false), [examId]);
  const disabled = !isAdmin || busy || !examId;
  const why = isAdmin ? undefined : 'Only the platform admin can change the exam clock';
  const jumpValid = !!fromIstInput(jump);

  return (
    <header className="ctl-head">
      <div className="ctl-head-top">
        <div className="ctl-title">
          <h1>Control room</h1>
          <p>
            {exam ? <b>{exam.name}</b> : 'No examination yet'}
            {examId ? <span className="mono"> {examId}</span> : null}
            <span className="muted"> · every number here is read from the running platform</span>
          </p>
        </div>
        <div className="ctl-head-act">
          <Btn size="sm" variant="outline" icon="history" onClick={onActivity}>
            Activity log{actions.length ? ` (${actions.length})` : ''}
          </Btn>
          <Btn size="sm" variant="outline" icon="refresh" onClick={refreshAll}>
            Refresh now
          </Btn>
        </div>
      </div>

      <JumpNav className="ctl-nav-head" />

      <section className="ctl-clock" aria-label="Exam clock">
        <div className="ctl-clock-read">
          <div className="k">Exam clock</div>
          {clock.data ? (
            <div className="v" role="timer" aria-live="off">
              <span className="date">{fmtDay(virtual)}</span>
              <span className="time">{fmtHms(virtual)}</span>
              <span className="tz">IST</span>
            </div>
          ) : (
            <div className="v muted">{clock.error ? 'clock unavailable' : 'reading the clock…'}</div>
          )}
          <div className="sub">
            <Tag tone={clock.data ? (offset === 0 ? 'ok' : 'warn') : 'idle'} title="The exam clock always runs at normal speed from the offset set here; it cannot be frozen">
              {clock.data ? (offset === 0 ? 'REAL TIME' : 'SHIFTED') : 'UNKNOWN'}
            </Tag>
            <span>
              Running
              {clock.data ? (offset === 0 ? ', same as real time' : `, ${fmtOffset(offset)} ${offset > 0 ? 'ahead of' : 'behind'} real time`) : ''}
            </span>
            {clock.data && offset !== 0 ? <span className="muted">Real time: {fmtStamp(tick, true)}</span> : null}
          </div>
        </div>

        <div className="ctl-clock-ctl">
          <div className="row" role="group" aria-label="Move the exam clock">
            <Btn size="sm" variant="outline" disabled={disabled} title={why ?? 'Move the exam clock forward by one minute (asks first)'} onClick={() => void advance(MIN, '1 minute')}>
              +1 min
            </Btn>
            <Btn size="sm" variant="outline" disabled={disabled} title={why ?? 'Move the exam clock forward by one hour (asks first)'} onClick={() => void advance(HOUR, '1 hour')}>
              +1 h
            </Btn>
            <Btn size="sm" variant="outline" disabled={disabled} title={why ?? 'Move the exam clock forward by one day (asks first)'} onClick={() => void advance(DAY, '1 day')}>
              +1 day
            </Btn>
            <Btn size="sm" variant="ghost" disabled={disabled || offset === 0} title={why ?? (offset === 0 ? 'Already real time' : 'Return the exam clock to real time (asks first)')} onClick={() => void reset()}>
              Reset to real time
            </Btn>
          </div>
          <form
            className="row ctl-jump"
            onSubmit={(e) => {
              e.preventDefault();
              if (jumpValid) void jumpTo(jump);
            }}
          >
            <label htmlFor="ctl-jump-at">Jump to (IST)</label>
            <input id="ctl-jump-at" type="datetime-local" value={jump} disabled={disabled} onChange={(e) => (setTouched(true), setJump(e.target.value))} />
            <Btn size="sm" type="submit" disabled={disabled || !jumpValid} title={why ?? 'Set the exam clock to this date and time (asks first)'}>
              Jump
            </Btn>
            {jumpValid ? <span className="muted small">= {fmtStamp(fromIstInput(jump), false)}</span> : null}
          </form>
        </div>

        <p className="ctl-clock-why">
          <Icon name="clock" size={15} /> The system is told the time; every service obeys it.
          {!isAdmin ? <span className="muted"> You can read the clock; changing it is for the platform admin.</span> : null}
        </p>
        {last ? <OpResult r={last} title="Last clock change" /> : null}
      </section>
    </header>
  );
}
