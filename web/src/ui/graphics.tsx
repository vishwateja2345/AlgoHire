import { useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { toString as qrToString } from 'qrcode';
import './graphics.css';

const uid = (raw: string): string => raw.replace(/[^a-zA-Z0-9]/g, '');
export const prefersReducedMotion = (): boolean => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/* ------------------------------------------------------------------ emblem */
type Variant = 'color' | 'mono' | 'light';

/** The platform mark: a roundel whose centre is an answer sheet (timing marks and answer bubbles), the one object every candidate has filled in. */
export function Emblem({ size = 64, variant = 'color', title }: { size?: number; variant?: Variant; title?: string }) {
  const id = uid(useId());
  const ink = variant === 'light' ? '#ffffff' : variant === 'mono' ? 'currentColor' : '#0d2144';
  const accent = variant === 'color' ? '#f2a21a' : ink;
  const paper = variant === 'color' ? '#ffffff' : 'none';
  const filled: Array<[number, number]> = [
    [1, 0],
    [3, 1],
    [0, 2],
    [2, 3],
  ];
  return (
    <svg className="emblem" width={size} height={size} viewBox="0 0 200 200" role="img" aria-label={title ?? 'ParikshaHub'}>
      <defs>
        <path id={`${id}t`} d="M28 100a72 72 0 0 1 144 0" />
        <path id={`${id}b`} d="M20 100a80 80 0 0 0 160 0" />
      </defs>
      <circle cx="100" cy="100" r="97" fill={paper} stroke={ink} strokeWidth="4" />
      <circle cx="100" cy="100" r="90" fill="none" stroke={ink} strokeWidth="1" />
      <circle cx="100" cy="100" r="64" fill="none" stroke={ink} strokeWidth="1.6" />
      <text fontFamily="'Noto Sans Variable','Noto Sans',sans-serif" fontSize="12" fontWeight="800" letterSpacing="4.2" fill={ink}>
        <textPath href={`#${id}t`} startOffset="50%" textAnchor="middle">
          PARIKSHAHUB
        </textPath>
      </text>
      <text fontFamily="'Noto Sans Variable','Noto Sans',sans-serif" fontSize="9.6" fontWeight="700" letterSpacing="2.6" fill={ink}>
        <textPath href={`#${id}b`} startOffset="50%" textAnchor="middle">
          SECURE · SEALED · VERIFIED
        </textPath>
      </text>
      <path d="M22 100l4-4 4 4-4 4zM170 100l4-4 4 4-4 4z" fill={accent} />
      <rect x="64" y="52" width="72" height="96" rx="4" fill={variant === 'color' ? '#fff' : 'none'} stroke={ink} strokeWidth="2.6" />
      <g fill={ink}>
        {[0, 1, 2, 3, 4].map((i) => (
          <rect key={i} x="64" y={60 + i * 17} width="6" height="7" />
        ))}
      </g>
      {[0, 1, 2, 3].map((row) =>
        [0, 1, 2, 3].map((col) => {
          const on = filled.some(([c, r]) => c === col && r === row);
          return <circle key={`${row}${col}`} cx={86 + col * 14} cy={72 + row * 17} r="5" fill={on ? accent : 'none'} stroke={ink} strokeWidth="1.6" />;
        }),
      )}
      <path d="M82 134l8 7 16-16" fill="none" stroke={ink} strokeWidth="4.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/* ------------------------------------------------------------------ answer-sheet backdrop */
/** A faint page of an OMR sheet (timing marks down the edge, rows of answer bubbles) used as the hero's backdrop. Decorative, static. */
export function OmrField({ className }: { className?: string }) {
  const rows = 15;
  const marks = Array.from({ length: rows * 2 }, (_, i) => i);
  const blocks = [0, 1, 2];
  const fill = (r: number, b: number): number => (r * 7 + b * 3 + (r % 3) * 5) % 4;
  return (
    <svg className={`omr ${className ?? ''}`} viewBox="0 0 640 520" preserveAspectRatio="xMaxYMid slice" aria-hidden="true" focusable="false">
      <g className="omr-marks">
        {marks.map((i) => (
          <rect key={i} x="612" y={14 + i * 16.6} width="18" height="7" />
        ))}
      </g>
      {blocks.map((b) => (
        <g key={b} transform={`translate(${24 + b * 190} 0)`}>
          {Array.from({ length: rows }, (_, r) => (
            <g key={r} transform={`translate(0 ${34 + r * 33})`}>
              <text className="omr-n" x="0" y="5" fontSize="12">
                {String(1 + r + b * rows).padStart(2, '0')}
              </text>
              {[0, 1, 2, 3].map((c) => (
                <g key={c}>
                  <circle className={`omr-b ${fill(r, b) === c ? 'on' : ''}`} cx={42 + c * 34} cy="0" r="10" />
                  <text className="omr-l" x={42 + c * 34} y="3.6" fontSize="10" textAnchor="middle">
                    {'ABCD'[c]}
                  </text>
                </g>
              ))}
            </g>
          ))}
        </g>
      ))}
    </svg>
  );
}

/* ------------------------------------------------------------------ progress ring */
export function Ring({ value, size = 96, stroke = 9, children, tone = 'navy' }: { value: number; size?: number; stroke?: number; children?: ReactNode; tone?: 'navy' | 'sun' | 'ok' }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.min(1, Math.max(0, value));
  return (
    <div className={`ring ${tone}`} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="ring-bg" />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - v)} transform={`rotate(-90 ${size / 2} ${size / 2})`} className="ring-fg" />
      </svg>
      <div className="ring-in">{children}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ QR */
export function QR({ text, size = 120, label }: { text: string; size?: number; label?: string }) {
  const [svg, setSvg] = useState('');
  useEffect(() => {
    let live = true;
    qrToString(text, { type: 'svg', margin: 4, errorCorrectionLevel: 'M', color: { dark: '#081326', light: '#ffffff' } })
      .then((s) => live && setSvg(s))
      .catch(() => live && setSvg(''));
    return () => {
      live = false;
    };
  }, [text]);
  return <div className="qr" style={{ width: size, height: size }} role="img" aria-label={label ?? 'QR code'} dangerouslySetInnerHTML={{ __html: svg }} />;
}

/* ------------------------------------------------------------------ tile illustrations (64 × 64, two-tone) */
export type ArtKind = 'apply' | 'fee' | 'hall' | 'keys' | 'result' | 'sheet' | 'verify' | 'help';

export function TileArt({ kind, size = 44 }: { kind: ArtKind; size?: number }) {
  return (
    <svg className="art" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      {kind === 'apply' ? (
        <>
          <rect className="f0 l" x="12" y="8" width="32" height="44" rx="3" />
          <path className="l" d="M18 18h20M18 25h20M18 32h12" />
          <rect className="f2 l" x="18" y="38" width="7" height="7" rx="1.5" />
          <path className="l" d="M19.5 41.5l2 2 3-4" />
          <path className="f1 l" d="M38 46l13-15 5 4-13 15-6 2z" />
          <path className="f2 l" d="M51 31l3-3 5 4-3 3z" />
        </>
      ) : null}
      {kind === 'fee' ? (
        <>
          <path className="f0 l" d="M30 10h22v42l-4-3-4 3-4-3-4 3-4-3-2 2z" />
          <path className="l" d="M36 20h12M36 27h12M36 34h8" />
          <circle className="f2 l" cx="24" cy="38" r="15" />
          <circle className="l" cx="24" cy="38" r="10.5" />
          <path className="l" d="M19.5 33h9M19.5 37h9M20 33c5 0 6 5 1 6l6 6" />
        </>
      ) : null}
      {kind === 'hall' ? (
        <>
          <path className="f1 l" d="M6 18a4 4 0 0 1 4-4h44a4 4 0 0 1 4 4v7a4.5 4.5 0 0 0 0 9v7a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4v-7a4.5 4.5 0 0 0 0-9z" />
          <path className="l" d="M40 14v6M40 26v4M40 36v4M40 45v5" />
          <path className="l" d="M13 24h18M13 31h14M13 38h10" />
          <rect className="f3" x="45" y="23" width="5" height="5" />
          <rect className="f3" x="52" y="23" width="3" height="5" />
          <rect className="f3" x="45" y="30" width="3" height="5" />
          <rect className="f3" x="49" y="30" width="6" height="5" />
          <rect className="f3" x="45" y="37" width="5" height="4" />
        </>
      ) : null}
      {kind === 'keys' ? (
        <>
          <circle className="f2 l" cx="20" cy="22" r="11" />
          <circle className="f0 l" cx="20" cy="22" r="4" />
          <path className="l" d="M28 30l22 20M43 43l5-5M47 47l5-5" />
          <circle className="f0 l" cx="12" cy="54" r="4.5" />
          <circle className="f0 l" cx="26" cy="54" r="4.5" />
          <circle className="f3 l" cx="40" cy="54" r="4.5" />
          <circle className="f0 l" cx="54" cy="54" r="4.5" />
        </>
      ) : null}
      {kind === 'result' ? (
        <>
          <rect className="f0 l" x="10" y="8" width="38" height="48" rx="3" />
          <path className="f2 l" d="M29 14l3.2 6.6 7.2 1-5.2 5.1 1.2 7.2-6.4-3.4-6.4 3.4 1.2-7.2-5.2-5.1 7.2-1z" />
          <path className="l" d="M16 42h26M16 48h16" />
          <circle className="f3 l" cx="46" cy="46" r="9" />
          <path className="l" stroke="#fff" d="M42 46l3 3 5-6" />
        </>
      ) : null}
      {kind === 'sheet' ? (
        <>
          <rect className="f0 l" x="10" y="8" width="44" height="48" rx="3" />
          <path className="l" d="M16 16h16" />
          {[0, 1, 2, 3].map((r) =>
            [0, 1, 2, 3].map((c) => <circle key={`${r}${c}`} className={(r * 3 + c * 5) % 4 === 0 ? 'f3 l' : 'f0 l'} cx={20 + c * 9} cy={26 + r * 8} r="3" />),
          )}
        </>
      ) : null}
      {kind === 'verify' ? (
        <>
          <path className="f1 l" d="M32 6l20 7v14c0 14-8.5 22-20 26-11.5-4-20-12-20-26V13z" />
          <path className="l" d="M22 29l7 7 13-14" style={{ strokeWidth: 4 }} />
          <rect className="f2 l" x="40" y="42" width="14" height="14" rx="2" />
          <path className="l" d="M44 46h2M48 46h2M44 50h6M44 53h2" />
        </>
      ) : null}
      {kind === 'help' ? (
        <>
          <path className="l" d="M12 38v-6a20 20 0 0 1 40 0v6" />
          <rect className="f2 l" x="8" y="34" width="9" height="15" rx="4" />
          <rect className="f2 l" x="47" y="34" width="9" height="15" rx="4" />
          <path className="l" d="M52 47c0 8-6 10-14 10" />
          <rect className="f0 l" x="30" y="52" width="10" height="6" rx="3" />
          <path className="f3" d="M32 22a4 4 0 1 1 5 4c-1.4.8-1.8 1.6-1.8 3" style={{ fill: 'none', stroke: 'var(--maroon-700)', strokeWidth: 2.6, strokeLinecap: 'round' }} />
        </>
      ) : null}
    </svg>
  );
}
