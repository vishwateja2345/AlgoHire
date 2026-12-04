import { useMemo, useState } from 'react';
import { api } from '../../../lib/api';
import type { Query } from '../../../lib/hooks';
import { Btn, Field, Panel } from '../../../ui/comp';
import { Consequences, DataTable, ResultNote, useCan, useConfirmed } from '../kit';
import type { Col } from '../kit';
import { Stamp } from '../deskkit/kit';
import { Note, Callout as Alert } from '../review/calm';
import { overridesOf } from './types';
import type { NormSpec, ShiftOverride, SpecList, SpecView } from './types';

const SHIFTS = [1, 2, 3];
const marks = (n: number | undefined): string => (n === undefined ? '—' : n.toFixed(2));

/** The pins of one specification: a pinned shift is normalised with the numbers written here, not the numbers in its sheets. Amber, because it is an exception someone must be able to see. */
export function Pins({ spec }: { spec: NormSpec | null | undefined }) {
  const pins = overridesOf(spec);
  if (!pins.length) return <span className="muted">none: every shift uses its own sheets</span>;
  return (
    <span className="rd-pins">
      {pins.map(([shift, o]) => (
        <span key={shift} className="rd-pin" title="Pinned: this shift is normalised with these numbers instead of the numbers in its sheets">
          <b>Shift {shift} pinned</b> {o.mean !== undefined ? `mean ${marks(o.mean)}` : ''}
          {o.mean !== undefined && o.sd !== undefined ? ', ' : ''}
          {o.sd !== undefined ? `standard deviation ${marks(o.sd)}` : ''}
        </span>
      ))}
    </span>
  );
}

interface Draft {
  sd: 'population' | 'sample';
  rounding: number;
  pins: Record<number, { on: boolean; mean: string; sd: string }>;
  reason: string;
}
const draftFrom = (s: NormSpec | undefined): Draft => ({
  sd: s?.sd ?? 'population',
  rounding: s?.rounding ?? 2,
  pins: Object.fromEntries(SHIFTS.map((n) => [n, { on: !!s?.overrides?.[String(n)], mean: s?.overrides?.[String(n)]?.mean?.toString() ?? '', sd: s?.overrides?.[String(n)]?.sd?.toString() ?? '' }])),
  reason: '',
});

function specOf(d: Draft): { spec: NormSpec; errors: string[] } {
  const errors: string[] = [];
  const overrides: Record<string, ShiftOverride> = {};
  for (const n of SHIFTS) {
    const p = d.pins[n]!;
    if (!p.on) continue;
    const o: ShiftOverride = {};
    let bad = false;
    if (p.mean.trim() !== '') {
      const v = Number(p.mean);
      if (!Number.isFinite(v)) (errors.push(`Shift ${n}: the mean must be a number of marks.`), (bad = true));
      else o.mean = v;
    }
    if (p.sd.trim() !== '') {
      const v = Number(p.sd);
      if (!Number.isFinite(v) || v < 0) (errors.push(`Shift ${n}: the standard deviation must be a number of marks, 0 or more.`), (bad = true));
      else o.sd = v;
    }
    if (!bad && o.mean === undefined && o.sd === undefined) errors.push(`Shift ${n} is pinned but has neither a mean nor a standard deviation.`);
    if (o.mean !== undefined || o.sd !== undefined) overrides[String(n)] = o;
  }
  return { spec: { method: 'zscore-v1', sd: d.sd, rounding: d.rounding, overrides }, errors };
}

export function SpecsPanel({ path, specs }: { path: (s: string) => string | null; specs: Query<SpecList> }) {
  const canAct = useCan('results_officer');
  const { run, busy } = useConfirmed();
  const list = useMemo(() => (specs.data ? [...specs.data.specs].sort((a, b) => b.version - a.version) : undefined), [specs.data]);
  const latest = list?.[0];
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(undefined));
  const [problems, setProblems] = useState<string[]>([]);
  const [done, setDone] = useState<string | null>(null);

  const start = () => {
    setDraft(draftFrom(latest?.spec));
    setProblems([]);
    setDone(null);
    setOpen(true);
  };

  const save = async () => {
    const { spec, errors } = specOf(draft);
    if (draft.reason.trim().length < 3) errors.push('Give the reason for this specification (at least a few words): it is kept with the version.');
    setProblems(errors);
    if (errors.length) return;
    const pins = overridesOf(spec);
    const was = overridesOf(latest?.spec);
    const res = await run(
      {
        title: `Publish normalisation specification ${(latest?.version ?? 0) + 1}?`,
        confirmLabel: `Publish specification ${(latest?.version ?? 0) + 1}`,
        tone: pins.length ? 'danger' : undefined,
        body: (
          <Consequences
            lead="A specification is never edited, only replaced by a newer version."
            items={[
              pins.length ? (
                <>
                  <b>Pinned:</b> {pins.map(([s, o]) => `Shift ${s} (${[o.mean !== undefined ? `mean ${marks(o.mean)}` : '', o.sd !== undefined ? `standard deviation ${marks(o.sd)}` : ''].filter(Boolean).join(', ')})`).join('; ')}. A pinned shift ignores its own sheets for these numbers.
                </>
              ) : was.length ? (
                <>
                  <b>Pins removed:</b> every shift goes back to the mean and standard deviation of its own sheets.
                </>
              ) : (
                'No shift is pinned: every shift uses the mean and standard deviation of its own sheets.'
              ),
              'Nothing already published changes. Marks move only when you run normalisation again and stage a correction revision from it.',
              'A normalisation made with an older specification is treated as out of date by the publication gate.',
            ]}
          />
        ),
      },
      () => api<{ version: number }>(path('/scoring/normalisation/specs')!, { method: 'POST', body: { spec, reason: draft.reason.trim() } }),
      { errorPrefix: 'Specification not published' },
    );
    if (res.ok) {
      setDone(`Specification ${res.value.version} is published. Run normalisation with it next, then stage a revision.`);
      setOpen(false);
      void specs.reload();
    }
  };

  const cols: Array<Col<SpecView>> = [
    {
      key: 'v',
      header: 'Version',
      cell: (s) => (
        <span className="nowrap">
          <b>Version {s.version}</b>
          {s.version === latest?.version ? ' (latest)' : ''}
        </span>
      ),
      sort: (s) => s.version,
    },
    { key: 'sd', header: 'Standard deviation', cell: (s) => (s.spec.sd === 'sample' ? 'sample (n − 1)' : 'population (n)'), sort: (s) => s.spec.sd, nowrap: true, hide: 'md' },
    { key: 'rd', header: 'Rounding', cell: (s) => `${s.spec.rounding} decimal${s.spec.rounding === 1 ? '' : 's'}`, sort: (s) => s.spec.rounding, nowrap: true, hide: 'md' },
    { key: 'pins', header: 'Per-shift overrides', cell: (s) => <Pins spec={s.spec} />, sort: (s) => overridesOf(s.spec).length },
    { key: 'why', header: 'Reason', cell: (s) => <span title={s.reason}>{s.reason.length > 70 ? `${s.reason.slice(0, 69)}…` : s.reason}</span>, hide: 'lg' },
    { key: 'at', header: 'Created', cell: (s) => <Stamp at={s.createdAt} />, sort: (s) => Date.parse(s.createdAt), nowrap: true },
  ];

  return (
    <Panel
      title="Normalisation specification"
      dense
      actions={
        canAct && !open ? (
          <Btn size="sm" onClick={start} disabled={!list}>
            New version
          </Btn>
        ) : null
      }
    >
      <Note>
        <b>Normalised mark = (raw mark − shift mean) ÷ shift standard deviation × overall standard deviation + overall mean, rounded to 2 decimal places.</b> A shift’s mean and standard deviation come from its own sheets unless a specification pins them. Pinning is how a wrong normalisation gets in; a new version without the pin is how it is fixed.
      </Note>
      {done ? (
        <div style={{ marginTop: 10 }}>
          <ResultNote title="Specification published" onClose={() => setDone(null)}>
            {done}
          </ResultNote>
        </div>
      ) : null}

      {open ? (
        <form
          className="form rd-spec-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <h4 className="cm-h">
            New version {(latest?.version ?? 0) + 1}, starting from version {latest?.version ?? '—'}
          </h4>
          <div className="fgrid">
            <Field label="Standard deviation">
              <select value={draft.sd} onChange={(e) => setDraft({ ...draft, sd: e.target.value as Draft['sd'] })}>
                <option value="population">Population (divide by n)</option>
                <option value="sample">Sample (divide by n − 1)</option>
              </select>
            </Field>
            <Field label="Rounding of the normalised mark">
              <select value={draft.rounding} onChange={(e) => setDraft({ ...draft, rounding: Number(e.target.value) })}>
                <option value={2}>2 decimals</option>
                <option value={1}>1 decimal</option>
                <option value={0}>Whole marks</option>
              </select>
            </Field>
          </div>
          <fieldset className="rd-pinset">
            <legend>Pin a shift (replace the numbers its sheets give)</legend>
            <p className="dk-sub">Leave a shift unpinned to use its own sheets. A pinned shift needs a mean, a standard deviation, or both, in marks.</p>
            {SHIFTS.map((n) => {
              const p = draft.pins[n]!;
              const set = (patch: Partial<Draft['pins'][number]>) => setDraft({ ...draft, pins: { ...draft.pins, [n]: { ...p, ...patch } } });
              return (
                <div key={n} className="rd-pinrow">
                  <label className="check">
                    <input type="checkbox" checked={p.on} onChange={(e) => set({ on: e.target.checked })} />
                    <span>
                      Pin <b>Shift {n}</b>
                    </span>
                  </label>
                  <Field label="Mean (marks)">
                    <input inputMode="decimal" value={p.mean} onChange={(e) => set({ mean: e.target.value })} disabled={!p.on} placeholder="for example 71.00" />
                  </Field>
                  <Field label="Standard deviation (marks)">
                    <input inputMode="decimal" value={p.sd} onChange={(e) => set({ sd: e.target.value })} disabled={!p.on} placeholder="for example 20.50" />
                  </Field>
                </div>
              );
            })}
          </fieldset>
          <Field label="Reason for this version" required hint="Kept with the version. Say what was wrong or what the Board decided.">
            <textarea rows={2} maxLength={500} value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} placeholder="For example: the mean of Shift 2 was fixed at 62.00 in error; back to its own sheets." />
          </Field>
          {problems.length ? (
            <Alert tone="bad" title="Check these">
              <ul className="dk-textlist">
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
          <div className="row">
            <Btn type="submit" busy={busy}>
              Publish version {(latest?.version ?? 0) + 1}
            </Btn>
            <Btn type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Btn>
          </div>
        </form>
      ) : null}

      <div style={{ marginTop: 12 }}>
        <DataTable
          label="Normalisation specifications"
          rows={list}
          columns={cols}
          rowKey={(s) => String(s.version)}
          error={specs.error}
          onRetry={() => void specs.reload()}
          service="Scoring"
          refreshing={specs.refreshing}
          pageSize={0}
          maxHeight={300}
          rowClass={(s) => (overridesOf(s.spec).length ? 'rd-pinned' : undefined)}
          emptyTitle="No specification yet"
          footer={<span className="muted">The latest version is used by a new normalisation unless another is chosen. A version with a pinned shift is marked in the table.</span>}
        />
      </div>
    </Panel>
  );
}
