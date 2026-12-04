/* Event versions: how an announcement changes shape without breaking anyone. The producer publishes the old version next to the
   new one while old readers are upgraded; the old version is retired only when nobody still needs it. */
import { useMemo, useState } from 'react';
import { serviceLabel } from '../../../lib/labels';
import { useAsk } from '../../../ui/dialog';
import { useControl, useTimedApi } from './data';
import type { OpsResult } from './data';
import { Answer, Check, Cmd, Named, Note, Problem, Stale } from './parts';
import type { EventVersionRow, EventVersionsResp } from './types';

type Result = OpsResult<unknown> & { text: string };

/** readers of one version, one entry per service: how many copies run, and whether one of them reads nothing newer */
function readers(row: EventVersionRow, v: number): Array<{ service: string; copies: number; only: boolean }> {
  const out = new Map<string, { service: string; instances: Set<string>; only: boolean }>();
  for (const c of row.consumers.filter((x) => x.versions.includes(v))) {
    const e = out.get(c.service) ?? { service: c.service, instances: new Set<string>(), only: false };
    e.instances.add(c.instance);
    e.only ||= !c.versions.some((x) => x > v);
    out.set(c.service, e);
  }
  return [...out.values()].map((e) => ({ service: e.service, copies: e.instances.size, only: e.only }));
}
const Readers = ({ row, v }: { row: EventVersionRow; v: number }) => {
  const list = readers(row, v);
  if (!list.length) return <span className="muted">Nothing reads it right now</span>;
  return (
    <>
      {list.map((c) => (
        <div key={c.service}>
          {serviceLabel(c.service)}
          {c.copies > 1 ? <span className="muted"> ({c.copies} copies)</span> : null}
          {v < row.current && c.only ? <span className="ctl-warn"> reads only version {v}</span> : null}
        </div>
      ))}
    </>
  );
};

export default function EventVersions() {
  const { isAdmin, perform, refreshAll } = useControl();
  const ask = useAsk();
  const q = useTimedApi<EventVersionsResp>('/api/v1/ops/event-versions', 6000, 20_000);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [res, setRes] = useState<Result | null>(null);
  const events = q.data?.events ?? [];
  const evolving = useMemo(() => events.filter((e) => e.versions.length > 1 || e.dualPublish.length > 0), [events]);
  const shown = all ? events : evolving;
  const blockers = res && !res.ok && res.status === 409 ? ((res.error?.details as { blockers?: Array<{ service: string; versions: number[] }> } | undefined)?.blockers ?? []) : [];

  const setDual = async (row: EventVersionRow, v: number, on: boolean) => {
    const next = on ? [...new Set([...row.dualPublish, v])].sort() : row.dualPublish.filter((x) => x !== v);
    const a = await ask({
      title: `${on ? 'Publish' : 'Stop publishing'} version ${v} of this announcement?`,
      confirmLabel: on ? `Publish version ${v} too` : `Stop publishing version ${v}`,
      body: on ? (
        <>Besides the current version {row.current}, every announcement of this kind will also be published as version {v}, converted down from the current shape. Readers still on version {v} keep working while they are upgraded. This doubles the messages for this announcement.</>
      ) : (
        <>Version {v} is no longer published. Any live reader that only understands version {v} stops receiving it. This page does not check that for you; use “Retire” to be told who still depends on it.</>
      ),
      input: { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    setBusy(`${row.type}${v}`);
    const text = `Version ${v} is ${on ? 'now published next to' : 'no longer published next to'} version ${row.current}.`;
    const r = await perform({ target: 'Event versions', action: on ? 'Publish an older version too' : 'Stop publishing an older version', reason: a.value || undefined, method: 'POST', path: '/api/v1/ops/event-versions/dual-publish', body: { type: row.type, versions: next }, summary: () => text });
    setRes({ ...r, text });
    setBusy(null);
    void q.reload();
    refreshAll();
  };

  const retire = async (row: EventVersionRow, v: number) => {
    const a = await ask({
      title: `Retire version ${v}?`,
      confirmLabel: `Retire version ${v}`,
      tone: 'danger',
      body: <>This is the last step of a change: it stops publishing version {v} for good. The platform refuses while any live reader understands version {v} but nothing newer, and tells you which one.</>,
      input: { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    setBusy(`${row.type}${v}`);
    const text = `Version ${v} was retired.`;
    const r = await perform({ target: 'Event versions', action: 'Retire an old version', reason: a.value || undefined, method: 'POST', path: '/api/v1/ops/event-versions/retire', body: { type: row.type, version: v }, summary: () => text });
    setRes({ ...r, text });
    setBusy(null);
    void q.reload();
    refreshAll();
  };

  return (
    <section aria-labelledby="ctl-versions" className="ctl-stack">
      <div>
        <h2 id="ctl-versions">Event versions</h2>
        <p className="muted">Services announce what happened as versioned messages. When one changes shape, old and new run side by side: the announcing service publishes the old version too while old readers are upgraded, and the old version is retired only when nobody still needs it.</p>
        <Check checked={all} onChange={setAll}>
          Show every kind of announcement ({events.length}), not only those with more than one version
        </Check>
      </div>
      {q.data === undefined && q.error ? <Problem error={q.error} what="The list of announcements" onRetry={() => void q.reload()} /> : null}
      {q.data !== undefined && q.error ? <Stale /> : null}
      {q.data === undefined && !q.error ? <p className="muted">Reading the list… this can take a few seconds.</p> : null}
      {q.data ? (
        shown.length ? (
          <div className="table-wrap">
            <table className="dt">
              <thead>
                <tr>
                  <th scope="col">Announcement</th>
                  <th scope="col">Current version and its readers</th>
                  <th scope="col">Older version</th>
                  <th scope="col">Still published?</th>
                  <th scope="col">Read by</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {shown.flatMap((row) => {
                  const older = row.versions.filter((v) => v < row.current);
                  return (older.length ? older : [0]).map((v, i) => (
                    <tr key={`${row.type}-${v}`}>
                      {i === 0 ? (
                        <>
                          <th scope="row" rowSpan={Math.max(1, older.length)}>
                            <Named kind="event" id={row.type} />
                            <div className="muted small">from {serviceLabel(row.producer)}</div>
                          </th>
                          <td rowSpan={Math.max(1, older.length)}>
                            <b>Version {row.current}</b>
                            <div className="small">
                              <Readers row={row} v={row.current} />
                            </div>
                          </td>
                        </>
                      ) : null}
                      {v ? (
                        <>
                          <td>Version {v}</td>
                          <td className="nowrap">
                            <Check checked={row.dualPublish.includes(v)} onChange={(on) => void setDual(row, v, on)} disabled={!isAdmin || busy !== null}>
                              {row.dualPublish.includes(v) ? 'Published alongside' : 'Not published'}
                            </Check>
                          </td>
                          <td className="small">
                            <Readers row={row} v={v} />
                          </td>
                          <td className="r">
                            <button type="button" className="btn sm outline" disabled={!isAdmin || busy !== null} onClick={() => void retire(row, v)}>
                              Retire version {v}
                            </button>
                          </td>
                        </>
                      ) : (
                        <td colSpan={4} className="muted">
                          Only one version exists.
                        </td>
                      )}
                    </tr>
                  ));
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">Every announcement is still on its first version, so there is nothing to migrate. Show every kind to see the full list.</p>
        )
      ) : null}

      {res ? (
        res.ok ? (
          <Answer r={res} ok={res.text} />
        ) : (
          <Note level="bad" title="Not done.">
            <p>{res.error?.message}</p>
            {blockers.length ? (
              <>
                <ul className="ctl-list">
                  {blockers.map((b, i) => (
                    <li key={i}>
                      {serviceLabel(b.service)} reads only version {b.versions.join(', ')}.
                    </li>
                  ))}
                </ul>
                <p className="muted small">Upgrade or stop {blockers.length === 1 ? 'it' : 'them'}, then try again.</p>
                {blockers.some((b) => b.service === 'legacy-consumer') ? <Cmd text="docker compose stop legacy-consumer" /> : null}
              </>
            ) : null}
            <p className="muted small">Reference {res.traceId ?? res.status}</p>
          </Note>
        )
      ) : null}
      {!isAdmin ? <p className="muted small">Publishing an older version, and retiring one, are for the platform administrator.</p> : null}
    </section>
  );
}
