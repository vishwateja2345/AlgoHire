/* The pipeline rail: ten stages, each with its two or three counts and a state. Clicking a stage filters the services, queues and invariants panels to it. */
import { useMemo } from 'react';
import { ApiError } from '../../../lib/api';
import { useControl, useTick } from './data';
import type { CompView } from './data';
import { stageViews } from './derive';
import type { StageView, Tone } from './derive';
import type { StageId } from './stages';
import { STAGES, stageById } from './stages';
import { jumpTo } from './StatusBar';
import { CPanel, PanelError, Tag } from './widgets';

const rank: Record<Tone, number> = { idle: 0, ok: 1, work: 2, warn: 3, bad: 4 };

/** what the stage's own data says, made worse (never better) by the health of the components that do its work */
function withHealth(v: StageView, comps: CompView[]): StageView & { note?: string } {
  const def = stageById(v.id);
  if (!def || !comps.length) return v;
  let out: StageView & { note?: string } = v;
  const worsen = (tone: Tone, tag: string, note: string) => {
    if (rank[tone] > rank[out.tone]) out = { ...out, tone, tag, note };
    else if (!out.note) out = { ...out, note };
  };
  for (const name of def.components) {
    const c = comps.find((x) => x.name === name);
    if (!c) continue;
    const core = c.kind !== 'simulator';
    if (c.state === 'down') worsen(core ? 'bad' : 'warn', core ? 'UNREACHABLE' : 'DEGRADED', `${name} is down`);
    else if (c.state === 'paused') worsen('warn', 'PAUSED', `${name} is paused`);
  }
  return out;
}

export default function PipelineRail() {
  const { overview, departments, exam, comps, focus, setFocus } = useControl();
  const tick = useTick();
  const clockNow = Date.parse(overview.data?.clock?.now ?? '') || tick;
  const deptDenied = departments.error instanceof ApiError && (departments.error.status === 403 || departments.error.status === 401);

  const deptLoading = departments.data === undefined && !departments.error;

  const views = useMemo(() => {
    const base = stageViews(overview.data, deptDenied || deptLoading ? { departments: [] } : departments.data, exam, clockNow);
    return base.map((v) => {
      if (v.id === 'departments' && deptDenied) return { ...v, tone: 'idle' as Tone, tag: 'RESTRICTED', value: '—', unit: 'your role cannot read this', lines: [] };
      if (v.id === 'departments' && deptLoading) return { ...v, tone: 'idle' as Tone, tag: '…', value: '—', unit: 'loading', lines: [] };
      return withHealth(v, comps);
    });
  }, [overview.data, departments.data, deptDenied, deptLoading, exam, comps, clockNow]);

  const focusDef = stageById(focus);
  const pick = (id: StageId) => {
    const next = focus === id ? null : id;
    setFocus(next);
    if (next) {
      const el = document.getElementById('ctl-services');
      const top = el?.getBoundingClientRect().top ?? 0;
      if (el && (top < 90 || top > window.innerHeight * 0.55)) jumpTo('ctl-services');
    }
  };

  return (
    <CPanel
      id="ctl-rail"
      title="Pipeline"
      icon="layers"
      lede="From application to the department's selection list. Each stage shows what its own service reports; a stage turns red if the service that does its work stops answering."
      actions={
        focusDef ? (
          <button type="button" className="ctl-focus" onClick={() => setFocus(null)}>
            Showing {focusDef.label.toLowerCase()} only <span aria-hidden="true">×</span>
            <span className="sr-only">Show everything</span>
          </button>
        ) : (
          <span className="muted small">Select a stage to filter the panels below</span>
        )
      }
    >
      {overview.data === undefined && overview.error ? <PanelError error={overview.error} onRetry={() => void overview.reload()} what="The pipeline summary" /> : null}
      {overview.data !== undefined && overview.error ? <p className="ctl-stale">Showing the last good numbers; reconnecting.</p> : null}
      <ol className="ctl-rail" aria-label="Pipeline stages">
        {STAGES.map((s, i) => {
          const v = views.find((x) => x.id === s.id)!;
          const note = (v as { note?: string }).note;
          return (
            <li key={s.id}>
              <button type="button" className={`ctl-node t-${v.tone}${focus === s.id ? ' is-focus' : ''}`} aria-pressed={focus === s.id} onClick={() => pick(s.id)} title={v.unreachable ?? note ?? `Filter the panels below to ${v.label}`}>
                <span className="top">
                  <span className="nm">{v.label}</span>
                </span>
                <span className="tg">
                  <Tag tone={v.tone}>{v.tag}</Tag>
                  <span className="no" aria-hidden="true">
                    {i + 1}
                  </span>
                </span>
                <span className="big">
                  <b>{v.value}</b>
                  <small>{v.unit}</small>
                </span>
                <span className="ls">
                  {v.lines.map((l) => (
                    <span key={l.label} className="ln">
                      <span>{l.label}</span>
                      <b className={l.tone ? `w-${l.tone}` : undefined}>{l.value}</b>
                    </span>
                  ))}
                  {note ? <span className="note">{note}</span> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </CPanel>
  );
}
