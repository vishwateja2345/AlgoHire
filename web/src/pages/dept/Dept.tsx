import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount, fmtDur, fmtHms, plural } from '../../lib/format';
import { useResultsGate } from '../../lib/gate';
import { useApi, useDocTitle, useNow } from '../../lib/hooks';
import { deptName as referenceName } from '../../lib/reference';
import { useSession } from '../../lib/session';
import { Alert, Async, Badge, Stat, Tabs } from '../../ui/comp';
import { PageHead } from '../../ui/shell';
import { fmtWhen } from '../public/infokit';
import { DeliveriesPanel } from './DeliveriesPanel';
import { FeedPanel } from './FeedPanel';
import { SelectionPanel } from './SelectionPanel';
import { VerifierPanel } from './VerifierPanel';
import { catchUp, changeCounts, entryAsDelivery, isNotPublished, kindLabel, selectedTotal, useDeliveries, useDeptFeed, useSelection, vacancyTotal } from './types';
import type { FeedEntry } from './types';
import './dept.css';

type Tab = 'list' | 'feed' | 'deliveries' | 'verify';
const TAB_IDS: Tab[] = ['list', 'feed', 'deliveries', 'verify'];
const tabFromHash = (): Tab => {
  const h = window.location.hash.replace('#', '');
  return (TAB_IDS as string[]).includes(h) ? (h as Tab) : 'list';
};

/** An administrator may look at any department; a department only ever sees its own (the API enforces it, the portal just does not offer a choice). */
function Chooser() {
  const ex = useExamPath();
  const [, setParams] = useSearchParams();
  const q = useApi<{ departments: Array<{ deptId: string; name: string; feed: { headSeq: number } }> }>(ex('/departments'));
  return (
    <div className="wrap dept-page">
      <div className="panel" style={{ maxWidth: 720 }}>
        <header>
          <h3>Choose a department to view</h3>
        </header>
        <div className="body">
          <p className="muted">You are signed in as an administrator, so the portal does not know which department you want. Departments see only their own page.</p>
          <Async q={q} empty={(d) => d.departments.length === 0}>
            {(d) => (
              <ul className="dept-choose">
                {d.departments.map((x) => (
                  <li key={x.deptId}>
                    <button type="button" onClick={() => setParams({ dept: x.deptId })}>
                      <b>{x.name}</b>
                      <span className="mono muted">{x.deptId}</span>
                      <span className="muted small">{x.feed.headSeq ? `${x.feed.headSeq} notification${x.feed.headSeq === 1 ? '' : 's'}` : 'nothing published'}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Async>
        </div>
      </div>
    </div>
  );
}

export default function Dept() {
  useDocTitle('Department portal');
  const { session } = useSession();
  const { exam } = useExam();
  const [params, setParams] = useSearchParams();
  const isDept = session?.role === 'department';
  const deptId = isDept ? (session?.deptId ?? null) : params.get('dept');
  if (!deptId && isDept) {
    return (
      <div className="wrap dept-page" style={{ maxWidth: 720 }}>
        <Alert tone="warn" title="Your account is not linked to a department">
          You are signed in as a recruiting department, but the account carries no department id, so there is no list to show. Ask the helpdesk to check your account.
        </Alert>
      </div>
    );
  }
  return <Portal deptId={deptId} onClear={isDept ? undefined : () => setParams({})} examName={exam?.name} />;
}

function Portal({ deptId, onClear, examName }: { deptId: string | null; onClear?: () => void; examName?: string }) {
  const { session } = useSession();
  const { gate } = useResultsGate();
  const now = useNow(20_000);
  const [tab, setTabState] = useState<Tab>(tabFromHash);
  const [target, setTarget] = useState<{ entry: FeedEntry; nonce: number } | null>(null);

  const sel = useSelection(deptId);
  const feed = useDeptFeed(deptId);
  const deliveries = useDeliveries(deptId);

  const setTab = (t: Tab) => {
    setTabState(t);
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${t}`);
  };

  const doc = sel.data;
  const notPublished = !doc && isNotPublished(sel.error);
  const catchup = useMemo(() => {
    if (!feed.data) return null;
    const rows = deliveries.data ?? feed.data.entries.map(entryAsDelivery);
    return catchUp(feed.data.headSeq, rows);
  }, [feed.data, deliveries.data]);

  if (!deptId) return <Chooser />;

  const name = doc?.department?.name ?? feed.data?.entries.at(-1)?.body.department.name ?? (session?.role === 'department' ? session.name : undefined) ?? referenceName(deptId);
  const changes = doc ? changeCounts(doc.posts) : null;
  const behind = catchup && (catchup.waiting.length > 0 || catchup.dead.length > 0);
  const firstWaiting = catchup?.waiting[0] ?? catchup?.dead[0];
  const retryIn = catchup?.nextRetryAt ? (Date.parse(catchup.nextRetryAt) - now) / 1000 : null;

  const caughtUp = catchup && !behind && catchup.headSeq > 0;
  const ackTone = !catchup || catchup.headSeq === 0 ? undefined : catchup.dead.length ? 'bad' : behind ? 'sun' : 'ok';

  return (
    <>
      <PageHead
        crumbs={[{ label: 'Department portal' }]}
        title={
          <>
            {name}
            {doc ? <Badge tone={doc.valid ? 'ok' : 'warn'}>{doc.valid ? `Revision ${doc.revision} · current` : `Revision ${doc.revision} · replaced`}</Badge> : notPublished ? <Badge tone="warn">Not published yet</Badge> : null}
          </>
        }
        lede={
          <>
            <span className="mono">{deptId}</span> · Recruiting department. Selection lists and signed notifications for your posts{examName ? ` in ${examName}` : ''}. A correction reaches your endpoint by itself; you never have to ask for one.
            {onClear ? (
              <>
                {' '}
                <button type="button" className="linkbtn" onClick={onClear}>
                  Choose another department
                </button>{' '}
                (viewing as {session?.role === 'admin' ? 'administrator' : session?.role}).
              </>
            ) : null}
          </>
        }
      />

      <div className="wrap dept-page dept">
        <div className="dept-strip">
          <Stat label="Published revision" value={doc ? doc.revision : '—'} sub={doc ? `${kindLabel(doc.kind)} · ${fmtWhen(doc.publishedAt)}` : notPublished ? 'Not published yet' : 'Loading…'} tone={doc ? undefined : 'sun'} />
          <Stat label="Selected" value={doc ? fmtCount(selectedTotal(doc.posts)) : '—'} sub={doc ? `of ${fmtCount(vacancyTotal(doc.posts))} vacancies in ${plural(doc.posts.length, 'post')}` : undefined} />
          {doc && doc.revision > 1 && changes ? (
            <Stat label={`Changed since revision ${doc.revision - 1}`} value={fmtCount(changes.changed)} sub={`${changes.added} added · ${changes.removed} removed`} tone={changes.changed ? 'sun' : undefined} />
          ) : (
            <Stat label="Posts" value={doc ? fmtCount(doc.posts.length) : '—'} sub={doc ? 'First list: every name is new' : undefined} />
          )}
          <Stat
            label="Your endpoint has acknowledged up to"
            value={catchup && catchup.headSeq > 0 ? `seq ${catchup.ackSeq}` : '—'}
            sub={!catchup ? undefined : catchup.headSeq === 0 ? 'No notification exists yet' : caughtUp ? `of ${catchup.headSeq}: caught up` : `of ${catchup.headSeq}: ${plural(catchup.headSeq - catchup.ackSeq, 'notification')} behind`}
            tone={ackTone}
          />
        </div>

        {behind && catchup && firstWaiting ? (
          <Alert tone={catchup.dead.length ? 'bad' : 'warn'} title={catchup.dead.length ? 'Some deliveries stopped retrying' : 'Your endpoint is behind the feed'} className="dept-banner">
            Acknowledged up to seq {catchup.ackSeq}.{' '}
            {catchup.waiting.length ? (
              <>
                {catchup.waiting.length === 1 ? `Seq ${catchup.waiting[0]!.seq} is` : `Seq ${catchup.waiting.map((w) => w.seq).join(', ')} are`} waiting
                {firstWaiting.lastError ? ` (last answer: ${firstWaiting.lastError === 'NO_WEBHOOK_URL' ? 'no endpoint address set' : firstWaiting.lastError})` : ''}
                {retryIn !== null ? `; next automatic retry in ${retryIn > 1 ? fmtDur(retryIn) : 'a moment'}` : ''}.{' '}
              </>
            ) : null}
            {catchup.dead.length ? `Seq ${catchup.dead.map((d) => d.seq).join(', ')} gave up after 72 hours. ` : null}
            You do not have to wait: the same signed notifications are in your feed.{' '}
            <button type="button" className="linkbtn" onClick={() => setTab('feed')}>
              Open the feed
            </button>
          </Alert>
        ) : null}

        <Tabs
          label="Department portal sections"
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'list', label: 'Selection list' },
            { id: 'feed', label: 'Notifications', count: feed.data?.entries.length },
            { id: 'deliveries', label: 'Deliveries', count: deliveries.data?.length },
            { id: 'verify', label: 'Verify a notification' },
          ]}
        />

        <div className="dept-panel" role="tabpanel" hidden={tab !== 'list'}>
          <SelectionPanel deptId={deptId} deptName={name} sel={sel} feed={feed} announcedAt={gate?.state === 'ANNOUNCED' ? (gate.publishAt ?? null) : null} />
        </div>
        <div className="dept-panel" role="tabpanel" hidden={tab !== 'feed'}>
          <FeedPanel
            feed={feed}
            onVerify={(entry) => {
              setTarget({ entry, nonce: Date.now() });
              setTab('verify');
            }}
          />
        </div>
        <div className="dept-panel" role="tabpanel" hidden={tab !== 'deliveries'}>
          <DeliveriesPanel
            rows={deliveries}
            catchup={catchup}
            deptId={deptId}
            onChanged={() => {
              void deliveries.reload();
              void feed.reload();
            }}
          />
        </div>
        <div className="dept-panel" role="tabpanel" hidden={tab !== 'verify'}>
          <VerifierPanel entries={feed.data?.entries ?? []} secretFromApi={feed.data?.secret ?? null} target={target} />
        </div>

        <p className="muted small dept-foot">
          {sel.updatedAt || feed.updatedAt ? `Updated ${fmtHms(Math.max(sel.updatedAt ?? 0, feed.updatedAt ?? 0))} IST; this page refreshes by itself. ` : ''}
          Notifications are made at the moment a revision is published. Questions about a list: <Link to="/help">helpdesk</Link>.
        </p>
      </div>
    </>
  );
}
