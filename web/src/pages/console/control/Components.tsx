/* Components: every service, background worker and simulated outside party; whether it answers, how many copies run,
   and (for the administrator) the means to stop or break one on purpose and watch the platform cope. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { fmtHms, plural } from '../../../lib/format';
import { serviceLabel } from '../../../lib/labels';
import { useAsk } from '../../../ui/dialog';
import type { Level } from './attention';
import { SLOW_MS, attachedOf, consumersOf, useControl, useTick } from './data';
import type { CompView, OpsResult } from './data';
import { Answer, Check, Cmd, Menu, Named, Problem, Stale, levelClass } from './parts';
import type { MenuItem } from './parts';
import type { ChaosSnapshot } from './types';

const GROUPS = [
  { kind: 'service', title: 'Services' },
  { kind: 'worker', title: 'Background work' },
  { kind: 'simulator', title: 'Integration simulators' },
] as const;

const mmss = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

function stateOf(c: CompView): { text: string; level?: Level; sub?: string } {
  if (c.state === 'unready') return { text: 'Readiness check failed', level: 'bad' };
  if (c.state === 'down') return { text: 'Not responding', level: 'bad', sub: `for ${mmss(Date.now() - c.since)}` };
  if (c.state === 'paused') return { text: 'Paused', level: 'warn', sub: `for ${mmss(Date.now() - c.since)}` };
  if (c.ms >= SLOW_MS) return { text: 'Slow', level: 'warn' };
  return { text: 'Working', sub: c.recovered ? `back after ${Math.max(1, Math.round(c.recovered.afterMs / 1000))} s` : undefined };
}

interface Spec {
  action: 'pause' | 'resume' | 'crash-now' | 'crash-after' | 'disarm';
  /** the name of the action in the activity log */
  title: string;
  /** the question the confirmation asks */
  ask: (label: string) => string;
  /** the confirm button */
  label: string;
  danger?: boolean;
  body: ReactNode;
  payload?: unknown;
  /** asks for the number of messages instead of a reason */
  count?: boolean;
  done: (label: string, n: number) => string;
}

export default function Components() {
  const { comps, services, consumers, queues, isAdmin, chaosEnabled, perform, refreshAll, actions, health } = useControl();
  const tick = useTick();
  const ask = useAsk();
  const [params, setParams] = useSearchParams();
  const selected = params.get('component');
  const [busy, setBusy] = useState<string | null>(null);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [showTests, setShowTests] = useState(false);
  const testsVisible = isAdmin && chaosEnabled && showTests;
  const [last, setLast] = useState<(OpsResult<unknown> & { text: string }) | null>(null);
  const [watchUntil, setWatchUntil] = useState(0);
  const reload = useRef({ services, queues, consumers });
  reload.current = { services, queues, consumers };
  const attached = useMemo(() => attachedOf(queues.data), [queues.data]);

  // after a fault, look every second or so, so that the stop and the recovery are seen as they happen
  useEffect(() => {
    if (watchUntil <= Date.now()) return;
    const id = window.setInterval(() => {
      if (Date.now() > watchUntil) return setWatchUntil(0);
      void reload.current.services.reload();
      void reload.current.queues.reload();
    }, 1200);
    return () => window.clearInterval(id);
  }, [watchUntil]);

  const copiesOf = (c: CompView): number => (c.state === 'down' ? 0 : Math.max(c.copies, consumersOf(c.name, consumers.data?.consumers, tick, attached).instances.length));

  const fire = async (c: CompView, s: Spec) => {
    const label = serviceLabel(c.name);
    const a = await ask({
      title: s.ask(label),
      body: s.body,
      confirmLabel: s.label,
      tone: s.danger ? 'danger' : undefined,
      input: s.count ? { label: 'How many messages should it handle before the crash?', initial: '3', required: true } : { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    const n = s.count ? Number(a.value) : 0;
    if (s.count && !(Number.isSafeInteger(n) && n >= 1)) return setLast({ ok: false, status: 0, error: { code: 'INVALID', message: 'Enter a whole number of messages, 1 or more.' }, text: '' });
    setBusy(c.name);
    const r = await perform<ChaosSnapshot>({
      target: label,
      action: s.title,
      reason: s.count ? undefined : a.value || undefined,
      method: 'POST',
      path: `/api/v1/ops/chaos/${encodeURIComponent(c.name)}/${s.action}`,
      body: s.count ? { messages: n, where: 'after-handler' } : {},
      summary: () => s.done(label, n),
    });
    setLast({ ...r, text: s.done(label, n) });
    setBusy(null);
    refreshAll();
    setWatchUntil(Date.now() + 45_000);
  };

  const menu = (c: CompView): MenuItem[] => {
    const label = serviceLabel(c.name);
    const down = c.state === 'down';
    const spec = (s: Spec) => () => void fire(c, s);
    return [
      {
        key: 'pause',
        label: 'Pause',
        hint: 'Refuse requests and take no work',
        disabled: down || c.state === 'paused',
        run: spec({ action: 'pause', title: 'Pause', ask: (l) => `Pause ${l}?`, label: 'Pause', done: (l) => `${l} is paused.`, body: <>{label} will answer every request with “unavailable” and stop taking work from its queues. Work that arrives meanwhile waits safely in the queues and is processed when you resume. Nothing is lost.</> }),
      },
      {
        key: 'resume',
        label: 'Resume',
        hint: 'Answer and take work again',
        disabled: down || c.state === 'up',
        run: spec({ action: 'resume', title: 'Resume', ask: (l) => `Resume ${l}?`, label: 'Resume', done: (l) => `${l} is working again.`, body: <>{label} starts answering and taking work again. Whatever waited in its queues is processed now.</> }),
      },
      {
        key: 'restart',
        label: 'Restart now',
        hint: 'Stop one copy abruptly; it restarts by itself',
        disabled: down,
        run: spec({
          action: 'crash-now',
          title: 'Restart now',
          ask: (l) => `Restart ${l} now?`,
          label: 'Restart now',
          danger: true,
          done: (l) => `One copy of ${l} is stopping. Its row should show Not responding, then Working again.`,
          body: <>This stops one running copy of {label} abruptly, as a power cut would: no shutdown work runs, work it was in the middle of goes back to its queue and is done again, and unfinished database changes are rolled back. The platform starts it again by itself within seconds; watch its row. If several copies run, only one is stopped.</>,
        }),
      },
      {
        key: 'crash',
        label: 'Crash test after N messages',
        hint: 'Stop it abruptly after it has handled N messages',
        disabled: down,
        run: spec({
          action: 'crash-after',
          title: 'Crash test',
          ask: (l) => `Set a crash test on ${l}?`,
          label: 'Set the crash test',
          danger: true,
          count: true,
          done: (l, n) => `A crash test is set: ${l} will stop after handling ${plural(n, 'message')}.`,
          body: <>Nothing happens now. After {label} has handled the number of messages you give, it is stopped abruptly, once the work for the last one is saved but before it is confirmed. That message is delivered again and must not be applied twice. The platform starts it again by itself.</>,
        }),
      },
      {
        key: 'disarm',
        label: 'Cancel crash test',
        hint: 'It keeps running',
        disabled: down,
        run: spec({ action: 'disarm', title: 'Cancel crash test', ask: (l) => `Cancel the crash test on ${l}?`, label: 'Cancel the crash test', done: (l) => `The crash test on ${l} was cancelled.`, body: <>{label} keeps running and no longer counts messages towards a crash.</> }),
      },
    ];
  };

  const recent = useMemo(() => {
    const a = actions.map((x) => ({ at: x.at, level: (x.ok ? undefined : 'bad') as Level | undefined, text: `${x.actor}: ${x.action}, ${x.target}. ${x.ok ? x.summary : `Refused: ${x.summary}`}` }));
    const h = health.map((x) => ({ at: x.at, level: (x.tone === 'ok' ? undefined : x.tone) as Level | undefined, text: x.text }));
    return [...a, ...h].sort((p, q) => q.at - p.at).slice(0, 8);
  }, [actions, health]);

  const cols = testsVisible ? 5 : 4;
  const troubled = comps.filter((c) => c.state !== 'up' || c.ms >= SLOW_MS).length;
  return (
    <div className="ctl-stack">
      <section aria-labelledby="ctl-comps">
        <h2 id="ctl-comps">Component health</h2>
        <p className="muted">Process and dependency checks for services, workers and integrations.</p>
        <div className="ctl-actions">
          {selected ? <button className="btn sm outline" type="button" onClick={() => setParams((p) => { const next = new URLSearchParams(p); next.delete('component'); return next; })}>Show all components</button> :
            <Check checked={onlyProblems} onChange={setOnlyProblems}>Issues only ({troubled})</Check>}
          {isAdmin && chaosEnabled ? <Check checked={showTests} onChange={setShowTests}>Show actions (pause, restart, crash test)</Check> : null}
        </div>
        {services.data === undefined && services.error ? <Problem error={services.error} what="The component list" onRetry={() => void services.reload()} /> : null}
        {services.data !== undefined && services.error ? <Stale /> : null}
        <div className="table-wrap">
          <table className="dt dense">
            <thead>
              <tr>
                <th scope="col">Component</th>
                <th scope="col">State</th>
                <th scope="col" className="r">
                  Copies running
                </th>
                <th scope="col" className="r">
                  Last response time
                </th>
                {testsVisible ? <th scope="col" className="r">Actions</th> : null}
              </tr>
            </thead>
            {GROUPS.map((g) => {
              const rows = comps.filter((c) => c.kind === g.kind && (selected ? c.name === selected : !onlyProblems || c.state !== 'up' || c.ms >= SLOW_MS));
              return rows.length ? (
                <tbody key={g.kind}>
                  <tr className="grp">
                    <th colSpan={cols} scope="colgroup">
                      {g.title}
                    </th>
                  </tr>
                  {rows.map((c) => {
                    const s = stateOf(c);
                    return (
                      <tr key={c.name}>
                        <th scope="row">
                          <Named kind="service" id={c.name} />
                        </th>
                        <td className={levelClass(s.level)}>
                          {s.text} {s.sub ? <span className="muted small">{s.sub}</span> : null}
                        </td>
                        <td className="num r">{copiesOf(c)}</td>
                        <td className="num r">{c.state === 'down' ? 'No response' : `${c.ms} ms`}</td>
                        {testsVisible ? (
                          <td className="r">
                            <Menu label="Actions" items={menu(c)} busy={busy === c.name} />
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              ) : null;
            })}
          </table>
          {comps.length === 0 && !services.error ? <p className="muted ctl-pad">Reading the components…</p> : null}
          {comps.length > 0 && selected && comps.every((c) => c.name !== selected) ? <p className="ctl-pad">This component is absent from the latest inventory.</p> : null}
          {comps.length > 0 && !selected && onlyProblems && troubled === 0 && !services.error ? <p className="ctl-pad">No component issues in the latest reading.</p> : null}
        </div>
        <p className="muted small">A component that takes {SLOW_MS} ms or more to answer is marked slow. Copies running counts the copies that answered recently.</p>
        <details className="ctl-disc">
          <summary>How to run another copy</summary>
          <p>A worker can run as several copies that share its work; if one stops, the others carry on. Start more copies of a worker with, for example:</p>
          <Cmd text="docker compose up -d --scale cards-worker=3" />
          <p className="muted small">Put the name of the worker you want in place of cards-worker. The new copies show in Copies running within a few seconds.</p>
        </details>
        {last ? <Answer r={last} ok={last.text} /> : null}
      </section>

      {recent.length ? (
        <section aria-labelledby="ctl-recent">
          <h2 id="ctl-recent">Recent changes</h2>
          <ul className="ctl-list">
            {recent.map((e, i) => (
              <li key={`${e.at}-${i}`}>
                <span className="muted num">{fmtHms(e.at)}</span> <span className={levelClass(e.level)}>{e.text}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

    </div>
  );
}
