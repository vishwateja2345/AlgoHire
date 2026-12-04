/* Checks: the ten rules of the assessment, each proved by checks the owning services run on their own databases. */
import { useMemo } from 'react';
import { fmtCount, fmtHms, plural } from '../../../lib/format';
import { serviceLabel, useTechnicalNames } from '../../../lib/labels';
import { Btn } from '../../../ui/comp';
import { useControl } from './data';
import { evaluateInvariants } from './derive';
import type { CheckView, InvState } from './derive';
import { Check, Json, Note, Problem } from './parts';

const WORD: Record<InvState, string> = { holding: 'Holding', violated: 'Violated', unreachable: 'Could not be checked', unknown: 'Not checked yet' };

function CheckList({ checks }: { checks: CheckView[] }) {
  const [technical] = useTechnicalNames();
  return (
    <ul className="ctl-checks">
      {checks.map((c) => (
        <li key={c.id}>
          {technical && <span className="mono muted">{c.id} </span>}{c.name} <span className="muted">({serviceLabel(c.service)})</span>
          <b className={c.ok ? 'muted' : 'ctl-bad'}> {c.ok ? 'Passed' : 'Failed'}</b>
          {!c.ok ? <Json value={c.detail ?? null} label={`Evidence for ${c.id}`} /> : null}
        </li>
      ))}
    </ul>
  );
}

export default function Checks() {
  const { inv, examId } = useControl();
  const ev = useMemo(() => evaluateInvariants(inv.result), [inv.result]);
  const s = ev.summary;
  const broken = ev.rows.filter((r) => r.state === 'violated');
  const unchecked = [...s.unreachable, ...s.noEndpoint];

  return (
    <section aria-labelledby="ctl-checks" className="ctl-stack">
      <div>
        <h2 id="ctl-checks">Integrity checks</h2>
        <p className="muted">Check the selected examination for duplicate charges, seat allocation errors and other inconsistencies. Open a rule to see its evidence.</p>
        <div className="ctl-actions">
          <Btn busy={inv.running} disabled={!examId} onClick={() => void inv.run()}>
            Run checks
          </Btn>
          <Check checked={inv.auto} onChange={inv.setAuto} disabled={!examId}>
            Repeat every minute while viewing checks
          </Check>
          {inv.at ? (
            <span className="muted small">
              Last completed {fmtHms(inv.at)} IST · {fmtCount(inv.ms ?? 0)} ms
            </span>
          ) : null}
        </div>
      </div>

      {!examId ? <p className="muted">Select an examination to run its checks.</p> : null}
      {inv.error ? <Problem error={{ message: (inv.error as Error).message, traceId: inv.traceId }} what="The checks" onRetry={() => void inv.run()} /> : null}
      {broken.length || ev.supporting.state === 'violated' ? (
        <Note level="bad" title={broken.length ? `${broken.length === 1 ? 'Rule' : 'Rules'} ${broken.map((r) => r.def.n).join(' and ')} ${broken.length === 1 ? 'is' : 'are'} violated.` : 'A supporting check failed.'}>
          <p>
            {fmtCount(s.failed)} of {fmtCount(s.ran)} checks failed. Review the evidence under each failed rule before continuing the affected work.
          </p>
        </Note>
      ) : null}
      {inv.result && (unchecked.length > 0 || s.unconfirmed > 0 || s.couldNotRun > 0) ? (
        <Note level="warn" title="Some checks are incomplete">
          <p>{unchecked.length > 0 && `Evidence is unavailable from ${unchecked.map(serviceLabel).join(', ')}. `}
            {s.couldNotRun > 0 && `${plural(s.couldNotRun, 'expected check')} missing. `}
            {s.unconfirmed > 0 && `${plural(s.unconfirmed, 'rule')} still awaiting evidence.`}
          </p>
        </Note>
      ) : null}
      {inv.result && !inv.error && inv.result.ok && s.holding === ev.rows.length && !s.failed && !unchecked.length && !s.couldNotRun ? (
        <p role="status">All {s.holding} rules hold. {fmtCount(s.ran)} checks ran across {inv.result.services.length} services.</p>
      ) : null}
      {inv.error && inv.at ? <p className="ctl-warn">Showing the previous run from {fmtHms(inv.at)} IST.</p> : null}

      {examId ? (
        <div className="table-wrap">
          <table className="dt">
            <thead>
              <tr>
                <th scope="col" className="r">
                  No.
                </th>
                <th scope="col">Rule</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {ev.rows.map((r) => {
                const passed = r.checks.filter((c) => c.ok).length;
                return (
                  <tr key={r.def.n}>
                    <td className="num r">{r.def.n}</td>
                    <td>
                      <b>{r.def.title}</b>
                      <details className="ctl-disc" open={r.state === 'violated'}>
                        <summary>Rule and evidence</summary>
                        <p>{r.def.statement}</p>
                        {r.def.note && <p className="muted small">{r.def.note}</p>}
                        {r.checks.length > 0 && <CheckList checks={r.checks} />}
                        {r.blockedBy.length > 0 && <p className="ctl-warn">Awaiting evidence from {r.blockedBy.map(serviceLabel).join(', ')}.</p>}
                      </details>
                    </td>
                    <td className={`nowrap ${r.state === 'violated' ? 'ctl-bad' : r.state === 'unreachable' || (r.state === 'unknown' && inv.result) ? 'ctl-warn' : inv.result ? '' : 'muted'}`}>
                      <b>{r.state === 'unknown' && inv.result ? WORD.unreachable : WORD[r.state]}</b>
                      {r.checks.length ? (
                        <div className="muted small">
                          {passed} of {r.checks.length} checks passed
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {ev.supporting.checks.length ? (
        <details className="ctl-disc" open={ev.supporting.state === 'violated'}>
          <summary>Other checks that support these rules ({ev.supporting.checks.length})</summary>
          <p className="muted small">Additional checks cover accounts, roll numbers, bookkeeping, stored files and event history.</p>
          <CheckList checks={ev.supporting.checks} />
        </details>
      ) : null}
    </section>
  );
}
