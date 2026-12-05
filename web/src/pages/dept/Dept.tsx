import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount, fmtDur, fmtHms, plural } from '../../lib/format';
import { useResultsGate } from '../../lib/gate';
import { useApi, useDocTitle, useNow } from '../../lib/hooks';
import { deptName as referenceName, ROLE_LABEL } from '../../lib/reference';
import { useSession } from '../../lib/session';
import { Alert, Async, Tabs } from '../../ui/comp';
import { PageHead } from '../../ui/shell';
import { DeliveriesPanel } from './DeliveriesPanel';
import { FeedPanel } from './FeedPanel';
import { SelectionPanel } from './SelectionPanel';
import { VerifierPanel } from './VerifierPanel';
import { TechSwitch } from './kit';
import { catchUp, entryAsDelivery, explainDeliveryError, fmtWhen, hostOf, isNotPublished, kindLabel, selectedTotal, useDeliveries, useDeptFeed, useSelection, useServerAddress, vacancyTotal } from './types';
import type { FeedEntry } from './types';
import './dept.css';

type Tab = 'list' | 'feed' | 'deliveries' | 'verify';
const TAB_IDS: Tab[] = ['list', 'feed', 'deliveries', 'verify'];
const TAB_LABEL: Record<Tab, string> = { list: 'Selection list', feed: 'Notifications', deliveries: 'Deliveries', verify: 'Verify a notification' };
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
          <p className="muted">You are signed in as a Board official, so the portal does not know which department you want. Departments see only their own page.</p>
          <Async q={q} empty={(d) => d.departments.length === 0}>
            {(d) => (
              <ul className="dept-choose">
                {d.departments.map((x) => (
                  <li key={x.deptId}>
                    <button type="button" onClick={() => setParams({ dept: x.deptId })}>
                      <b>{x.name}</b>
                      <span className="muted small">{x.feed.headSeq ? plural(x.feed.headSeq, 'notification') : 'nothing published'}</span>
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
          You are signed in as a recruiting department, but the account is not linked to one, so there is no list to show. Ask the helpdesk to check your account.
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
  const address = useServerAddress(deptId);

  const setTab = (t: Tab) => {
    setTabState(t);
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${t}`);
  };
  // a link such as /dept#deliveries opens that tab even when the page is already showing
  useEffect(() => {
    const follow = () => setTabState(tabFromHash());
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);

  const doc = sel.data;
  const notPublished = !doc && isNotPublished(sel.error);
  const catchup = useMemo(() => {
    if (!feed.data) return null;
    const rows = deliveries.data ?? feed.data.entries.map(entryAsDelivery);
    return catchUp(feed.data.headSeq, rows);
  }, [feed.data, deliveries.data]);

  if (!deptId) return <Chooser />;

  const known = referenceName(deptId);
  const name = doc?.department?.name ?? feed.data?.entries.at(-1)?.body.department.name ?? (known !== deptId ? known : undefined) ?? session?.name ?? 'Your department';
  const behind = !!catchup && (catchup.waiting.length > 0 || catchup.dead.length > 0);
  const firstOpen = catchup?.waiting[0] ?? catchup?.dead[0];
  // no address registered: what is on file when we can read it, else what the failed attempts say
  const noAddress = address.data ? address.data.webhookUrl === null : !!catchup?.waiting.some((w) => w.lastError === 'NO_WEBHOOK_URL');
  const host = hostOf(address.data?.webhookUrl);
  const retryIn = catchup?.nextRetryAt ? (Date.parse(catchup.nextRetryAt) - now) / 1000 : null;
  const reconnecting = [sel, feed, deliveries].some((q) => q.data !== undefined && q.error !== undefined);

  return (
    <>
      <PageHead
        crumbs={[{ label: 'Department portal' }]}
        title={name}
        lede={
          <>
            Recruiting department{examName ? ` for ${examName}` : ''}. Selection lists and signed notifications for your posts appear here as the Board publishes them; a correction reaches your server by itself.
            {onClear ? (
              <>
                {' '}
                <button type="button" className="linkbtn" onClick={onClear}>
                  Choose another department
                </button>{' '}
                (viewing as {ROLE_LABEL[session?.role ?? ''] ?? 'a Board official'}).
              </>
            ) : null}
          </>
        }
      />

      <div className="wrap dept-page dept">
        {reconnecting ? (
          <Alert tone="warn" icon="wifi" className="dept-banner">
            Showing the last good data; we are reconnecting.
          </Alert>
        ) : null}

        <dl className="dept-summary no-print">
          <div>
            <dt>Published revision</dt>
            <dd>
              <b>{doc ? `Revision ${doc.revision}` : '—'}</b>
              <span>{doc ? `${kindLabel(doc.kind)}, ${fmtWhen(doc.publishedAt)}` : notPublished ? 'Not published yet' : sel.error ? 'Could not be loaded just now' : 'Loading…'}</span>
            </dd>
          </div>
          <div>
            <dt>Selected for your posts</dt>
            <dd>
              <b>{doc ? fmtCount(selectedTotal(doc.posts)) : '—'}</b>
              <span>{doc ? `of ${plural(vacancyTotal(doc.posts), 'vacancy', 'vacancies')} in ${plural(doc.posts.length, 'post')}` : ' '}</span>
            </dd>
          </div>
          <div>
            <dt>Acknowledged by your server</dt>
            <dd>
              <b>{catchup && catchup.headSeq > 0 ? (behind ? `${catchup.ackSeq} of ${catchup.headSeq}` : `All ${catchup.headSeq}`) : '—'}</b>
              <span>
                {!catchup ? (
                  ' '
                ) : noAddress ? (
                  <button type="button" className="linkbtn" onClick={() => setTab('deliveries')}>
                    No server address yet: add it
                  </button>
                ) : catchup.headSeq === 0 ? (
                  host ? `Notifications will go to ${host}` : 'No notification yet'
                ) : behind ? (
                  `${plural(catchup.headSeq - catchup.ackSeq, 'notification')} still to deliver`
                ) : (
                  'You are caught up'
                )}
              </span>
            </dd>
          </div>
        </dl>

        {behind && catchup && noAddress && !catchup.dead.length ? (
          <Alert tone="warn" title="Notifications cannot be sent yet" className="dept-banner no-print">
            The Board has no address for your server, so {catchup.waiting.length === 1 ? 'one signed notification is' : `${catchup.waiting.length} signed notifications are`} waiting. Add the address and they are sent at once. Meanwhile the same notifications are under Notifications.{' '}
            <button type="button" className="linkbtn" onClick={() => setTab('deliveries')}>
              Add your server’s address
            </button>
          </Alert>
        ) : behind && catchup && firstOpen ? (
          <Alert tone={catchup.dead.length ? 'bad' : 'warn'} title={catchup.dead.length ? 'Some notifications stopped retrying' : 'Your server is behind'} className="dept-banner no-print">
            Your server has acknowledged notification {catchup.ackSeq} of {catchup.headSeq}.{' '}
            {catchup.waiting.length ? (
              <>
                {catchup.waiting.length === 1 ? `Notification ${catchup.waiting[0]!.seq} is` : `Notifications ${catchup.waiting.map((w) => w.seq).join(', ')} are`} waiting
                {firstOpen.lastError ? `: ${explainDeliveryError(firstOpen.lastError, firstOpen.lastStatus)}` : '.'}
                {retryIn !== null ? ` The next automatic try is ${retryIn > 1 ? `in ${fmtDur(retryIn)}` : 'due now'}.` : ''}{' '}
              </>
            ) : null}
            {catchup.dead.length ? `Notification${catchup.dead.length === 1 ? '' : 's'} ${catchup.dead.map((d) => d.seq).join(', ')} stopped retrying after 72 hours. ` : null}
            You do not have to wait: the same signed notifications are in your list of notifications.{' '}
            <button type="button" className="linkbtn" onClick={() => setTab('deliveries')}>
              See deliveries and how to catch up
            </button>
          </Alert>
        ) : null}

        <div className="dept-tabs no-print">
          <Tabs label="Department portal sections" value={tab} onChange={setTab} tabs={TAB_IDS.map((id) => ({ id, label: TAB_LABEL[id] }))} />
          {tab !== 'list' ? <TechSwitch /> : null}
        </div>

        <div className="dept-panel" role="tabpanel" aria-label={TAB_LABEL.list} hidden={tab !== 'list'}>
          <SelectionPanel
            deptId={deptId}
            deptName={name}
            sel={sel}
            feed={feed}
            announcedAt={gate?.state === 'ANNOUNCED' ? (gate.publishAt ?? null) : null}
            serverAddress={address.data ? { url: address.data.webhookUrl, onAdd: () => setTab('deliveries') } : null}
          />
        </div>
        <div className="dept-panel no-print" role="tabpanel" aria-label={TAB_LABEL.feed} hidden={tab !== 'feed'}>
          <FeedPanel
            feed={feed}
            onVerify={(entry) => {
              setTarget({ entry, nonce: Date.now() });
              setTab('verify');
            }}
          />
        </div>
        <div className="dept-panel no-print" role="tabpanel" aria-label={TAB_LABEL.deliveries} hidden={tab !== 'deliveries'}>
          <DeliveriesPanel
            rows={deliveries}
            address={address}
            catchup={catchup}
            entries={feed.data?.entries ?? []}
            deptId={deptId}
            onChanged={() => {
              void deliveries.reload();
              void feed.reload();
            }}
          />
        </div>
        <div className="dept-panel no-print" role="tabpanel" aria-label={TAB_LABEL.verify} hidden={tab !== 'verify'}>
          <VerifierPanel entries={feed.data?.entries ?? []} secretFromApi={feed.data?.secret ?? null} target={target} onPull={() => feed.reload()} />
        </div>

        <p className="muted small dept-foot no-print">
          {sel.updatedAt || feed.updatedAt ? `Updated ${fmtHms(Math.max(sel.updatedAt ?? 0, feed.updatedAt ?? 0))} IST; this page refreshes by itself. ` : ''}
          Notifications are made at the moment a revision is published. Questions about a list: <Link to="/help">helpdesk</Link>.
        </p>
      </div>
    </>
  );
}
