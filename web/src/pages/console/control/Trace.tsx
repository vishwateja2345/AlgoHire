/* Trace lookup: every request, job and announcement carries one reference from the edge to the last consumer.
   Open one to see which component did what, in order, and where something failed, was repeated or gave up. */
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { fmtDur, fmtHms, plural } from '../../../lib/format';
import { ApiError } from '../../../lib/api';
import { useApi } from '../../../lib/hooks';
import { eventLabel, queueLabel, serviceLabel, useTechnicalNames } from '../../../lib/labels';
import { Btn } from '../../../ui/comp';
import { Json, Problem } from './parts';
import type { TraceResp, TraceRow } from './types';

const LANE_H = 34;
const validTraceId = (id: string): boolean => id.length >= 4 && id.length <= 64;
const ORDER = ['gateway', 'identity', 'applications', 'payments', 'allocation', 'admitcards', 'scanning', 'keys', 'scoring', 'results', 'lookup', 'notifications', 'departments', 'ledger'];
const rank = (s: string): number => (ORDER.indexOf(s) === -1 ? 100 : ORDER.indexOf(s));
const OUTCOME: Record<string, string> = { ok: 'Succeeded', error: 'Failed', retry: 'Failed, will be retried', dead: 'Retries exhausted', duplicate: 'Repeat ignored' };
const isFact = (r: TraceRow): boolean => r.outcome === undefined;
const failed = (r: TraceRow): boolean => r.outcome === 'error' || r.outcome === 'dead';
const rel = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : fmtDur(ms / 1000));

/** a plain sentence for a step; the platform's own name is added only when technical names are on */
function stepLabel(r: TraceRow): string {
  if (isFact(r)) {
    const m = /^(.+) v(\d+)$/.exec(r.name);
    return m ? `${eventLabel(m[1]!)} announced (version ${m[2]})` : eventLabel(r.name);
  }
  if (r.kind === 'job') return `${queueLabel(r.name)}: handled`;
  const arrow = r.name.split(' -> ');
  if (arrow.length === 2) return `${eventLabel(arrow[0]!)}: received by “${queueLabel(arrow[1]!)}”`;
  if (/^(q|jobs)\./.test(r.name)) return `${queueLabel(r.name)}: handled`;
  return 'A request was handled';
}

/** the longest silence between two steps, when it swallows most of the time axis (an hour-late repeat squashes the rest) */
function dominantGap(rows: TraceRow[]): number {
  if (rows.length < 5) return 0;
  const t = rows.map((r) => Date.parse(r.at)).sort((a, b) => a - b);
  const span = t[t.length - 1]! - t[0]!;
  let gap = 0;
  for (let i = 1; i < t.length; i++) gap = Math.max(gap, t[i]! - t[i - 1]!);
  return span > 0 && gap / span > 0.75 ? gap : 0;
}

function Swimlane({ rows, selected, onSelect, even }: { rows: TraceRow[]; selected: number | null; onSelect: (index: number) => void; even: boolean }) {
  const lanes = useMemo(() => [...new Set(rows.map((r) => r.service))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)), [rows]);
  const t0 = Math.min(...rows.map((r) => Date.parse(r.at)));
  const span = Math.max(Math.max(...rows.map((r) => Date.parse(r.at) + (r.durationMs ?? 0))) - t0, 1);
  return (
    <div className="ctl-swim" role="group" aria-label="One row per component, steps in order from left to right">
      {lanes.map((lane) => (
        <div key={lane} className="lane" style={{ minHeight: LANE_H }}>
          <span className="lab">{serviceLabel(lane)}</span>
          <div className="plot">
            {rows.map((r, i) => {
              if (r.service !== lane) return null;
              const x = even ? (i / Math.max(1, rows.length - 1)) * 100 : ((Date.parse(r.at) - t0) / span) * 100;
              const w = !even && !isFact(r) ? ((r.durationMs ?? 0) / span) * 100 : 0;
              const text = `${stepLabel(r)}, ${serviceLabel(r.service)}, ${even ? `step ${i + 1}` : `+${rel(Date.parse(r.at) - t0)}`}${r.outcome ? `, ${OUTCOME[r.outcome]}` : ''}`;
              return <button key={r.id + i} type="button" className={`mk ${isFact(r) ? 'fact' : 'step'}${failed(r) ? ' bad' : ''}`} style={{ left: `${x}%`, width: isFact(r) ? undefined : `max(7px, ${w}%)` }} title={text} aria-label={text} aria-pressed={selected === i} onClick={() => onSelect(i)} />;
            })}
          </div>
        </div>
      ))}
      <div className="lane axis">
        <span className="lab" />
        <div className="plot muted small">
          <span style={{ left: 0 }}>{even ? 'first step' : 'start'}</span>
          <span style={{ right: 0 }}>{even ? 'last step' : `+${rel(span)}`}</span>
        </div>
      </div>
    </div>
  );
}

export default function Trace() {
  const [tech] = useTechnicalNames();
  const [params, setParams] = useSearchParams();
  const linked = (params.get('trace') ?? '').trim();
  const query = useApi<TraceResp>(validTraceId(linked) ? `/api/v1/history/trace/${encodeURIComponent(linked)}` : null);
  const trace = !query.error && query.data?.traceId === linked ? query.data : undefined;
  const [input, setInput] = useState(linked);
  const [selected, setSelected] = useState<number | null>(null);
  const [evenPick, setEvenPick] = useState<boolean | null>(null);
  const missing = query.error instanceof ApiError && query.error.status === 404;
  useEffect(() => {
    setInput(linked);
  }, [linked]);
  useEffect(() => {
    setSelected(null);
    setEvenPick(null);
  }, [linked, trace]);
  useEffect(() => {
    // Earlier builds kept staff references in a shared browser's local storage.
    try {
      localStorage.removeItem('ph.ctl.traces');
    } catch {
      // Storage can be disabled on shared terminals.
    }
  }, []);

  const open = () => {
    const id = input.trim();
    if (!validTraceId(id)) return;
    if (id === linked) {
      void query.reload();
      return;
    }
    const next = new URLSearchParams(params);
    next.set('trace', id);
    setParams(next, { replace: true });
  };

  const rows = useMemo(() => [...(trace?.timeline ?? [])].sort((a, b) => a.at.localeCompare(b.at)), [trace]);
  // Several handlers can share an event ID while recording distinct steps.
  const sel = selected === null ? undefined : rows[selected];
  const selEvent = sel && isFact(sel) ? trace?.events.find((e) => e.id === sel.id) : undefined;
  const gap = useMemo(() => dominantGap(rows), [rows]);
  const even = evenPick ?? gap > 0;
  const total = rows.length ? Math.max(...rows.map((r) => Date.parse(r.at) + (r.durationMs ?? 0))) - Math.min(...rows.map((r) => Date.parse(r.at))) : 0;
  const nFailed = rows.filter(failed).length;
  const nRetries = rows.filter((row) => row.outcome === 'retry').length;

  return (
    <section aria-labelledby="trace-h" id="trace" className="ctl-stack">
      <div>
        <h2 id="trace-h">Trace lookup</h2>
        <p className="muted">Enter the reference from an error message or service log to follow the request across services.</p>
        <form
          className="ctl-actions"
          onSubmit={(e) => {
            e.preventDefault();
            open();
          }}
        >
          <label htmlFor="ctl-trace-id">Trace ID</label>
          <input id="ctl-trace-id" className="mono ctl-wide" value={input} onChange={(e) => setInput(e.target.value)} minLength={4} maxLength={64} autoComplete="off" spellCheck={false} aria-describedby={input.trim() && !validTraceId(input.trim()) ? 'ctl-trace-format' : undefined} />
          <Btn type="submit" busy={query.refreshing} disabled={!validTraceId(input.trim())}>
            Open trace
          </Btn>
        </form>
        {input.trim() && !validTraceId(input.trim()) ? <p id="ctl-trace-format" className="muted small">Enter a trace ID between 4 and 64 characters long.</p> : null}
      </div>

      {missing ? (
        <p role="status">No records found for this trace ID. Check the reference and try again. Request details expire after 24 hours.</p>
      ) : query.error ? (
        <Problem error={query.error} what="The trace" onRetry={() => void query.reload()} />
      ) : null}

      {trace ? (
        <div className="ctl-stack">
          <p role="status">
            {plural(rows.length, 'step')} across {plural(trace.services.length, 'component')}, {rel(total)} from first to last.{' '}
            {nFailed ? <b className="ctl-bad">{plural(nFailed, 'failed step')}.</b> : null}{' '}
            {nRetries ? <span className="ctl-warn">{plural(nRetries, 'retry', 'retries')} recorded.</span> : null}{' '}
            <label className="ctl-check">
              <input type="checkbox" checked={even} onChange={(e) => setEvenPick(e.target.checked)} /> Space the steps evenly{gap && evenPick === null ? ` (longest interval ${rel(gap)})` : ''}
            </label>
          </p>
          <Swimlane rows={rows} selected={selected} onSelect={setSelected} even={even} />
          <div className="ctl-actions">
            <label htmlFor="trace-step-picker">Inspect a step</label>
            <select id="trace-step-picker" className="ctl-wide" value={selected ?? ''} onChange={(e) => setSelected(e.target.value === '' ? null : Number(e.target.value))}>
              <option value="">Choose a step</option>
              {rows.map((row, index) => (
                <option key={index} value={index}>{index + 1}. {serviceLabel(row.service)} · {stepLabel(row)}</option>
              ))}
            </select>
          </div>
          <div aria-live="polite">
            {sel ? (
              <>
                <p>
                  <b>{stepLabel(sel)}</b> <span className="muted">in {serviceLabel(sel.service)} at {fmtHms(sel.at)} IST</span>
                  {sel.outcome ? <span className={failed(sel) ? 'ctl-bad' : ''}> · {OUTCOME[sel.outcome]}</span> : null}
                  {sel.durationMs !== undefined ? <span className="muted"> · {sel.durationMs} ms</span> : null}
                  {sel.attempt ? <span className="muted"> · attempt {sel.attempt}</span> : null}
                  {tech ? <span className="ctl-tech">{sel.name}</span> : null}
                </p>
                <Json value={selEvent ? { type: selEvent.type, version: selEvent.version, producer: selEvent.producer, occurredAt: selEvent.occurredAt, key: selEvent.key, payload: selEvent.payload } : sel} label="Selected step" />
              </>
            ) : (
              <p className="muted small">Vertical marks indicate events. Bars show how long a request or job took.</p>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
