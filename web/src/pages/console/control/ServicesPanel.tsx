/* Services and workers: every component's health at a glance, and the fault controls (pause, resume, kill, crash after N) for the one you select. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ago, fmtHms, plural } from '../../../lib/format';
import { Btn } from '../../../ui/comp';
import { useAsk } from '../../../ui/dialog';
import { attachedOf, consumersOf, ops, useControl, useTick } from './data';
import type { CompView, OpsResult } from './data';
import { stageById } from './stages';
import { queueMeta } from './queues-meta';
import { Cmd, CPanel, FilterChips, Glyph, Legend, OpResult, PanelError, Stepper, Tag } from './widgets';
import type { Tone } from './widgets';
import type { ChaosSnapshot } from './types';

const toneOf = (s: CompView['state']): Tone => (s === 'up' ? 'ok' : s === 'paused' ? 'warn' : 'bad');
const wordOf = (s: CompView['state']): string => (s === 'up' ? 'UP' : s === 'paused' ? 'PAUSED' : 'DOWN');
const mmss = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const KIND_LABEL = { service: 'Services', worker: 'Worker deployments', simulator: 'Simulators' } as const;
const KINDS = ['service', 'worker', 'simulator'] as const;
type View = 'all' | 'issues' | CompView['kind'];

function Tile({ c, selected, related, replicas, tick }: { c: CompView; selected: boolean; related: boolean; replicas: number; tick: number }) {
  const { select } = useControl();
  const tone = toneOf(c.state);
  const since = tick - c.since;
  const timer = c.state !== 'up' ? ` ${mmss(since)}` : '';
  const meta =
    c.state === 'down'
      ? 'not answering'
      : c.state === 'paused'
        ? 'answers 503'
        : c.recovered
          ? `back after ${Math.max(1, Math.round(c.recovered.afterMs / 1000))} s`
          : [c.role ? `${c.role}${replicas > 1 ? ` ×${replicas}` : ''}` : null, `${c.ms} ms`].filter(Boolean).join(' · ');
  return (
    <button type="button" className={`ctl-tile t-${tone}${selected ? ' is-sel' : ''}${related ? ' is-rel' : ''}${c.recovered ? ' is-back' : ''}`} aria-pressed={selected} onClick={() => select(selected ? null : c.name)}>
      <span className="r1">
        <span className="nm">{c.name}</span>
      </span>
      <span className="r2">
        <Tag tone={tone}>
          {wordOf(c.state)}
          {timer}
        </Tag>
        <span className={`meta${c.recovered ? ' ok' : ''}`}>{meta}</span>
      </span>
    </button>
  );
}

/* ------------------------------------------------------------------ the selected component */
function Detail({ comp }: { comp: CompView }) {
  const { consumers, services, queues, isAdmin, perform, refreshAll, actions, health } = useControl();
  const tick = useTick();
  const ask = useAsk();
  const [crashN, setCrashN] = useState(3);
  const [where, setWhere] = useState<'after-handler' | 'before-handler'>('after-handler');
  const [last, setLast] = useState<(OpsResult<unknown> & { title: string }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [watchUntil, setWatchUntil] = useState(0);
  const reload = useRef({ services, queues, consumers });
  reload.current = { services, queues, consumers };

  // after a fault, poll quickly so the red-then-green recovery is seen as it happens
  useEffect(() => {
    if (watchUntil <= Date.now()) return;
    const id = window.setInterval(() => {
      if (Date.now() > watchUntil) {
        window.clearInterval(id);
        setWatchUntil(0);
        return;
      }
      void reload.current.services.reload();
      void reload.current.queues.reload();
      void reload.current.consumers.reload();
    }, 1200);
    return () => window.clearInterval(id);
  }, [watchUntil]);
  useEffect(() => setLast(null), [comp.name]);

  const attached = useMemo(() => attachedOf(queues.data), [queues.data]);
  const rep = consumersOf(comp.name, consumers.data?.consumers, tick, attached);
  const mine = rep.live.concat(rep.stale).sort((a, b) => a.queue.localeCompare(b.queue) || a.instance.localeCompare(b.instance));
  const staleSet = new Set(rep.stale);
  const name = comp.name;
  const path = (action: string) => `/api/v1/ops/chaos/${encodeURIComponent(name)}/${action}`;

  const fire = async (spec: { key: string; action: string; title: string; confirm?: { title: string; body: ReactNode; label: string; danger?: boolean }; body?: unknown; watch?: boolean }) => {
    let reason: string | undefined;
    if (spec.confirm) {
      const a = await ask({ title: spec.confirm.title, body: spec.confirm.body, confirmLabel: spec.confirm.label, tone: spec.confirm.danger ? 'danger' : undefined, input: { label: 'Reason, kept in the activity log (optional)', initial: '' } });
      if (!a.ok) return;
      reason = a.value || undefined;
    }
    setBusy(spec.key);
    const r = await perform<ChaosSnapshot>({
      target: name,
      action: spec.title,
      reason,
      method: 'POST',
      path: path(spec.action),
      body: spec.body ?? {},
      summary: (d) => (d && 'dying' in d ? 'the process is dying (SIGKILL)' : d && d.paused !== undefined ? `${d.paused ? 'paused' : 'not paused'}; ${d.crashAfter ? `crash armed after ${plural(d.crashAfter, 'message')}` : 'no crash armed'}` : 'OK'),
    });
    setLast({ ...r, title: spec.title });
    setBusy(null);
    refreshAll();
    if (spec.watch) setWatchUntil(Date.now() + 45_000);
  };

  const readState = async () => {
    setBusy('state');
    const r = await ops<ChaosSnapshot>('POST', path('state'));
    setLast({ ...r, title: 'Chaos state' });
    setBusy(null);
  };

  const events = useMemo(() => {
    const a = actions.filter((x) => x.target === name).map((x) => ({ at: x.at, tone: (x.ok ? 'ok' : 'bad') as Tone, text: `${x.actor}: ${x.action}${x.reason ? ` (${x.reason})` : ''} → ${x.summary}`, trace: x.traceId }));
    const h = health.filter((x) => x.name === name).map((x) => ({ at: x.at, tone: (x.tone === 'ok' ? 'ok' : x.tone === 'warn' ? 'warn' : 'bad') as Tone, text: x.text, trace: undefined as string | undefined }));
    return [...a, ...h].sort((p, q) => q.at - p.at).slice(0, 6);
  }, [actions, health, name]);

  const disabled = !isAdmin || busy !== null;
  const why = isAdmin ? undefined : 'Fault injection is for the platform admin';
  const isDown = comp.state === 'down';
  const queuesOwned = rep.live.length || rep.stale.length;
  const canScale = comp.kind !== 'simulator';

  return (
    <div className="ctl-sel" aria-live="polite">
      <div className="ctl-sel-head">
        <Glyph tone={toneOf(comp.state)} size={18} />
        <h3 className="mono">{name}</h3>
        <Tag tone={toneOf(comp.state)}>{wordOf(comp.state)}</Tag>
        <span className="muted">
          {comp.kind === 'worker' ? 'worker deployment' : comp.kind} {comp.role ? `· role ${comp.role}` : ''}
          {comp.state === 'up' && rep.instances.length ? ` · ${plural(rep.instances.length, 'live replica')}` : comp.state !== 'up' ? ' · no live replica' : ''}
          {rep.stale.length ? ` · ${plural(new Set(rep.stale.map((s) => s.instance)).size, 'stale entry', 'stale entries')}` : ''}
        </span>
      </div>

      <div className="ctl-recovery" role="status">
        {comp.state === 'down' ? (
          <>
            <Tag tone="bad">DOWN {mmss(Date.now() - comp.since)}</Tag> <span>Not answering since {fmtHms(comp.since)}. Last answered {comp.lastOkAt ? ago(Date.now() - comp.lastOkAt) : 'before this page opened'}. {comp.error ? <span className="mono">{comp.error}</span> : null}</span>
          </>
        ) : comp.state === 'paused' ? (
          <>
            <Tag tone="warn">PAUSED {mmss(Date.now() - comp.since)}</Tag> <span>Answering 503 since {fmtHms(comp.since)}; its consumers are detached, so its queues are filling. Press Resume to let it work again.</span>
          </>
        ) : comp.recovered ? (
          <>
            <Tag tone="ok">RECOVERED</Tag> <span>Answering again since {fmtHms(comp.recovered.at)}, after {Math.max(1, Math.round(comp.recovered.afterMs / 1000))} s without an answer (as observed from this page).</span>
          </>
        ) : (
          <>
            <Tag tone="ok">UP</Tag> <span>Answered its health check in {comp.ms} ms{comp.instance ? <> as <span className="mono">{comp.instance}</span></> : null}.</span>
          </>
        )}
      </div>

      <div className="ctl-sel-grid">
        <div>
          <h4>Queue consumers</h4>
          {mine.length ? (
            <div className="table-wrap">
              <table className="dt dense">
                <thead>
                  <tr>
                    <th>Queue</th>
                    <th>Replica</th>
                    <th className="r">Announced</th>
                  </tr>
                </thead>
                <tbody>
                  {mine.map((c) => {
                    const stale = staleSet.has(c);
                    const gone = comp.state !== 'up';
                    return (
                      <tr key={`${c.queue}|${c.instance}`} className={stale || gone ? 'is-stale' : undefined}>
                        <td className="mono">{c.queue}</td>
                        <td className="mono small" title={c.instance}>
                          {c.instance.replace(/^[^@]*@/, '')} {stale ? <Tag tone="warn">STALE</Tag> : gone ? <Tag tone={comp.state === 'paused' ? 'warn' : 'bad'}>{comp.state === 'paused' ? 'DETACHED' : 'GONE'}</Tag> : null}
                        </td>
                        <td className="num r">{ago(Math.max(0, tick - c.at))}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted small">{queuesOwned || comp.kind === 'simulator' ? 'This component does not consume queues.' : consumers.data ? 'No consumer of this component is announcing itself right now.' : 'Reading consumers…'}</p>
          )}
          {rep.stale.length ? <p className="muted small">A stale entry is a replica that stopped announcing itself (it does every 10 s). Entries stay listed for 45 s after a process dies.</p> : null}
        </div>

        <div>
          <h4>Fault controls</h4>
          {isAdmin ? null : <p className="muted small">You can watch every component. Pause, resume and kill are for the platform admin.</p>}
          <div className="ctl-faults">
            <Btn
              size="sm"
              variant="outline"
              busy={busy === 'pause'}
              disabled={disabled || isDown || comp.state === 'paused'}
              title={why ?? 'Answer 503 and detach the queue consumers; messages wait in their queues'}
              onClick={() =>
                void fire({
                  key: 'pause',
                  action: 'pause',
                  title: 'Pause',
                  watch: true,
                  confirm: { title: `Pause ${name}?`, label: `Pause ${name}`, body: <>It will answer HTTP 503 to everything and detach its queue consumers. The messages it would have handled wait safely in their queues, and its outbox stops relaying. It stays paused until you press Resume.</> },
                })
              }
            >
              Pause
            </Btn>
            <Btn
              size="sm"
              variant="outline"
              busy={busy === 'resume'}
              disabled={disabled || isDown || comp.state === 'up'}
              title={why ?? 'Start answering and consuming again'}
              onClick={() =>
                void fire({ key: 'resume', action: 'resume', title: 'Resume', watch: true, confirm: { title: `Resume ${name}?`, label: `Resume ${name}`, body: <>It starts answering and consuming again; the messages that waited are delivered to it.</> } })
              }
            >
              Resume
            </Btn>
            <Btn
              size="sm"
              variant="danger"
              busy={busy === 'kill'}
              disabled={disabled || isDown}
              title={why ?? 'SIGKILL one running process of this component (it restarts by itself)'}
              onClick={() =>
                void fire({
                  key: 'kill',
                  action: 'crash-now',
                  title: 'Kill now',
                  watch: true,
                  confirm: {
                    title: `Kill ${name} now?`,
                    label: `Kill ${name}`,
                    danger: true,
                    body: (
                      <>
                        This sends <b>SIGKILL</b> to one running process of {name}: no shutdown code runs, messages it had not acknowledged go back to their queue and are delivered again, and open database transactions roll back. It is the same as <code>docker kill</code>. Docker restarts it by itself; watch its tile go red and then green. With more than one replica, only one of them dies.
                      </>
                    ),
                  },
                })
              }
            >
              Kill now
            </Btn>
          </div>
          <div className="ctl-arm">
            <span>Crash after</span>
            <Stepper value={crashN} onChange={setCrashN} min={1} max={100000} label="messages before the crash" unit={crashN === 1 ? 'message' : 'messages'} disabled={disabled || isDown} />
            <select aria-label="When to crash" value={where} disabled={disabled || isDown} onChange={(e) => setWhere(e.target.value as typeof where)}>
              <option value="after-handler">after the work, before the acknowledgement</option>
              <option value="before-handler">before the work on the next message</option>
            </select>
            <Btn
              size="sm"
              variant="outline"
              busy={busy === 'arm'}
              disabled={disabled || isDown}
              title={why ?? 'Arm a crash: the process is killed after it has handled this many messages'}
              onClick={() =>
                void fire({
                  key: 'arm',
                  action: 'crash-after',
                  title: `Crash after ${crashN}`,
                  body: { messages: crashN, where },
                  watch: true,
                  confirm: {
                    title: `Crash ${name} after ${plural(crashN, 'message')}?`,
                    label: 'Arm the crash',
                    danger: true,
                    body: (
                      <>
                        Nothing happens now. After {name} has handled {plural(crashN, 'message')}, the process is killed with SIGKILL{' '}
                        {where === 'after-handler' ? '— after the work was committed but before the message was acknowledged, so it is delivered again and must not be applied twice' : '— before it does any work on the next message'}. It only counts messages from queues it consumes.
                      </>
                    ),
                  },
                })
              }
            >
              Arm
            </Btn>
            <Btn size="sm" variant="ghost" busy={busy === 'disarm'} disabled={disabled || isDown} title={why ?? 'Cancel an armed crash'} onClick={() => void fire({ key: 'disarm', action: 'disarm', title: 'Disarm' })}>
              Disarm
            </Btn>
            <Btn size="sm" variant="ghost" busy={busy === 'state'} disabled={isDown || busy !== null || !isAdmin} title={why ?? 'Ask the process whether it is paused or armed'} onClick={() => void readState()}>
              Read state
            </Btn>
          </div>
          {last ? <OpResult r={last} title={`${last.title} → ${name}`} /> : null}
        </div>
      </div>

      {events.length ? (
        <div>
          <h4>What happened to {name}</h4>
          <ul className="ctl-events">
            {events.map((e, i) => (
              <li key={`${e.at}-${i}`}>
                <span className="mono">{fmtHms(e.at)}</span>
                <Glyph tone={e.tone} size={12} />
                <span>{e.text}</span>
                {e.trace ? <span className="mono muted"> trace {e.trace}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {canScale ? (
        <details className="ctl-scale">
          <summary>Run a second replica</summary>
          <p className="muted small">
            Every worker and service can run several copies. Start another and its consumers appear in the list above within 10 s; the queue then drains faster. The platform itself does not start replicas, the container runtime does.
          </p>
          <Cmd text={`docker compose up -d --no-recreate --scale ${name}=2 ${name}`} />
          <p className="muted small">
            Or <code>make scale w={name} n=2</code>. Scale back with <code>n=1</code>. Kill or stop one from the terminal with <code>make kill c={name}</code> and <code>make stop c={name}</code>.
          </p>
        </details>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ the panel */
export default function ServicesPanel() {
  const { comps, services, consumers, queues, focus, setFocus, selected, select } = useControl();
  const tick = useTick();
  const attached = useMemo(() => attachedOf(queues.data), [queues.data]);
  const [view, setView] = useState<View>('all');
  const def = stageById(focus);
  const related = useMemo(() => new Set(def?.components ?? []), [def]);
  const issues = comps.filter((c) => c.state !== 'up' || c.recovered);

  const counts = useMemo(() => ({ all: comps.length, issues: issues.length, service: comps.filter((c) => c.kind === 'service').length, worker: comps.filter((c) => c.kind === 'worker').length, simulator: comps.filter((c) => c.kind === 'simulator').length }), [comps, issues.length]);
  const shown = comps.filter((c) => (view === 'all' ? true : view === 'issues' ? c.state !== 'up' || !!c.recovered : c.kind === view) && (!def || related.has(c.name)));
  const selectedComp = comps.find((c) => c.name === selected) ?? null;
  const hidden = comps.length - shown.length;
  const upCount = comps.filter((c) => c.state === 'up').length;

  return (
    <CPanel
      id="ctl-services"
      title="Services and workers"
      icon="server"
      lede="Health of every service, worker deployment and simulator, probed every 3 seconds. Select one to see its queue consumers and to break it on purpose."
      actions={
        <>
          <span className="ctl-probed">
            {services.error && services.data ? <span className="w-warn">Reconnecting…</span> : services.updatedAt ? `Probed ${ago(Math.max(0, tick - services.updatedAt))}` : 'Probing…'}
          </span>
          <span className="ctl-count">
            <b>{upCount}</b> of {comps.length} up
          </span>
        </>
      }
    >
      <div className="ctl-filterbar">
        <FilterChips<View>
          label="Show components"
          value={view}
          onChange={setView}
          options={[
            { id: 'all', label: 'All', count: counts.all },
            { id: 'issues', label: 'Not healthy', count: counts.issues },
            { id: 'service', label: 'Services', count: counts.service },
            { id: 'worker', label: 'Workers', count: counts.worker },
            { id: 'simulator', label: 'Simulators', count: counts.simulator },
          ]}
        />
        {def ? (
          <button type="button" className="ctl-focus" onClick={() => setFocus(null)}>
            {def.label} only <span aria-hidden="true">×</span>
            <span className="sr-only">Show every component</span>
          </button>
        ) : null}
      </div>

      {services.data === undefined && services.error ? <PanelError error={services.error} onRetry={() => void services.reload()} what="The component list" /> : null}
      {services.data === undefined && !services.error ? <div className="ctl-skel" aria-hidden="true" /> : null}

      {KINDS.map((k) => {
        const group = shown.filter((c) => c.kind === k);
        if (!group.length) return null;
        return (
          <section key={k} className="ctl-group" aria-label={KIND_LABEL[k]}>
            <h3>
              {KIND_LABEL[k]} <span className="muted">{group.length}</span>
            </h3>
            <div className="ctl-tiles">
              {group.map((c) => (
                <Tile key={c.name} c={c} selected={selected === c.name} related={!!def && related.has(c.name)} replicas={consumersOf(c.name, consumers.data?.consumers, tick, attached).instances.length} tick={tick} />
              ))}
            </div>
          </section>
        );
      })}
      {comps.length > 0 && shown.length === 0 ? <p className="muted">Nothing matches this filter. {view === 'issues' ? 'Every component is healthy.' : ''}</p> : null}
      {hidden > 0 && comps.length > 0 && shown.length > 0 ? <p className="muted small">{plural(hidden, 'component')} hidden by the filter.</p> : null}

      <div className="ctl-legendrow">
        <Legend
          items={[
            { tone: 'ok', word: 'UP', means: 'answered its health check; latency is the round trip from the gateway' },
            { tone: 'warn', word: 'PAUSED', means: 'chaos pause: answers 503 and has stopped consuming' },
            { tone: 'bad', word: 'DOWN', means: 'did not answer; the counter shows how long' },
          ]}
        />
      </div>

      {selectedComp ? (
        <Detail comp={selectedComp} />
      ) : (
        <p className="ctl-hint">Select a component to see its queue consumers and its fault controls.</p>
      )}
    </CPanel>
  );
}
