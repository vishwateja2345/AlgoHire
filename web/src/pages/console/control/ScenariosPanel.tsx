/* Scenario cheat-sheet: the 18 scenarios of the assessment and the one-line command that runs each against this platform. Nothing here is a result. */
import { useMemo, useState } from 'react';
import { CopyButton } from '../../../ui/comp';
import { useControl } from './data';
import { DOCS, SCALES, SCENARIOS } from './scenarios-data';
import { Cmd, CPanel, FilterChips } from './widgets';

type Runner = 'npm' | 'make';

export default function ScenariosPanel() {
  const { examId } = useControl();
  const [runner, setRunner] = useState<Runner>('npm');
  const [seed, setSeed] = useState('1');
  const [scale, setScale] = useState<string>('small');
  const [here, setHere] = useState(false);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const flags = useMemo(() => {
    const sd = seed.trim() || '1';
    if (runner === 'make') return `seed=${sd} scale=${scale}`;
    return `--seed ${sd} --scale ${scale}${here && origin ? ` --base ${origin}` : ''}`;
  }, [runner, seed, scale, here, origin]);
  const cmd = (n: number | 'all'): string => (runner === 'make' ? (n === 'all' ? `make scenarios ${flags}` : `make scenario n=${n} ${flags}`) : `npm run scenario -- run ${n} ${flags}`);
  const list = runner === 'make' ? 'make scenarios  # runs all 18' : 'npm run scenario -- list';
  const inv = examId ? (runner === 'make' ? `docker compose --profile tools run --rm scenario invariants ${examId}` : `npm run scenario -- invariants ${examId}${here && origin ? ` --base ${origin}` : ''}`) : '';

  return (
    <CPanel
      id="ctl-scenarios"
      title="Scenarios"
      icon="list"
      lede="Each scenario provisions its own exam, injects its faults through the interfaces you see above, and finishes by checking every invariant. The same seed gives the same data and the same faults."
      foot={
        <div className="ctl-docs">
          <h3>Documents</h3>
          <ul>
            {DOCS.map((d) => (
              <li key={d.path}>
                <code>{d.path}</code>
                <span className="muted"> {d.what}</span>
              </li>
            ))}
          </ul>
          <p className="muted small">They are in the repository; this site does not serve them. The pass or fail of a run is printed by the runner and, for the invariants, shown in the panel above.</p>
        </div>
      }
    >
      <div className="ctl-runner">
        <FilterChips<Runner>
          label="How you run it"
          value={runner}
          onChange={setRunner}
          options={[
            { id: 'npm', label: 'From the repository (npm)' },
            { id: 'make', label: 'In the compose network (make)' },
          ]}
        />
        <label className="inl">
          Seed
          <input value={seed} onChange={(e) => setSeed(e.target.value)} aria-label="Seed" inputMode="text" size={6} />
        </label>
        <label className="inl">
          Scale
          <select value={scale} onChange={(e) => setScale(e.target.value)} aria-label="Scale">
            {SCALES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        {runner === 'npm' ? (
          <label className="inl chk">
            <input type="checkbox" checked={here} onChange={(e) => setHere(e.target.checked)} /> Target this site ({origin.replace(/^https?:\/\//, '')})
          </label>
        ) : null}
      </div>

      <div className="ctl-top-cmds">
        <div>
          <span className="muted small">List the scenarios</span>
          <Cmd text={list} />
        </div>
        <div>
          <span className="muted small">Run all 18, one after another</span>
          <Cmd text={cmd('all')} />
        </div>
        {inv ? (
          <div>
            <span className="muted small">Check the invariants of this exam</span>
            <Cmd text={inv} />
          </div>
        ) : null}
      </div>

      <div className="table-wrap">
        <table className="dt dense ctl-sct">
          <thead>
            <tr>
              <th scope="col" className="r">
                No.
              </th>
              <th scope="col">Scenario and where to watch it</th>
              <th scope="col">Command</th>
            </tr>
          </thead>
          <tbody>
            {SCENARIOS.map((s) => (
              <tr key={s.n}>
                <td className="r no">{s.n}</td>
                <td>
                  <span className="t">{s.title}</span>
                  {s.watch ? (
                    <span className="w">
                      <b>Watch:</b> {s.watch}
                    </span>
                  ) : null}
                </td>
                <td>
                  <div className="ctl-cmd sm">
                    <code>{cmd(s.n)}</code>
                    <CopyButton text={cmd(s.n)} label="Copy" />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </CPanel>
  );
}
