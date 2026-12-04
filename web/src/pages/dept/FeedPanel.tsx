import { useId, useMemo, useState } from 'react';
import { ApiError } from '../../lib/api';
import { fmtHms } from '../../lib/format';
import type { Query } from '../../lib/hooks';
import { Badge, Btn, CopyButton, Empty, ErrorNote, Skeleton } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { fmtWhen } from '../public/infokit';
import { kindLabel, summarise } from './types';
import type { FeedDoc, FeedEntry } from './types';

export function deliveryTag(d: FeedEntry['delivery'] | { state: string; attempts: number }): { tone: 'ok' | 'warn' | 'bad'; text: string } {
  if (d.state === 'DELIVERED') return { tone: 'ok', text: 'Delivered' };
  if (d.state === 'DEAD') return { tone: 'bad', text: 'Stopped retrying' };
  return { tone: 'warn', text: d.attempts > 0 ? 'Retrying' : 'Waiting' };
}

/** Every notification the platform made for the department, in sequence, exactly as they are signed and POSTed to its endpoint. */
export function FeedPanel({ feed, onVerify }: { feed: Query<FeedDoc>; onVerify: (e: FeedEntry) => void }) {
  const [only, setOnly] = useState<'all' | 'waiting'>('all');
  const data = feed.data;
  if (!data) {
    if (feed.error instanceof ApiError && feed.error.status === 404) {
      return (
        <Empty title="Your department is not registered for this exam" icon="building">
          The Board has to register your department and its posts before notifications can be made. Ask the helpdesk to check the registration.
        </Empty>
      );
    }
    if (feed.error) return <ErrorNote error={feed.error} onRetry={() => void feed.reload()} title="We could not load your notifications" />;
    return <Skeleton lines={6} h={22} />;
  }

  const seqs = new Set(data.entries.map((e) => e.seq));
  const missing = Array.from({ length: data.headSeq }, (_, i) => i + 1).filter((s) => !seqs.has(s));
  const open = data.entries.filter((e) => e.delivery.state !== 'DELIVERED').length;
  const shown = [...data.entries].reverse().filter((e) => only === 'all' || e.delivery.state !== 'DELIVERED');

  if (data.entries.length === 0) {
    return (
      <Empty title="No notifications yet" icon="bell">
        A notification is made for your department at the moment each revision is published, also when your own list does not change. Nothing exists before the first publication.
      </Empty>
    );
  }

  return (
    <div className="stack">
      <div className="feed-bar">
        <p className="grow" style={{ margin: 0 }} role="status">
          <b>
            {data.entries.length} {data.entries.length === 1 ? 'notification' : 'notifications'}
          </b>
          {' · '}
          {missing.length === 0 ? (
            <span>
              sequence 1 to {data.headSeq}, no gaps <Icon name="check" size={14} stroke={2.4} style={{ verticalAlign: '-2px', color: 'var(--green-600)' }} />
            </span>
          ) : (
            <span style={{ color: 'var(--red-700)', fontWeight: 600 }}>gap: seq {missing.join(', ')} missing from this copy; pull again from afterSeq={Math.max(0, (missing[0] ?? 1) - 1)}</span>
          )}
          {data.hasMore ? ' · more entries follow (this page shows the first 500)' : null}
        </p>
        <div className="seg-toggle" role="group" aria-label="Show">
          <button type="button" aria-pressed={only === 'all'} onClick={() => setOnly('all')}>
            All
          </button>
          <button type="button" aria-pressed={only === 'waiting'} onClick={() => setOnly('waiting')}>
            Not yet acknowledged{open ? ` (${open})` : ''}
          </button>
        </div>
        <Btn size="sm" variant="ghost" icon="refresh" onClick={() => void feed.reload()} busy={feed.refreshing}>
          Pull again
        </Btn>
      </div>

      {shown.length === 0 ? (
        <p className="muted">Your endpoint has acknowledged every notification.</p>
      ) : (
        <ol className="feed" aria-label="Notifications, newest first">
          {shown.map((e) => (
            <FeedItem key={e.seq} e={e} onVerify={onVerify} />
          ))}
        </ol>
      )}

      <p className="muted small">
        Pulled copies are signed again at the moment you pull them, so their timestamp is the time of this request; the copies POSTed to your endpoint carry the time of each attempt. The body, the event id and the sequence number are the same either way.
      </p>
    </div>
  );
}

function FeedItem({ e, onVerify }: { e: FeedEntry; onVerify: (e: FeedEntry) => void }) {
  const [open, setOpen] = useState(false);
  const [exact, setExact] = useState(false);
  const id = useId();
  const tag = deliveryTag(e.delivery);
  const pretty = useMemo(() => {
    try {
      return JSON.stringify(JSON.parse(e.rawBody), null, 2);
    } catch {
      return e.rawBody;
    }
  }, [e.rawBody]);
  const headers: Array<[string, string]> = [
    ['x-ph-event-id', e.eventId],
    ['x-ph-seq', String(e.seq)],
    ['x-ph-timestamp', e.timestamp !== null ? String(e.timestamp) : ''],
    ['x-ph-signature', e.signature ?? ''],
  ];
  return (
    <li className={`feed-item ${e.delivery.state === 'DELIVERED' ? '' : 'open-item'}`}>
      <div className="seqbox" aria-hidden="true">
        <small>seq</small>
        <b>{e.seq}</b>
      </div>
      <div className="grow">
        <div className="row" style={{ gap: 8 }}>
          <Badge tone={e.kind === 'SELECTION_LIST' ? 'info' : 'solid'}>{kindLabel(e.kind)}</Badge>
          <b>Revision {e.revision}</b>
          <span className="muted small">published {fmtWhen(e.body.publishedAt || e.createdAt)}</span>
          <Badge tone={tag.tone}>{tag.text}</Badge>
        </div>
        <p className="feed-summary">{summarise(e.body)}</p>
        {e.reason && e.revision > 1 ? (
          <p className="muted small" style={{ margin: '0 0 6px' }}>
            Reason given: {e.reason}
          </p>
        ) : null}
        <p className="muted small" style={{ margin: 0 }}>
          {e.delivery.state === 'DELIVERED'
            ? `Acknowledged ${fmtWhen(e.delivery.deliveredAt)}${e.delivery.attempts > 1 ? ` on attempt ${e.delivery.attempts}` : ''}.`
            : e.delivery.lastError
              ? `Last attempt failed: ${e.delivery.lastError}${e.delivery.attempts ? ` (${e.delivery.attempts} ${e.delivery.attempts === 1 ? 'attempt' : 'attempts'} so far)` : ''}.`
              : 'No attempt has been made yet.'}
        </p>
        <div className="row feed-actions">
          <button type="button" className="disclose" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={16} /> Raw notification and signature headers
          </button>
          <Btn size="sm" variant="outline" icon="shield-check" onClick={() => onVerify(e)}>
            Verify this notification
          </Btn>
        </div>
        {open ? (
          <div id={id} className="raw">
            <h4>Headers sent with this notification</h4>
            <dl className="hdrs">
              {headers.map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd className="mono">
                    {v || '—'}
                    {v ? <CopyButton text={v} /> : null}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="spread" style={{ margin: '12px 0 6px' }}>
              <h4 style={{ margin: 0 }}>Body</h4>
              <div className="row">
                <div className="seg-toggle" role="group" aria-label="Body view">
                  <button type="button" aria-pressed={!exact} onClick={() => setExact(false)}>
                    Formatted
                  </button>
                  <button type="button" aria-pressed={exact} onClick={() => setExact(true)}>
                    Exact bytes
                  </button>
                </div>
                <CopyButton text={e.rawBody} label="Copy exact body" />
              </div>
            </div>
            <pre className="json" tabIndex={0} aria-label={`Notification ${e.seq} body`}>
              {exact ? e.rawBody : pretty}
            </pre>
            <p className="muted small" style={{ margin: '6px 0 0' }}>
              The signature covers the exact bytes ({new TextEncoder().encode(e.rawBody).length.toLocaleString('en-IN')} bytes), not the formatted view. Copy the exact body to verify it.
              {e.timestamp !== null ? ` Signed ${fmtHms(e.timestamp * 1000)} IST.` : ''}
            </p>
          </div>
        ) : null}
      </div>
    </li>
  );
}
