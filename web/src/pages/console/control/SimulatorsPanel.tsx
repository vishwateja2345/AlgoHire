/* Simulators: the five fake outside parties (bank, SMS vendor, WhatsApp vendor, scan hub, department server).
   Read what each one REALLY did (its ground truth) and flip its failure switches, in plain English. */
import { useId, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { fmtCount } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { deptName } from '../../../lib/reference';
import { Btn } from '../../../ui/comp';
import { useAsk } from '../../../ui/dialog';
import { useControl } from './data';
import type { OpsResult } from './data';
import { useClockActions } from './HeaderStrip';
import { SIMS, statRows } from './sims-defs';
import type { SimDef, SwitchDef } from './sims-defs';
import { CPanel, OpResult, PanelError, Stepper, Tag, Toggle } from './widgets';
import type { Tone } from './widgets';

type Bag = Record<string, any>;
const DEPT_IDS = Array.from({ length: 40 }, (_, i) => `dept-${String(i + 1).padStart(2, '0')}`);

function SwitchRow({ def, value, server, onChange, disabled }: { def: SwitchDef; value: unknown; server: unknown; onChange: (v: unknown) => void; disabled: boolean }) {
  const id = useId();
  const changed = value !== server;
  let control: ReactElement;
  switch (def.kind) {
    case 'count':
      control = <Stepper id={id} label={def.label} value={Number(value ?? 0)} onChange={onChange} min={def.min ?? 0} max={def.max} step={def.step ?? 1} unit={def.unit} disabled={disabled} />;
      break;
    case 'percent':
      control = <Stepper id={id} label={def.label} value={Math.round(Number(value ?? 0) * 10000) / 100} onChange={(n) => onChange(Math.round(n * 100) / 10000)} min={0} max={100} step={0.5} unit="%" disabled={disabled} />;
      break;
    case 'bool':
      control = <Toggle id={id} label={def.label} checked={Boolean(value)} onChange={onChange} disabled={disabled} />;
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
    <div className={`ctl-sw${changed ? ' is-changed' : ''}`}>
      <div className="l">
        <label htmlFor={id}>{def.label}</label>
        <span className="eff">{def.effect}</span>
      </div>
      <div className="c">{control}</div>
    </div>
  );
}

function ScanHubBody() {
  const { perform } = useControl();
  const ask = useAsk();
  const jobs = useApi<{ jobs: Array<{ jobId: string; state: string; sheetsPlanned: number; uploaded: number; duplicates: number; conflicts: number }> }>('/api/v1/ops/sim/scan-hub/_control/jobs', { pollMs: 5000 });
  const [res, setRes] = useState<(OpsResult<unknown> & { title: string }) | null>(null);
  const cancel = async (jobId: string) => {
    const a = await ask({ title: 'Cancel this upload job?', body: <>The simulated hub stops uploading the rest of the batch. What it already uploaded stays uploaded; the platform must treat the missing sheets as a broken upload that can resume.</>, confirmLabel: 'Cancel the job', tone: 'danger', input: { label: 'Reason, kept in the activity log (optional)', initial: '' } });
    if (!a.ok) return;
    const r = await perform({ target: 'Scan hub', action: `cancel job ${jobId.slice(0, 8)}`, reason: a.value || undefined, method: 'POST', path: `/api/v1/ops/sim/scan-hub/_control/jobs/${encodeURIComponent(jobId)}/cancel`, body: {} });
    setRes({ ...r, title: 'Cancel job' });
    void jobs.reload();
  };
  return (
    <>
      <p className="muted small">
        The hub’s faults are set per upload job: cut the connection after N bytes, upload the same batch twice, write corrupt images. A job needs generated sheets, so start them with the scenario runner (scenarios 7, 8, 15 and 16); watch and stop them here.
      </p>
      {jobs.data === undefined && jobs.error ? <PanelError error={jobs.error} onRetry={() => void jobs.reload()} what="The upload jobs" /> : null}
      {jobs.data ? (
        jobs.data.jobs.length ? (
          <div className="table-wrap">
            <table className="dt dense">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>State</th>
                  <th className="r">Uploaded</th>
                  <th className="r">Duplicates</th>
                  <th className="r">Conflicts</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {jobs.data.jobs.map((j) => {
                  const live = j.state === 'RUNNING' || j.state === 'QUEUED';
                  const tone: Tone = j.state === 'DONE' ? 'ok' : j.state === 'FAILED' ? 'bad' : live ? 'work' : 'idle';
                  return (
                    <tr key={j.jobId}>
                      <td className="mono small">{j.jobId.slice(0, 8)}</td>
                      <td>
                        <Tag tone={tone}>{j.state}</Tag>
                      </td>
                      <td className="num r">
                        {fmtCount(j.uploaded)} / {fmtCount(j.sheetsPlanned)}
                      </td>
                      <td className="num r">{fmtCount(j.duplicates)}</td>
                      <td className="num r">{fmtCount(j.conflicts)}</td>
                      <td className="r">
                        {live ? (
                          <Btn size="sm" variant="ghost" onClick={() => void cancel(j.jobId)}>
                            Cancel
                          </Btn>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted small">No upload job has run yet.</p>
        )
      ) : null}
      {res ? <OpResult r={res} title={res.title} /> : null}
    </>
  );
}

function SimCard({ def }: { def: SimDef }) {
  const { comps, perform, refreshAll } = useControl();
  const ask = useAsk();
  const { advance, busy: clockBusy } = useClockActions();
  const comp = comps.find((c) => c.name === def.id);
  const isDept = def.id === 'department-endpoint';
  const hasSwitches = def.groups.length > 0;
  const stats = useApi<Bag>(`/api/v1/ops/sim/${def.id}/_stats`, { pollMs: 4000 });
  const control = useApi<Bag>(hasSwitches ? `/api/v1/ops/sim/${def.id}/_control` : null);
  const [draft, setDraft] = useState<Bag>({});
  const [scope, setScope] = useState('all');
  const [res, setRes] = useState<(OpsResult<unknown> & { title: string }) | null>(null);
  const [busy, setBusy] = useState(false);

  /* the values the simulator holds now: flat for the vendors and the gateway, global + per department for the department server */
  const server = useMemo<Bag>(() => {
    const c = control.data;
    if (!c) return {};
    if (!isDept) return c;
    const base: Bag = { down: false, failNext: 0, slowMs: 0, badSignatureCheck: false };
    return { ...base, ...(c.global ?? {}), ...(scope === 'all' ? {} : (c.perDept?.[scope] ?? {})) };
  }, [control.data, isDept, scope]);
  const value = (k: string): unknown => (k in draft ? draft[k] : server[k]);
  const changed = Object.keys(draft).filter((k) => draft[k] !== server[k]);
  const disabled = busy || !control.data;
  const stateTone: Tone = comp ? (comp.state === 'up' ? 'ok' : comp.state === 'paused' ? 'warn' : 'bad') : 'idle';

  const put = async (body: Bag, title: string, summary: string) => {
    setBusy(true);
    const path = isDept && scope !== 'all' ? `/api/v1/ops/sim/${def.id}/_control/dept/${encodeURIComponent(scope)}` : `/api/v1/ops/sim/${def.id}/_control`;
    const r = await perform({ target: `${def.label}${isDept && scope !== 'all' ? ` (${scope})` : ''}`, action: title, method: 'PUT', path, body, summary: () => summary });
    setRes({ ...r, title });
    if (r.ok) setDraft({});
    setBusy(false);
    void control.reload();
    void stats.reload();
    refreshAll();
  };
  const apply = () => put(Object.fromEntries(changed.map((k) => [k, draft[k]])), 'Apply switches', `set ${changed.map((k) => `${k}=${String(draft[k])}`).join(', ')}`);
  const restore = async () => {
    const all = def.groups.flatMap((g) => g.switches);
    const diff = all.filter((s) => s.key in server && server[s.key] !== s.def && !(s.kind === 'text' && s.def === ''));
    if (!diff.length) {
      setRes({ ok: true, status: 200, data: { message: 'Every switch is already at its default.' }, title: 'Restore defaults' });
      setDraft({});
      return;
    }
    await put(Object.fromEntries(diff.map((s) => [s.key, s.def])), 'Restore defaults', `restored ${diff.map((s) => s.key).join(', ')}`);
  };
  const forget = async () => {
    const what =
      def.id === 'payment-gateway'
        ? 'every order, refund and callback it recorded'
        : def.id === 'department-endpoint'
          ? 'everything it received (events, duplicates, signature failures) and every switch'
          : 'every message, receipt and counter it recorded and its switches';
    const a = await ask({
      title: `Forget everything the ${def.label.toLowerCase()} recorded?`,
      confirmLabel: 'Forget everything',
      tone: 'danger',
      body: (
        <>
          This deletes {what}. Scenarios use these counters as ground truth, so resetting in the middle of a scenario makes its checks fail. The platform’s own data is not touched.
        </>
      ),
      input: { label: 'Reason, kept in the activity log (optional)', initial: '' },
    });
    if (!a.ok) return;
    setBusy(true);
    const r = await perform({ target: def.label, action: 'forget everything', reason: a.value || undefined, method: 'POST', path: `/api/v1/ops/sim/${def.id}/_reset`, body: def.id === 'sms-vendor' || def.id === 'whatsapp-vendor' ? { keepControl: false } : {} });
    setRes({ ...r, title: 'Forget everything' });
    setDraft({});
    setBusy(false);
    void control.reload();
    void stats.reload();
  };

  const rows = stats.data ? statRows(def.id, stats.data) : [];
  const overrides = isDept && control.data?.perDept ? Object.entries(control.data.perDept as Bag).filter(([, v]) => Object.values(v as Bag).some((x) => x)) : [];

  return (
    <article className="ctl-sim" aria-labelledby={`sim-${def.id}`}>
      <header>
        <h3 id={`sim-${def.id}`}>{def.label}</h3>
        <Tag tone={stateTone}>{comp ? (comp.state === 'up' ? 'UP' : comp.state === 'paused' ? 'PAUSED' : 'DOWN') : '…'}</Tag>
      </header>
      <p className="muted small">
        {def.plays} <span className="nowrap">Used by {def.scenarios}.</span>
      </p>

      <div className="ctl-truth">
        <h4>Ground truth: what it really did</h4>
        {stats.data === undefined && stats.error ? <PanelError error={stats.error} onRetry={() => void stats.reload()} what="Its counters" /> : null}
        {stats.data === undefined && !stats.error ? <div className="ctl-skel sm" aria-hidden="true" /> : null}
        {rows.length ? (
          <dl className="ctl-dl2">
            {rows.map((r) => (
              <div key={r.label}>
                <dt>{r.label}</dt>
                <dd className={r.tone ? `w-${r.tone}` : undefined}>{r.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>

      {def.id === 'scan-hub' ? <ScanHubBody /> : null}

      {hasSwitches ? (
        <div className="ctl-switches">
          {isDept ? (
            <div className="ctl-scope">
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
                    {d} · {deptName(d)}
                  </option>
                ))}
              </select>
              {overrides.length ? (
                <span className="muted small">
                  Set for: {overrides.map(([d, v]) => `${d} (${Object.entries(v as Bag).filter(([, x]) => x).map(([k]) => k).join(', ')})`).join('; ')}
                </span>
              ) : null}
            </div>
          ) : null}
          {control.data === undefined && control.error ? <PanelError error={control.error} onRetry={() => void control.reload()} what="Its switches" /> : null}
          {control.data === undefined && !control.error ? <div className="ctl-skel sm" aria-hidden="true" /> : null}
          {control.data
            ? def.groups.map((g) => {
                const n = g.switches.filter((s) => s.key in draft && draft[s.key] !== server[s.key]).length;
                return (
                  <details key={g.title} open={g.open} className="ctl-sg">
                    <summary>
                      {g.title}
                      {n ? <span className="ctl-changed">{n} changed</span> : null}
                    </summary>
                    {g.switches.map((s) => (
                      <SwitchRow key={s.key} def={s} value={value(s.key)} server={server[s.key]} disabled={disabled} onChange={(v) => setDraft((d) => ({ ...d, [s.key]: v }))} />
                    ))}
                  </details>
                );
              })
            : null}

          <div className="ctl-simact">
            <Btn size="sm" busy={busy} disabled={disabled || !changed.length} onClick={() => void apply()} title="Send only the switches you changed">
              Apply{changed.length ? ` ${changed.length} change${changed.length === 1 ? '' : 's'}` : ''}
            </Btn>
            <Btn size="sm" variant="outline" disabled={disabled} onClick={() => void restore()} title="Put every switch back to the simulator’s default; recorded counters are kept">
              Restore defaults
            </Btn>
            {changed.length ? (
              <Btn size="sm" variant="ghost" onClick={() => setDraft({})}>
                Discard
              </Btn>
            ) : null}
          </div>
        </div>
      ) : null}

      {(def.id === 'payment-gateway' || isDept) && !clockBusy ? (
        <div className="ctl-timeline">
          <span className="muted small">{def.id === 'payment-gateway' ? 'A late callback is delivered when the exam clock passes it:' : 'A department that is down is retried on the exam clock, so a day of outage takes one click:'}</span>
          <Btn size="sm" variant="outline" onClick={() => void advance(3_600_000, '1 hour')}>
            Exam clock +1 h
          </Btn>
          <Btn size="sm" variant="outline" onClick={() => void advance(86_400_000, '1 day')}>
            Exam clock +1 day
          </Btn>
        </div>
      ) : null}

      {res ? <OpResult r={res} title={res.title} /> : null}

      <footer>
        <button type="button" className="linkbtn danger" onClick={() => void forget()} disabled={busy}>
          Forget everything this simulator recorded…
        </button>
      </footer>
    </article>
  );
}

export default function SimulatorsPanel() {
  const { isAdmin } = useControl();
  return (
    <CPanel
      id="ctl-sims"
      title="Simulators"
      icon="sliders"
      lede="There are no real banks, SMS vendors, scan hubs or departments, so five simulators play them. Each keeps its own count of what really happened, which the scenario checks compare with what the platform believes, and each has switches that make it fail on purpose."
    >
      {isAdmin ? (
        <div className="ctl-simgrid">
          {SIMS.map((s) => (
            <SimCard key={s.id} def={s} />
          ))}
        </div>
      ) : (
        <p className="ctl-restricted" role="note">
          Reading the simulators and changing their switches is for the platform admin. Everything else in this room you can read.
        </p>
      )}
    </CPanel>
  );
}
