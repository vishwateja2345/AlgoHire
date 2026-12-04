/* Work queues: what is waiting, being processed, waiting to retry and failed, for every kind of work the platform does. */
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { fmtCount, fmtStamp, plural } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { eventLabel } from '../../../lib/labels';
import { Drawer, useAsk } from '../../../ui/dialog';
import { useControl } from './data';
import type { OpsResult } from './data';
import { Answer, Check, Json, Named, Problem, Stale, levelClass } from './parts';
import { QUEUE_META, mainQueueOf, queueMeta } from './queues-meta';
import { STAGES } from './stages';
import type { DlqMessage } from './types';

interface Row {
  name: string;
  stage: string;
  ready: number;
  unacked: number;
  retry: number;
  failed: number;
  consumers: number;
}

/** what a retry would send again, from the messages looked at: kinds of message and the reasons they failed */
function previewOf(messages: DlqMessage[]): { kinds: string; why: string } {
  const tally = (key: (m: DlqMessage) => string): string => {
    const by = new Map<string, number>();
    for (const m of messages) by.set(key(m), (by.get(key(m)) ?? 0) + 1);
    return [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} (${n})`).join('; ');
  };
  return { kinds: tally((m) => eventLabel(String(((m.body ?? {}) as Record<string, unknown>).type ?? 'message'))), why: tally((m) => String(m.headers['x-error'] ?? 'no reason recorded').slice(0, 110)) };
}

function FailedMessages({ queue, count, onClose }: { queue: string; count: number; onClose: () => void }) {
  const { isAdmin, perform, refreshAll } = useControl();
  const ask = useAsk();
  const q = useApi<{ queue: string; messages: DlqMessage[] }>(isAdmin ? `/api/v1/ops/dlq/${encodeURIComponent(queue)}?limit=20` : null);
  const [res, setRes] = useState<(OpsResult<{ redriven: number }> & { text: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const messages = q.data?.messages ?? [];
  const batch = Math.min(count, 100_000);
  const batchLabel = count === 1 ? 'Retry this message' : `Retry ${fmtCount(batch)} messages`;

  const retry = async (max: number, label: string) => {
    const p = previewOf(messages);
    const a = await ask({
      title: `${label}?`,
      confirmLabel: label,
      body: (
        <>
          {max === 1 ? 'The oldest failed message' : `Up to ${fmtCount(max)} failed messages`} will be taken out of the failed list and put back to be handled again, with a fresh set of retries. This only helps if whatever made them fail has been fixed; otherwise they fail the same way and come back here.
          {p.kinds ? (
            <>
              <br />
              <br />
              <b>Would be sent again:</b> {p.kinds}.<br />
              <b>Why they failed:</b> {p.why}.
            </>
          ) : null}
        </>
      ),
      input: { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    setBusy(true);
    const r = await perform<{ queue: string; redriven: number }>({ target: 'Failed messages', action: label, reason: a.value || undefined, method: 'POST', path: `/api/v1/ops/dlq/${encodeURIComponent(queue)}/redrive`, body: { max }, summary: (d) => `${plural(d.redriven, 'message')} put back to be handled again` });
    setRes({ ...r, text: `${plural(r.data?.redriven ?? 0, 'message')} put back to be handled again.` });
    setBusy(false);
    void q.reload();
    refreshAll();
  };

  return (
    <Drawer open onClose={onClose} title={<>Failed messages: <Named kind="queue" id={queue} /></>}>
      <div className="ctl-stack">
        <p className="muted">A message is set aside here after every retry failed, or at once if it can never succeed (an unreadable message, an unknown version). Looking does not remove anything.</p>
        {!isAdmin ? <p>Reading and retrying failed messages is for the platform administrator.</p> : null}
        {q.data === undefined && q.error ? <Problem error={q.error} what="The failed messages" onRetry={() => void q.reload()} /> : null}
        {q.data === undefined && !q.error && isAdmin ? <p className="muted">Reading the failed messages…</p> : null}
        {q.data ? (
          <>
            <p>
              <b>{plural(count, 'failed message')}</b>
              {count > messages.length ? `; the first ${messages.length} are shown` : ''}.
            </p>
            <ul className="ctl-fails">
              {messages.map((m, i) => {
                const body = (m.body ?? {}) as Record<string, unknown>;
                return (
                  <li key={i}>
                    <b>{eventLabel(String(body.type ?? 'message'))}</b> <span className="muted">{body.occurredAt ? fmtStamp(String(body.occurredAt), true) : ''} · attempt {String(m.headers['x-attempt'] ?? '?')}</span>
                    <div className="ctl-bad">Why it failed: {String(m.headers['x-error'] ?? 'no reason recorded')}</div>
                    <details className="ctl-disc">
                      <summary>Details</summary>
                      <Json value={{ headers: m.headers, body: m.body }} label="Failed message" />
                    </details>
                  </li>
                );
              })}
            </ul>
            <div className="ctl-actions">
              {count > 1 ? (
                <button type="button" className="btn sm outline" disabled={busy || !messages.length} onClick={() => void retry(1, 'Retry one message')}>
                  Retry one message
                </button>
              ) : null}
              {batch > 0 ? <button type="button" className="btn sm" disabled={busy || !messages.length} onClick={() => void retry(batch, batchLabel)}>{batchLabel}</button> : null}
            </div>
          </>
        ) : null}
        <Answer r={res} ok={res?.text ?? ''} />
      </div>
    </Drawer>
  );
}

export default function WorkQueues() {
  const { queues, isAdmin } = useControl();
  const [params, setParams] = useSearchParams();
  const selected = params.get('queue');
  const [showIdle, setShowIdle] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  const rows = useMemo<Row[]>(() => {
    const list = queues.data?.queues ?? [];
    const by = new Map(list.map((x) => [x.name, x]));
    const retries = new Map<string, number>();
    for (const x of list) {
      if (x.kind !== 'retry') continue;
      const key = mainQueueOf(x.name);
      retries.set(key, (retries.get(key) ?? 0) + x.ready + x.unacked);
    }
    const names = [...QUEUE_META.map((m) => m.name).filter((n) => by.has(n)), ...list.filter((x) => x.kind === 'main' && !queueMeta(x.name)).map((x) => x.name)];
    return names.map((name) => {
      const m = by.get(name)!;
      const d = by.get(`${name}.dlq`);
      const stage = queueMeta(name)?.stage ?? null;
      return { name, stage: stage ?? 'other', ready: m.ready, unacked: m.unacked, retry: retries.get(name) ?? 0, failed: (d?.ready ?? 0) + (d?.unacked ?? 0), consumers: m.consumers };
    });
  }, [queues.data]);

  const shown = rows.filter((r) => selected ? r.name === selected : showIdle || r.ready + r.unacked + r.retry + r.failed > 0);
  const idle = rows.length - rows.filter((r) => r.ready + r.unacked + r.retry + r.failed > 0).length;
  const groups = [...STAGES.map((s) => ({ id: s.id as string, title: s.label })), { id: 'other', title: 'History and lookup' }].map((g) => ({ ...g, rows: shown.filter((r) => r.stage === g.id) })).filter((g) => g.rows.length);
  const totals = queues.data?.totals;
  const z = (n: number) => (n === 0 ? <span className="ctl-zero">0</span> : fmtCount(n));

  return (
    <section aria-labelledby="ctl-queues" className="ctl-stack">
      <div>
        <h2 id="ctl-queues">Work queues</h2>
        <p className="muted">Messages waiting for a worker, in progress, retrying or set aside after failure.</p>
        {totals ? (
          <p>
            <b className="num">{fmtCount(totals.backlog)}</b> waiting or in progress · <b className="num">{fmtCount(totals.retrying)}</b> retrying ·{' '}
            <b className={`num ${totals.deadLettered ? 'ctl-bad' : ''}`}>{fmtCount(totals.deadLettered)}</b> failed
          </p>
        ) : null}
        {selected ? <button className="btn sm outline" type="button" onClick={() => setParams((p) => { const next = new URLSearchParams(p); next.delete('queue'); return next; })}>Show all queues</button> :
          rows.length ? <Check checked={showIdle} onChange={setShowIdle}>Include idle queues ({idle})</Check> : null}
      </div>
      {queues.data === undefined && queues.error ? <Problem error={queues.error} what="The work queues" onRetry={() => void queues.reload()} /> : null}
      {queues.data !== undefined && queues.error ? <Stale /> : null}
      {queues.data === undefined && !queues.error ? <p className="muted">Reading the work queues…</p> : null}

      {rows.length ? (
        <div className="table-wrap">
          <table className="dt dense">
            <thead>
              <tr>
                <th scope="col">Work</th>
                <th scope="col" className="r">
                  Waiting
                </th>
                <th scope="col" className="r">
                  Being processed
                </th>
                <th scope="col" className="r">
                  Waiting to retry
                </th>
                <th scope="col" className="r">
                  Failed
                </th>
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={g.id}>
                <tr className="grp">
                  <th colSpan={5} scope="colgroup">
                    {g.title}
                  </th>
                </tr>
                {g.rows.map((r) => (
                  <tr key={r.name}>
                    <th scope="row">
                      <Named kind="queue" id={r.name} />
                      {r.ready + r.unacked > 0 && r.consumers === 0 ? <div className="ctl-bad small">Nothing is processing this</div> : null}
                    </th>
                    <td className="num r">{z(r.ready)}</td>
                    <td className="num r">{z(r.unacked)}</td>
                    <td className="num r">{z(r.retry)}</td>
                    <td className="num r">
                      {r.failed ? (
                        <>
                          <b className={levelClass('bad')}>{fmtCount(r.failed)}</b>{' '}
                          {isAdmin ? (
                            <button type="button" className="btn sm outline" onClick={() => setOpen(r.name)}>
                              Failed messages
                            </button>
                          ) : null}
                        </>
                      ) : (
                        z(0)
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
          {shown.length === 0 ? <p className="muted ctl-pad">{selected ? 'This queue is absent from the latest broker inventory.' : 'All reported queues are idle.'}</p> : null}
        </div>
      ) : null}
      {queues.data && rows.length === 0 ? <p className="muted">The broker reported no platform queues.</p> : null}
      {open ? <FailedMessages queue={open} count={rows.find((r) => r.name === open)?.failed ?? 0} onClose={() => setOpen(null)} /> : null}
    </section>
  );
}
