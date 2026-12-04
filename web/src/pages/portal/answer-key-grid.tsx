/* The key of the candidate's own paper: 150 answers laid out like the answer sheet (15 columns of 10 questions, reading down each
   column), so a candidate can set it beside their own sheet. On a narrow screen the same cells run left to right, 5 or 10 to a row.
   With `canPick` every question is a button (one tab stop, arrow keys move) and selecting it marks it "to contest". */
import { memo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Icon } from '../../ui/Icon';
import { entryText, isDropped, lettersOf, statusText } from './answer-key-model';
import type { ObjStatus } from './answer-key-model';

export interface GridProps {
  answers: string[];
  /** the version it is compared with: a question whose entry differs is marked "was X" */
  before?: string[];
  /** questions the candidate has already objected to, with where each stands */
  objected: ReadonlyMap<number, ObjStatus>;
  picked: ReadonlySet<number>;
  canPick: boolean;
  onToggle: (q: number) => void;
}

/** "B", "A or C", "A, B or D" */
function faceText(e: string): string {
  const l = lettersOf(e);
  if (l.length <= 1) return l[0] ?? '–';
  return `${l.slice(0, -1).join(', ')} or ${l[l.length - 1]}`;
}

function Face({ e, was }: { e: string; was?: string }) {
  if (isDropped(e)) {
    return (
      <>
        <span className="a drop">Dropped</span>
        {was !== undefined ? <span className="w">was {entryText(was)}</span> : null}
      </>
    );
  }
  return (
    <>
      <span className={`a${lettersOf(e).length > 1 ? ' multi' : ''}`}>{faceText(e)}</span>
      {was !== undefined ? <span className="w">was {entryText(was)}</span> : null}
    </>
  );
}

/** Which keys move the focus where, read from the grid as it is laid out right now (columns of ten, or rows of five or ten). */
function steps(el: HTMLElement | null): { down: number; right: number; row: number } {
  if (!el) return { down: 1, right: 10, row: 10 };
  const cs = getComputedStyle(el);
  const cols = cs.gridTemplateColumns.split(' ').length || 15;
  if (cs.gridAutoFlow.startsWith('column')) {
    const rows = cs.gridTemplateRows.split(' ').length || 10;
    return { down: 1, right: rows, row: rows };
  }
  return { down: cols, right: 1, row: cols };
}

export const KeyGrid = memo(function KeyGrid({ answers, before, objected, picked, canPick, onToggle }: GridProps) {
  const ref = useRef<HTMLOListElement>(null);
  const [focusQ, setFocusQ] = useState(1);
  const total = answers.length;

  const onKey = (ev: KeyboardEvent, q: number) => {
    const { down, right, row } = steps(ref.current);
    let n = q;
    switch (ev.key) {
      case 'ArrowDown':
        n = q + down;
        break;
      case 'ArrowUp':
        n = q - down;
        break;
      case 'ArrowRight':
        n = q + right;
        break;
      case 'ArrowLeft':
        n = q - right;
        break;
      case 'Home':
        n = ev.ctrlKey ? 1 : q - ((q - 1) % row);
        break;
      case 'End':
        n = ev.ctrlKey ? total : Math.min(total, q - ((q - 1) % row) + row - 1);
        break;
      default:
        return;
    }
    ev.preventDefault();
    n = Math.max(1, Math.min(total, n));
    setFocusQ(n);
    ref.current?.querySelector<HTMLButtonElement>(`[data-q="${n}"]`)?.focus();
  };

  return (
    <div className="ak-gridwrap">
      <ol className="ak-grid" ref={ref} aria-label={`Answer key for your paper, questions 1 to ${total}`}>
        {answers.map((e, i) => {
          const q = i + 1;
          const was = before && before[i] !== undefined && before[i] !== e ? before[i] : undefined;
          const st = objected.get(q);
          const isPicked = picked.has(q);
          const dropped = isDropped(e);
          const blocked = !!st || dropped;
          const cls = ['ak-cell', was !== undefined ? 'chg' : '', dropped ? 'drop' : '', isPicked ? 'sel' : '', st ? `obj ${st.toLowerCase()}` : '', canPick && !blocked ? 'pick' : ''].filter(Boolean).join(' ');
          const speech = [
            `Question ${q}: ${dropped ? 'dropped, every candidate is credited' : `answer ${entryText(e)}`}.`,
            was !== undefined ? `Changed from ${entryText(was)} in this version.` : '',
            st ? `You objected to it: ${statusText(st).label}.` : '',
            canPick && !st ? (dropped ? 'It cannot be contested.' : isPicked ? 'Selected to contest. Press Space to remove it.' : 'Press Space to contest this answer.') : '',
          ]
            .filter(Boolean)
            .join(' ');
          const face = (
            <>
              <span className="n" aria-hidden="true">
                {q}
              </span>
              <span className="face" aria-hidden="true">
                <Face e={e} was={was} />
              </span>
              {st ? (
                <span className="s" aria-hidden="true">
                  {statusText(st).label.replace('Awaiting payment', 'Unpaid')}
                </span>
              ) : null}
              {isPicked ? (
                <span className="tick" aria-hidden="true">
                  <Icon name="check" size={12} stroke={3} />
                </span>
              ) : null}
              <span className="sr-only">{speech}</span>
            </>
          );
          return (
            <li key={q} className={cls} title={dropped ? `Question ${q} was dropped: every candidate is credited` : undefined}>
              {canPick ? (
                <button
                  type="button"
                  data-q={q}
                  aria-pressed={isPicked}
                  aria-disabled={blocked || undefined}
                  tabIndex={q === focusQ ? 0 : -1}
                  onFocus={() => setFocusQ(q)}
                  onKeyDown={(ev) => onKey(ev, q)}
                  onClick={() => {
                    if (!blocked) onToggle(q);
                  }}
                >
                  {face}
                </button>
              ) : (
                <div>{face}</div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
});

/** What the marks on the grid mean, once, under it. */
export function GridLegend({ canPick, comparing }: { canPick: boolean; comparing: boolean }) {
  return (
    <dl className="ak-legend" aria-label="How to read the grid">
      <div>
        <dt>
          <span className="sw a">B</span>
        </dt>
        <dd>The correct answer.</dd>
      </div>
      <div>
        <dt>
          <span className="sw a multi">A or C</span>
        </dt>
        <dd>Either answer is accepted.</dd>
      </div>
      <div>
        <dt>
          <span className="sw drop">Dropped</span>
        </dt>
        <dd>Dropped: every candidate is credited for it, whatever they marked.</dd>
      </div>
      {comparing ? (
        <div>
          <dt>
            <span className="sw chg">was C</span>
          </dt>
          <dd>This question’s entry changed in this version.</dd>
        </div>
      ) : null}
      {canPick ? (
        <div>
          <dt>
            <span className="sw sel">
              <Icon name="check" size={12} stroke={3} />
            </span>
          </dt>
          <dd>Selected to contest.</dd>
        </div>
      ) : null}
    </dl>
  );
}
