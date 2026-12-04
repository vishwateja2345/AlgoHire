/* Small pieces shared by the information pages (Notices, About, Help, NotFound) and the department portal. */
import { Fragment, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { fmtDay, fmtHm } from '../../lib/format';
import { Icon } from '../../ui/Icon';
import { HELPLINE, HELP_EMAIL } from '../../ui/shell';

export const HOURS = 'Monday to Saturday, 9:00 to 18:00 IST';

/** "Fri 18 Dec 2026, 10:00 IST": every date on the portal is written the same way. */
export const fmtWhen = (x: string | number | Date | null | undefined): string => (x === null || x === undefined || x === '' ? '—' : `${fmtDay(x)}, ${fmtHm(x)} IST`);

export function useMediaQuery(query: string): boolean {
  const [on, setOn] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const f = () => setOn(m.matches);
    f();
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, [query]);
  return on;
}

/**
 * Text with two bits of markup, so FAQ answers stay plain data: `[label](/path)` is a link, `**word**` is bold.
 * `plain()` gives the same text without the markup, for searching.
 */
export function Rich({ text }: { text: string }) {
  const parts = text.split(/(\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*)/g);
  return (
    <>
      {parts.map((p, i) => {
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(p);
        if (link) {
          const to = link[2]!;
          return /^(https?:|mailto:|tel:)/.test(to) ? (
            <a key={i} href={to}>
              {link[1]}
            </a>
          ) : (
            <Link key={i} to={to}>
              {link[1]}
            </Link>
          );
        }
        const bold = /^\*\*([^*]+)\*\*$/.exec(p);
        return bold ? <b key={i}>{bold[1]}</b> : <Fragment key={i}>{p}</Fragment>;
      })}
    </>
  );
}
export const plain = (text: string): string => text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1');

/** Helpline, e-mail and hours: the same three lines wherever a candidate may need a person. */
export function ContactLines({ compact }: { compact?: boolean }) {
  return (
    <dl className={`contact-lines ${compact ? 'compact' : ''}`}>
      <div>
        <dt>Toll-free helpline</dt>
        <dd>
          <Icon name="phone" size={15} /> <a href={`tel:${HELPLINE.replace(/-/g, '')}`}>{HELPLINE}</a>
        </dd>
      </div>
      <div>
        <dt>Email</dt>
        <dd>
          <Icon name="mail" size={15} /> <a href={`mailto:${HELP_EMAIL}`}>{HELP_EMAIL}</a>
        </dd>
      </div>
      <div>
        <dt>Hours</dt>
        <dd>{HOURS}</dd>
      </div>
    </dl>
  );
}
