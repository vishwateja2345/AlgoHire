import { forwardRef, useImperativeHandle, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { Btn } from '../../../ui/comp';
import { COLS, PER_PRINTED_COLUMN, QUESTIONS, ROWS } from './types';
import type { Cell, MachineReading } from './types';

export interface GridHandle {
  focus: () => void;
}

const show = (c: string): string => (c === '-' ? '–' : c);
const SAY: Record<string, string> = { A: 'A', B: 'B', C: 'C', D: 'D', '-': 'blank', '*': 'marked more than once', '': 'not entered', '?': 'unclear' };

/**
 * The transcription grid: 150 questions as 15 columns by 10 rows, reading down each column (three grid columns per printed
 * column of the sheet). One focusable widget; the keyboard does everything, the buttons below do the same for a mouse.
 * The machine's reading, when the service provides it, shows lighter in empty cells; cells it was unsure of carry an outline
 * until the reviewer has typed something there.
 */
export const AnswerGrid = forwardRef<GridHandle, {
  values: Cell[];
  machine: MachineReading | null;
  verified: ReadonlySet<number>;
  cursor: number;
  disabled?: boolean;
  onCursor: (q: number) => void;
  onSet: (q: number, v: Cell) => void;
  onAccept: () => void;
  onClear: () => void;
}>(function AnswerGrid({ values, machine, verified, cursor, disabled, onCursor, onSet, onAccept, onClear }, ref) {
  const el = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => el.current?.focus() }), []);

  const go = (q: number) => onCursor(Math.max(0, Math.min(QUESTIONS - 1, q)));
  const setAdvance = (v: Cell) => {
    onSet(cursor, v);
    go(cursor + 1);
  };
  const find = (pred: (q: number) => boolean) => {
    for (let step = 1; step <= QUESTIONS; step++) {
      const q = (cursor + step) % QUESTIONS;
      if (pred(q)) return q;
    }
    return -1;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    let handled = true;
    if (k === 'ArrowDown') go(cursor + 1);
    else if (k === 'ArrowUp') go(cursor - 1);
    else if (k === 'ArrowRight') go(cursor + ROWS);
    else if (k === 'ArrowLeft') go(cursor - ROWS);
    else if (k === 'Home') go(0);
    else if (k === 'End') go(QUESTIONS - 1);
    else if (k === 'PageDown') go(cursor + PER_PRINTED_COLUMN);
    else if (k === 'PageUp') go(cursor - PER_PRINTED_COLUMN);
    else if (/^[a-dA-D]$/.test(k)) setAdvance(k.toUpperCase() as Cell);
    else if (/^[1-4]$/.test(k)) setAdvance('ABCD'[Number(k) - 1] as Cell);
    else if (k === ' ') setAdvance('-');
    else if (k === 'm' || k === 'M' || k === '*') setAdvance('*');
    else if (k === 'Backspace' || k === 'Delete') {
      if (values[cursor] !== '' || cursor === 0) onSet(cursor, '');
      else {
        onSet(cursor - 1, '');
        go(cursor - 1);
      }
    } else if (k === 'l' || k === 'L') {
      const q = find((i) => !!machine?.low.has(i) && !verified.has(i));
      if (q >= 0) go(q);
    } else if (k === 'u' || k === 'U') {
      const q = find((i) => values[i] === '');
      if (q >= 0) go(q);
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const rows = Array.from({ length: ROWS }, (_, r) => r);
  const cols = Array.from({ length: COLS }, (_, c) => c);
  const entered = values.filter((v) => v !== '').length;
  const blank = values.filter((v) => v === '-').length;
  const multi = values.filter((v) => v === '*').length;
  const lowLeft = machine ? [...machine.low].filter((i) => !verified.has(i)).length : 0;
  const differs = machine ? values.filter((v, i) => v !== '' && machine.answers[i] !== '?' && v !== machine.answers[i]).length : 0;

  return (
    <div className="wb-grid-wrap">
      <div className="wb-grid-head">
        <b>Transcription</b>
        <span className="wb-count" aria-live="polite">
          {entered}/{QUESTIONS} entered
        </span>
        <span className="grow" />
        {machine ? (
          <Btn size="sm" variant="outline" icon="cpu" onClick={onAccept} disabled={disabled} title="Fill every empty cell with what the machine read; cells it was unsure of stay outlined until you check them">
            Accept machine reading
          </Btn>
        ) : null}
        <Btn size="sm" variant="ghost" icon="undo" onClick={onClear} disabled={disabled || entered === 0}>
          Clear all
        </Btn>
      </div>

      <div className="wb-gh" aria-hidden="true">
        {Array.from({ length: COLS / 3 }, (_, g) => (
          <span key={g}>
            Q{g * PER_PRINTED_COLUMN + 1}–{(g + 1) * PER_PRINTED_COLUMN}
          </span>
        ))}
      </div>
      <div
        ref={el}
        className="wb-cells"
        role="grid"
        aria-label="Transcription grid, 150 questions. Arrow keys move, A to D set an answer, space is blank, M is marked more than once, backspace clears."
        aria-rowcount={ROWS}
        aria-colcount={COLS}
        aria-activedescendant={`wbc-${cursor}`}
        tabIndex={disabled ? -1 : 0}
        onKeyDown={onKeyDown}
      >
        {rows.map((r) => (
          <div key={r} role="row" className="wb-row">
            {cols.map((c) => {
              const q = c * ROWS + r;
              const v = values[q] ?? '';
              const guess = machine?.answers[q];
              const low = !!machine?.low.has(q) && !verified.has(q);
              const showGhost = v === '' && !!guess;
              const diff = !!guess && guess !== '?' && v !== '' && v !== guess;
              const cls = ['wb-cell', v === '' ? 'c-unset' : v === '-' ? 'c-blank' : v === '*' ? 'c-multi' : 'c-set', showGhost ? 'c-ghost' : '', low ? 'c-low' : '', diff ? 'c-diff' : '', q === cursor ? 'c-cur' : '', c > 0 && c % 3 === 0 ? 'c-gap' : '']
                .filter(Boolean)
                .join(' ');
              const label = `Question ${q + 1}: ${SAY[v]}${guess ? `; machine read ${SAY[guess]}${low ? ', low confidence' : ''}` : ''}`;
              return (
                <div
                  key={q}
                  id={`wbc-${q}`}
                  role="gridcell"
                  aria-selected={q === cursor}
                  aria-label={label}
                  title={label}
                  className={cls}
                  onClick={() => {
                    if (disabled) return;
                    onCursor(q);
                    el.current?.focus();
                  }}
                >
                  <i>{q + 1}</i>
                  <b>{show(showGhost ? guess! : v)}</b>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <div className="wb-palette" role="group" aria-label={`Set question ${cursor + 1}`}>
        <span className="wb-q">Q{cursor + 1}</span>
        {(['A', 'B', 'C', 'D'] as const).map((a) => (
          <button
            key={a}
            type="button"
            disabled={disabled}
            className={values[cursor] === a ? 'on' : ''}
            onClick={() => {
              onSet(cursor, a);
              go(cursor + 1);
              el.current?.focus();
            }}
          >
            {a}
          </button>
        ))}
        <button
          type="button"
          disabled={disabled}
          className={values[cursor] === '-' ? 'on' : ''}
          onClick={() => {
            onSet(cursor, '-');
            go(cursor + 1);
            el.current?.focus();
          }}
        >
          Blank
        </button>
        <button
          type="button"
          disabled={disabled}
          className={values[cursor] === '*' ? 'on' : ''}
          onClick={() => {
            onSet(cursor, '*');
            go(cursor + 1);
            el.current?.focus();
          }}
        >
          Multiple
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            onSet(cursor, '');
            el.current?.focus();
          }}
        >
          Clear
        </button>
      </div>

      <p className="wb-stats">
        <span>
          <b>{blank}</b> blank
        </span>
        <span>
          <b>{multi}</b> marked twice
        </span>
        {machine ? (
          <>
            <span className={lowLeft ? 'warn' : ''}>
              <b>{lowLeft}</b> low-confidence still to check
            </span>
            <span>
              <b>{differs}</b> differ from the machine
            </span>
          </>
        ) : (
          <span className="muted">No machine reading for this sheet: transcribe from the image.</span>
        )}
      </p>
      <p className="wb-keys">
        <kbd>↑</kbd>
        <kbd>↓</kbd>
        <kbd>←</kbd>
        <kbd>→</kbd> move · <kbd>A</kbd>–<kbd>D</kbd> answer · <kbd>Space</kbd> blank · <kbd>M</kbd> marked twice · <kbd>⌫</kbd> clear · <kbd>L</kbd> next doubtful · <kbd>U</kbd> next empty · <kbd>N</kbd>/<kbd>P</kbd> next/previous sheet · <kbd>Enter</kbd> submit
      </p>
    </div>
  );
});
