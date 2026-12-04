/* Simulators: the five outside parties that do not exist here (bank, SMS vendor, WhatsApp vendor, scanning hub, department server).
   What each really did, and the switches that make it misbehave on purpose. */
import { useId, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { fmtCount } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { deptName } from '../../../lib/reference';
import { useAsk } from '../../../ui/dialog';
import { useControl } from './data';
import type { OpsResult } from './data';
import { Answer, Problem, Stepper, levelClass } from './parts';
import { SIMS, simDef, statSentences } from './sims-defs';
import type { SimDef, SimId, SwitchDef } from './sims-defs';

type Bag = Record<string, any>;
const DEPT_IDS = Array.from({ length: 40 }, (_, i) => `dept-${String(i + 1).padStart(2, '0')}`);
type Res = OpsResult<unknown> & { text: string };

function SwitchRow({ def, value, server, onChange, disabled }: { def: SwitchDef; value: unknown; server: unknown; onChange: (v: unknown) => void; disabled: boolean }) {
  const id = useId();
  let control: ReactElement;
  switch (def.kind) {
    case 'count':
      control = <Stepper id={id} label={def.label} value={Number(value ?? 0)} onChange={onChange} min={def.min ?? 0} max={def.max} step={def.step ?? 1} unit={def.unit} disabled={disabled} />;
      break;
    case 'percent':
      control = <Stepper id={id} label={def.label} value={Math.round(Number(value ?? 0) * 10000) / 100} onChange={(x) => onChange(Math.round(x * 100) / 10000)} min={0} max={100} step={0.5} unit="%" disabled={disabled} />;
      break;
    case 'bool':
      control = (
        <label className="ctl-check">
          <input id={id} type="checkbox" checked={Boolean(value)} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /> On
        </label>
      );
      break;
    case 'enum':
      control = (
        <select id={id} value={String(value ?? def.def)} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
          {def.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    default:
      control = <input id={id} type="text" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} disabled={disabled} />;
  }
  return (
    <div className="ctl-sw">
      <div>
        <label htmlFor={id}>{def.label}</label>
        {value !== server ? <span className="muted small"> (changed, not applied yet)</span> : null}
        <div className="muted small">{def.effect}</div>
      </div>
      <div>{control}</div>
    </div>
  );
}

function ScanHubJobs() {
  const { perform } = useControl();
  const ask = useAsk();
  const jobs = useApi<{ jobs: Array<{ jobId: string; state: string; sheetsPlanned: number; uploaded: number; duplicates: number; conflicts: number }> }>('/api/v1/ops/sim/scan-hub/_control/jobs', { pollMs: 8000 });
  const cancel = async (jobId: string) => {
    const a = await ask({ title: 'Cancel this upload job?', body: <>The simulated hub stops uploading the rest of the batch. What it already uploaded stays uploaded; the platform must treat the missing sheets as a broken upload that can resume.</>, confirmLabel: 'Cancel the job', tone: 'danger', input: { label: 'Reason, kept in the activity log (optional)', initial: '' } });
    if (!a.ok) return;
    await perform({ target: 'Scanning hub', action: 'Cancel an upload job', reason: a.value || undefined, method: 'POST', path: `/api/v1/ops/sim/scan-hub/_control/jobs/${encodeURIComponent(jobId)}/cancel`, body: {} });
    void jobs.reload();
  };
  return (
    <div>
      <p className="muted">The hub’s faults are set per upload job (cut the connection part-way, upload the same batch twice, send damaged images). A job needs generated sheets, which the scenario runner provides; here you can watch jobs and stop them.</p>
      {jobs.data === undefined && jobs.error ? <Problem error={jobs.error} what="The upload jobs" onRetry={() => void jobs.reload()} /> : null}
      {jobs.data ? (
        jobs.data.jobs.length ? (
          <div className="table-wrap">
            <table className="dt">
              <thead>
                <tr>
                  <th scope="col">Upload job</th>
                  <th scope="col">State</th>
                  <th scope="col" className="r">
                    Uploaded
                  </th>
                  <th scope="col" className="r">
                    Duplicates
                  </th>
                  <th scope="col" className="r">
                    Conflicts
                  </th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {jobs.data.jobs.map((j, i) => (
                  <tr key={j.jobId}>
                    <th scope="row">Job {i + 1}</th>
                    <td className={j.state === 'FAILED' ? 'ctl-bad' : undefined}>{j.state === 'RUNNING' ? 'Running' : j.state === 'DONE' ? 'Finished' : j.state === 'FAILED' ? 'Failed' : j.state.charAt(0) + j.state.slice(1).toLowerCase()}</td>
                    <td className="num r">
                      {fmtCount(j.uploaded)} of {fmtCount(j.sheetsPlanned)}
                    </td>
                    <td className="num r">{fmtCount(j.duplicates)}</td>
                    <td className="num r">{fmtCount(j.conflicts)}</td>
                    <td className="r">
                      {j.state === 'RUNNING' || j.state === 'QUEUED' ? (
                        <button type="button" className="btn sm outline" onClick={() => void cancel(j.jobId)}>
                          Cancel job
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No upload job has run yet.</p>
        )
      ) : null}
    </div>
  );
}

function SimBody({ def }: { def: SimDef }) {
  const { perform, refreshAll } = useControl();
  const ask = useAsk();
  const isDept = def.id === 'department-endpoint';
  const stats = useApi<Bag>(`/api/v1/ops/sim/${def.id}/_stats`, { pollMs: 10_000 });
  const control = useApi<Bag>(def.groups.length ? `/api/v1/ops/sim/${def.id}/_control` : null);
  const [draft, setDraft] = useState<Bag>({});
  const [scope, setScope] = useState('all');
  const [res, setRes] = useState<Res | null>(null);
  const [busy, setBusy] = useState(false);

  /* the values the simulator holds now: flat for the vendors and the gateway, global + per department for the department server */
  const server = useMemo<Bag>(() => {
    const c = control.data;
    if (!c) return {};
    if (!isDept) return c;
    return { down: false, failNext: 0, slowMs: 0, badSignatureCheck: false, ...(c.global ?? {}), ...(scope === 'all' ? {} : (c.perDept?.[scope] ?? {})) };
  }, [control.data, isDept, scope]);
  const value = (k: string): unknown => (k in draft ? draft[k] : server[k]);
  const changed = Object.keys(draft).filter((k) => draft[k] !== server[k]);
  const disabled = busy || !control.data;

  const put = async (body: Bag, title: string, text: string) => {
    setBusy(true);
    const path = isDept && scope !== 'all' ? `/api/v1/ops/sim/${def.id}/_control/dept/${encodeURIComponent(scope)}` : `/api/v1/ops/sim/${def.id}/_control`;
    const r = await perform({ target: `${def.label}${isDept && scope !== 'all' ? `, ${deptName(scope)}` : ''}`, action: title, method: 'PUT', path, body, summary: () => text });
    setRes({ ...r, text });
    if (r.ok) setDraft({});
    setBusy(false);
    void control.reload();
    void stats.reload();
    refreshAll();
  };
  const apply = () => put(Object.fromEntries(changed.map((k) => [k, draft[k]])), 'Change switches', `${def.label}: ${changed.length === 1 ? 'the switch was' : 'the switches were'} changed.`);
  const restore = async () => {
    const diff = def.groups.flatMap((g) => g.switches).filter((s) => s.key in server && server[s.key] !== s.def && !(s.kind === 'text' && s.def === ''));
    if (!diff.length) {
      setDraft({});
      return setRes({ ok: true, status: 200, data: null, text: 'Every switch is already at its default.' });
    }
    await put(Object.fromEntries(diff.map((s) => [s.key, s.def])), 'Restore default switches', `${def.label}: every switch is back at its default.`);
  };
  const clear = async () => {
    const a = await ask({
      title: `Clear everything the ${def.label.toLowerCase()} recorded?`,
      confirmLabel: 'Clear everything',
      tone: 'danger',
      body: <>This deletes every count it keeps, and its switches go back to their defaults. The checks use these counts as ground truth, so clearing them in the middle of a test makes its checks fail. The platform’s own data is not touched.</>,
      input: { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    setBusy(true);
    const r = await perform({ target: def.label, action: 'Clear recorded counts', reason: a.value || undefined, method: 'POST', path: `/api/v1/ops/sim/${def.id}/_reset`, body: def.id === 'sms-vendor' || def.id === 'whatsapp-vendor' ? { keepControl: false } : {} });
    setRes({ ...r, text: `${def.label}: everything it recorded was cleared.` });
    setDraft({});
    setBusy(false);
    void control.reload();
    void stats.reload();
  };

  return (
    <div className="ctl-stack">
      <p className="muted">{def.plays}</p>

      <div>
        <h3>What it really did</h3>
        {stats.data === undefined && stats.error ? <Problem error={stats.error} what="Its counts" onRetry={() => void stats.reload()} /> : null}
        {stats.data === undefined && !stats.error ? <p className="muted">Reading its counts…</p> : null}
        {stats.data ? (
          <ul className="ctl-list">
            {statSentences(def.id, stats.data).map((l, i) => (
              <li key={i} className={levelClass(l.level)}>
                {l.text}
              </li>
            ))}
          </ul>
        ) : null}
        <p className="muted small">Counts since it started or was last cleared, over every examination.</p>
      </div>

      {def.id === 'scan-hub' ? <ScanHubJobs /> : null}

      {def.groups.length ? (
        <div>
          <h3>Make it misbehave</h3>
          {isDept ? (
            <div className="ctl-actions">
              <label htmlFor="ctl-dept-scope">Applies to</label>
              <select
                id="ctl-dept-scope"
                value={scope}
                onChange={(e) => {
                  setScope(e.target.value);
                  setDraft({});
                }}
              >
                <option value="all">Every department</option>
                {DEPT_IDS.map((d) => (
                  <option key={d} value={d}>
                    {deptName(d)}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {control.data === undefined && control.error ? <Problem error={control.error} what="Its switches" onRetry={() => void control.reload()} /> : null}
          {control.data === undefined && !control.error ? <p className="muted">Reading its switches…</p> : null}
          {control.data
            ? def.groups.map((g) => (
                <fieldset key={g.title} className="ctl-group">
                  <legend>{g.title}</legend>
                  {g.switches.map((s) => (
                    <SwitchRow key={s.key} def={s} value={value(s.key)} server={server[s.key]} disabled={disabled} onChange={(v) => setDraft((d) => ({ ...d, [s.key]: v }))} />
                  ))}
                </fieldset>
              ))
            : null}
          <div className="ctl-actions">
            <button type="button" className="btn" disabled={disabled || !changed.length} onClick={() => void apply()}>
              Apply{changed.length ? ` ${changed.length} ${changed.length === 1 ? 'change' : 'changes'}` : ' changes'}
            </button>
            <button type="button" className="btn outline" disabled={disabled} onClick={() => void restore()}>
              Reset all switches to default
            </button>
            {changed.length ? (
              <button type="button" className="btn ghost" onClick={() => setDraft({})}>
                Discard changes
              </button>
            ) : null}
          </div>
          {def.id === 'payment-gateway' || isDept ? <p className="muted small">{def.id === 'payment-gateway' ? 'A late callback arrives when the exam time passes it: move the exam time on the Overview tab.' : 'A department that is down is retried on the exam time, so a day of outage takes one click on the Overview tab.'}</p> : null}
        </div>
      ) : null}

      <Answer r={res} ok={res?.text ?? ''} />
      <p>
        <button type="button" className="linkbtn" disabled={busy} onClick={() => void clear()}>
          Clear everything this simulator recorded…
        </button>
      </p>
    </div>
  );
}

export default function Simulators() {
  const { isAdmin, demoMode } = useControl();
  const [id, setId] = useState<SimId>('payment-gateway');
  if (!isAdmin || !demoMode) return null;
  return (
    <section aria-labelledby="ctl-sims" className="ctl-stack">
      <div>
        <h2 id="ctl-sims">Integration tests</h2>
        <p className="muted">Configure a simulated provider to exercise failures and recovery in this test environment.</p>
        <div className="ctl-actions">
          <label htmlFor="ctl-sim">Outside party</label>
          <select id="ctl-sim" value={id} onChange={(e) => setId(e.target.value as SimId)}>
            {SIMS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <SimBody key={id} def={simDef(id)} />
    </section>
  );
}
