/* Official-document primitives for the candidate portal: a white A4 sheet, thin dark rules, a labelled cell grid, one typeface,
   small-caps labels, tabular figures, a footer with the issue time and the helpline. Used by the fee receipt and the application summary. */
import type { ReactNode } from 'react';
import { BOARD } from '../../ui/shell';
import './official.css';

export function DocSheet({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <article className={`odoc ${className ?? ''}`} aria-label={label}>
      {children}
    </article>
  );
}

/** The issuing authority, the examination and the document's own number. */
export function DocHead({ exam, numberLabel, number }: { exam: string; numberLabel: string; number: ReactNode }) {
  return (
    <header className="odoc-head">
      <div className="who">
        <p className="board">{BOARD}</p>
        <p className="exam">{exam}</p>
      </div>
      <div className="no">
        <span className="l">{numberLabel}</span>
        <b>{number}</b>
      </div>
    </header>
  );
}

export function DocTitle({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h2 className="odoc-title" id={id}>
      {children}
    </h2>
  );
}

export interface DocCell {
  label: string;
  value: ReactNode;
  /** how many of the four columns it takes */
  span?: 1 | 2 | 3 | 4;
  mono?: boolean;
  big?: boolean;
}

/** A grid of labelled cells separated by thin rules. Rows should add up to the number of columns (four, or three beside a photograph). */
export function DocGrid({ cells, cols = 4 }: { cells: DocCell[]; cols?: 3 | 4 }) {
  return (
    <dl className={`odoc-grid${cols === 3 ? ' c3' : ''}`}>
      {cells.map((c) => (
        <div key={c.label} className={`s${c.span ?? 1}${c.mono ? ' mono' : ''}${c.big ? ' big' : ''}`}>
          <dt>{c.label}</dt>
          <dd>{c.value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A grid on the left and a boxed picture on the right, like the photograph box of a paper form. */
export function DocSplit({ side, caption, children }: { side: ReactNode; caption?: ReactNode; children: ReactNode }) {
  return (
    <div className="odoc-split">
      <div className="main">{children}</div>
      <figure className="side">
        {side}
        {caption ? <figcaption>{caption}</figcaption> : null}
      </figure>
    </div>
  );
}

export function DocFoot({ children }: { children: ReactNode }) {
  return <footer className="odoc-foot">{children}</footer>;
}
