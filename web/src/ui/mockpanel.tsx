import { useEffect, useState } from 'react';
import { STAGES, onScenario, scn, setScenario } from '../lib/mocks/core';
import type { Scenario, Stage } from '../lib/mocks/core';
import { setStage } from '../lib/mocks/state';

const SERVICES = ['identity', 'applications', 'payments', 'allocation', 'admitcards', 'scanning', 'keys', 'scoring', 'results', 'lookup', 'notifications', 'departments', 'ledger'];

/** Only exists in mock mode: switches that put the canned world into the state a screen needs to be seen in. */
export default function MockPanel() {
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => onScenario(() => tick((n) => n + 1)), []);
  const apply = (p: Partial<Scenario>, reload = false) => {
    setScenario(p);
    if (reload) window.location.reload();
  };
  const toggleDown = (s: string) => apply({ down: scn.down.includes(s) ? scn.down.filter((x) => x !== s) : [...scn.down, s] });
  return (
    <aside className={`mockpanel ${open ? 'open' : ''}`} aria-label="Mock data controls">
      <button type="button" className="mock-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        mock data {open ? '▾' : '▸'}
      </button>
      {open ? (
        <div className="mock-body">
          <p className="mock-note">Canned data from <code>lib/mock.ts</code>. Nothing here touches a server.</p>
          <label>
            Candidate journey
            <select
              value={scn.journey}
              onChange={(e) => {
                setScenario({ journey: e.target.value as Stage });
                setStage(e.target.value as Stage, ['new', 'draft', 'submitted', 'pending', 'paid', 'queued', 'replaced'].includes(e.target.value));
                window.location.reload();
              }}
            >
              {STAGES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label>
            Results gate
            <select value={scn.results} onChange={(e) => apply({ results: e.target.value as Scenario['results'] }, true)}>
              <option value="not">not announced</option>
              <option value="announced">announced (live in ~3 min)</option>
              <option value="live">live, revision 1</option>
              <option value="corrected">live, revision 2 (correction)</option>
            </select>
          </label>
          <label>
            Answer key
            <select value={scn.keys} onChange={(e) => apply({ keys: e.target.value as Scenario['keys'] }, true)}>
              <option value="none">not published</option>
              <option value="provisional">provisional, objections open</option>
              <option value="final">revised and final</option>
            </select>
          </label>
          <label>
            Latency
            <select value={scn.slow} onChange={(e) => apply({ slow: Number(e.target.value) })}>
              <option value={0}>none</option>
              <option value={1}>normal</option>
              <option value={4}>slow ×4</option>
            </select>
          </label>
          <label className="mock-check"><input type="checkbox" checked={scn.slowBank} onChange={(e) => apply({ slowBank: e.target.checked })} /> bank is slow (payment pending verification)</label>
          <label className="mock-check"><input type="checkbox" checked={scn.violation} onChange={(e) => apply({ violation: e.target.checked })} /> inject an invariant violation</label>
          <label className="mock-check"><input type="checkbox" checked={scn.empty} onChange={(e) => apply({ empty: e.target.checked }, true)} /> empty exam (no data yet)</label>
          <fieldset>
            <legend>Services answering 502</legend>
            <div className="mock-services">
              {SERVICES.map((s) => (
                <label key={s} className="mock-check">
                  <input type="checkbox" checked={scn.down.includes(s)} onChange={() => toggleDown(s)} /> {s}
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      ) : null}
    </aside>
  );
}
