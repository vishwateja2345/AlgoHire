import { Link, useLocation } from 'react-router-dom';
import { useDocTitle } from '../../lib/hooks';
import { PageHead } from '../../ui/shell';
import { ContactLines } from './infokit';
import './info.css';

/* the error boundary and the "service unavailable" page live in their own small module so the app can load them up front */
export { AppErrorBoundary, ServiceUnavailable } from './unavailable';

const PLACES: Array<{ to: string; label: string }> = [
  { to: '/', label: 'Home' },
  { to: '/notices', label: 'Notices' },
  { to: '/results', label: 'Results' },
  { to: '/verify', label: 'Check an admit card' },
  { to: '/help', label: 'Help, and where is my admit card' },
  { to: '/portal', label: 'Candidate portal' },
  { to: '/login?as=staff', label: 'Officials’ login' },
];

export default function NotFound() {
  useDocTitle('Page not found');
  const { pathname } = useLocation();
  return (
    <>
      <PageHead title="Page not found" crumbs={[{ label: 'Page not found' }]} />
      <div className="wrap info-page">
        <div className="nf">
          <p>
            There is no page at <code className="nf-path">{pathname}</code>.
          </p>
          <p>If you typed the web address, check that it is correct. If you pasted it, check that you copied the whole address.</p>
          <p>If the address is correct, or you followed a link or button on this portal, tell the helpdesk which one so that it can be fixed.</p>
          <h2>Places you may be looking for</h2>
          <ul className="plain-list">
            {PLACES.map((l) => (
              <li key={l.to}>
                <Link to={l.to}>{l.label}</Link>
              </li>
            ))}
          </ul>
          <h2>Helpdesk</h2>
          <ContactLines />
        </div>
      </div>
    </>
  );
}
