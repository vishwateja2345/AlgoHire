/* What the exam-day check-in desk shows: the shift, the progress of the roll call, the answer for the card just checked, the people not yet
   checked in, and what happened on this device. Plain components: all the behaviour lives in Desk.tsx. */
import { useId, useMemo, useState } from 'react';
import { fmtCount, fmtHm } from '../../../lib/format';
import { searchRows, shiftWhen } from '../../../lib/checkin';
import type { Attention, Recent, RollRow, ShiftFacts, ShiftTotals, Verdict } from '../../../lib/checkin';
import { Alert, Btn, ErrorNote, Skeleton } from '../../../ui/comp';
import { Icon } from '../../../ui/Icon';
import { SearchBox } from '../kit';

export function ShiftPicker({ shifts, value, onChange }: { shifts: readonly ShiftFacts[]; value: number | null; onChange: (id: number) => void }) {
  const name = useId();
  return (
    <fieldset className="ck-shifts">
      <legend>Shift being checked in</legend>
      <div className="ck-shiftopts">
        {shifts.map((s) => (
          <label key={s.id} className="ck-shift">
            <input type="radio" name={name} checked={s.id === value} onChange={() => onChange(s.id)} />
            <b>{s.label}</b>
            <span>{shiftWhen(s)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const pct = (n: number, of: number): string => `${of > 0 ? Math.min(100, (n / of) * 100) : 0}%`;

export function Progress({ totals, loading, failed, updatedAt }: { totals: ShiftTotals | null; loading: boolean; failed: boolean; updatedAt: number | null }) {
  if (!totals) {
    if (loading) return <Skeleton lines={2} h={18} />;
    return <p className="muted ck-quiet">{failed ? 'The roll of this centre could not be loaded.' : 'No candidates are seated at this centre in this shift.'}</p>;
  }
  return (
    <div className="ck-prog">
      <dl className="ck-figs">
        <div>
          <dt>Present</dt>
          <dd>{fmtCount(totals.present)}</dd>
        </div>
        <div>
          <dt>Absent</dt>
          <dd>{fmtCount(totals.absent)}</dd>
        </div>
        <div>
          <dt>Not yet checked in</dt>
          <dd>{fmtCount(totals.notMarked)}</dd>
        </div>
      </dl>
      <div className="ck-bar" role="img" aria-label={`${totals.present} present and ${totals.absent} absent of ${totals.seats} seats`}>
        <span className="p" style={{ width: pct(totals.present, totals.seats) }} />
        <span className="a" style={{ width: pct(totals.absent, totals.seats) }} />
      </div>
      <p className="muted small ck-quiet">
        {fmtCount(totals.seats)} seats in this shift{updatedAt ? `. Updated ${fmtHm(updatedAt)}.` : '.'}
        {failed ? ' Showing the last roll received; reconnecting.' : ''}
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ the answer for one card */

export type Outcome =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'verdict'; verdict: Verdict; at: number; mark?: { text: string; done: boolean }; canMark: boolean }
  | { kind: 'saved'; at: number }
  | { kind: 'error'; error: unknown; again?: () => void };

export function Result({ outcome, markBusy, onMark, onNext }: { outcome: Outcome; markBusy: boolean; onMark: () => void; onNext: () => void }) {
  if (outcome.kind === 'idle') {
    return (
      <div className="ck-result" data-tone="idle">
        <p className="ck-idle">Scan an admit card, or enter a roll number. The answer appears here.</p>
      </div>
    );
  }
  if (outcome.kind === 'checking') {
    return (
      <div className="ck-result" data-tone="idle" aria-busy="true" role="status">
        <p className="ck-idle">
          <span className="spinner" aria-hidden="true" /> Checking the admit card…
        </p>
      </div>
    );
  }
  if (outcome.kind === 'error') {
    return (
      <div className="ck-result" data-tone="idle">
        <ErrorNote title="The admit card could not be checked" error={outcome.error} onRetry={outcome.again} />
        <div className="ck-actions">
          <Btn variant="outline" onClick={onNext}>Dismiss</Btn>
        </div>
      </div>
    );
  }
  if (outcome.kind === 'saved') {
    return (
      <div className="ck-result" data-tone="warn" role="status">
        <div className="ck-verdict">
          <Icon name="wifi" size={34} />
          <div>
            <p className="ck-word">Saved on this device</p>
            <p className="ck-reason">The exam service cannot be reached, so this card has not been checked yet.</p>
          </div>
        </div>
        <p className="ck-next">Check the printed admit card yourself before admitting the candidate. When the connection returns, the card is checked and the candidate is marked present with the time of this scan ({fmtHm(outcome.at)}).</p>
        <div className="ck-actions">
          <Btn variant="outline" onClick={onNext}>Next candidate</Btn>
        </div>
      </div>
    );
  }
  const { verdict: v, mark } = outcome;
  return (
    <div className="ck-result" data-tone={v.tone} role="status">
      <div className="ck-verdict">
        <Icon name={v.admit ? 'check-circle' : v.tone === 'warn' ? 'alert-circle' : 'x-circle'} size={34} />
        <div>
          <p className="ck-word">{v.headline}</p>
          <p className="ck-reason">{v.reason}</p>
        </div>
      </div>
      {v.rollNo ? (
        <p className="ck-roll" aria-label={`Roll number ${v.rollNo}`}>
          {v.rollNo}
        </p>
      ) : null}
      {v.where.length ? <p className="ck-where">{v.where.join(' · ')}</p> : null}
      {mark ? <p className={`ck-mark${mark.done ? '' : ' undone'}`}>{mark.text}</p> : null}
      <p className="ck-next">{v.next}</p>
      <div className="ck-actions">
        {outcome.canMark ? (
          <Btn busy={markBusy} onClick={onMark}>
            Mark present
          </Btn>
        ) : null}
        <Btn variant="outline" onClick={onNext}>
          Next candidate
        </Btn>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ what happened on this device */

export function RecentList({ items }: { items: readonly Recent[] }) {
  if (!items.length) return <p className="muted ck-quiet">Nothing has been checked in on this device yet.</p>;
  return (
    <ul className="ck-recent">
      {items.map((r) => (
        <li key={r.id} data-tone={r.tone}>
          <time>{fmtHm(r.at)}</time>
          <span className={r.rollNo ? 'ck-rollno' : 'ck-rollno none'}>{r.rollNo ?? 'Admit card'}</span>
          <span className="ck-what">{r.text}</span>
        </li>
      ))}
    </ul>
  );
}

export function AttentionList({ items, onDismiss }: { items: readonly Attention[]; onDismiss: (id: string) => void }) {
  return (
    <ul className="ck-attn">
      {items.map((a) => (
        <li key={a.id}>
          <div>
            <b className={a.rollNo ? 'ck-rollno' : 'ck-rollno none'}>{a.rollNo ?? 'Admit card'}</b> <span className="muted small">{fmtHm(a.at)}</span>
            <p>{a.reason}</p>
          </div>
          <Btn size="sm" variant="ghost" onClick={() => onDismiss(a.id)}>
            Dismiss
          </Btn>
        </li>
      ))}
    </ul>
  );
}

/** Saved check-ins that have not been sent, or no connection at all: one note, with the way to send now. */
export function DeviceNotice({ online, saved, sending, onSend }: { online: boolean; saved: number; sending: boolean; onSend: () => void }) {
  if (online && saved === 0) return null;
  const n = `${fmtCount(saved)} ${saved === 1 ? 'check-in is' : 'check-ins are'}`;
  return (
    <Alert tone="warn" icon="wifi" title={online ? `${n} saved on this device` : 'There is no connection'}>
      {online ? (
        <>
          They have not been sent yet.{' '}
          <Btn size="sm" variant="outline" icon="refresh" busy={sending} onClick={onSend}>
            Send now
          </Btn>
        </>
      ) : (
        <>Check-ins are kept on this device with the time they were made, and sent when the connection returns.{saved ? ` ${n} saved so far.` : ''}</>
      )}
    </Alert>
  );
}

/* ------------------------------------------------------------------ the people not yet checked in */

const PAGE = 50;

export function RollTable({ rows, absent, busyRoll, onMark }: { rows: readonly RollRow[]; absent: number; busyRoll: string | null; onMark: (r: RollRow) => void }) {
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE);
  const found = useMemo(() => searchRows(rows, query), [rows, query]);
  const page = found.slice(0, shown);
  return (
    <div className="ck-roll-tab">
      <SearchBox block label="Find a candidate" placeholder="Roll number or seat number" value={query} onChange={(v) => {
        setQuery(v.slice(0, 40));
        setShown(PAGE);
      }} />
      {rows.length === 0 ? (
        <p className="muted ck-quiet">{absent > 0 ? 'Nobody is waiting. Candidates who did not arrive are recorded absent.' : 'Everyone seated in this shift has been checked in.'}</p>
      ) : found.length === 0 ? (
        <p className="muted ck-quiet">No candidate who is not yet checked in matches “{query.trim()}”.</p>
      ) : (
        <>
          <div className="table-wrap">
            <table className="dt dense ck-table">
              <caption className="sr-only">Candidates seated in this shift who are not yet checked in</caption>
              <thead>
                <tr>
                  <th scope="col">Seat</th>
                  <th scope="col">Roll number</th>
                  <th scope="col">
                    <span className="sr-only">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {page.map((r) => (
                  <tr key={r.rollNo}>
                    <td className="num">{r.seatNo}</td>
                    <th scope="row" className="ck-rollno">{r.rollNo}</th>
                    <td className="r">
                      <Btn size="sm" variant="outline" busy={busyRoll === r.rollNo} onClick={() => onMark(r)}>
                        Mark present
                      </Btn>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small ck-quiet">
            Showing {fmtCount(page.length)} of {fmtCount(found.length)}.{' '}
            {found.length > page.length ? (
              <button type="button" className="linkbtn" onClick={() => setShown((n) => n + PAGE)}>
                Show {Math.min(PAGE, found.length - page.length)} more
              </button>
            ) : null}
          </p>
        </>
      )}
    </div>
  );
}
