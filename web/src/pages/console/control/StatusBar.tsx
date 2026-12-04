/* The thin bar that stays on screen while you scroll: where to jump, and the three numbers that matter while something is being broken. */
import { useMemo } from 'react';
import { ago, fmtCount } from '../../../lib/format';
import { Btn } from '../../../ui/comp';
import { useControl, useTick } from './data';
import { evaluateInvariants } from './derive';
import { Tag } from './widgets';

const LINKS: Array<[string, string]> = [
  ['ctl-rail', 'Pipeline'],
  ['ctl-services', 'Services'],
  ['ctl-queues', 'Queues'],
  ['ctl-invariants', 'Invariants'],
  ['ctl-sims', 'Simulators'],
  ['ctl-versions', 'Event versions'],
  ['trace', 'Trace'],
  ['ctl-scenarios', 'Scenarios'],
];

export function jumpTo(id: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${id}`);
  } catch {
    /* ignore */
  }
}

export function JumpNav({ className }: { className?: string }) {
  return (
    <nav className={`ctl-nav ${className ?? ''}`} aria-label="Jump to a panel">
      {LINKS.map(([id, label]) => (
        <a
          key={id}
          href={`#${id}`}
          onClick={(e) => {
            e.preventDefault();
            jumpTo(id);
          }}
        >
          {label}
        </a>
      ))}
    </nav>
  );
}

export default function StatusBar() {
  const { comps, queues, inv, services, examId } = useControl();
  const tick = useTick();
  const ev = useMemo(() => evaluateInvariants(inv.result), [inv.result]);

  const down = comps.filter((c) => c.state === 'down');
  const paused = comps.filter((c) => c.state === 'paused');
  const total = comps.length;
  const q = queues.data?.totals;

  const invTag = !inv.result
    ? ({ tone: 'idle', text: 'NOT CHECKED' } as const)
    : ev.summary.violated || ev.supporting.failed.length
      ? ({ tone: 'bad', text: `${ev.summary.violated + (ev.supporting.failed.length ? 1 : 0)} VIOLATED` } as const)
      : ev.summary.unconfirmed
        ? ({ tone: 'warn', text: `${ev.summary.unconfirmed} UNCONFIRMED` } as const)
        : ({ tone: 'ok', text: `${ev.summary.holding} OF 10 HOLDING` } as const);

  return (
    <div className="ctl-bar" role="region" aria-label="System status">
      <JumpNav />
      <div className="ctl-chipsrow">
        <span className="ctl-stat" title="Services, worker deployments and simulators that answered their health check on the last probe">
          <span className="k">Components</span>
          {services.data ? (
            <>
              <b className="mono">
                {fmtCount(total - down.length - paused.length)}/{fmtCount(total)}
              </b>
              <span className="muted">up</span>
              {down.length ? <Tag tone="bad">{down.length} DOWN</Tag> : null}
              {paused.length ? <Tag tone="warn">{paused.length} PAUSED</Tag> : null}
            </>
          ) : (
            <span className="muted">{services.error ? 'unreadable' : '…'}</span>
          )}
        </span>
        <span className="ctl-stat" title="Messages waiting or being worked on in the main queues; dead letters are messages given up on after every retry">
          <span className="k">Queued</span>
          {q ? (
            <>
              <b className="mono">{fmtCount(q.backlog)}</b>
              {q.retrying ? <span className="muted">{fmtCount(q.retrying)} retrying</span> : null}
              {q.deadLettered ? <Tag tone="bad">{fmtCount(q.deadLettered)} DEAD</Tag> : <span className="muted">0 dead</span>}
            </>
          ) : (
            <span className="muted">{queues.error ? 'unreadable' : '…'}</span>
          )}
        </span>
        <span className="ctl-stat" title="The ten invariants of the assessment, from the checks every service runs on its own database">
          <span className="k">Invariants</span>
          <Tag tone={invTag.tone}>{invTag.text}</Tag>
          {inv.at ? <span className="muted">{ago(tick - inv.at)}</span> : null}
          <Btn size="sm" variant={inv.result ? 'outline' : 'cta'} busy={inv.running} disabled={!examId} onClick={() => void inv.run()} title="Ask every service to check its invariants against its own database">
            Check now
          </Btn>
        </span>
      </div>
    </div>
  );
}
