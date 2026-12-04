/* /portal/notifications: every message the Board has sent this candidate, by day, with how each one travelled.

   The list is the ledger the Board keeps (one row per message, one line per channel tried). That is also why a plain note can say
   that a message which is not in the list did not come from the Board's system. */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { fmtHm } from '../../lib/format';
import { useExam, useExamPath } from '../../lib/exam';
import { useApi, useDocTitle } from '../../lib/hooks';
import type { Notice } from '../../lib/portal';
import { ErrorNote, Skeleton } from '../../ui/comp';
import { PageHead, HELPLINE } from '../../ui/shell';
import { GROUP_LABEL, channelLine, fallbackNote, groupByDay, groupOf, kindTitle, linkFor, reachedLine } from './inbox-model';
import type { KindGroup } from './inbox-model';
import { Note } from './kit';
import './inbox.css';

const asList = (r: unknown): Notice[] => (Array.isArray(r) ? (r as Notice[]) : ((r as { notifications?: Notice[]; items?: Notice[] } | null)?.notifications ?? (r as { items?: Notice[] } | null)?.items ?? []));

export default function Inbox() {
  useDocTitle('Messages');
  const { exam, loading: examLoading, error: examError, reload: reloadExam } = useExam();
  const ex = useExamPath();
  const q = useApi<unknown>(ex('/notifications/me?limit=200'), { pollMs: 30_000 });
  const items = useMemo(() => (q.data === undefined ? undefined : asList(q.data)), [q.data]);
  const [filter, setFilter] = useState<KindGroup | 'all'>('all');

  const counts = useMemo(() => {
    const c: Record<KindGroup, number> = { card: 0, result: 0, refund: 0, other: 0 };
    for (const n of items ?? []) c[groupOf(n)]++;
    return c;
  }, [items]);
  const shown = useMemo(() => (items ?? []).filter((n) => filter === 'all' || groupOf(n) === filter), [items, filter]);
  const days = useMemo(() => groupByDay(shown), [shown]);
  const groups = (Object.keys(counts) as KindGroup[]).filter((g) => counts[g] > 0);

  const head = <PageHead title="Messages" crumbs={[{ label: 'Candidate portal', to: '/portal' }, { label: 'Messages' }]} lede={exam?.name} />;

  if (examError && !exam) {
    return (
      <>
        {head}
        <div className="msg">
          <ErrorNote error={examError} onRetry={() => void reloadExam()} title="We could not load the examination" />
        </div>
      </>
    );
  }

  return (
    <>
      {head}
      <div className="msg">
        <p className="msg-intro">
          Every message the Board sends you is recorded here, with how it was delivered. A message is sent once on each channel: first by SMS, then by WhatsApp if the SMS did not get through, and it always stays in this inbox.
        </p>

        {q.error && items === undefined ? <ErrorNote error={q.error} onRetry={() => void q.reload()} title="We could not load your messages" /> : null}
        {q.error && items !== undefined ? (
          <Note tone="warn">
            Showing the last list we could read; we are reconnecting.
          </Note>
        ) : null}
        {items === undefined && !q.error ? <Skeleton lines={5} h={18} /> : null}

        {items !== undefined && items.length > 0 ? (
          <>
            {groups.length > 1 ? (
              <div className="msg-filter" role="group" aria-label="Show messages about">
                <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
                  All
                </button>
                {groups.map((g) => (
                  <button key={g} type="button" aria-pressed={filter === g} onClick={() => setFilter(g)}>
                    {GROUP_LABEL[g]}
                  </button>
                ))}
              </div>
            ) : null}
            <p className="sr-only" role="status" aria-live="polite">
              {shown.length} message{shown.length === 1 ? '' : 's'} shown
            </p>
            {days.map((d) => (
              <section key={d.day} className="msg-day" aria-labelledby={`day-${d.day}`}>
                <h2 id={`day-${d.day}`}>{d.label}</h2>
                <ul>
                  {d.items.map((n) => (
                    <Message key={n.id} n={n} />
                  ))}
                </ul>
              </section>
            ))}
          </>
        ) : null}

        {items !== undefined && items.length === 0 ? (
          <div className="msg-empty">
            <h2>No messages yet</h2>
            <p>The Board sends you a message when your admit card is ready or replaced, when an objection refund is issued, and when results are published or revised. Each one appears here with how it was delivered.</p>
            <p>
              Nothing has been sent to you so far. If you expected a message, check that your mobile number is right on <Link to="/portal/application">your application</Link>, or call {HELPLINE}.
            </p>
          </div>
        ) : null}

        {items !== undefined ? (
          <section className="msg-genuine" aria-labelledby="msg-gen-h">
            <h2 id="msg-gen-h">Is this SMS genuine?</h2>
            <p>
              A genuine message from the Board names the examination, quotes your roll number and links only to <b>{typeof location !== 'undefined' ? location.host : 'this site'}</b>. It never asks for a password, an OTP, a card number or a payment. The Board records every message it sends you in the list above, so a message that is not in the list did not come from the Board. Report a doubtful one on the helpline, {HELPLINE}.
            </p>
          </section>
        ) : null}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ one message */
function Message({ n }: { n: Notice }) {
  const link = linkFor(n);
  const fb = fallbackNote(n);
  const reached = reachedLine(n);
  const channels = n.channels ?? [];
  return (
    <li className="msg-item">
      <div className="top">
        <h3>{kindTitle(n)}</h3>
        <time dateTime={n.createdAt} className="muted small">
          {fmtHm(n.createdAt)} IST
        </time>
      </div>
      {n.text ? <p className="text">{n.text}</p> : null}
      <p className={`reached${reached.attention ? ' attn' : ''}`}>{reached.text}</p>
      {channels.length ? (
        <ul className="ch" aria-label="How it was sent">
          {channels.map((c) => {
            const l = channelLine(c);
            return (
              <li key={c.channel} className={l.attention ? 'attn' : ''}>
                <b>{l.name}</b>
                <span>{l.text}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {fb ? <p className="fb">{fb}</p> : null}
      {link ? (
        <p className="go">
          <Link to={link.to}>{link.label}</Link>
        </p>
      ) : null}
    </li>
  );
}
