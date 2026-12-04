/* The activity log: every change this console made to the platform, with who, why, what came back and the trace id. Kept for this browser session. */
import { Link } from 'react-router-dom';
import { fmtHms, fmtDay } from '../../../lib/format';
import { Drawer } from '../../../ui/dialog';
import { useControl } from './data';
import { Tag } from './widgets';

export default function ActivityLog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { actions } = useControl();
  return (
    <Drawer open={open} onClose={onClose} title="Activity log">
      <div className="ctl-act">
        <p className="muted small">
          Everything this console changed on the platform in this browser session: the clock, faults, simulator switches, dead-letter redrives, event-version changes. A change stays in force even if it was a mistake, so each line says who made it and why. The services keep their own history of what happened as a result; open the trace id to see it.
        </p>
        {actions.length ? (
          <div className="table-wrap">
            <table className="dt dense">
              <thead>
                <tr>
                  <th>When (IST)</th>
                  <th>Who</th>
                  <th>What</th>
                  <th>Why</th>
                  <th>Answer</th>
                </tr>
              </thead>
              <tbody>
                {actions.map((a) => (
                  <tr key={a.id}>
                    <td className="num nowrap">
                      {fmtDay(a.at)}
                      <br />
                      {fmtHms(a.at)}
                    </td>
                    <td>{a.actor}</td>
                    <td>
                      <b>{a.action}</b>
                      <br />
                      <span className="muted small">{a.target}</span>
                    </td>
                    <td className="small">{a.reason ?? <span className="muted">no reason given</span>}</td>
                    <td className="small">
                      <Tag tone={a.ok ? 'ok' : 'bad'}>{a.ok ? 'DONE' : 'REFUSED'}</Tag>
                      <div>{a.summary}</div>
                      {a.traceId ? (
                        <Link className="mono" to={`/console?trace=${encodeURIComponent(a.traceId)}#trace`} onClick={onClose}>
                          trace {a.traceId}
                        </Link>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">Nothing has been changed from this console yet.</p>
        )}
      </div>
    </Drawer>
  );
}
