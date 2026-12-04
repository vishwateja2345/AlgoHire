/* /portal: where the candidate stands and what to do next.

   One main idea per block: the next step; the six steps with where each one is; then, behind tabs, the dates, the latest messages,
   what happens next and what each status means. Everything is worked out in home-model.ts from what the services report. */
import { useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { fmtStamp } from '../../lib/format';
import { useDocTitle } from '../../lib/hooks';
import { ErrorNote, LinkBtn, Skeleton } from '../../ui/comp';
import { PageHead } from '../../ui/shell';
import { TASK_TAG, TASK_TONE } from './home-model';
import type { Dash } from './home-model';
import { usePortalDash } from './home-data';
import { kindTitle, reachedLine } from './inbox-model';
import { Note, StatusTable, StatusTag } from './kit';
import type { Notice } from '../../lib/portal';
import './home.css';

type TabId = 'dates' | 'messages' | 'next' | 'status';

export default function PortalHome() {
  useDocTitle('Candidate dashboard');
  const { dash, exam, app, inbox } = usePortalDash();

  const head = <PageHead title="Candidate dashboard" crumbs={[{ label: 'Candidate portal' }]} lede={exam.exam?.name} />;

  if (exam.error && !exam.exam) {
    return (
      <>
        {head}
        <div className="hm">
          <ErrorNote error={exam.error} onRetry={() => void exam.reload()} title="We could not load the examination" />
        </div>
      </>
    );
  }
  if (!exam.exam) {
    return (
      <>
        {head}
        <div className="hm">{exam.loading ? <Skeleton lines={5} h={20} /> : <Note title="No examination is available">Check the notices for the Board’s next announcement.</Note>}</div>
      </>
    );
  }

  const loadingApp = app.data === undefined && !app.error;
  return (
    <>
      {head}
      <div className="hm">
        {app.error && app.data === undefined ? <ErrorNote error={app.error} onRetry={() => void app.reload()} title="We could not load your application" /> : null}
        {loadingApp ? <Skeleton lines={4} h={22} /> : <NextStep next={dash.next} />}
        {loadingApp ? null : <Steps dash={dash} />}
        {loadingApp ? null : <More dash={dash} messages={inbox.data} messagesError={inbox.error} reloadMessages={() => void inbox.reload()} />}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ the next step */
function NextStep({ next }: { next: Dash['next'] }) {
  return (
    <section className="hm-next" aria-labelledby="hm-next-h">
      <div className="top">
        <p className="k">Your next step</p>
        <StatusTag tone={next.tone}>{next.tag}</StatusTag>
      </div>
      <h2 id="hm-next-h">{next.heading}</h2>
      {next.body.map((p) => (
        <p key={p}>{p}</p>
      ))}
      {next.deadline ? (
        <p>
          <StatusTag tone="warn">{next.deadline}</StatusTag>
        </p>
      ) : null}
      {next.action ? (
        <div className="go">
          <LinkBtn to={next.action.to}>{next.action.label}</LinkBtn>
        </div>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ the six steps */
function Steps({ dash }: { dash: Dash }) {
  const here = dash.tasks.find((t) => t.tone === 'todo' || t.tone === 'doing' || t.tone === 'wait')?.id;
  return (
    <section className="hm-steps" aria-labelledby="hm-steps-h">
      <header>
        <h2 id="hm-steps-h">Your steps</h2>
        <p className="muted">
          {dash.completed} of {dash.tasks.length} completed
        </p>
      </header>
      <ol>
        {dash.tasks.map((t) => (
          <li key={t.id} className={t.id === here ? 'here' : ''} aria-current={t.id === here ? 'step' : undefined}>
            <div className="what">
              {t.tone === 'wait' ? (
                <span className="name">{t.label}</span>
              ) : (
                <Link className="name" to={t.to}>
                  {t.label}
                </Link>
              )}
              <span className="why">{t.reason}</span>
            </div>
            <StatusTag tone={TASK_TONE[t.tone]}>{TASK_TAG[t.tone]}</StatusTag>
          </li>
        ))}
      </ol>
    </section>
  );
}

/* ------------------------------------------------------------------ dates, messages, what happens next, what the status means */
const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'dates', label: 'Important dates' },
  { id: 'messages', label: 'Latest messages' },
  { id: 'next', label: 'What happens next' },
  { id: 'status', label: 'What your status means' },
];

function More({ dash, messages, messagesError, reloadMessages }: { dash: Dash; messages: Notice[] | undefined; messagesError: unknown; reloadMessages: () => void }) {
  const [tab, setTab] = useState<TabId>('dates');
  const uid = useId();
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const onKey = (e: KeyboardEvent, i: number) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : e.key === 'Home' ? -99 : e.key === 'End' ? 99 : 0;
    if (!d) return;
    e.preventDefault();
    const n = d === -99 ? 0 : d === 99 ? TABS.length - 1 : (i + d + TABS.length) % TABS.length;
    setTab(TABS[n]!.id);
    refs.current[TABS[n]!.id]?.focus();
  };
  const latest = useMemo(() => [...(messages ?? [])].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 3), [messages]);

  return (
    <section className="hm-more" aria-label="More about your examination">
      <div className="tabs" role="tablist" aria-label="More about your examination">
        {TABS.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[t.id] = el;
            }}
            id={`${uid}-tab-${t.id}`}
            role="tab"
            type="button"
            aria-selected={tab === t.id}
            aria-controls={`${uid}-panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
            onKeyDown={(e) => onKey(e, i)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${uid}-panel-${tab}`} aria-labelledby={`${uid}-tab-${tab}`} className="panel-body" tabIndex={0}>
        {tab === 'dates' ? <Dates dates={dash.dates} /> : null}
        {tab === 'messages' ? <Latest items={latest} error={messagesError} loaded={messages !== undefined} onRetry={reloadMessages} /> : null}
        {tab === 'next' ? <Stages stages={dash.stages} /> : null}
        {tab === 'status' ? (
          <StatusTable
            caption="Your status, what it means and what to do next"
            headings={['Your status', 'What this means', 'What to do next']}
            rows={dash.status.map((r) => ({
              label: r.label,
              tag: <StatusTag tone={r.tone}>{r.tag}</StatusTag>,
              means: r.means,
              next: (
                <>
                  <p>{r.next}</p>
                  {r.action ? (
                    <LinkBtn to={r.action.to} size="sm" variant="outline">
                      {r.action.label}
                    </LinkBtn>
                  ) : null}
                </>
              ),
            }))}
          />
        ) : null}
      </div>
    </section>
  );
}

function Dates({ dates }: { dates: Dash['dates'] }) {
  return (
    <ol className="hm-dates">
      {dates.map((d) => (
        <li key={d.id} className={d.state} aria-current={d.state === 'now' ? 'date' : undefined}>
          <span className="l">{d.label}</span>
          <span className="w">{d.when}</span>
        </li>
      ))}
    </ol>
  );
}

function Latest({ items, error, loaded, onRetry }: { items: Notice[]; error: unknown; loaded: boolean; onRetry: () => void }) {
  if (!loaded && error) return <ErrorNote error={error} onRetry={onRetry} title="We could not load your messages" />;
  if (!loaded) return <Skeleton lines={3} h={16} />;
  if (!items.length) return <p className="muted">No messages yet. Admit card, refund and result messages are listed here as the Board sends them.</p>;
  return (
    <>
      <ul className="hm-msgs">
        {items.map((n) => {
          const r = reachedLine(n);
          return (
            <li key={n.id}>
              <time dateTime={n.createdAt} className="muted small">
                {fmtStamp(n.createdAt)}
              </time>
              <b>{kindTitle(n)}</b>
              {n.text ? <span className="txt">{n.text}</span> : null}
              <span className={`muted small${r.attention ? ' attn' : ''}`}>{r.text}</span>
            </li>
          );
        })}
      </ul>
      <p className="hm-all">
        <Link to="/portal/notifications">All messages</Link>
      </p>
    </>
  );
}

function Stages({ stages }: { stages: Dash['stages'] }) {
  return (
    <ol className="hm-stages">
      {stages.map((s) => (
        <li key={s.title}>
          <b>{s.title}</b>
          <span>{s.body}</span>
        </li>
      ))}
    </ol>
  );
}
