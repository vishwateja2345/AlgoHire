import { useExam } from '../../lib/exam';
import { fmtStamp } from '../../lib/format';
import { useDocTitle } from '../../lib/hooks';
import { NOTICE_TITLES, useInbox } from '../../lib/portal';
import type { Notice } from '../../lib/portal';
import { Alert, ErrorNote, LinkBtn, Spinner } from '../../ui/comp';
import { PageHead } from '../../ui/shell';

const channelLabels: Record<string, string> = { SMS: 'SMS', WHATSAPP: 'WhatsApp', INAPP: 'Portal' };
const deliveryLabels: Record<string, string> = {
  PENDING: 'Pending', RESERVED: 'Pending', SENT: 'Sent', SUBMITTED: 'Sent', DELIVERED: 'Delivered',
  FAILED: 'Delivery failed', EXPIRED: 'Delivery unconfirmed', UNKNOWN: 'Delivery unconfirmed',
};

function Message({ notice }: { notice: Notice }) {
  const result = notice.kind === 'RESULT' || notice.kind === 'RESULT_REVISED';
  const card = notice.kind === 'CARD_READY' || notice.kind === 'CARD_REISSUED';
  return (
    <article className="card">
      <div className="card-body stack-sm">
        <div>
          <time className="muted small" dateTime={notice.createdAt}>{fmtStamp(notice.createdAt)}</time>
          <h2 style={{ marginBlock: '4px 0' }}>{notice.title || NOTICE_TITLES[notice.kind] || 'Board message'}</h2>
        </div>
        {notice.text ? <p style={{ margin: 0, overflowWrap: 'anywhere' }}>{notice.text}</p> : null}
        {notice.channels?.length ? (
          <ul className="small muted" aria-label="Delivery status" style={{ marginBlock: 0, paddingInlineStart: 20 }}>
            {notice.channels.map(({ channel, state }) => (
              <li key={channel}>{channelLabels[channel] ?? 'Other channel'} · {deliveryLabels[state] ?? 'Status unavailable'}</li>
            ))}
          </ul>
        ) : null}
        <div>
          {result ? <LinkBtn to="/portal/result" size="sm" variant="outline">View result</LinkBtn> : null}
          {card ? <LinkBtn to="/portal/admit-card" size="sm" variant="outline">View admit card</LinkBtn> : null}
        </div>
      </div>
    </article>
  );
}

export default function Inbox() {
  useDocTitle('Messages');
  const exam = useExam();
  const inbox = useInbox();
  let content;
  if (exam.error) content = <ErrorNote error={exam.error} onRetry={() => void exam.reload()} title="We could not load examinations" />;
  else if (exam.loading || inbox.loading) content = <Spinner label="Loading messages" />;
  else if (!exam.exam) content = <Alert>No examination is available yet.</Alert>;
  else if (inbox.error && !inbox.data) content = <ErrorNote error={inbox.error} onRetry={() => void inbox.reload()} title="We could not load messages" />;
  else if (!inbox.data?.length) content = <Alert title="No messages yet">Admit card and result notifications will appear here.</Alert>;
  else content = inbox.data.map((notice) => <Message notice={notice} key={notice.id} />);

  return (
    <>
      <PageHead title="Messages" icon="bell" crumbs={[{ label: 'Candidate portal', to: '/portal' }, { label: 'Messages' }]} lede={exam.exam?.name} />
      <div className="stack" style={{ paddingTop: 16 }}>
        {inbox.error && inbox.data ? <Alert tone="warn">These messages may be out of date. We’ll try again shortly.</Alert> : null}
        {content}
      </div>
    </>
  );
}
