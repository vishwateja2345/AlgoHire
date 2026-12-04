/* Invariants: the ten promises of the assessment, checked against what every service holds in its own database. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ago, fmtCount, fmtStamp, plural } from '../../../lib/format';
import { Btn } from '../../../ui/comp';
import { Icon } from '../../../ui/Icon';
import { useControl, useTick } from './data';
import { evaluateInvariants } from './derive';
import type { CheckView, InvRow, InvState } from './derive';
import { SERVICE_OF_PREFIX, prefixOf } from './invariants-map';
import { stageById } from './stages';
import { CPanel, FilterChips, Glyph, JsonView, Legend, PanelError, Tag, Toggle } from './widgets';
import type { Tone } from './widgets';

const TONE: Record<InvState, Tone> = { holding: 'ok', violated: 'bad', unreachable: 'warn', unknown: 'idle' };
const WORD: Record<InvState, string> = { holding: 'HOLDING', violated: 'VIOLATED', unreachable: 'UNREACHABLE', unknown: 'NOT CHECKED' };
type Filter = 'all' | 'violated' | 'unconfirmed' | 'holding';

function CheckList({ checks, blockedBy }: { checks: CheckView[]; blockedBy: string[] }) {
  return (
    <div className="ctl-checks">
      {checks.map((c) => (
        <details key={c.id} className={c.ok ? 'ok' : 'bad'} open={!c.ok}>
          <summary>
            <Glyph tone={c.ok ? 'ok' : 'bad'} size={13} />
            <span className="mono id">{c.id}</span>
            <span className="nm">{c.name}</span>
            <span className="muted svc">{c.service}</span>
            <Tag tone={c.ok ? 'ok' : 'bad'} glyph={false}>
              {c.ok ? 'HOLDING' : 'VIOLATED'}
            </Tag>
          </summary>
          <div className="ev">
            <div className="muted small">{c.ok ? 'What the check found' : 'Evidence of the violation'}</div>
            <JsonView value={c.detail ?? null} maxHeight={c.ok ? 160 : 280} label={`${c.id} detail`} />
          </div>
        </details>
      ))}
      {blockedBy.map((s) => (
        <div key={s} className="ctl-blocked">
          <Glyph tone="warn" size={13} />
          <span>
            <b>{s}</b> did not answer, so its checks for this invariant did not run.
          </span>
        </div>
      ))}
    </div>
  );
}

export default function InvariantsPanel() {
  const { inv, examId, focus, setFocus } = useControl();
  const tick = useTick();
  const ev = useMemo(() => evaluateInvariants(inv.result), [inv.result]);
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<Set<number | 'supporting'>>(new Set());
  const def = stageById(focus);
  const seen = useRef<unknown>(null);

  // failures open themselves: a violation is never hidden behind a click
  useEffect(() => {
    if (!inv.result || seen.current === inv.result) return;
    seen.current = inv.result;
    setOpen((cur) => {
      const next = new Set(cur);
      for (const r of ev.rows) if (r.state === 'violated') next.add(r.def.n);
      if (ev.supporting.state === 'violated') next.add('supporting');
      return next;
    });
  }, [inv.result, ev]);

  const toggle = (k: number | 'supporting') =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  const rows = ev.rows.filter((r) => (filter === 'all' ? true : filter === 'violated' ? r.state === 'violated' : filter === 'holding' ? r.state === 'holding' : r.state === 'unreachable' || r.state === 'unknown'));
  const s = ev.summary;
  const anyViolation = s.violated > 0 || ev.supporting.state === 'violated';
  const failedIds = inv.result ? inv.result.failed.map((f) => f.id) : [];
  const brokenNums = ev.rows.filter((r) => r.state === 'violated').map((r) => r.def.n);

  const banner = !inv.result ? (
    <div className="ctl-alarm idle" role="status">
      <Glyph tone="idle" size={20} />
      <div>
        <b>Not checked yet.</b> Press <b>Check invariants</b>. Every service computes its own checks from its own database; nothing is cached, and a service that does not answer is named, never skipped.
      </div>
    </div>
  ) : (
    <>
      {anyViolation ? (
        <div className="ctl-alarm bad" role="alert">
          <Glyph tone="bad" size={22} />
          <div>
            <b>
              {brokenNums.length ? `${brokenNums.length === 1 ? 'Invariant' : 'Invariants'} ${brokenNums.join(' and ')} ${brokenNums.length === 1 ? 'is' : 'are'} VIOLATED` : 'A supporting check FAILED'}
              : {s.failed} of {fmtCount(s.ran)} checks failed ({failedIds.join(', ')}).
            </b>
            <div>The evidence is open below. A violation means the platform broke a promise it makes to candidates; stop and find out why before anything else runs.</div>
          </div>
        </div>
      ) : null}
      {s.unreachable.length || s.noEndpoint.length ? (
        <div className="ctl-alarm warn" role="alert">
          <Glyph tone="warn" size={22} />
          <div>
            <b>
              {s.couldNotRun ? `${plural(s.couldNotRun, 'check')} could not run: ` : ''}
              {[...s.unreachable, ...s.noEndpoint].join(', ')} {s.unreachable.length + s.noEndpoint.length === 1 ? 'is' : 'are'} {s.noEndpoint.length && !s.unreachable.length ? 'not reporting checks' : 'unreachable'}.
            </b>
            <div>
              {s.unconfirmed} {s.unconfirmed === 1 ? 'invariant cannot' : 'invariants cannot'} be confirmed while that is so. An unreachable service is a gap in the proof, not a pass.
            </div>
          </div>
        </div>
      ) : null}
      {!anyViolation && !s.unreachable.length && !s.noEndpoint.length ? (
        <div className="ctl-alarm ok" role="status">
          <Glyph tone="ok" size={20} />
          <div>
            <b>All {s.holding} invariants are holding.</b> {fmtCount(s.ran)} checks ran across {inv.result.services.length} services and every one passed.
          </div>
        </div>
      ) : null}
    </>
  );

  return (
    <CPanel
      id="ctl-invariants"
      title="Invariants"
      icon="shield-check"
      lede="The ten promises of the assessment. Each is proven by checks the owning services run against their own databases; the evidence is the check ids on the right."
      className="ctl-inv"
      actions={
        <>
          <Toggle checked={inv.auto} onChange={inv.setAuto} label="Check every 10 seconds" disabled={!examId} />
          <span className="ctl-autol">Check every 10 s</span>
          <Btn variant="cta" busy={inv.running} disabled={!examId} onClick={() => void inv.run()} icon="shield-check">
            Check invariants
          </Btn>
        </>
      }
      foot={
        <>
          <Legend
            items={[
              { tone: 'ok', word: 'HOLDING', means: 'every check for it ran and passed' },
              { tone: 'bad', word: 'VIOLATED', means: 'at least one check failed; the evidence is open' },
              { tone: 'warn', word: 'UNREACHABLE', means: 'a service that owns evidence for it did not answer' },
              { tone: 'idle', word: 'NOT CHECKED', means: 'no result yet, or no check reported' },
            ]}
          />
          <p className="muted small">
            {inv.at ? (
              <>
                Last checked {fmtStamp(inv.at, true)} ({ago(Math.max(0, tick - inv.at))}), took {fmtCount(inv.ms ?? 0)} ms
                {inv.traceId ? <span className="mono"> · trace {inv.traceId}</span> : null}.{' '}
              </>
            ) : null}
            Check ids are the services' own (PAY, APPS, ALLOC, CARD, SCAN, KEYS, SCORE, RES, LOOK, NOTIF, DEPT, IDEN, LEDGER). One check can support only one numbered invariant here; the rest are listed as supporting checks.
          </p>
        </>
      }
    >
      {!examId ? <p className="muted">Create or choose an examination first; invariants are checked per exam.</p> : null}
      {inv.error ? <PanelError error={inv.error} onRetry={() => void inv.run()} what="The invariant checks" /> : null}
      {examId ? banner : null}

      {examId ? (
        <>
          <div className="ctl-filterbar">
            <FilterChips<Filter>
              label="Show invariants"
              value={filter}
              onChange={setFilter}
              options={[
                { id: 'all', label: 'All 10', count: 10 },
                { id: 'violated', label: 'Violated', count: s.violated },
                { id: 'unconfirmed', label: 'Unconfirmed', count: s.unconfirmed },
                { id: 'holding', label: 'Holding', count: s.holding },
              ]}
            />
            {def ? (
              <button type="button" className="ctl-focus" onClick={() => setFocus(null)}>
                {def.label}: invariants {def.invariants.join(', ')} <span aria-hidden="true">×</span>
                <span className="sr-only">Clear the pipeline filter</span>
              </button>
            ) : null}
          </div>

          <div className="table-wrap">
            <table className="dt ctl-it">
              <thead>
                <tr>
                  <th scope="col" className="r">
                    No.
                  </th>
                  <th scope="col">Invariant</th>
                  <th scope="col">Status</th>
                  <th scope="col">Evidence (check ids)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <Row key={r.def.n} r={r} open={open.has(r.def.n)} onToggle={() => toggle(r.def.n)} related={!!def && def.invariants.includes(r.def.n)} />
                ))}
                {filter === 'all' || filter === 'violated' ? (
                  <tr className={`ctl-irow t-${TONE[ev.supporting.state]}`}>
                    <td className="r no">
                      <span className="muted">+</span>
                    </td>
                    <td>
                      <button type="button" className="ctl-expand" aria-expanded={open.has('supporting')} onClick={() => toggle('supporting')}>
                        <Icon name={open.has('supporting') ? 'chevron-down' : 'chevron-right'} size={16} />
                        <span>
                          <b>Supporting checks</b>
                          <span className="stmt muted">Not tied to one numbered invariant: identity accounts, roll-number hygiene, outbox bookkeeping, object storage, the history ledger.</span>
                        </span>
                      </button>
                      {open.has('supporting') && ev.supporting.checks.length ? <CheckList checks={ev.supporting.checks} blockedBy={[]} /> : null}
                    </td>
                    <td>
                      <Tag tone={TONE[ev.supporting.state]}>{WORD[ev.supporting.state]}</Tag>
                    </td>
                    <td>
                      <span className="ctl-ids">
                        {ev.supporting.checks.length ? (
                          [...new Set(ev.supporting.checks.map((c) => prefixOf(c.id)))].map((p) => (
                            <span key={p} className="id">
                              {p}
                              <span className="muted">{ev.supporting.checks.filter((c) => prefixOf(c.id) === p && c.ok).length}/{ev.supporting.checks.filter((c) => prefixOf(c.id) === p).length}</span>
                            </span>
                          ))
                        ) : (
                          <span className="muted">none yet</span>
                        )}
                      </span>
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
            {rows.length === 0 ? <p className="muted ctl-pad">No invariant matches this filter.</p> : null}
          </div>
        </>
      ) : null}
    </CPanel>
  );
}

function Row({ r, open, onToggle, related }: { r: InvRow; open: boolean; onToggle: () => void; related: boolean }) {
  const passed = r.checks.filter((c) => c.ok).length;
  return (
    <tr className={`ctl-irow t-${TONE[r.state]}${related ? ' is-rel' : ''}`}>
      <td className="r no">
        <span className="n">{r.def.n}</span>
      </td>
      <td>
        <button type="button" className="ctl-expand" aria-expanded={open} onClick={onToggle}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={16} />
          <span>
            <span className="stmt">{r.def.statement}</span>
            {r.def.note && open ? <span className="note muted">{r.def.note}</span> : null}
          </span>
        </button>
        {open ? (
          r.checks.length || r.blockedBy.length ? (
            <CheckList checks={r.checks} blockedBy={r.blockedBy} />
          ) : (
            <p className="muted small ctl-pad">No check has reported for this invariant yet.</p>
          )
        ) : null}
      </td>
      <td>
        <Tag tone={TONE[r.state]}>{WORD[r.state]}</Tag>
        {r.state === 'unreachable' ? <div className="muted small">{r.blockedBy.join(', ')}</div> : null}
      </td>
      <td>
        <span className="ctl-ids">
          {r.def.ids.map((id) => {
            const c = r.checks.find((x) => x.id === id);
            const svc = SERVICE_OF_PREFIX[prefixOf(id)];
            const miss = !c && r.blockedBy.includes(svc ?? '');
            return (
              <span key={id} className={`id ${c ? (c.ok ? 'ok' : 'bad') : miss ? 'warn' : 'idle'}`} title={c ? c.name : miss ? `${svc} did not answer` : 'not reported'}>
                {id}
              </span>
            );
          })}
        </span>
        {r.checks.length ? (
          <span className="muted small ctl-pc">
            {passed}/{r.checks.length} passed
          </span>
        ) : null}
      </td>
    </tr>
  );
}
