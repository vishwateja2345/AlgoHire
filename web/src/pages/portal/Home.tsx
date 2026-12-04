import { useExam } from '../../lib/exam';
import { fmtStamp } from '../../lib/format';
import { useDocTitle } from '../../lib/hooks';
import { useJourney } from '../../lib/journey';
import { useMyApplication, useMyCard } from '../../lib/portal';
import { Alert, ErrorNote, LinkBtn, Spinner } from '../../ui/comp';
import { PageHead } from '../../ui/shell';
import { StatusTable, StatusTag } from './kit';
import type { StatusRow } from './kit';

const applicationLink = (text: string) => <LinkBtn to="/portal/application" size="sm">{text}</LinkBtn>;

export default function PortalHome() {
  useDocTitle('Candidate dashboard');
  const { exam, loading, error, reload } = useExam();
  const application = useMyApplication();
  const card = useMyCard();
  const { gate, phase, opens, closes } = useJourney();
  const app = application.data;
  const rows: StatusRow[] = [];

  if (app?.status === 'COMPLETE') {
    rows.push({ label: 'Application', tag: <StatusTag tone="done">Complete</StatusTag>, means: <>Roll number <strong>{app.rollNo}</strong>. Your fee requirement is complete.</>, next: applicationLink('View application') });
  } else if (app?.status === 'SUBMITTED') {
    rows.push({ label: 'Application', tag: <StatusTag tone="doing">Submitted</StatusTag>, means: 'Check your fee status to finish your application.', next: <LinkBtn to="/portal/fee" size="sm">Check fee status</LinkBtn> });
  } else if (app?.status === 'WITHDRAWN') {
    rows.push({ label: 'Application', tag: <StatusTag tone="bad">Withdrawn</StatusTag>, means: 'This application has been withdrawn.', next: applicationLink('View application') });
  } else if (phase === 'apply' && (!app?.window || app.window.state === 'OPEN')) {
    rows.push({ label: 'Application', tag: <StatusTag tone="now">Open</StatusTag>, means: closes ? <>Apply by <time dateTime={new Date(closes).toISOString()}>{fmtStamp(closes)}</time>.</> : 'Applications are open.', next: applicationLink(app ? 'Continue application' : 'Start application') });
  } else {
    const upcoming = phase === 'soon' && opens;
    rows.push({ label: 'Application', tag: <StatusTag tone="wait">{upcoming ? 'Opening soon' : 'Closed'}</StatusTag>, means: upcoming ? <>Applications open on <time dateTime={new Date(opens).toISOString()}>{fmtStamp(opens)}</time>.</> : 'The application window has closed.', next: app ? applicationLink('View application') : <LinkBtn to="/notices" size="sm" variant="outline">View notices</LinkBtn> });
  }

  if (app?.status === 'COMPLETE') {
    const state = card.data?.state;
    const ready = state === 'READY';
    const processing = state === 'QUEUED' || state === 'GENERATING' || state === 'REPLACED';
    rows.push({ label: 'Admit card', tag: <StatusTag tone={ready ? 'done' : processing ? 'doing' : 'wait'}>{ready ? 'Ready' : processing ? 'In progress' : 'Pending'}</StatusTag>, means: ready ? 'Your admit card lists your centre, shift and seat.' : 'Check your admit card page for the latest status.', next: <LinkBtn to="/portal/admit-card" size="sm" variant="outline">View admit card</LinkBtn> });
    if (gate?.state === 'LIVE' || gate?.state === 'ANNOUNCED') {
      const live = gate.state === 'LIVE';
      rows.push({ label: 'Result', tag: <StatusTag tone={live ? 'done' : 'wait'}>{live ? 'Published' : 'Announced'}</StatusTag>, means: live ? 'The Board has published the results for this examination.' : <>Results are scheduled for <time dateTime={gate.publishAt}>{fmtStamp(gate.publishAt)}</time>.</>, next: <LinkBtn to="/portal/result" size="sm" variant="outline">View result</LinkBtn> });
    }
  }

  return (
    <>
      <PageHead title="Candidate dashboard" icon="home" crumbs={[{ label: 'Candidate portal' }]} lede={exam?.name} />
      <div className="stack" style={{ paddingTop: 16 }}>
        {error ? <ErrorNote error={error} onRetry={() => void reload()} title="We could not load examinations" />
          : loading ? <Spinner label="Loading examinations" />
          : !exam ? <Alert title="No examination is available">Check the notices for the Board’s next announcement.</Alert>
          : application.error ? <ErrorNote error={application.error} onRetry={() => void application.reload()} title="We could not load your application" />
          : application.loading ? <Spinner label="Loading your application" />
          : <StatusTable caption="Your examination status" rows={rows} />}
      </div>
    </>
  );
}
