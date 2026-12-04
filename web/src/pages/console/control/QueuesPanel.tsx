/* Queues: backlog, in-flight, retry tiers and dead letters of every platform queue, how fast they fill and drain, who consumes them, and the dead-letter drawer. */
import { useMemo, useState } from 'react';
import { fmtCount, fmtStamp, plural } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { Btn } from '../../../ui/comp';
import { Drawer, useAsk } from '../../../ui/dialog';
import { useControl } from './data';
import { QUEUE_META, consumerOf, mainQueueOf, queueMeta } from './queues-meta';
import type { QueueMeta } from './queues-meta';
import { stageById } from './stages';
import { jumpTo } from './StatusBar';
import type { DlqMessage } from './types';
import type { OpsResult } from './data';
import { CPanel, FilterChips, JsonView, Legend, OpResult, PanelError, Tag } from './widgets';

interface Row {
  name: string;
  meta?: QueueMeta;
  ready: number;
  unacked: number;
  retry: number;
  dead: number;
  pub: number;
  del: number;
  consumers: number;
  backlog: number;
}
type View = 'depth' | 'consumers';
type Filter = 'all' | 'busy' | 'problems';

const rate = (x: number): string => (x < 0.05 ? '·' : x >= 100 ? String(Math.round(x)) : x.toFixed(1));
const dim = (n: number): string => (n === 0 ? '0' : fmtCount(n));

function drain(r: Row): { text: string; tone?: 'bad' | 'warn' } {
  if (r.backlog === 0) return { text: '—' };
  if (r.consumers === 0) return { text: 'no consumer', tone: 'bad' };
  const net = r.del - r.pub;
  if (net <= 0.05) return { text: 'not draining', tone: 'warn' };
  const s = r.backlog / net;
  if (s < 90) return { text: `${Math.max(1, Math.round(s))} s` };
  if (s < 5400) return { text: `${Math.round(s / 60)} min` };
  const h = Math.floor(s / 3600);
  return { text: `${h} h ${Math.round((s % 3600) / 60)} min` };
}

/** what a redrive would send again: the message types and the errors that put them here, from the messages peeked at */
function previewOf(messages: DlqMessage[]): { types: [string, number][]; errors: [string, number][] } {
  const tally = (key: (m: DlqMessage) => string): [string, number][] => {
    const by = new Map<string, number>();
    for (const m of messages) by.set(key(m), (by.get(key(m)) ?? 0) + 1);
    return [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  };
  return {
    types: tally((m) => String(((m.body ?? {}) as Record<string, unknown>).type ?? 'message')),
    errors: tally((m) => String(m.headers['x-error'] ?? 'no error recorded').slice(0, 110)),
  };
}

/* ------------------------------------------------------------------ dead-letter drawer */
function DlqDrawer({ queue, count, onClose }: { queue: string; count: number; onClose: () => void }) {
  const { isAdmin, perform, refreshAll } = useControl();
  const ask = useAsk();
  const q = useApi<{ queue: string; messages: DlqMessage[] }>(isAdmin ? `/api/v1/ops/dlq/${encodeURIComponent(queue)}?limit=20` : null);
  const [res, setRes] = useState<(OpsResult<unknown> & { title: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const messages = q.data?.messages ?? [];
  const meta = queueMeta(queue);
  const total = Math.max(count, messages.length);

  const redrive = async (max: number, label: string) => {
    const preview = previewOf(messages);
    const a = await ask({
      title: `${label} from ${queue}.dlq?`,
      confirmLabel: label,
      body: (
        <>
          {max === 1 ? 'The first dead message' : `Up to ${fmtCount(max)} dead messages`} will be taken out of <code>{queue}.dlq</code> and published to <code>{queue}</code> again with their attempt counter cleared, so they get a fresh set of retries. This only helps if whatever made them fail has been fixed; otherwise they fail the same way and come back here.
          {preview.types.length ? (
            <>
              <br />
              <br />
              <b>What would be sent again</b> ({max === 1 ? 'the oldest message' : messages.length < max ? `the first ${messages.length} of ${fmtCount(max)} are known to this page` : 'as peeked at just now'}):{' '}
              {preview.types.map(([t, n]) => `${t} × ${n}`).join(', ')}.
              <br />
              <b>Why they are here:</b> {preview.errors.map(([e, n]) => `${e}${preview.errors.length > 1 || n > 1 ? ` (× ${n})` : ''}`).join('; ')}.
            </>
          ) : null}
        </>
      ),
      input: { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    setBusy(true);
    const r = await perform<{ queue: string; redriven: number }>({ target: `${queue}.dlq`, action: label, reason: a.value || undefined, method: 'POST', path: `/api/v1/ops/dlq/${encodeURIComponent(queue)}/redrive`, body: { max }, summary: (d) => `${d.redriven} message(s) moved back to ${d.queue}` });
    setRes({ ...r, title: label });
    setBusy(false);
    void q.reload();
    refreshAll();
  };

  return (
    <Drawer open onClose={onClose} title={`Dead letters of ${queue}`}>
      <div className="ctl-dlq">
        <p className="muted">
          {meta?.what ? `${meta.what} ` : ''}A message lands here after every retry failed, or at once if it can never succeed (a bad shape, an unknown version). Looking does not remove anything.
        </p>
        {!isAdmin ? <p className="ctl-restricted">Reading and redriving dead letters is for the platform admin.</p> : null}
        {q.data === undefined && q.error ? <PanelError error={q.error} onRetry={() => void q.reload()} what="The dead letters" /> : null}
        {q.data === undefined && !q.error && isAdmin ? <p className="muted">Reading the dead letters…</p> : null}
        {q.data ? (
          <>
            <p>
              <b>{plural(count, 'dead letter')}</b> in this queue{count > messages.length ? `; the first ${messages.length} are shown` : ''}.
            </p>
            <ul className="ctl-dl">
              {messages.map((m, i) => {
                const body = (m.body ?? {}) as Record<string, any>;
                return (
                  <li key={i}>
                    <div className="top">
                      <span className="mono">{String(body.type ?? 'message')}</span>
                      <span className="mono muted">{body.occurredAt ? fmtStamp(String(body.occurredAt), true) : ''}</span>
                      <span className="mono muted">attempt {String(m.headers['x-attempt'] ?? '?')}</span>
                    </div>
                    <div className="err mono">{String(m.headers['x-error'] ?? 'no error recorded')}</div>
                    {body.traceId ? <div className="muted small mono">trace {String(body.traceId)}</div> : null}
                    <details>
                      <summary>Message and headers</summary>
                      <JsonView value={{ headers: m.headers, body: m.body }} maxHeight={220} />
                    </details>
                  </li>
                );
              })}
            </ul>
            <div className="ctl-dlq-act">
              {total > 1 ? (
                <Btn variant="outline" size="sm" disabled={!isAdmin || busy || !messages.length} onClick={() => void redrive(1, 'Redrive one message')}>
                  Redrive one message
                </Btn>
              ) : null}
              <Btn size="sm" disabled={!isAdmin || busy || !messages.length} onClick={() => void redrive(total, total === 1 ? 'Redrive this message' : `Redrive all ${fmtCount(total)}`)}>
                {total === 1 ? 'Redrive this message' : `Redrive all ${fmtCount(total)}`}
              </Btn>
            </div>
          </>
        ) : null}
        {res ? <OpResult r={res} title={res.title} /> : null}
      </div>
    </Drawer>
  );
}

/* ------------------------------------------------------------------ the panel */
export default function QueuesPanel() {
  const { queues, consumers, focus, setFocus, select, isAdmin } = useControl();
  const [view, setView] = useState<View>('depth');
  const [filter, setFilter] = useState<Filter>('all');
  const [dlq, setDlq] = useState<string | null>(null);
  const def = stageById(focus);

  const rows = useMemo<Row[]>(() => {
    const list = queues.data?.queues ?? [];
    if (!list.length) return [];
    const by = new Map(list.map((x) => [x.name, x]));
    const retryOf = new Map<string, number>();
    for (const x of list) if (x.kind === 'retry') retryOf.set(mainQueueOf(x.name), (retryOf.get(mainQueueOf(x.name)) ?? 0) + x.ready + x.unacked);
    const names = [...QUEUE_META.map((m) => m.name).filter((n) => by.has(n)), ...list.filter((x) => x.kind === 'main' && !queueMeta(x.name)).map((x) => x.name)];
    return names.map((name) => {
      const m = by.get(name)!;
      const d = by.get(`${name}.dlq`);
      return { name, meta: queueMeta(name), ready: m.ready, unacked: m.unacked, retry: retryOf.get(name) ?? 0, dead: (d?.ready ?? 0) + (d?.unacked ?? 0), pub: m.publishRate, del: m.deliverRate, consumers: m.consumers, backlog: m.ready + m.unacked };
    });
  }, [queues.data]);

  const busy = (r: Row) => r.backlog > 0 || r.retry > 0 || r.dead > 0 || r.pub >= 0.05 || r.del >= 0.05;
  const problem = (r: Row) => r.dead > 0 || (r.backlog > 0 && r.consumers === 0);
  const shown = rows.filter((r) => (filter === 'all' ? true : filter === 'busy' ? busy(r) : problem(r)) && (!def || r.meta?.stage === def.id));
  const max = Math.max(10, ...rows.map((r) => r.backlog + r.retry + r.dead));
  const len = (n: number): number => (n <= 0 ? 0 : Math.max(2.5, (Math.log10(1 + n) / Math.log10(1 + max)) * 100));
  const totals = queues.data?.totals;

  return (
    <CPanel
      id="ctl-queues"
      title="Queues"
      icon="layers"
      lede="Work waits in queues, so a slow or dead worker never loses it. Backlog, retry tiers and dead letters of every queue, refreshed every 3 seconds."
      actions={
        <>
          {totals ? (
            <span className="ctl-count">
              <b>{fmtCount(totals.backlog)}</b> queued
              {totals.retrying ? (
                <>
                  {' · '}
                  <b>{fmtCount(totals.retrying)}</b> retrying
                </>
              ) : null}
              {' · '}
              {totals.deadLettered ? <Tag tone="bad">{fmtCount(totals.deadLettered)} DEAD</Tag> : <span>0 dead</span>}
            </span>
          ) : null}
        </>
      }
      foot={
        view === 'depth' ? (
          <div className="ctl-qlegend">
            <ul className="ctl-legend" aria-label="Bar colours">
              <li>
                <i className="sw ready" /> <span>ready: waiting for a consumer</span>
              </li>
              <li>
                <i className="sw fly" /> <span>in flight: being worked on</span>
              </li>
              <li>
                <i className="sw retry" /> <span>retrying: failed once, waiting out a back-off (1 s, 5 s, 20 s, 1 min, 5 min)</span>
              </li>
              <li>
                <i className="sw dead" /> <span>dead: gave up after 8 attempts, kept for a person</span>
              </li>
            </ul>
            <p className="muted small">Bar length is logarithmic, so a queue of 5 stays visible next to a queue of 50,000. Rates are messages per second as RabbitMQ reports them; the drain time is an estimate from them. The API does not report the age of the oldest message.</p>
          </div>
        ) : (
          <Legend
            items={[
              { tone: 'ok', word: 'LIVE', means: 'one of the consumers RabbitMQ has attached to the queue' },
              { tone: 'warn', word: 'STALE', means: 'still listed, but no longer attached: a process that was killed (entries expire after 45 s)' },
            ]}
          />
        )
      }
    >
      <div className="ctl-filterbar">
        <FilterChips<View>
          label="Queue view"
          value={view}
          onChange={setView}
          options={[
            { id: 'depth', label: 'Depth and rates' },
            { id: 'consumers', label: 'Consumers' },
          ]}
        />
        {view === 'depth' ? (
          <FilterChips<Filter>
            label="Which queues"
            value={filter}
            onChange={setFilter}
            options={[
              { id: 'all', label: 'All', count: rows.length },
              { id: 'busy', label: 'Busy', count: rows.filter(busy).length },
              { id: 'problems', label: 'Problems', count: rows.filter(problem).length },
            ]}
          />
        ) : null}
        {def ? (
          <button type="button" className="ctl-focus" onClick={() => setFocus(null)}>
            {def.label} only <span aria-hidden="true">×</span>
            <span className="sr-only">Show every queue</span>
          </button>
        ) : null}
      </div>

      {queues.data === undefined && queues.error ? <PanelError error={queues.error} onRetry={() => void queues.reload()} what="The queue depths" /> : null}
      {queues.data === undefined && !queues.error ? <div className="ctl-skel" aria-hidden="true" /> : null}
      {queues.data !== undefined && queues.error ? <p className="ctl-stale">Showing the last good numbers; reconnecting.</p> : null}

      {rows.length ? (
        view === 'depth' ? (
          <div className="table-wrap ctl-qwrap">
            <table className="dt dense ctl-qt">
              <thead>
                <tr>
                  <th scope="col">Queue</th>
                  <th scope="col" aria-label="Backlog bar" />
                  <th scope="col" className="r">
                    Ready
                  </th>
                  <th scope="col" className="r">
                    In flight
                  </th>
                  <th scope="col" className="r">
                    Retry
                  </th>
                  <th scope="col" className="r">
                    Dead
                  </th>
                  <th scope="col" className="r" title="Messages published per second">
                    In/s
                  </th>
                  <th scope="col" className="r" title="Messages delivered to consumers per second">
                    Out/s
                  </th>
                  <th scope="col" className="r" title="Consumers attached according to RabbitMQ">
                    Cons.
                  </th>
                  <th scope="col" className="r">
                    Drains in
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const total = r.backlog + r.retry + r.dead;
                  const w = len(total);
                  const seg = (n: number) => (total ? `${(n / total) * w}%` : '0%');
                  const d = drain(r);
                  const cls = [problem(r) ? 'is-problem' : busy(r) ? 'is-busy' : '', def && r.meta?.stage === def.id ? 'is-rel' : ''].filter(Boolean).join(' ');
                  return (
                    <tr key={r.name} className={cls}>
                      <th scope="row" className="qn" title={`${r.meta?.what ?? r.name}${r.meta ? ` Owned by ${r.meta.owner}; prefetch ${r.meta.prefetch}${r.meta.priority ? '; priority queue' : ''}.` : ''}`}>
                        <span className="mono">{r.name}</span>
                      </th>
                      <td className="qb" aria-hidden="true">
                        <span className="ctl-bar2">
                          <i className="ready" style={{ width: seg(r.ready) }} />
                          <i className="fly" style={{ width: seg(r.unacked) }} />
                          <i className="retry" style={{ width: seg(r.retry) }} />
                          <i className="dead" style={{ width: seg(r.dead) }} />
                        </span>
                      </td>
                      <td className={`num r${r.ready ? ' v-ready' : ' z'}`}>{dim(r.ready)}</td>
                      <td className={`num r${r.unacked ? ' v-fly' : ' z'}`}>{dim(r.unacked)}</td>
                      <td className={`num r${r.retry ? ' v-retry' : ' z'}`}>{dim(r.retry)}</td>
                      <td className="num r">
                        {r.dead ? (
                          isAdmin ? (
                            <button type="button" className="ctl-dead" onClick={() => setDlq(r.name)} title="Peek at the dead letters and redrive them">
                              {fmtCount(r.dead)}
                            </button>
                          ) : (
                            <span className="v-dead">{fmtCount(r.dead)}</span>
                          )
                        ) : (
                          <span className="z">0</span>
                        )}
                      </td>
                      <td className="num r">{rate(r.pub)}</td>
                      <td className="num r">{rate(r.del)}</td>
                      <td className={`num r${r.consumers === 0 ? ' v-none' : ''}`}>{r.consumers}</td>
                      <td className={`num r${d.tone ? ` w-${d.tone}` : ''}`}>{d.text}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {shown.length === 0 ? <p className="muted ctl-pad">{filter === 'problems' ? 'No queue has a problem: every dead-letter queue is empty and every queue with work has a consumer.' : 'No queue matches this filter.'}</p> : null}
          </div>
        ) : (
          <div className="table-wrap ctl-qwrap">
            <table className="dt dense ctl-qt">
              <thead>
                <tr>
                  <th scope="col">Queue</th>
                  <th scope="col">Consumed by</th>
                  <th scope="col" className="r">
                    Consumers
                  </th>
                  <th scope="col">Replicas announcing</th>
                  <th scope="col" className="r">
                    Prefetch
                  </th>
                  <th scope="col" className="r">
                    In flight
                  </th>
                  <th scope="col" className="r" title="Messages waiting in the retry tiers: failed once and due to be delivered again">
                    Retrying
                  </th>
                </tr>
              </thead>
              <tbody>
                {QUEUE_META.filter((m) => rows.some((r) => r.name === m.name) && (!def || m.stage === def.id)).map((m) => {
                  const r = rows.find((x) => x.name === m.name)!;
                  const who = consumerOf(m);
                  // RabbitMQ knows at once how many consumers are attached; the newest announcements are those, older ones are ghosts of dead processes
                  const here = (consumers.data?.consumers ?? []).filter((c) => c.queue === m.name).sort((a, b) => b.at - a.at);
                  const live = here.slice(0, r.consumers);
                  const stale = here.slice(r.consumers);
                  return (
                    <tr key={m.name} className={r.consumers === 0 ? 'is-problem' : undefined}>
                      <th scope="row" className="qn" title={m.what}>
                        <span className="mono">{m.name}</span>
                      </th>
                      <td>
                        {m.name === 'q.legacy.cards' ? (
                          <span className="mono">legacy-consumer</span>
                        ) : (
                          <button
                            type="button"
                            className="linkbtn mono"
                            onClick={() => {
                              select(who);
                              jumpTo('ctl-services');
                            }}
                            title="Select it in the services panel"
                          >
                            {who}
                          </button>
                        )}
                      </td>
                      <td className={`num r${r.consumers === 0 ? ' v-none' : ''}`}>{r.consumers}</td>
                      <td className="small">
                        {live.length || stale.length ? (
                          <>
                            {live.map((c) => (
                              <span key={c.instance} className="ctl-rep">
                                <Tag tone="ok" glyph={false}>
                                  LIVE
                                </Tag>{' '}
                                <span className="mono">{c.instance}</span>
                              </span>
                            ))}
                            {stale.map((c) => (
                              <span key={c.instance} className="ctl-rep">
                                <Tag tone="warn" glyph={false}>
                                  STALE
                                </Tag>{' '}
                                <span className="mono">{c.instance}</span>
                              </span>
                            ))}
                          </>
                        ) : (
                          <span className="muted">{consumers.data ? 'none announcing' : '…'}</span>
                        )}
                      </td>
                      <td className="num r">{m.prefetch}</td>
                      <td className="num r">{dim(r.unacked)}</td>
                      <td className="num r">{dim(r.retry)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : null}

      {dlq ? <DlqDrawer queue={dlq} count={rows.find((r) => r.name === dlq)?.dead ?? 0} onClose={() => setDlq(null)} /> : null}
    </CPanel>
  );
}
