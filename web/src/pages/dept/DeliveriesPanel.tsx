import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../../lib/api';
import { useExam } from '../../lib/exam';
import { saveBlob } from '../../lib/download';
import { fmtDur } from '../../lib/format';
import { useAction, useNow, useStored } from '../../lib/hooks';
import type { Query } from '../../lib/hooks';
import { useTechnicalNames } from '../../lib/labels';
import { useToast } from '../../lib/toast';
import { Badge, Btn, CopyButton, Empty, ErrorNote, Field, Skeleton } from '../../ui/comp';
import { deliveryTag, explainDeliveryError, fmtWhen, plainError } from './types';
import type { Catchup, DeliveryRow, FeedEntry, ServerAddress } from './types';

/** How the Board delivers to the department's server, where it stands now, and how to catch up. */
export function DeliveriesPanel({ rows, address, catchup, entries, deptId, onChanged }: { rows: Query<DeliveryRow[]>; address: Query<ServerAddress>; catchup: Catchup | null; entries: readonly FeedEntry[]; deptId: string; onChanged: () => void }) {
  const now = useNow(15_000);
  const [tech] = useTechnicalNames();
  const { examId } = useExam();
  const list = rows.data;
  const behind = !!catchup && (catchup.waiting.length > 0 || catchup.dead.length > 0);
  const retryIn = catchup?.nextRetryAt ? (Date.parse(catchup.nextRetryAt) - now) / 1000 : null;

  const downloadMissed = () => {
    if (!catchup) return;
    const missed = entries.filter((e) => e.seq > catchup.ackSeq).map(({ seq, eventId, kind, revision, reason, createdAt, timestamp, signature, rawBody }) => ({ seq, eventId, kind, revision, reason, createdAt, timestamp, signature, rawBody }));
    saveBlob(new Blob([JSON.stringify({ afterSeq: catchup.ackSeq, entries: missed }, null, 2)], { type: 'application/json' }), `notifications-after-${catchup.ackSeq}.json`);
  };

  return (
    <div className="stack">
      <section className="stack-sm">
        <h3 className="sec">Delivery to your server</h3>
        <p role="status" style={{ margin: 0 }}>
          {!catchup ? (
            rows.error ? 'We cannot tell just now what your server has acknowledged.' : 'Checking what your server has acknowledged…'
          ) : catchup.headSeq === 0 ? (
            'Nothing has been sent yet. Delivery starts when the first revision is published.'
          ) : !behind ? (
            <>
              Your server has acknowledged {catchup.headSeq === 1 ? 'the notification' : `all ${catchup.headSeq} notifications`}.
            </>
          ) : (
            <>
              Your server has acknowledged notification {catchup.ackSeq} of {catchup.headSeq}.{' '}
              {catchup.waiting.length ? `${catchup.waiting.length === 1 ? 'One notification is' : `${catchup.waiting.length} notifications are`} waiting.` : null}
              {retryIn !== null ? ` The next automatic try is ${retryIn > 1 ? `in ${fmtDur(retryIn)}` : 'due now'}.` : null}
              {catchup.dead.length ? ` ${catchup.dead.length === 1 ? 'One notification has' : `${catchup.dead.length} notifications have`} stopped retrying after 72 hours.` : null}
            </>
          )}
        </p>
      </section>

      {!list ? (
        rows.error ? (
          <ErrorNote error={plainError(rows.error)} onRetry={() => void rows.reload()} title="We could not load your deliveries" />
        ) : (
          <Skeleton lines={5} h={22} />
        )
      ) : list.length === 0 ? (
        <Empty title="Nothing has been sent yet" icon="send">
          Each notification has one delivery line here, with its attempts and the reason for any failure.
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="dt dense">
            <caption className="sr-only">Delivery of each notification to your server</caption>
            <thead>
              <tr>
                <th className="r">No.</th>
                <th className="r">Revision</th>
                <th>State</th>
                <th className="r">Attempts</th>
                <th>First due</th>
                <th>Next try</th>
                <th>What went wrong</th>
                <th>Acknowledged</th>
              </tr>
            </thead>
            <tbody>
              {list.map((r) => {
                const tag = deliveryTag(r);
                const left = r.nextAttemptAt ? (Date.parse(r.nextAttemptAt) - now) / 1000 : null;
                const before = list.find((x) => x.seq < r.seq && x.state === 'PENDING');
                return (
                  <tr key={r.seq}>
                    <td className="num">{r.seq}</td>
                    <td className="num">{r.revision}</td>
                    <td>
                      <Badge tone={tag.tone}>{tag.text}</Badge>
                    </td>
                    <td className="num">{r.attempts}</td>
                    <td className="small">{r.firstDueAt ? fmtWhen(r.firstDueAt) : '—'}</td>
                    <td className="small">
                      {r.state !== 'PENDING' ? (
                        '—'
                      ) : before && r.attempts === 0 ? (
                        <span className="muted">After notification {before.seq} is delivered</span>
                      ) : r.nextAttemptAt ? (
                        <>
                          {fmtWhen(r.nextAttemptAt)}
                          <br />
                          <span className="muted">{left !== null && left > 1 ? `in ${fmtDur(left)}` : 'due now'}</span>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="small">
                      {r.state === 'DELIVERED' || !r.lastError ? (
                        '—'
                      ) : (
                        <>
                          {explainDeliveryError(r.lastError, r.lastStatus)}
                          {tech ? (
                            <>
                              <br />
                              <span className="mono muted">{r.lastError}</span>
                            </>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="small">{r.deliveredAt ? fmtWhen(r.deliveredAt) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {list && list.some((r) => r.state === 'DELIVERED' && r.attempts > 1) ? (
        <p className="muted small" style={{ margin: 0 }}>
          A notification with several attempts that is now delivered failed first and then caught up: your server was unreachable for a while, and nothing was lost.
        </p>
      ) : null}

      <div className="two-col">
        <section className="stack-sm">
          <h3 className="sec">How retries and catching up work</h3>
          <p style={{ margin: 0 }}>
            Your server acknowledges a notification by answering with a success code. Any other answer, or none in time, is a failed attempt. The Board tries again after <b>5 seconds, 30 seconds, 2 minutes, 10 minutes and 1 hour</b>, then <b>every 6 hours</b> for up to 72 hours.
            After that it stops retrying, but the notification stays in your list of notifications.
          </p>
          <p style={{ margin: 0 }}>
            Notifications are sent in order: a waiting notification holds back the next one. Your side should still ignore a notification it has already applied and apply them in numbered order.
          </p>
          <p style={{ margin: 0 }}>
            <b>Catching up.</b> A server that was down can ask for everything after the last notification it applied. Each one carries its own signature, so it is checked in the same way as one that was sent to you.
          </p>
          {behind && catchup && entries.some((e) => e.seq > catchup.ackSeq) ? (
            <div className="row">
              <Btn size="sm" variant="outline" icon="download" onClick={downloadMissed}>
                Download notifications after {catchup.ackSeq === 0 ? 'the start' : `notification ${catchup.ackSeq}`}
              </Btn>
            </div>
          ) : null}
          {tech && catchup ? (
            <div className="catch">
              <p className="small muted" style={{ margin: '0 0 4px' }}>
                Request that returns every notification after the last one applied:
              </p>
              <code className="mono">{`GET /api/v1/exams/${examId ?? ''}/departments/${deptId}/feed?afterSeq=${catchup.ackSeq}`}</code>
              <CopyButton text={`/api/v1/exams/${examId ?? ''}/departments/${deptId}/feed?afterSeq=${catchup.ackSeq}`} label="Copy path" />
            </div>
          ) : null}
        </section>

        <EndpointForm deptId={deptId} address={address} onSaved={onChanged} />
      </div>
    </div>
  );
}

function EndpointForm({ deptId, address, onSaved }: { deptId: string; address: Query<ServerAddress>; onSaved: () => void }) {
  const { examId } = useExam();
  const toast = useToast();
  const onFile = address.data?.webhookUrl ?? null;
  const [url, setUrl] = useState('');
  const [touched, setTouched] = useState(false);
  const [saved, setSaved] = useState(false);
  const [last, setLast] = useStored<{ url: string; at: number } | null>(`ph.dept.endpoint.${examId ?? ''}.${deptId}`, null);
  // the box starts with the address on file so a change is an edit, not a retype
  useEffect(() => {
    if (!touched && onFile) setUrl(onFile);
  }, [onFile, touched]);
  const save = useAction(async () => {
    const out = await api<{ webhookUrl?: string }>('/api/v1/departments/me/webhook', { method: 'PUT', body: { examId, url: url.trim() } });
    setLast({ url: out?.webhookUrl ?? url.trim(), at: Date.now() });
    return true as const;
  });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    if (await save.run()) {
      setSaved(true);
      setTouched(false);
      toast.ok('Address saved');
      void address.reload();
      onSaved();
      // the platform tries waiting notifications at its next tick, a second or two later
      window.setTimeout(onSaved, 2500);
    }
  };
  const unchanged = !url.trim() || url.trim() === onFile;
  return (
    <section className="stack-sm">
      <h3 className="sec">Where we send notifications</h3>
      <p style={{ margin: 0 }} role="status">
        {address.data ? (
          onFile ? (
            <>
              Address on file: <span className="mono">{onFile}</span>
            </>
          ) : (
            'No address is on file yet. Notifications wait until you add one.'
          )
        ) : address.error ? (
          'We cannot read the address on file just now.'
        ) : (
          'Reading the address on file…'
        )}
      </p>
      <form className="stack-sm" onSubmit={(e) => void submit(e)}>
        <Field label={onFile ? 'Change the address of your server' : 'Address of your server'} hint="An https address that the Board can reach. Saving replaces the address on file; notifications waiting out a retry delay are tried again at once." required>
          <input
            type="url"
            inputMode="url"
            placeholder="https://your-department.example/notifications"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setTouched(true);
              setSaved(false);
              save.clear();
            }}
            required
          />
        </Field>
        {save.error ? <ErrorNote error={plainError(save.error)} title="The address was not saved" /> : null}
        <div className="row">
          <Btn type="submit" busy={save.busy} disabled={unchanged}>
            Save address
          </Btn>
          {saved ? (
            <span className="small" role="status">
              Saved. Waiting notifications are being tried again now.
            </span>
          ) : null}
        </div>
        {last && !onFile && !address.data ? (
          <p className="muted small" style={{ margin: 0 }}>
            Last address saved from this browser: <span className="mono">{last.url}</span> ({fmtWhen(last.at)}).
          </p>
        ) : null}
      </form>
    </section>
  );
}
