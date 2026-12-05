/* Overview: is anything wrong, is the backlog draining, what is the exam time, and where does the exam stand.
   Plain text throughout: red for a failure, amber for a warning, nothing is green. */
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { desksFor } from '../../../lib/reference';
import { useSession } from '../../../lib/session';
import { fmtCount, fmtDay, fmtHm, fmtHms, fmtStamp, fromIstInput, plural, toIstInput } from '../../../lib/format';
import { LineChart } from '../../../ui/charts';
import { Dialog, useAsk } from '../../../ui/dialog';
import { STAGE_DESK, levelOf, stateText, useAttention, useStages } from './attention';
import type { AttentionItem, Level, TabId } from './attention';
import { SLOW_MS, useControl, useTick } from './data';
import { evaluateInvariants, latestRate, waitingSeries } from './derive';
import { Answer, Problem, levelClass } from './parts';
import type { ClockResp } from './types';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const SHOWN = 4;

/** 90 minutes -> "1 hour 30 minutes" */
function words(ms: number): string {
  let s = Math.round(Math.abs(ms) / 1000);
  const parts: string[] = [];
  for (const [n, one] of [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']] as const) {
    const k = Math.floor(s / n);
    s -= k * n;
    if (k && (one !== 'second' || !parts.length)) parts.push(`${k} ${one}${k > 1 ? 's' : ''}`);
  }
  return parts.slice(0, 2).join(' ') || '0 seconds';
}

/* ------------------------------------------------------------------ four figures, each a way into its tab */
function Figure({ label, tab, go, value, unit, level, note, noteLevel }: { label: string; tab: TabId; go: (t: TabId) => void; value: ReactNode; unit?: string; level?: Level; note?: ReactNode; noteLevel?: Level }) {
  return (
    <div>
      <dt>
        <button type="button" className="ctl-cell" onClick={() => go(tab)}>
          {label}
        </button>
      </dt>
      <dd className={`v ${levelClass(level)}`}>
        {value}
        {unit ? <> <span>{unit}</span></> : null}
      </dd>
      {note ? <dd className={`n ${levelClass(noteLevel)}`}>{note}</dd> : null}
    </div>
  );
}

function Figures({ go }: { go: (t: TabId) => void }) {
  const { comps, services, queues, inv, examId } = useControl();
  const ev = useMemo(() => evaluateInvariants(inv.result), [inv.result]);

  const gone = comps.filter((c) => c.state === 'down');
  const unready = comps.filter((c) => c.state === 'unready');
  const paused = comps.filter((c) => c.state === 'paused');
  const slow = comps.filter((c) => c.state === 'up' && c.ms >= SLOW_MS);
  const running = comps.filter((c) => c.state === 'up').length;
  const compNote = [gone.length && `${gone.length} not responding`, unready.length && `${unready.length} not ready`, paused.length && `${paused.length} paused`, slow.length && `${slow.length} slow`].filter(Boolean).join(', ');
  // the count itself is only coloured when a component is not running; a slow one still runs, so only its note is amber
  const compLevel: Level | undefined = [...gone, ...unready].some((c) => c.kind !== 'simulator') ? 'bad' : running < comps.length ? 'warn' : undefined;
  const compNoteLevel: Level | undefined = compLevel ?? (slow.length ? 'warn' : undefined);

  const totals = queues.data?.totals;
  const checks = !examId
    ? { value: 'No examination selected' }
    : inv.running && !inv.result
      ? { value: 'Running…' }
      : !inv.result
        ? { value: inv.error ? 'Could not be run' : 'Not run yet', level: inv.error ? ('warn' as Level) : undefined }
        : ev.summary.violated
          ? { value: `${ev.summary.violated} violated`, level: 'bad' as Level, note: `${ev.summary.holding} of ${ev.rows.length} hold${ev.summary.unconfirmed ? `, ${ev.summary.unconfirmed} could not be checked` : ''}` }
          : { value: `${ev.summary.holding} of ${ev.rows.length} hold`, level: ev.summary.unconfirmed ? ('warn' as Level) : undefined, note: ev.summary.unconfirmed ? `${ev.summary.unconfirmed} could not be checked` : undefined };

  return (
    <dl className="ctl-fig" aria-label="Summary">
      {comps.length ? (
        <Figure label="Components running" tab="components" go={go} value={`${running} of ${comps.length}`} level={compLevel} note={compNote} noteLevel={compNoteLevel} />
      ) : (
        <Figure label="Components running" tab="components" go={go} value={services.error || services.data?.services.length === 0 ? 'Not available' : 'Reading…'} level={services.error || services.data?.services.length === 0 ? 'warn' : undefined} />
      )}
      {totals ? (
        <Figure label="Work waiting" tab="queues" go={go} value={fmtCount(totals.backlog)} unit={totals.backlog === 1 ? 'message' : 'messages'} note={totals.retrying ? `${plural(totals.retrying, 'message')} waiting to retry` : undefined} />
      ) : (
        <Figure label="Work waiting" tab="queues" go={go} value={queues.error ? 'Not available' : 'Reading…'} level={queues.error ? 'warn' : undefined} />
      )}
      {totals ? (
        <Figure label="Failed messages" tab="queues" go={go} value={fmtCount(totals.deadLettered)} unit={totals.deadLettered === 1 ? 'message' : 'messages'} level={totals.deadLettered ? 'bad' : undefined} />
      ) : (
        <Figure label="Failed messages" tab="queues" go={go} value={queues.error ? 'Not available' : 'Reading…'} level={queues.error ? 'warn' : undefined} />
      )}
      <Figure
        label="Integrity checks"
        tab="checks"
        go={go}
        value={checks.value}
        level={checks.level}
        note={
          examId ? (
            <>
              {'note' in checks && checks.note ? `${checks.note}. ` : ''}
              {inv.at && inv.result ? `Checked ${fmtHm(inv.at)}. ` : ''}
              <button type="button" className="linkbtn" disabled={inv.running} onClick={() => void inv.run()}>
                {inv.running ? 'Running…' : inv.result ? 'Run again' : 'Run now'}
              </button>
            </>
          ) : undefined
        }
      />
    </dl>
  );
}

/* ------------------------------------------------------------------ what needs attention */
function NextStep({ item, go }: { item: AttentionItem; go: (t: TabId) => void }) {
  const named = item.next ? { 'aria-label': `${item.next.label}: ${item.what}, ${item.why}` } : {};
  const { overview, departments, examId } = useControl();
  const [search] = useSearchParams();
  const next = item.next;
  if (next?.to) {
    const target = new URL(next.to, window.location.origin);
    if (examId) target.searchParams.set('exam', examId);
    const mock = search.get('mock');
    if (mock) target.searchParams.set('mock', mock);
    return (
      <Link className="btn sm outline" to={target.pathname + target.search} {...named}>
        {next.label}
      </Link>
    );
  }
  const tab = next?.tab;
  if (tab) {
    return (
      <button type="button" className="btn sm outline" onClick={() => go(tab)} {...named}>
        {next.label}
      </button>
    );
  }
  const retry = item.id === 'read-overview' ? overview : item.id === 'read-departments' ? departments : null;
  return retry ? (
    <button type="button" className="btn sm outline" onClick={() => void retry.reload()}>
      Try again
    </button>
  ) : null;
}

function Items({ items, go }: { items: AttentionItem[]; go: (t: TabId) => void }) {
  return (
    <ul className="ctl-att">
      {items.map((item) => (
        <li key={item.id}>
          <span className={`ctl-sev ${levelClass(item.level)}`}>{item.level === 'bad' ? 'Problem' : 'Warning'}</span>
          <span className="ctl-what">
            <b>{item.what}</b>
            <span>{item.why}.</span>
          </span>
          <NextStep item={item} go={go} />
        </li>
      ))}
    </ul>
  );
}

function Attention({ go }: { go: (t: TabId) => void }) {
  const { items, ready } = useAttention();
  const ordered = useMemo(() => [...items].sort((a, b) => Number(b.level === 'bad') - Number(a.level === 'bad')), [items]);
  const more = ordered.length - SHOWN;
  return (
    <section aria-labelledby="ov-attention">
      <h2 id="ov-attention">Needs attention</h2>
      {ordered.length ? (
        <>
          <Items items={ordered.slice(0, SHOWN)} go={go} />
          {more > 0 ? (
            <details className="ctl-disc">
              <summary>Show {fmtCount(more)} more</summary>
              <Items items={ordered.slice(SHOWN)} go={go} />
            </details>
          ) : null}
        </>
      ) : (
        <p>{ready ? 'Nothing needs attention.' : 'Checking the system…'}</p>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ the exam time */
function nextEvent(overview: Record<string, any> | undefined, exam: ReturnType<typeof useControl>['exam']): { title: string; at: string } | undefined {
  const now = Date.parse(overview?.clock?.now ?? '');
  const gate = overview?.lookup?.gate;
  const dates: Array<{ title: string; at?: string }> = [
    { title: 'Applications open', at: exam?.applicationOpensAt },
    { title: 'Applications close', at: exam?.applicationClosesAt },
    ...(exam?.shifts ?? []).flatMap((s) => [
      { title: `${s.label} starts`, at: `${s.date}T${s.startTime}:00+05:30` },
      { title: `${s.label} ends`, at: `${s.date}T${s.endTime}:00+05:30` },
    ]),
    { title: 'Result publication', at: gate?.state === 'ANNOUNCED' ? gate.publishAt : undefined },
  ];
  return dates.filter((d): d is { title: string; at: string } => !!d.at && Date.parse(d.at) > now).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
}

function ExamTimeDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { examId, exam, overview, clock, perform, refreshAll } = useControl();
  const ask = useAsk();
  const tick = useTick();
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<Parameters<typeof Answer>[0]['r']>(null);
  const [jump, setJump] = useState('');
  const [touched, setTouched] = useState(false);
  const offset = clock.data?.offsetMs ?? 0;
  const virtual = tick + offset;
  const name = exam?.name || 'this examination';
  const next = nextEvent(overview.data, exam);
  useEffect(() => {
    if (!touched && clock.data) setJump(toIstInput(clock.data.now));
  }, [clock.data, touched]);
  useEffect(() => setTouched(false), [examId, open]);

  const change = async (title: string, confirm: string, body: ReactNode, payload: Record<string, unknown>, action: string) => {
    const a = await ask({ title, body, confirmLabel: confirm, input: { label: 'Reason, kept in the activity log (optional)', initial: '' } });
    if (!a.ok || !examId) return;
    setBusy(true);
    const r = await perform<ClockResp>({ target: 'The exam time', action, reason: a.value || undefined, method: 'POST', path: '/api/v1/ops/clock', body: { examId, ...payload }, summary: (d) => `the exam time is now ${fmtStamp(d.now, true)}` });
    setLast(r);
    setBusy(false);
    refreshAll();
  };
  const advance = (ms: number, label: string) =>
    change(
      `Move the exam time forward by ${label}?`,
      `Move forward ${label}`,
      <>
        Every service reads this clock for <b>{name}</b>: the results gate, deadlines, retry waits and late callbacks that fall due in the next {label} all become due now. Real time does not change and other examinations keep their own time.
        {ms >= DAY ? ' A whole day also makes every pending department delivery and every day-late callback due at once.' : ''}
      </>,
      { advanceMs: ms },
      `moved forward ${label}`,
    );
  const jumpTo = () => {
    const at = fromIstInput(jump);
    if (at) void change('Jump the exam time?', 'Jump to this time', <>Set the exam time of <b>{name}</b> to <b>{fmtStamp(at)}</b>. Moving backwards is allowed but does not undo anything that already happened.</>, { setTo: at }, `jumped to ${fmtStamp(at)}`);
  };
  const reset = () => change('Return the exam time to real time?', 'Return to real time', <>Services read real time again for <b>{name}</b>. Work that an earlier change already triggered is not undone.</>, { reset: true }, 'returned to real time');

  return (
    <Dialog open={open} onClose={onClose} title="Change the exam time">
      <div className="ctl-stack">
        <p>The system is told the time; every service obeys it.</p>
        <dl className="ctl-dl">
          <dt>Exam time now</dt>
          <dd className="num">
            {fmtDay(virtual)}, {fmtHms(virtual)} IST
          </dd>
          <dt>Compared with real time</dt>
          <dd>{offset === 0 ? 'Running at real time' : `Moved by ${offset > 0 ? '+' : '−'}${words(offset)}`}</dd>
          {next ? (
            <>
              <dt>Next scheduled</dt>
              <dd>
                {next.title}, {fmtStamp(next.at)}
              </dd>
            </>
          ) : null}
        </dl>
        <p className="muted">Changing the time can trigger scheduled work for this exam, including result publication.</p>
        <div className="ctl-actions">
          <button type="button" className="btn sm outline" disabled={busy || !examId} onClick={() => void advance(MIN, '1 minute')}>
            +1 minute
          </button>
          <button type="button" className="btn sm outline" disabled={busy || !examId} onClick={() => void advance(HOUR, '1 hour')}>
            +1 hour
          </button>
          <button type="button" className="btn sm outline" disabled={busy || !examId} onClick={() => void advance(DAY, '1 day')}>
            +1 day
          </button>
          <button type="button" className="btn sm outline" disabled={busy || offset === 0 || !examId} onClick={() => void reset()}>
            Return to real time
          </button>
        </div>
        <form
          className="ctl-actions"
          onSubmit={(e) => {
            e.preventDefault();
            jumpTo();
          }}
        >
          <label htmlFor="ctl-jump-at">Jump to (IST)</label>
          <input id="ctl-jump-at" type="datetime-local" value={jump} disabled={busy || !examId} onChange={(e) => (setTouched(true), setJump(e.target.value))} />
          <button type="submit" className="btn sm" disabled={busy || !examId || !fromIstInput(jump)}>
            Jump
          </button>
        </form>
        <Answer r={last} ok="The exam time was changed." />
      </div>
    </Dialog>
  );
}

function ExamTime() {
  const { examId, clock, isAdmin, demoMode } = useControl();
  const tick = useTick();
  const [open, setOpen] = useState(false);
  const offset = clock.data?.offsetMs ?? 0;
  const virtual = tick + offset;
  if (!examId) return null;
  const canChange = isAdmin && demoMode;
  return (
    <section aria-label="Exam time" className="ctl-timerow">
      {clock.data ? (
        <p>
          <span className="muted">Exam time</span>{' '}
          <b className="num">
            {fmtDay(virtual)}, {fmtHm(virtual)} IST
          </b>
          . {offset === 0 ? 'Running at real time.' : `Running ${words(offset)} ${offset > 0 ? 'ahead of' : 'behind'} real time.`}
        </p>
      ) : clock.error ? (
        <p className="ctl-warn">The exam time could not be read.</p>
      ) : (
        <p className="muted">Reading the exam time…</p>
      )}
      {canChange ? (
        <button type="button" className="btn sm outline" onClick={() => setOpen(true)} disabled={!clock.data}>
          Change the exam time
        </button>
      ) : null}
      {canChange && open ? <ExamTimeDialog open={open} onClose={() => setOpen(false)} /> : null}
    </section>
  );
}

/* ------------------------------------------------------------------ the one chart */
const lasts = (minutes: number): string => {
  if (minutes < 1) return 'less than a minute';
  if (minutes < 90) return `about ${Math.round(minutes)} ${Math.round(minutes) === 1 ? 'minute' : 'minutes'}`;
  const hours = minutes / 60;
  return hours < 24 ? `about ${Math.round(hours)} hours` : 'more than a day';
};

/** the reading of the chart in one sentence; null when there is nothing honest to say */
export function flowSentence(rate: { sent: number; handled: number } | null, waiting: number | null): { text: string; level?: Level } | null {
  if (waiting === null) return null;
  if (waiting === 0) return { text: 'Nothing waiting.' };
  if (!rate) return null;
  const { sent, handled } = rate;
  if (handled === 0) return { text: 'Not draining: nothing is being handled right now.', level: 'warn' };
  if (handled > sent) return { text: `Draining: about ${fmtCount(handled)} messages handled a minute, ${fmtCount(waiting)} waiting, clears in ${lasts(waiting / (handled - sent))}.` };
  if (sent > handled) return { text: `Growing: messages arrive faster than they are handled (about ${fmtCount(sent)} in and ${fmtCount(handled)} out a minute), ${fmtCount(waiting)} waiting.` };
  return { text: `Holding steady: about ${fmtCount(handled)} messages handled a minute, ${fmtCount(waiting)} waiting.` };
}

function Backlog() {
  const { throughput, queues, setDiagnosticsOpen } = useControl();
  // the broker's history is only fetched while this chart is on screen
  useEffect(() => {
    setDiagnosticsOpen(true);
    return () => setDiagnosticsOpen(false);
  }, [setDiagnosticsOpen]);
  const samples = throughput.data?.samples;
  const points = useMemo(() => waitingSeries(samples), [samples]);
  const waiting = queues.data?.totals.backlog ?? (points.length ? points[points.length - 1]!.v : null);
  const flow = flowSentence(latestRate(samples), waiting);
  return (
    <section aria-labelledby="ov-waiting">
      <h2 id="ov-waiting">Work waiting</h2>
      <p className="muted small">Messages waiting or being processed, over the last 15 minutes.</p>
      {!throughput.data && throughput.error ? (
        <Problem error={throughput.error} what="The recent history" onRetry={() => void throughput.reload()} />
      ) : !throughput.data ? (
        <p className="muted">Loading the recent history…</p>
      ) : (
        <>
          {throughput.error ? <p className="ctl-warn">The history could not be refreshed. Showing the previous reading.</p> : null}
          <LineChart title="Work waiting" series={[{ id: 'waiting', label: 'Waiting', points, tone: 'primary' }]} unit="messages" area height={150} empty="The chart fills in as readings arrive." />
          {flow ? <p className={`ctl-flow ${levelClass(flow.level)}`}>{flow.text}</p> : null}
        </>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ the process, stage by stage */
function Stages() {
  const stages = useStages();
  const { session } = useSession();
  const [search] = useSearchParams();
  const desks = desksFor(session?.role);
  const deskOf = (id: string) => {
    const path = STAGE_DESK[id as keyof typeof STAGE_DESK];
    return path ? desks.find((d) => d.to === path) : undefined;
  };
  return (
    <section aria-labelledby="ov-stages">
      <h2 id="ov-stages">The process, stage by stage</h2>
      <div className="table-wrap">
        <table className="dt dense">
          <thead>
            <tr>
              <th scope="col">Stage</th>
              <th scope="col">Main figure</th>
              <th scope="col">State</th>
              <th scope="col">
                <span className="sr-only">Open</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {stages.map((s) => {
              const flagged = s.lines.filter((l) => l.tone);
              return (
                <tr key={s.id}>
                  <th scope="row">{s.label}</th>
                  <td>
                    <b className="num">{s.value}</b> {s.unit}
                  </td>
                  <td className={levelClass(levelOf(s.tone))}>
                    {stateText(s.tag)}
                    {s.note ? <div className="small">{s.note}</div> : flagged.length ? <div className="small">{flagged.map((l) => `${l.label}: ${l.value}`).join(', ')}</div> : null}
                  </td>
                  <td className="r">
                    {(() => {
                      const desk = deskOf(s.id);
                      if (!desk) return null;
                      const target = new URL(desk.to, window.location.origin);
                      const mock = search.get('mock');
                      if (mock) target.searchParams.set('mock', mock);
                      return (
                        <Link to={target.pathname + target.search} aria-label={`Open ${desk.label}: ${s.label}`}>
                          Open
                        </Link>
                      );
                    })()}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function Overview({ go }: { go: (tab: TabId) => void }) {
  return (
    <div className="ctl-stack ctl-overview">
      <Figures go={go} />
      <div className="ctl-pair">
        <Attention go={go} />
        <Backlog />
      </div>
      <ExamTime />
      <Stages />
    </div>
  );
}
