import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../../lib/api';
import { useExam } from '../../lib/exam';
import { fmtDur } from '../../lib/format';
import { useAction, useNow } from '../../lib/hooks';
import type { Query } from '../../lib/hooks';
import { useToast } from '../../lib/toast';
import { Badge, Btn, Empty, ErrorNote, Field, Panel, Skeleton } from '../../ui/comp';
import { fmtWhen } from '../public/infokit';
import { deliveryTag } from './FeedPanel';
import type { Catchup, DeliveryRow } from './types';

const reasonOf = (e: string | null): string => (e === 'NO_WEBHOOK_URL' ? 'No endpoint address is set for your department' : (e ?? '—'));

export function DeliveriesPanel({ rows, catchup, deptId, onChanged }: { rows: Query<DeliveryRow[]>; catchup: Catchup | null; deptId: string; onChanged: () => void }) {
  const now = useNow(15_000);
  const list = rows.data;
  return (
    <div className="stack">
      <div className="deliver-rules">
        <p>
          Each notification is POSTed to your endpoint. A 2xx answer acknowledges it; any other answer, or none in time, is a failed attempt and is retried on the platform’s clock after <b>5 s, 30 s, 2 min, 10 min, 1 h</b>, then <b>every 6 h</b> for up to 72 hours. After that the delivery is marked stopped, but the notification stays in your feed.
        </p>
        <p className="muted">Notifications are delivered in sequence: seq N + 1 is not attempted while seq N is still waiting. Your side should still de-duplicate on the event id and order by seq.</p>
      </div>

      {!list ? (
        rows.error ? (
          <ErrorNote error={rows.error} onRetry={() => void rows.reload()} title="We could not load your deliveries" />
        ) : (
          <Skeleton lines={5} h={22} />
        )
      ) : list.length === 0 ? (
        <Empty title="Nothing has been sent yet" icon="send">
          Deliveries start when the first revision is published. Each notification in your feed has exactly one delivery row, listed here.
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="dt dense">
            <caption className="sr-only">Delivery of each notification to the department endpoint</caption>
            <thead>
              <tr>
                <th className="r">Seq</th>
                <th className="r">Revision</th>
                <th>State</th>
                <th className="r">Attempts</th>
                <th>First due</th>
                <th>Next retry</th>
                <th>Last answer</th>
                <th>Last error</th>
                <th>Acknowledged</th>
              </tr>
            </thead>
            <tbody>
              {list.map((r) => {
                const tag = deliveryTag(r);
                const left = r.nextAttemptAt ? (Date.parse(r.nextAttemptAt) - now) / 1000 : null;
                return (
                  <tr key={r.seq} className={r.state === 'PENDING' && r.attempts > 0 ? 'hl' : r.state === 'DEAD' ? 'bad' : ''}>
                    <td className="num">{r.seq}</td>
                    <td className="num">{r.revision}</td>
                    <td>
                      <Badge tone={tag.tone}>{tag.text}</Badge>
                    </td>
                    <td className="num">{r.attempts}</td>
                    <td className="small">{fmtWhen(r.firstDueAt)}</td>
                    <td className="small">
                      {r.state === 'PENDING' && r.nextAttemptAt ? (
                        <>
                          {fmtWhen(r.nextAttemptAt)}
                          <br />
                          <span className="muted">{left !== null && left > 1 ? `in ${fmtDur(left)}` : 'due now'}</span>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="mono">{r.lastStatus ?? '—'}</td>
                    <td className="small">{r.state === 'DELIVERED' ? '—' : reasonOf(r.lastError)}</td>
                    <td className="small">{r.deliveredAt ? fmtWhen(r.deliveredAt) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {list && list.some((r) => r.state === 'DELIVERED' && r.attempts > 1) ? (
        <p className="muted small">A delivery that shows several attempts but is now acknowledged failed first and then caught up: your endpoint was unreachable for a while, and nothing was lost.</p>
      ) : null}
      {catchup && catchup.dead.length ? (
        <p className="muted small">A stopped delivery is not lost: pull it from the feed and apply it. The Board’s administrator can revive stopped deliveries once your endpoint is repaired.</p>
      ) : null}

      <EndpointForm deptId={deptId} onSaved={onChanged} />
    </div>
  );
}

function EndpointForm({ deptId, onSaved }: { deptId: string; onSaved: () => void }) {
  const { examId } = useExam();
  const toast = useToast();
  const [url, setUrl] = useState('');
  const [saved, setSaved] = useState(false);
  const save = useAction(async () => {
    await api('/api/v1/departments/me/webhook', { method: 'PUT', body: { examId, url: url.trim() } });
    return true as const;
  });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    if (await save.run()) {
      setSaved(true);
      toast.ok('Endpoint saved');
      onSaved();
    }
  };
  const failed = save.error ? (save.error instanceof Error ? save.error.message : String(save.error)) : null;
  return (
    <Panel title="Delivery endpoint" icon="link" dense>
      <form className="form" onSubmit={(e) => void submit(e)}>
        <Field label={`Address that receives notifications for ${deptId}`} hint="https:// in production. Saving replaces the address on file, and notifications waiting out a retry delay are tried again at once. The portal does not show the current address back." error={failed}>
          <input
            type="url"
            inputMode="url"
            placeholder="https://your-department.example/hooks/parikshahub"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setSaved(false);
            }}
            required
          />
        </Field>
        <div className="row">
          <Btn type="submit" busy={save.busy} disabled={!url.trim()}>
            Save endpoint
          </Btn>
          {saved ? (
            <span className="small" role="status" style={{ color: 'var(--green-700)', fontWeight: 600 }}>
              Saved. Waiting notifications are being retried now.
            </span>
          ) : null}
        </div>
      </form>
    </Panel>
  );
}
