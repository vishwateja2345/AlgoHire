import { fmtCount } from '../../../lib/format';
import { DROPPED, QN } from './types';

const ROWS = 10;
const COLS = QN / ROWS;

/**
 * The key of one shift: 150 answers as 15 columns by 10 rows, reading down each column (three columns per printed column
 * of the answer sheet, the same layout as the transcription grid). Entries that differ from `base` are outlined; an entry
 * that accepts two answers reads "A or C"; a dropped question says so.
 */
export function KeyGrid({ answers, base, onPick, picked, label }: { answers: string[]; base?: string[]; onPick?: (q: number) => void; picked?: Set<number>; label: string }) {
  const rows = Array.from({ length: ROWS }, (_, r) => r);
  const cols = Array.from({ length: COLS }, (_, c) => c);
  const changed = (q: number) => !!base && base[q] !== answers[q];
  const nChanged = answers.reduce((n, _, q) => n + (changed(q) ? 1 : 0), 0);
  const nDropped = answers.filter((a) => a === DROPPED).length;
  const nMulti = answers.filter((a) => a !== DROPPED && a.length > 1).length;
  return (
    <div className="kg-wrap">
      <div className="kg-gh" aria-hidden="true">
        {Array.from({ length: COLS / 3 }, (_, g) => (
          <span key={g}>
            Q{g * 30 + 1}–{(g + 1) * 30}
          </span>
        ))}
      </div>
      <div className="kg" role="table" aria-label={label}>
        {rows.map((r) => (
          <div key={r} role="row" className="kg-row">
            {cols.map((c) => {
              const q = c * ROWS + r;
              const a = answers[q] ?? '';
              const cls = ['kg-cell', a === DROPPED ? 'k-drop' : a.length > 1 ? 'k-multi' : '', changed(q) ? 'k-changed' : '', picked?.has(q) ? 'k-picked' : '', c > 0 && c % 3 === 0 ? 'k-gap' : ''].filter(Boolean).join(' ');
              const text = a === DROPPED ? 'dropped' : a.split('').join(' or ');
              const title = `Q${q + 1}: ${text}${changed(q) ? ` (was ${base![q] === DROPPED ? 'dropped' : base![q]!.split('').join(' or ')})` : ''}`;
              const body = (
                <>
                  <i>{q + 1}</i>
                  <b>{a === DROPPED ? 'DROP' : a.length > 1 ? a.split('').join('·') : a}</b>
                </>
              );
              return onPick ? (
                <button key={q} type="button" role="cell" className={cls} title={title} aria-label={title} onClick={() => onPick(q)}>
                  {body}
                </button>
              ) : (
                <div key={q} role="cell" className={cls} title={title} aria-label={title}>
                  {body}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <p className="kg-legend">
        <span className="sw multi" aria-hidden="true" /> two answers accepted, shown as A·C for “A or C” ({fmtCount(nMulti)}) · <span className="sw drop" aria-hidden="true" /> dropped, everyone gets the mark ({fmtCount(nDropped)})
        {base ? (
          <>
            {' '}
            · <span className="sw chg" aria-hidden="true" /> changed from the earlier version ({fmtCount(nChanged)})
          </>
        ) : null}
      </p>
    </div>
  );
}
