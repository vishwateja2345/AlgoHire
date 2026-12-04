import { useMemo, useRef, useState } from 'react';
import { ApiError, api, fmtInr, newKey } from '../../../lib/api';
import { fmtCount, fromIstInput } from '../../../lib/format';
import { useApi, useQuery } from '../../../lib/hooks';
import { Btn, Field, Panel } from '../../../ui/comp';
import { Consequences, DataTable, useConfirmed } from '../kit';
import { Callout, Note, Outcome } from '../review/calm';
import { DROPPED, QN, SHIFTS, KIND_TEXT, entryText, kindOf } from './types';
import type { KeyVersion, Objection, VersionDetail } from './types';

interface Staged {
  shift: number;
  q: number;
  mode: 'CHANGE' | 'MULTI' | 'DROP';
  answers: string[];
}
const after = (s: Staged): string => (s.mode === 'DROP' ? DROPPED : [...s.answers].sort().join(''));
const keyOf = (s: { shift: number; q: number }): string => `${s.shift}:${s.q}`;

interface Impact {
  filed: number;
  awaiting: number;
  more: boolean;
}

/** How many objections are filed on each staged question (and how many are still awaiting payment), counted from the objection list: up to 500 per question. */
function useImpacts(path: (s: string) => string | null, staged: Staged[]) {
  const k = staged.map(keyOf).join('|');
  return useQuery<Record<string, Impact>>(
    async (signal) => {
      const out: Record<string, Impact> = {};
      await Promise.all(
        staged.map(async (s) => {
          const get = (status: string) => {
            const p = path(`/objections?shift=${s.shift}&q=${s.q}&status=${status}&limit=500`);
            return p ? api<{ items: Objection[]; nextCursor: string | null }>(p, { signal }) : Promise.resolve({ items: [] as Objection[], nextCursor: null });
          };
          const [filed, awaiting] = await Promise.all([get('FILED'), get('AWAITING_PAYMENT')]);
          out[keyOf(s)] = { filed: filed.items.length, awaiting: awaiting.items.length, more: !!filed.nextCursor };
        }),
      );
      return out;
    },
    [k],
    { enabled: staged.length > 0 },
  );
}

export function PublishForm({ path, latest, feePaise, filedTotal, onPublished }: { path: (s: string) => string | null; latest: KeyVersion | undefined; feePaise: number; filedTotal: number | undefined; onPublished: () => void }) {
  const detail = useApi<VersionDetail>(latest ? path(`/keys/versions/${latest.version}`) : null);
  const { run, busy } = useConfirmed();
  const [staged, setStaged] = useState<Staged[]>([]);
  const [shift, setShift] = useState(2);
  const [qText, setQText] = useState('');
  const [mode, setMode] = useState<Staged['mode']>('CHANGE');
  const [letters, setLetters] = useState<string[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [deadline, setDeadline] = useState('');
  const [force, setForce] = useState(false);
  const [done, setDone] = useState<null | { version: number; decided: number; upheld: number; rejected: number }>(null);
  // one Idempotency-Key per exact request: a retry of the same publication is safe, a different one gets its own key
  const idem = useRef<{ sig: string; key: string }>({ sig: '', key: '' });
  const impacts = useImpacts(path, staged);

  const q = Number(qText);
  const current = detail.data?.shifts?.[String(shift)]?.[q - 1];
  const isFinal = !!latest?.finalisedAt;
  const nextVersion = (latest?.version ?? 0) + 1;

  const add = () => {
    setProblem(null);
    if (!Number.isInteger(q) || q < 1 || q > QN) return setProblem(`Question must be a number from 1 to ${QN}.`);
    if (staged.some((s) => s.shift === shift && s.q === q)) return setProblem(`Shift ${shift} Q${q} is already in this revision. Remove it first to change it.`);
    if (mode === 'CHANGE' && letters.length !== 1) return setProblem('Choose exactly one correct answer.');
    if (mode === 'MULTI' && letters.length < 2) return setProblem('Choose two or more accepted answers.');
    const s: Staged = { shift, q, mode, answers: mode === 'DROP' ? [] : letters };
    if (current !== undefined && after(s) === current) return setProblem(`That is already the key entry for Shift ${shift} Q${q}, so it would change nothing.`);
    setStaged((x) => [...x, s].sort((a, b) => a.shift - b.shift || a.q - b.q));
    setQText('');
    setLetters([]);
  };

  const totals = useMemo(() => {
    const d = impacts.data;
    if (!d) return null;
    const t = staged.reduce((t, s) => ({ filed: t.filed + (d[keyOf(s)]?.filed ?? 0), awaiting: t.awaiting + (d[keyOf(s)]?.awaiting ?? 0), capped: t.capped || !!d[keyOf(s)]?.more }), { filed: 0, awaiting: 0, capped: false });
    // the other filed objections are on questions this revision leaves alone, so deciding them against it does not uphold them
    return { ...t, others: filedTotal !== undefined && !t.capped ? Math.max(0, filedTotal - t.filed) : null };
  }, [impacts.data, staged, filedTotal]);

  const publish = async () => {
    if (!latest) return;
    if (reason.trim().length < 3) return setProblem('Give the reason for this revision (at least a few words): it is kept with the version and shown to the departments.');
    const dl = deadline ? fromIstInput(deadline) : null;
    if (deadline && !dl) return setProblem('The objection deadline is not a valid date and time.');
    if (isFinal && !force) return setProblem(`Version ${latest.version} is final. Tick the box to publish a new version anyway.`);
    setProblem(null);
    const changes = staged.map((s) => (s.mode === 'DROP' ? { shift: s.shift, q: s.q, drop: true } : { shift: s.shift, q: s.q, answers: after(s) }));
    const sig = JSON.stringify([latest.version, reason.trim(), dl, isFinal, changes]);
    if (idem.current.sig !== sig) idem.current = { sig, key: newKey() };
    const res = await run(
      {
        title: `Publish version ${nextVersion} for all shifts?`,
        confirmLabel: `Publish version ${nextVersion}`,
        tone: isFinal ? 'danger' : undefined,
        body: (
          <Consequences
            lead={`${fmtCount(staged.length)} change${staged.length === 1 ? '' : 's'} across ${new Set(staged.map((s) => s.shift)).size} shift${new Set(staged.map((s) => s.shift)).size === 1 ? '' : 's'}.`}
            items={[
              <>
                <b>One version, every shift:</b> version {nextVersion} carries the full key of Shift 1, 2 and 3. Scoring re-scores every sheet of every shift against it, or none.
              </>,
              totals ? (
                <>
                  {totals.capped ? 'At least ' : ''}
                  <b>{fmtCount(totals.filed)}</b> filed objections are on these questions; this publication decides them and upholds them, because the key entry changes. That triggers <b>{fmtCount(totals.filed)} × {fmtInr(feePaise)} = {fmtInr(totals.filed * feePaise)}</b> in refunds, each exactly once.
                  {totals.others ? ` The other ${fmtCount(totals.others)} filed objections are on questions that do not change; they are decided too and are not upheld.` : ''}
                </>
              ) : (
                'Filed objections are decided by this publication (upheld only where the key entry changes); each upheld one is refunded once.'
              ),
              'Every candidate’s marks are recomputed; each can see which questions moved them.',
              isFinal ? `Version ${latest.version} stays on record as final. Results built on it become out of date and a correction revision will be needed.` : 'Anything built on the previous version (a staged result revision) is withdrawn.',
            ]}
          />
        ),
      },
      () =>
        api<{ version: number; decisions: { decided: number; upheld: number; rejected: number } | null }>(path('/keys/versions')!, {
          method: 'POST',
          headers: { 'Idempotency-Key': idem.current.key },
          body: {
            basedOn: latest.version,
            status: 'REVISED',
            reason: reason.trim(),
            ...(dl ? { objectionDeadline: dl } : {}),
            ...(isFinal ? { force: true } : {}),
            changes,
          },
        }),
      { errorPrefix: 'Not published' },
    );
    if (res.ok) {
      setDone({ version: res.value.version, ...(res.value.decisions ?? { decided: 0, upheld: 0, rejected: 0 }) });
      setStaged([]);
      setReason('');
      setForce(false);
      onPublished();
    } else if (res.error instanceof ApiError && res.error.code === 'STALE_BASE') {
      setProblem('Somebody published a newer version while you were working. The list has been refreshed; check the changes against it and publish again.');
      onPublished();
    }
  };

  if (!latest) {
    return <Callout title="There is no key to revise yet">A revision is built on an existing version. The first, provisional key is published once for all shifts by an administrator.</Callout>;
  }

  return (
    <div className="dk-stackp">
      <Note>
        <b>All shifts are published together as one version.</b> This creates version {nextVersion} with the full key of every shift. Scoring re-scores every shift against a version, or none, so a revised key can never reach only some of the shifts.
      </Note>

      {done ? (
        <Outcome title={`Version ${done.version} is published for all shifts`} onClose={() => setDone(null)}>
          {done.decided
            ? `${fmtCount(done.decided)} objections were decided: ${fmtCount(done.upheld)} upheld, ${fmtCount(done.rejected)} not upheld. Refunds triggered: ${fmtCount(done.upheld)} × ${fmtInr(feePaise)} = ${fmtInr(done.upheld * feePaise)}, each exactly once. `
            : 'No filed objection was waiting for a decision. '}
          Scoring has started re-scoring every sheet against it; progress is shown at the top of this page.
        </Outcome>
      ) : null}

      <div className="dk-two wide-left">
        <Panel title={`Revise version ${latest.version}`} dense>
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <div className="fgrid">
              <Field label="Shift">
                <select value={shift} onChange={(e) => setShift(Number(e.target.value))}>
                  {SHIFTS.map((s) => (
                    <option key={s} value={s}>
                      Shift {s}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Question" hint={current !== undefined ? `Version ${latest.version} says: ${entryText(current)}` : `1 to ${QN}`}>
                <input inputMode="numeric" value={qText} onChange={(e) => setQText(e.target.value.replace(/\D/g, '').slice(0, 3))} placeholder="e.g. 41" />
              </Field>
            </div>
            <fieldset>
              <legend>What the key should say</legend>
              <div className="ky-modes">
                <label className="radio">
                  <input type="radio" name="mode" checked={mode === 'CHANGE'} onChange={() => (setMode('CHANGE'), setLetters(letters.slice(0, 1)))} /> Change the correct answer
                </label>
                <label className="radio">
                  <input type="radio" name="mode" checked={mode === 'MULTI'} onChange={() => setMode('MULTI')} /> Accept more than one answer
                </label>
                <label className="radio">
                  <input type="radio" name="mode" checked={mode === 'DROP'} onChange={() => (setMode('DROP'), setLetters([]))} /> Drop the question (everyone gets +1)
                </label>
              </div>
              {mode !== 'DROP' ? (
                <div className="ky-letters" role="group" aria-label={mode === 'MULTI' ? 'Accepted answers' : 'Correct answer'}>
                  {['A', 'B', 'C', 'D'].map((l) => (
                    <button
                      key={l}
                      type="button"
                      aria-pressed={letters.includes(l)}
                      onClick={() => setLetters((x) => (mode === 'CHANGE' ? [l] : x.includes(l) ? x.filter((y) => y !== l) : [...x, l]))}
                    >
                      {l}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="dk-sub">A dropped question gives every candidate +1, whatever they marked, including blank.</p>
              )}
            </fieldset>
            {problem && !staged.length ? <Callout tone="bad">{problem}</Callout> : null}
            <div>
              <Btn type="submit" variant="outline">
                Add to this revision
              </Btn>
            </div>
          </form>
        </Panel>

        <Panel title="This revision" dense>
          {staged.length === 0 ? (
            <p className="dk-sub">No change yet. Add the questions whose key entry should change; a revision can touch several questions and several shifts.</p>
          ) : (
            <DataTable
              label="Changes in this revision"
              rows={staged}
              columns={[
                { key: 'where', header: 'Question', cell: (s) => <b>Shift {s.shift} · Q{s.q}</b>, nowrap: true },
                {
                  key: 'chg',
                  header: 'Key entry',
                  cell: (s) => {
                    const was = detail.data?.shifts?.[String(s.shift)]?.[s.q - 1];
                    return (
                      <span className="nowrap" title={was ? KIND_TEXT[kindOf(was, after(s))] : undefined}>
                        <code>{entryText(was)}</code> <span className="dk-arrow">→</span> <code><b>{entryText(after(s))}</b></code>
                      </span>
                    );
                  },
                },
                {
                  key: 'imp',
                  header: 'Objections',
                  title: 'Objections on this question, from the objection list',
                  cell: (s) => {
                    const i = impacts.data?.[keyOf(s)];
                    if (!i) return impacts.error ? <span className="muted">unknown</span> : <span className="muted">…</span>;
                    return (
                      <span title={`${i.filed} filed (decided by this version), ${i.awaiting} awaiting payment`}>
                        <b className="num">{fmtCount(i.filed)}</b> filed{i.more ? '+' : ''}
                      </span>
                    );
                  },
                  align: 'right',
                },
              ]}
              rowKey={keyOf}
              pageSize={0}
              maxHeight={260}
              rowActions={(s) => (
                <Btn size="sm" variant="ghost" icon="x" aria-label={`Remove Shift ${s.shift} Q${s.q}`} title="Remove" onClick={() => setStaged((x) => x.filter((y) => keyOf(y) !== keyOf(s)))} />
              )}
            />
          )}
          {staged.length ? (
            <div className="ky-impact" aria-live="polite">
              {totals ? (
                <>
                  <p>
                    {totals.capped ? 'At least ' : ''}
                    <b className="num">{fmtCount(totals.filed)}</b> filed objections are on these questions. This version decides them and <b>upholds</b> them, because the key entry changes. Refunds triggered: <b className="num">{fmtCount(totals.filed)} × {fmtInr(feePaise)} = {fmtInr(totals.filed * feePaise)}</b>, each exactly once.
                  </p>
                  {totals.others ? (
                    <p className="dk-sub">
                      The other {fmtCount(totals.others)} filed objections are on questions that do not change. They are decided too, and are <b>not upheld</b>.
                    </p>
                  ) : null}
                  {totals.awaiting ? <p className="dk-sub">{fmtCount(totals.awaiting)} more are awaiting payment; this version does not decide them.</p> : null}
                </>
              ) : (
                <p className="dk-sub">Counting objections on these questions…</p>
              )}
            </div>
          ) : null}
        </Panel>
      </div>

      {staged.length ? (
        <Panel title={`Publish version ${nextVersion}`} dense>
          <div className="form">
            <Field label="Reason for this revision" required hint="Kept with the version, shown to the results desk and to the departments. Say what the experts decided and why.">
              <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={500} placeholder="e.g. Expert review of 312 objections to Shift 2 Q41: option D is correct under the 1996 amendment." />
            </Field>
            <Field label="Objections accepted until (IST, optional)" hint="Leave empty to open no new window. The time is on the exam clock.">
              <input type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
            </Field>
            {isFinal ? (
              <Callout tone="bad" title={`Version ${latest.version} is final`}>
                Publishing a newer version needs an explicit “force”. The finalisation stays on record; results built on version {latest.version} become out of date and a correction revision will be needed.
                <label className="check" style={{ marginTop: 8 }}>
                  <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                  <span>I understand, and want to publish version {nextVersion} anyway.</span>
                </label>
              </Callout>
            ) : null}
            {problem ? <Callout tone="bad">{problem}</Callout> : null}
            <div className="row">
              <Btn busy={busy} onClick={() => void publish()}>
                Publish version {nextVersion} for all shifts
              </Btn>
              <span className="dk-sub">You will be asked to confirm what it does.</span>
            </div>
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
