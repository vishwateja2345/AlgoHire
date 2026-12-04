/* Tools: the means of the platform administrator to change and inspect the running system. One tool at a time. */
import { Link, useSearchParams } from 'react-router-dom';
import { fmtDay, fmtHms } from '../../../lib/format';
import { useControl } from './data';
import EventVersions from './EventVersions';
import Simulators from './Simulators';
import Trace from './Trace';

export const TOOLS = [
  { id: 'trace', label: 'Trace lookup' },
  { id: 'versions', label: 'Event versions' },
  { id: 'activity', label: 'Session activity' },
  { id: 'simulators', label: 'Integration tests' },
] as const;
export type ToolId = (typeof TOOLS)[number]['id'];

function Activity() {
  const { actions } = useControl();
  const [params] = useSearchParams();
  return (
    <section aria-labelledby="ctl-activity">
      <h2 id="ctl-activity">Session activity</h2>
      <p className="muted">The latest actions you took in this control room, with their outcomes and trace references.</p>
      {actions.length ? (
        <div className="table-wrap">
          <table className="dt">
            <thead>
              <tr>
                <th scope="col">When (IST)</th>
                <th scope="col">Who</th>
                <th scope="col">What</th>
                <th scope="col">Why</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {actions.map((a) => (
                <tr key={a.id}>
                  <td className="num nowrap">
                    {fmtDay(a.at)}, {fmtHms(a.at)}
                  </td>
                  <td>{a.actor}</td>
                  <td>
                    {a.action}
                    <div className="muted small">{a.target}</div>
                  </td>
                  <td>{a.reason ?? <span className="muted">No reason given</span>}</td>
                  <td className={a.ok ? undefined : 'ctl-bad'}>
                    {a.ok ? a.summary : `Refused: ${a.summary}`}
                    {a.traceId ? (
                      <div className="small">
                        {a.ok ? null : <span className="muted">Reference {a.traceId} · </span>}
                        <Link to={{ search: new URLSearchParams({ ...Object.fromEntries(params), tab: 'tools', tool: 'trace', trace: a.traceId }).toString() }}>Open trace</Link>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>Nothing has been changed from this page yet.</p>
      )}
    </section>
  );
}

export default function Tools({ tool, setTool }: { tool: ToolId; setTool: (t: ToolId) => void }) {
  const { isAdmin, demoMode } = useControl();
  const available = TOOLS.filter((t) => t.id !== 'simulators' || (isAdmin && demoMode));
  const active = available.some((t) => t.id === tool) ? tool : 'trace';
  return (
    <div className="ctl-stack">
      <nav className="ctl-subnav" aria-label="Tools">
        {available.map((t) => (
          <button key={t.id} type="button" aria-current={t.id === active ? 'true' : undefined} onClick={() => setTool(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>
      {active === 'simulators' ? <Simulators /> : active === 'versions' ? <EventVersions /> : active === 'trace' ? <Trace /> : <Activity />}
    </div>
  );
}
