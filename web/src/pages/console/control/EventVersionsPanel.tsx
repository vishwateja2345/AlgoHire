/* Event versions: how an event changes shape without breaking anyone. Dual publishing keeps old consumers fed; retiring a version is refused while one still needs it. */
import { useMemo, useState } from 'react';
import { useApi } from '../../../lib/hooks';
import { Btn } from '../../../ui/comp';
import { useAsk } from '../../../ui/dialog';
import { useControl } from './data';
import type { OpsResult } from './data';
import type { EventConsumer, EventVersionRow, EventVersionsResp } from './types';
import { Cmd, CPanel, FilterChips, OpResult, PanelError, Tag, Toggle } from './widgets';

type Filter = 'evolving' | 'all';
type Result = OpsResult<unknown> & { title: string; type: string };

/** the consumers that read a version, one entry per service and queue (with how many replicas) */
function consumersAt(row: EventVersionRow, v: number): Array<EventConsumer & { replicas: number }> {
  const out = new Map<string, EventConsumer & { replicas: number }>();
  for (const c of row.consumers.filter((x) => x.versions.includes(v))) {
    const k = `${c.service}|${c.queue}`;
    const have = out.get(k);
    if (have) have.replicas++;
    else out.set(k, { ...c, replicas: 1 });
  }
  return [...out.values()];
}
/** a consumer that reads this version but nothing newer would be stranded if the version went away */
const stranded = (c: EventConsumer, v: number): boolean => !c.versions.some((x) => x > v);

function Row({ row, admin, onDone, setResult }: { row: EventVersionRow; admin: boolean; onDone: () => void; setResult: (r: Result) => void }) {
  const { perform, refreshAll } = useControl();
  const ask = useAsk();
  const [busy, setBusy] = useState<string | null>(null);
  const older = row.versions.filter((v) => v < row.current);

  const setDual = async (v: number, on: boolean) => {
    const next = on ? [...new Set([...row.dualPublish, v])].sort() : row.dualPublish.filter((x) => x !== v);
    const a = await ask({
      title: `${on ? 'Start' : 'Stop'} publishing ${row.type} v${v}?`,
      confirmLabel: on ? `Publish v${v} as well` : `Stop publishing v${v}`,
      body: on ? (
        <>
          Besides the current <b>v{row.current}</b>, the outbox relay will also publish <b>v{v}</b> of every <code>{row.type}</code>, converted down from the current shape. Consumers still reading v{v} keep working while they are upgraded. This doubles the messages for this event type.
        </>
      ) : (
        <>
          The relay stops publishing <b>v{v}</b> of <code>{row.type}</code>. Any live consumer that only reads v{v} stops receiving it. The platform does not check this for you here; use Retire to be told who still depends on it.
        </>
      ),
      input: { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    setBusy(`dual${v}`);
    const r = await perform<{ type: string; dualPublish: number[] }>({ target: row.type, action: `${on ? 'start' : 'stop'} dual publish v${v}`, reason: a.value || undefined, method: 'POST', path: '/api/v1/ops/event-versions/dual-publish', body: { type: row.type, versions: next }, summary: (d) => `dual publishing now ${d.dualPublish.length ? d.dualPublish.map((x) => `v${x}`).join(', ') : 'off'}` });
    setResult({ ...r, title: `${on ? 'Start' : 'Stop'} dual publish v${v}`, type: row.type });
    setBusy(null);
    onDone();
    refreshAll();
  };

  const retire = async (v: number) => {
    const a = await ask({
      title: `Retire ${row.type} v${v}?`,
      confirmLabel: `Retire v${v}`,
      tone: 'danger',
      body: (
        <>
          This is the <b>contract</b> step: it stops dual publishing <b>v{v}</b> of <code>{row.type}</code>. The platform refuses (409) while any live consumer can read v{v} but nothing newer, and tells you which one.
        </>
      ),
      input: { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    setBusy(`retire${v}`);
    const r = await perform<{ type: string; retired: number }>({ target: row.type, action: `retire v${v}`, reason: a.value || undefined, method: 'POST', path: '/api/v1/ops/event-versions/retire', body: { type: row.type, version: v }, summary: (d) => `v${d.retired} retired` });
    setResult({ ...r, title: `Retire v${v}`, type: row.type });
    setBusy(null);
    onDone();
    refreshAll();
  };

  return (
    <tr>
      <th scope="row">
        <span className="mono">{row.type}</span>
        <span className="muted small"> from {row.producer}</span>
      </th>
      <td className="num r">v{row.current}</td>
      <td>
        {row.versions.map((v) => {
          const cs = consumersAt(row, v);
          return (
            <div key={v} className="ctl-ver">
              <b className="mono">v{v}</b>
              {v === row.current ? <Tag tone="ok" glyph={false}>CURRENT</Tag> : <Tag tone="idle" glyph={false}>OLDER</Tag>}
              <span className="cs">
                {cs.length ? (
                  cs.map((c) => (
                    <span key={`${c.queue}|${c.instance}`} className={`cn${stranded(c, v) && v < row.current ? ' bad' : ''}`} title={`${c.instance} reads ${c.versions.map((x) => `v${x}`).join(', ')}`}>
                      {c.service} <span className="mono muted">{c.queue}</span>
                      {c.replicas > 1 ? <span className="muted"> ×{c.replicas}</span> : null}
                      {stranded(c, v) && v < row.current ? <span className="warn"> reads v{v} only</span> : null}
                    </span>
                  ))
                ) : (
                  <span className="muted">no live consumer</span>
                )}
              </span>
            </div>
          );
        })}
      </td>
      <td>
        {older.length ? (
          older.map((v) => (
            <div key={v} className="ctl-dual">
              <Toggle label={`Dual publish ${row.type} v${v}`} checked={row.dualPublish.includes(v)} onChange={(on) => void setDual(v, on)} disabled={!admin || busy !== null} />
              <span>
                v{v} {row.dualPublish.includes(v) ? 'is published next to v' + row.current : 'is not published'}
              </span>
            </div>
          ))
        ) : (
          <span className="muted small">single version</span>
        )}
      </td>
      <td className="r">
        {older.map((v) => (
          <Btn key={v} size="sm" variant="outline" busy={busy === `retire${v}`} disabled={!admin || busy !== null} title={admin ? `Retire v${v} (asks first; refused while a live consumer needs it)` : 'Only the platform admin can retire a version'} onClick={() => void retire(v)}>
            Retire v{v}
          </Btn>
        ))}
      </td>
    </tr>
  );
}

export default function EventVersionsPanel() {
  const { isAdmin } = useControl();
  const q = useApi<EventVersionsResp>('/api/v1/ops/event-versions', { pollMs: 6000 });
  const [filter, setFilter] = useState<Filter>('evolving');
  const [result, setResult] = useState<Result | null>(null);
  const events = q.data?.events ?? [];
  const evolving = useMemo(() => events.filter((e) => e.current > 1 || e.versions.length > 1 || e.dualPublish.length > 0), [events]);
  const shown = filter === 'evolving' ? evolving : events;
  const blockers = result && !result.ok && result.status === 409 ? ((result.error?.details as { blockers?: Array<{ service: string }> } | undefined)?.blockers ?? []) : [];
  const legacy = blockers.some((b) => b.service === 'legacy-consumer');

  return (
    <CPanel
      id="ctl-versions"
      title="Event versions"
      icon="swap"
      lede="Services announce what happened as versioned events. When an event changes shape, old and new run side by side: the producer dual-publishes the old version while old consumers are upgraded, and the old version is retired only when none is left."
      foot={
        <p className="muted small">
          Live consumers are the replicas announcing themselves right now, with the versions each one binds. A consumer that reads only an older version is flagged: retiring that version would leave it with nothing to read.
        </p>
      }
    >
      <div className="ctl-filterbar">
        <FilterChips<Filter>
          label="Which events"
          value={filter}
          onChange={setFilter}
          options={[
            { id: 'evolving', label: 'More than one version', count: evolving.length },
            { id: 'all', label: 'Every event', count: events.length },
          ]}
        />
      </div>
      {q.data === undefined && q.error ? <PanelError error={q.error} onRetry={() => void q.reload()} what="The event catalogue" /> : null}
      {q.data === undefined && !q.error ? <div className="ctl-skel sm" aria-hidden="true" /> : null}
      {q.data !== undefined && q.error ? <p className="ctl-stale">Showing the last good data; reconnecting.</p> : null}
      {q.data ? (
        shown.length ? (
          <div className="table-wrap">
            <table className="dt ctl-vt">
              <thead>
                <tr>
                  <th scope="col">Event</th>
                  <th scope="col" className="r">
                    Current
                  </th>
                  <th scope="col">Versions and the live consumers that read them</th>
                  <th scope="col">Dual publishing</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {shown.map((e) => (
                  <Row key={e.type} row={e} admin={isAdmin} onDone={() => void q.reload()} setResult={setResult} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">Every event type is still on its first version, so there is nothing to migrate. Switch to every event to see the catalogue.</p>
        )
      ) : null}

      {result ? (
        <div className="ctl-vres">
          <OpResult r={result} title={`${result.title} → ${result.type}`} />
          {blockers.length ? (
            <div className="ctl-blockers" role="note">
              <b>Why it was refused.</b> {blockers.length === 1 ? 'One live consumer' : `${blockers.length} live consumers`} can read this version but nothing newer, so removing it would strand {blockers.length === 1 ? 'it' : 'them'}. Upgrade or stop {blockers.length === 1 ? 'it' : 'them'}, then retry.
              {legacy ? (
                <>
                  {' '}
                  The legacy consumer is a fixture that plays an old build; stop it to clear the blocker:
                  <Cmd text="docker compose stop legacy-consumer" />
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {!isAdmin ? <p className="muted small">Starting and stopping dual publishing, and retiring a version, are for the platform admin.</p> : null}
    </CPanel>
  );
}

