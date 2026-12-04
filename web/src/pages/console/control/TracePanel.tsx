/* Trace explorer: every request, job and event of the platform carries one id. Paste it (or follow a link from an error) to see what each service did, in order. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { fmtDur, fmtHms, fmtStamp, plural } from '../../../lib/format';
import { useStored } from '../../../lib/hooks';
import { Btn } from '../../../ui/comp';
import { ops, useControl } from './data';
import type { OpsResult } from './data';
import type { JourneyResp, TraceResp, TraceRow } from './types';
import { CPanel, JsonView, Legend, PanelError, Tag } from './widgets';
import type { Tone } from './widgets';

const LANE_H = 38;
const ORDER = ['gateway', 'identity', 'applications', 'payments', 'allocation', 'admitcards', 'scanning', 'keys', 'scoring', 'results', 'lookup', 'notifications', 'departments', 'ledger'];
const laneRank = (s: string): number => {
  const i = ORDER.indexOf(s);
  return i === -1 ? 100 : i;
};

const fmtRel = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : fmtDur(ms / 1000));
const kindOf = (r: TraceRow): string => (r.kind === 'event' ? 'event' : (r.outcome ?? 'ok'));

/** the longest silence between two steps, when it swallows most of the time axis (an hour-late duplicate squashes everything else) */
function dominantGap(rows: TraceRow[]): number {
  if (rows.length < 5) return 0;
  const t = rows.map((r) => Date.parse(r.at)).sort((a, b) => a - b);
  const span = t[t.length - 1]! - t[0]!;
  let gap = 0;
  for (let i = 1; i < t.length; i++) gap = Math.max(gap, t[i]! - t[i - 1]!);
  return span > 0 && gap / span > 0.75 ? gap : 0;
}

function Swimlane({ trace, selected, onSelect, mode }: { trace: TraceResp; selected: string | null; onSelect: (id: string) => void; mode: 'time' | 'order' }) {
  const rows = useMemo(() => [...trace.timeline].sort((a, b) => a.at.localeCompare(b.at)), [trace]);
  const lanes = useMemo(() => [...new Set(rows.map((r) => r.service))].sort((a, b) => laneRank(a) - laneRank(b) || a.localeCompare(b)), [rows]);
  const t0 = Math.min(...rows.map((r) => Date.parse(r.at)));
  const tEnd = Math.max(...rows.map((r) => Date.parse(r.at) + (r.durationMs ?? 0)));
  const span = Math.max(tEnd - t0, 1);
  const laneOf = (s: string) => lanes.indexOf(s);

  const geo = rows.map((r, i) => {
    const x = mode === 'time' ? ((Date.parse(r.at) - t0) / span) * 100 : (i / Math.max(1, rows.length - 1)) * 100;
    const w = mode === 'time' && r.kind !== 'event' ? ((r.durationMs ?? 0) / span) * 100 : 0;
    return { r, i, x, w, y: laneOf(r.service) * LANE_H + LANE_H / 2 };
  });
  const byId = new Map(geo.map((g) => [g.r.id, g]));
  const links = geo.filter((g) => g.r.parentId && byId.has(g.r.parentId)).map((g) => ({ from: byId.get(g.r.parentId!)!, to: g }));
  const ticks = [0, 25, 50, 75, 100];

  return (
    <div className="ctl-swim" role="group" aria-label="Swimlane of the trace, one lane per service">
      <div className="ruler">
        <div className="lab" />
        <div className="plot">
          {ticks.map((p) => (
            <span key={p} style={{ left: `${p}%` }} className={p === 100 ? 'end' : p === 0 ? 'start' : undefined}>
              {mode === 'time' ? `+${fmtRel((span * p) / 100)}` : p === 0 ? 'first' : p === 100 ? 'last' : ''}
            </span>
          ))}
        </div>
      </div>
      <div className="body" style={{ height: lanes.length * LANE_H }}>
        <div className="labs">
          {lanes.map((l) => (
            <div key={l} className="lab mono" style={{ height: LANE_H }}>
              {l}
            </div>
          ))}
        </div>
        <div className="plot">
          {lanes.map((l, i) => (
            <div key={l} className="lane" style={{ top: i * LANE_H, height: LANE_H }} />
          ))}
          <svg className="links" viewBox={`0 0 100 ${lanes.length * LANE_H}`} preserveAspectRatio="none" aria-hidden="true">
            {links.map((k, i) => (
              <line key={i} x1={k.from.x + k.from.w} y1={k.from.y} x2={k.to.x} y2={k.to.y} vectorEffect="non-scaling-stroke" />
            ))}
          </svg>
          {geo.map(({ r, i, x, w, y }) => {
            const ev = r.kind === 'event';
            const offset = Date.parse(r.at) - t0;
            const label = `${r.name}. ${r.service}. ${ev ? 'event' : `${r.kind} ${r.outcome ?? 'ok'}`}${r.durationMs !== undefined ? `, ${r.durationMs} ms` : ''}${r.attempt ? `, attempt ${r.attempt}` : ''}. ${mode === 'time' ? `+${fmtRel(offset)}` : `step ${i + 1}`}`;
            return (
              <button
                key={r.id + i}
                type="button"
                className={`tk ${ev ? 'ev' : `sp o-${r.outcome ?? 'ok'}`}${selected === r.id ? ' is-sel' : ''}`}
                style={ev ? { left: `${x}%`, top: y } : { left: `${x}%`, top: y, width: `max(8px, ${w}%)` }}
                title={label}
                aria-label={label}
                aria-pressed={selected === r.id}
                onClick={() => onSelect(r.id)}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default function TracePanel() {
  const { examId, record, actions, isAdmin } = useControl();
  const [params, setParams] = useSearchParams();
  const [input, setInput] = useState(params.get('trace') ?? '');
  const [opened, setOpened] = useStored<string[]>('ph.ctl.traces', []);
  const [trace, setTrace] = useState<TraceResp | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [err, setErr] = useState<OpsResult<unknown> | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [pick, setPick] = useState<'time' | 'order' | null>(null);
  const seq = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);

  const load = useCallback(
    async (id: string) => {
      const clean = id.trim();
      if (!clean) return;
      const my = ++seq.current;
      setState('loading');
      setErr(null);
      const r = await ops<TraceResp>('GET', `/api/v1/history/trace/${encodeURIComponent(clean)}`);
      if (my !== seq.current) return;
      if (r.ok && r.data) {
        setTrace(r.data);
        setState('idle');
        setSelected(null);
        setPick(null);
        setOpened([clean, ...opened.filter((x) => x !== clean)].slice(0, 8));
      } else {
        setTrace(null);
        setErr(r);
        setState('error');
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [opened.join('|')],
  );

  // a link from a toast or an error (?trace=...#trace) opens the trace by itself
  const linked = params.get('trace');
  useEffect(() => {
    if (!linked) return;
    setInput(linked);
    void load(linked);
    window.setTimeout(() => document.getElementById('trace')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked]);

  const open = (id: string) => {
    setInput(id);
    const next = new URLSearchParams(params);
    next.set('trace', id.trim());
    setParams(next, { replace: true });
    void load(id);
  };

  const recent = useMemo(() => [...new Set([...opened, ...actions.map((a) => a.traceId).filter((x): x is string => !!x)])].slice(0, 8), [opened, actions]);

  const rows = trace?.timeline ?? [];
  const sel = rows.find((r) => r.id === selected) ?? null;
  const selEvent = sel ? trace?.events.find((e) => e.id === sel.id) : undefined;
  const parent = sel?.parentId ? rows.find((r) => r.id === sel.parentId) : undefined;
  const tally = useMemo(() => {
    const c = { error: 0, retry: 0, dead: 0, duplicate: 0 };
    for (const r of rows) if (r.outcome && r.outcome in c) c[r.outcome as keyof typeof c]++;
    return c;
  }, [rows]);
  const span = rows.length ? Math.max(...rows.map((r) => Date.parse(r.at) + (r.durationMs ?? 0))) - Math.min(...rows.map((r) => Date.parse(r.at))) : 0;
  const gap = useMemo(() => dominantGap(rows), [rows]);
  const mode = pick ?? (gap ? 'order' : 'time');

  /* ---------------------------------------------- journey of one candidate */
  const [roll, setRoll] = useState('');
  const [journey, setJourney] = useState<JourneyResp | null>(null);
  const [jErr, setJErr] = useState<OpsResult<unknown> | null>(null);
  const [jBusy, setJBusy] = useState(false);
  const findJourney = async () => {
    if (!examId || !roll.trim()) return;
    setJBusy(true);
    setJErr(null);
    const r = await ops<JourneyResp>('GET', `/api/v1/exams/${encodeURIComponent(examId)}/timeline/${encodeURIComponent(roll.trim().toUpperCase())}`);
    setJBusy(false);
    if (r.ok && r.data) {
      setJourney(r.data);
      record({ target: `candidate ${roll.trim().toUpperCase()}`, action: 'read journey', ok: true, status: r.status, traceId: r.traceId, summary: `${r.data.count} steps` });
    } else {
      setJourney(null);
      setJErr(r);
    }
  };

  const outcomeTone = (o?: string): Tone => (o === 'ok' ? 'ok' : o === 'retry' ? 'warn' : o === 'error' || o === 'dead' ? 'bad' : 'idle');

  return (
    <CPanel
      id="trace"
      title="Trace explorer"
      icon="history"
      lede="Every request, job and event carries one trace id from the edge to the last consumer. Open one to see which service did what, in order, and where something was retried, duplicated or gave up."
      foot={
        trace ? (
          <Legend
            items={[
              { tone: 'idle', word: 'EVENT', means: 'a fact one service announced (diamond); click for its payload' },
              { tone: 'ok', word: 'OK', means: 'a request, job or consumer step that succeeded (bar, as long as it took)' },
              { tone: 'warn', word: 'RETRY', means: 'it failed and was put back with a back-off' },
              { tone: 'bad', word: 'ERROR', means: 'it failed; DEAD means it gave up for good' },
              { tone: 'idle', word: 'DUPLICATE', means: 'a repeat of something already handled, ignored' },
            ]}
          />
        ) : undefined
      }
    >
      <form
        className="ctl-trace-in"
        onSubmit={(e) => {
          e.preventDefault();
          open(input);
        }}
      >
        <label htmlFor="ctl-trace-id">Trace id</label>
        <input id="ctl-trace-id" className="mono" value={input} onChange={(e) => setInput(e.target.value)} placeholder="for example 5fa0c2d19b7e4a31, from a toast, an error or a log line" autoComplete="off" spellCheck={false} />
        <Btn type="submit" busy={state === 'loading'} disabled={!input.trim()}>
          Open trace
        </Btn>
      </form>
      {recent.length ? (
        <div className="ctl-recent" aria-label="Recent traces">
          <span className="muted small">Recent from this console:</span>
          {recent.map((id) => (
            <button key={id} type="button" className="mono" onClick={() => open(id)}>
              {id.length > 18 ? `${id.slice(0, 16)}…` : id}
            </button>
          ))}
        </div>
      ) : (
        <p className="muted small">The API cannot list traces; ids you open here, and the ones that come back from the buttons in this room, are listed under the box.</p>
      )}

      {state === 'error' && err ? (
        err.status === 404 ? (
          <div className="ctl-fail" role="alert">
            <b>Nothing is recorded for this id.</b> Spans are kept for 24 hours and events for ever, so an old id may have only its events, and a mistyped one has nothing. {err.traceId ? <span className="mono">Reference {err.traceId}</span> : null}
          </div>
        ) : (
          <PanelError error={{ message: err.error?.message, traceId: err.traceId }} onRetry={() => void load(input)} what="The trace" />
        )
      ) : null}

      {trace ? (
        <div className="ctl-tr" ref={rootRef}>
          <div className="ctl-trs">
            <span>
              <b className="mono">{trace.traceId}</b>
            </span>
            <span>{plural(rows.length, 'step')}</span>
            <span>{plural(trace.services.length, 'service')}</span>
            <span>{fmtRel(span)} end to end</span>
            {tally.error ? <Tag tone="bad">{tally.error} ERROR</Tag> : null}
            {tally.retry ? <Tag tone="warn">{tally.retry} RETRY</Tag> : null}
            {tally.dead ? <Tag tone="bad">{tally.dead} DEAD</Tag> : null}
            {tally.duplicate ? <Tag tone="idle">{tally.duplicate} DUPLICATE</Tag> : null}
            <span className="grow" />
            {pick === null && gap ? <span className="muted small">Shown in order because one gap of {fmtRel(gap)} would squash the rest.</span> : null}
            <div className="ctl-chips" role="radiogroup" aria-label="Time scale">
              <button type="button" role="radio" aria-checked={mode === 'time'} onClick={() => setPick('time')} title="Distances show how long things took">
                True time
              </button>
              <button type="button" role="radio" aria-checked={mode === 'order'} onClick={() => setPick('order')} title="Steps spaced evenly, so a gap of an hour does not squash everything else">
                Order only
              </button>
            </div>
          </div>
          <Swimlane trace={trace} selected={selected} onSelect={setSelected} mode={mode} />

          <div className="ctl-seld" aria-live="polite">
            {sel ? (
              <>
                <div className="head">
                  <Tag tone={sel.kind === 'event' ? 'idle' : outcomeTone(sel.outcome)}>{sel.kind === 'event' ? 'EVENT' : (sel.outcome ?? 'ok').toUpperCase()}</Tag>
                  <b className="mono">{sel.name}</b>
                  <span className="muted">in {sel.service}</span>
                  <span className="mono muted">{fmtHms(sel.at)}</span>
                  {sel.durationMs !== undefined ? <span className="mono muted">{sel.durationMs} ms</span> : null}
                  {sel.attempt ? <span className="mono muted">attempt {sel.attempt}</span> : null}
                  {parent ? (
                    <button type="button" className="linkbtn" onClick={() => setSelected(parent.id)}>
                      caused by {parent.name}
                    </button>
                  ) : null}
                </div>
                <JsonView value={selEvent ? { type: selEvent.type, version: selEvent.version, wireVersion: selEvent.wireVersion, producer: selEvent.producer, occurredAt: selEvent.occurredAt, causationId: selEvent.causationId, key: selEvent.key, payload: selEvent.payload } : sel} maxHeight={240} label="Selected step" />
              </>
            ) : (
              <p className="muted small">Select a diamond or a bar to see its payload or its details. Faint lines join a step to the one that caused it.</p>
            )}
          </div>
        </div>
      ) : null}

      <details className="ctl-journey" open={!!journey || !!jErr}>
        <summary>Follow one candidate by roll number</summary>
        <form
          className="ctl-trace-in"
          onSubmit={(e) => {
            e.preventDefault();
            void findJourney();
          }}
        >
          <label htmlFor="ctl-roll">Roll number</label>
          <input id="ctl-roll" className="mono" value={roll} onChange={(e) => setRoll(e.target.value)} placeholder="SG26000123" autoComplete="off" spellCheck={false} />
          <Btn type="submit" variant="outline" busy={jBusy} disabled={!roll.trim() || !examId}>
            Show journey
          </Btn>
        </form>
        {!isAdmin ? <p className="muted small">The helpdesk and the platform admin can read a candidate’s journey; names are masked.</p> : null}
        {jErr ? (
          <div className="ctl-fail" role="alert">
            <b>{jErr.status === 404 ? 'No candidate has this roll number in this exam.' : (jErr.error?.message ?? 'The journey could not be read.')}</b> {jErr.traceId ? <span className="mono">Reference {jErr.traceId}</span> : null}
          </div>
        ) : null}
        {journey ? (
          <div className="ctl-jny">
            <p>
              <b className="mono">{journey.rollNo}</b> {journey.candidate ? <span>· {journey.candidate.name}</span> : null} · {plural(journey.count, 'step')}
            </p>
            {journey.answers?.whereIsMyAdmitCard ? (
              <p className="small">
                <b>Where is my admit card?</b> {journey.answers.whereIsMyAdmitCard}
              </p>
            ) : null}
            {journey.answers?.whyDidMyMarksChange ? (
              <p className="small">
                <b>Why did my marks change?</b> {journey.answers.whyDidMyMarksChange}
              </p>
            ) : null}
            <ol className="ctl-jlist">
              {journey.entries.map((e, i) => (
                <li key={i}>
                  <span className="mono when">{fmtStamp(e.at, true)}</span>
                  <span className="what">{e.title}</span>
                  <span className="muted kind">{e.kind}</span>
                  {e.traceId ? (
                    <button type="button" className="linkbtn mono" onClick={() => open(e.traceId!)} title="Open this step’s trace">
                      trace {e.traceId.slice(0, 10)}…
                    </button>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>
        ) : null}
      </details>
    </CPanel>
  );
}
