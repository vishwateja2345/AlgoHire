import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { fmtHms } from '../../lib/format';
import type { Query } from '../../lib/hooks';
import { useTechnicalNames } from '../../lib/labels';
import { Badge, Btn, CopyButton, Empty, ErrorNote, Skeleton } from '../../ui/comp';
import { departmentDigest } from './crypto';
import { deliveryTag, explainDeliveryError, fmtWhen, kindLabel, plainError, previousBody, summarise } from './types';
import type { FeedDoc, FeedEntry, Notification } from './types';

type Check = 'checking' | 'match' | 'differs' | 'none';

/** The digest inside a notification is a fingerprint of its lists; recomputing it needs no secret, so every notification can be checked here. */
function useDigestCheck(e: FeedEntry): Check {
  const [state, setState] = useState<Check>('checking');
  useEffect(() => {
    let alive = true;
    if (!e.body.digest || e.body.posts.length === 0) {
      setState('none');
      return;
    }
    setState('checking');
    void departmentDigest(e.body.posts).then((d) => {
      if (alive) setState(d === e.body.digest ? 'match' : 'differs');
    });
    return () => {
      alive = false;
    };
  }, [e.seq, e.body]);
  return state;
}

/** Every notification the Board made for the department, in order: what it says in plain words, whether the department's server has acknowledged it, and (on request) exactly what was signed. */
export function FeedPanel({ feed, onVerify }: { feed: Query<FeedDoc>; onVerify: (e: FeedEntry) => void }) {
  const [only, setOnly] = useState<'all' | 'waiting'>('all');
  const [pick, setPick] = useState<number | null>(null);
  const detail = useRef<HTMLDivElement>(null);
  const data = feed.data;
  if (!data) {
    if (feed.error instanceof ApiError && feed.error.status === 404) {
      return (
        <Empty title="Your department is not registered for this examination" icon="building">
          The Board has to register your department and its posts before notifications can be made. Ask the helpdesk to check the registration.
        </Empty>
      );
    }
    if (feed.error) return <ErrorNote error={plainError(feed.error)} onRetry={() => void feed.reload()} title="We could not load your notifications" />;
    return <Skeleton lines={6} h={22} />;
  }

  const entries = data.entries;
  if (entries.length === 0) {
    return (
      <Empty title="No notifications yet" icon="bell">
        A notification is made for your department at the moment each revision is published, also when your own list does not change. Nothing exists before the first publication.
      </Empty>
    );
  }

  const seqs = new Set(entries.map((e) => e.seq));
  const missing = Array.from({ length: data.headSeq }, (_, i) => i + 1).filter((s) => !seqs.has(s));
  const open = entries.filter((e) => e.delivery.state !== 'DELIVERED').length;
  const listed = [...entries].reverse().filter((e) => only === 'all' || e.delivery.state !== 'DELIVERED');
  const shown = entries.find((e) => e.seq === pick) ?? listed[0] ?? entries[entries.length - 1]!;

  const choose = (seq: number) => {
    setPick(seq);
    // on a narrow screen the detail sits below the list
    if (window.matchMedia('(max-width: 900px)').matches) window.setTimeout(() => detail.current?.scrollIntoView({ block: 'start' }), 0);
  };

  return (
    <div className="stack">
      <div className="feed-bar">
        <p className="grow" style={{ margin: 0 }} role="status">
          <b>{entries.length === 1 ? '1 notification' : `${entries.length} notifications`}</b>
          {' · '}
          {missing.length === 0 ? (
            <span>numbered 1 to {data.headSeq}, none missing</span>
          ) : (
            <span className="problem">
              {missing.length === 1 ? `notification ${missing[0]} is` : `notifications ${missing.join(', ')} are`} missing from this copy; check for new notifications
            </span>
          )}
          {data.hasMore ? ' · more follow (this page shows the first 500)' : null}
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
          Check for new
        </Btn>
      </div>

      {listed.length === 0 ? (
        <p className="muted">Your server has acknowledged every notification.</p>
      ) : (
        <div className="feed-split">
          <ol className="feed-list" aria-label="Notifications, newest first">
            {listed.map((e) => {
              const tag = deliveryTag(e.delivery);
              return (
                <li key={e.seq}>
                  <button type="button" className="fi" aria-current={e.seq === shown.seq ? 'true' : undefined} onClick={() => choose(e.seq)}>
                    <span className="fi-sum">{summarise(e.body, previousBody(entries, e.revision))}</span>
                    <span className="fi-meta">
                      Notification {e.seq} · {kindLabel(e.kind)} · {fmtWhen(e.body.publishedAt || e.createdAt)}
                    </span>
                    <span>
                      <Badge tone={tag.tone}>{tag.text}</Badge>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          <div ref={detail} className="feed-pane">
            <Detail e={shown} prev={previousBody(entries, shown.revision)} onVerify={onVerify} />
          </div>
        </div>
      )}
    </div>
  );
}

function Detail({ e, prev, onVerify }: { e: FeedEntry; prev: Notification | undefined; onVerify: (e: FeedEntry) => void }) {
  const [tech] = useTechnicalNames();
  const [exact, setExact] = useState(false);
  const check = useDigestCheck(e);
  const id = useId();
  const tag = deliveryTag(e.delivery);
  const pretty = useMemo(() => {
    try {
      return JSON.stringify(JSON.parse(e.rawBody), null, 2);
    } catch {
      return e.rawBody;
    }
  }, [e.rawBody]);
  const bytes = useMemo(() => new TextEncoder().encode(e.rawBody).length, [e.rawBody]);
  const headers: Array<[string, string]> = [
    ['x-ph-event-id', e.eventId],
    ['x-ph-seq', String(e.seq)],
    ['x-ph-timestamp', e.timestamp !== null ? String(e.timestamp) : ''],
    ['x-ph-signature', e.signature ?? ''],
  ];
  const d = e.delivery;
  return (
    <article className="feed-detail" aria-label={`Notification ${e.seq}`}>
      <header>
        <h3>{summarise(e.body, prev)}</h3>
        <p className="muted small" style={{ margin: 0 }}>
          Notification {e.seq} · {kindLabel(e.kind)} · published {fmtWhen(e.body.publishedAt || e.createdAt)}
        </p>
      </header>

      <dl className="facts">
        {e.revision > 1 && e.reason ? (
          <>
            <dt>Reason given</dt>
            <dd>{e.reason}</dd>
          </>
        ) : null}
        <dt>Delivery</dt>
        <dd>
          <Badge tone={tag.tone}>{tag.text}</Badge>{' '}
          {d.state === 'DELIVERED'
            ? `Your server acknowledged it ${fmtWhen(d.deliveredAt)}${d.attempts > 1 ? `, on attempt ${d.attempts}` : ''}.`
            : d.lastError
              ? `${explainDeliveryError(d.lastError, d.lastStatus)} ${d.attempts} ${d.attempts === 1 ? 'attempt' : 'attempts'} so far.`
              : 'No attempt has been made yet.'}
          {tech && d.lastError ? <span className="mono muted small"> {d.lastError}</span> : null}
        </dd>
        <dt>Lists</dt>
        <dd>
          {check === 'match' ? 'The lists match the fingerprint the Board signed with them (checked in your browser).' : null}
          {check === 'differs' ? <span className="problem">The lists do not match the fingerprint that came with them. Do not use this copy; check for new notifications.</span> : null}
          {check === 'checking' ? 'Checking the fingerprint…' : null}
          {check === 'none' ? 'This notification carries no lists to check.' : null}
          {tech && e.body.digest ? <span className="mono muted small"> {e.body.digest}</span> : null}
        </dd>
      </dl>

      <div className="row">
        <Btn size="sm" variant="outline" icon="shield-check" onClick={() => onVerify(e)}>
          Verify this notification
        </Btn>
      </div>

      {tech ? (
        <section className="raw" aria-label="Technical details">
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
            <h4 style={{ margin: 0 }} id={id}>
              Body
            </h4>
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
          <pre className="json" tabIndex={0} aria-labelledby={id}>
            {exact ? e.rawBody : pretty}
          </pre>
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            The signature covers the exact bytes ({bytes.toLocaleString('en-IN')} bytes), not the formatted view. A pulled copy is signed afresh when you pull it{e.timestamp !== null ? ` (signed ${fmtHms(e.timestamp * 1000)} IST)` : ''}; the copy sent to your server carries
            the time of each attempt. The body, the event id and the number are the same either way.
          </p>
        </section>
      ) : (
        <p className="muted small" style={{ margin: 0 }}>
          The raw message and its signature headers are under “Show technical details”.
        </p>
      )}
    </article>
  );
}
