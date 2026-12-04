import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { toString as qrToString } from 'qrcode';
import { splitMs } from '../lib/format';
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

/* ------------------------------------------------------------------ sealed cover */
const waxPath = (cx: number, cy: number, r: number): string => {
  const pts: string[] = [];
  for (let i = 0; i < 64; i++) {
    const a = (i / 64) * Math.PI * 2;
    const rr = r + 2.2 * Math.sin(a * 7 + 0.6) + 1.4 * Math.sin(a * 13 + 2.1) + 0.9 * Math.sin(a * 3);
    pts.push(`${(cx + rr * Math.cos(a)).toFixed(1)} ${(cy + rr * Math.sin(a)).toFixed(1)}`);
  }
  return `M${pts.join('L')}Z`;
};

export type SealState = 'sealed' | 'open';

/**
 * The sealed cover: nobody opens the results before the announced minute. In `open` the wax cracks, the flap folds back
 * and the letter slides out; the whole sequence is a CSS transition chain, so flipping `state` is all a page has to do.
 */
export function SealedCover({ state, caption = 'Sealed', headline = 'RESULT', className }: { state: SealState; caption?: string; headline?: string; className?: string }) {
  const id = uid(useId());
  const wax = useMemo(() => waxPath(200, 178, 29), []);
  const seal = (
    <>
      <path d={wax} fill="#8f1f33" />
      <circle cx="200" cy="178" r="21" fill="none" stroke="#4a0e19" strokeOpacity=".55" strokeWidth="1.5" />
      <path d="M189 179l8 8 15-17" fill="none" stroke="#4a0e19" strokeOpacity=".7" strokeWidth="4.4" strokeLinecap="round" strokeLinejoin="round" />
    </>
  );
  return (
    <svg className={`sc ${className ?? ''}`} data-state={state} viewBox="0 0 400 300" role="img" aria-label={state === 'sealed' ? `Sealed cover: ${caption}` : 'The cover has been opened'}>
      <defs>
        <pattern id={`${id}s`} width="12" height="12" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <path d="M0 0h12M0 6h12" stroke="#a88f4f" strokeOpacity=".22" strokeWidth=".8" />
        </pattern>
        <clipPath id={`${id}l`}>
          <path d="M140 130H200L194 146L205 160L196 176L203 192L200 230H140Z" />
        </clipPath>
        <clipPath id={`${id}r`}>
          <path d="M260 130H200L194 146L205 160L196 176L203 192L200 230H260Z" />
        </clipPath>
      </defs>
      <ellipse className="sc-shadow" cx="200" cy="290" rx="156" ry="9" />
      <g className="sc-body">
        <rect x="30" y="70" width="340" height="206" rx="4" fill="#f3e8c9" />
        <rect x="30" y="70" width="340" height="206" rx="4" fill={`url(#${id}s)`} />
        <g className="sc-flap-open">
          <path d="M30 70L200 -34L370 70Z" fill="#d8c691" />
          <path d="M30 70L200 -34L370 70Z" fill={`url(#${id}s)`} />
        </g>
        <g className="sc-letter">
          <rect x="54" y="84" width="292" height="176" rx="2" fill="#fff" stroke="#d6cfba" />
          <rect x="54" y="84" width="292" height="26" rx="2" fill="#13306a" />
          <text x="70" y="102" fill="#fff" fontFamily="'Noto Sans Variable',sans-serif" fontSize="12" fontWeight="800" letterSpacing="2.4">
            {headline}
          </text>
          <g fill="#c5cde0">
            <rect x="70" y="126" width="150" height="7" rx="3" />
            <rect x="70" y="144" width="210" height="7" rx="3" />
            <rect x="70" y="162" width="120" height="7" rx="3" />
          </g>
          <circle cx="302" cy="146" r="26" fill="none" stroke="#f2a21a" strokeWidth="3" />
          <path d="M290 148l8 8 16-18" fill="none" stroke="#1e7d49" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
        </g>
        <g className="sc-pocket">
          <path d="M30 70V272a4 4 0 0 0 4 4L200 168L30 70Z" fill="#f3e8c9" />
          <path d="M370 70V272a4 4 0 0 1-4 4L200 168L370 70Z" fill="#f3e8c9" />
          <path d="M30 70L200 168L370 70" fill="none" stroke="#c7b27a" strokeOpacity=".55" />
          <path d="M34 276L200 164L366 276Z" fill="#ecdfb9" />
          <path d="M34 276L200 164L366 276Z" fill={`url(#${id}s)`} />
        </g>
        <g className="sc-flap">
          <path d="M30 70H370L200 204Z" fill="#efe2bd" stroke="#c7b27a" strokeOpacity=".7" />
          <path d="M30 70H370L200 204Z" fill={`url(#${id}s)`} />
          <g className="sc-label">
            <rect x="112" y="96" width="176" height="30" rx="2" fill="#fff" stroke="#7f1b2b" strokeWidth="1.2" />
            <text x="200" y="116" textAnchor="middle" fill="#7f1b2b" fontFamily="'Noto Sans Variable',sans-serif" fontSize="11.5" fontWeight="800" letterSpacing="1.2">
              {caption.toUpperCase()}
            </text>
          </g>
        </g>
        <g className="sc-seal">
          <g className="sc-seal-l" clipPath={`url(#${id}l)`}>
            {seal}
          </g>
          <g className="sc-seal-r" clipPath={`url(#${id}r)`}>
            {seal}
          </g>
        </g>
      </g>
    </svg>
  );
}

/* ------------------------------------------------------------------ split-flap countdown */
function Unit({ value, label, pad = 2 }: { value: number; label: string; pad?: number }) {
  const s = String(value).padStart(pad, '0');
  return (
    <div className="fu">
      <div className="fd-row">
        {[...s].map((ch, i) => (
          <span className="fd" key={`${i}-${ch}`}>
            <i>{ch}</i>
          </span>
        ))}
      </div>
      <span className="fl">{label}</span>
    </div>
  );
}

/** A station-board countdown: every digit flips when it changes. */
export function FlipClock({ ms, size = 'md' }: { ms: number; size?: 'md' | 'lg' }) {
  const t = splitMs(ms);
  const aria = `${t.d} days ${t.h} hours ${t.m} minutes ${t.s} seconds`;
  return (
    <div className={`flip ${size}`} role="timer" aria-label={aria}>
      <Unit value={t.d} label="Days" />
      <b aria-hidden="true">:</b>
      <Unit value={t.h} label="Hours" />
      <b aria-hidden="true">:</b>
      <Unit value={t.m} label="Minutes" />
      <b aria-hidden="true">:</b>
      <Unit value={t.s} label="Seconds" />
    </div>
  );
}

/* ------------------------------------------------------------------ numbers */
export function CountUp({ to, ms = 1300, decimals = 0, from = 0, delay = 0, format }: { to: number; ms?: number; decimals?: number; from?: number; delay?: number; format?: (n: number) => string }) {
  const [v, setV] = useState(prefersReducedMotion() ? to : from);
  useEffect(() => {
    if (prefersReducedMotion()) {
      setV(to);
      return;
    }
    let raf = 0;
    const t0 = performance.now() + delay;
    const tick = (t: number) => {
      const k = Math.min(1, Math.max(0, (t - t0) / ms));
      const e = k === 1 ? 1 : 1 - 2 ** (-10 * k);
      setV(from + (to - from) * e);
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [to, from, ms, delay]);
  const n = Number(v.toFixed(decimals));
  return <span className="num">{format ? format(n) : n.toLocaleString('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}</span>;
}

/* ------------------------------------------------------------------ celebration */
export function Confetti({ run, duration = 4200 }: { run: boolean; duration?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!run || prefersReducedMotion()) return;
    const c = ref.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = window.innerWidth;
    const H = window.innerHeight;
    c.width = W * dpr;
    c.height = H * dpr;
    ctx.scale(dpr, dpr);
    const colors = ['#f2a21a', '#ffb83d', '#13306a', '#3d74d6', '#7f1b2b', '#ffffff', '#1e7d49', '#ffd98a'];
    interface P { x: number; y: number; vx: number; vy: number; w: number; h: number; r: number; vr: number; c: string; round: boolean; ph: number }
    const parts: P[] = [];
    const burst = (x: number, y: number, deg: number, n: number, speed: number) => {
      for (let i = 0; i < n; i++) {
        const a = ((deg + (Math.random() - 0.5) * 70) * Math.PI) / 180;
        const s = speed * (0.45 + Math.random() * 0.75);
        parts.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, w: 6 + Math.random() * 8, h: 3 + Math.random() * 5, r: Math.random() * 6, vr: (Math.random() - 0.5) * 0.4, c: colors[(Math.random() * colors.length) | 0], round: Math.random() < 0.22, ph: Math.random() * 6 });
      }
    };
    burst(W * 0.06, H * 0.95, -62, 90, 21);
    burst(W * 0.94, H * 0.95, -118, 90, 21);
    burst(W * 0.5, H * 0.55, -90, 70, 17);
    let raf = 0;
    let last = performance.now();
    const t0 = last;
    const tick = (t: number) => {
      const dt = Math.min(2.2, (t - last) / 16.67);
      last = t;
      ctx.clearRect(0, 0, W, H);
      let live = 0;
      for (const p of parts) {
        p.vy += 0.34 * dt;
        p.vx *= 0.992;
        p.vy *= 0.992;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.r += p.vr * dt;
        p.ph += 0.12 * dt;
        if (p.y > H + 30) continue;
        live++;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.r);
        ctx.fillStyle = p.c;
        ctx.globalAlpha = Math.min(1, Math.max(0, 1 - (t - t0 - duration * 0.7) / (duration * 0.3)));
        if (p.round) {
          ctx.beginPath();
          ctx.arc(0, 0, p.h * 0.8, 0, 6.3);
          ctx.fill();
        } else ctx.fillRect(-p.w / 2, (-p.h / 2) * Math.cos(p.ph), p.w, p.h * Math.cos(p.ph));
        ctx.restore();
      }
      if (live && t - t0 < duration) raf = requestAnimationFrame(tick);
      else ctx.clearRect(0, 0, W, H);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      ctx.clearRect(0, 0, W, H);
    };
  }, [run, duration]);
  return <canvas ref={ref} className="confetti" aria-hidden="true" />;
}

/** A rubber stamp pressed onto the page; its edges are roughened with an SVG filter so it reads as ink, not vector. */
export function RubberStamp({ top, center, bottom, tone = 'green', delay = 0 }: { top: string; center: string[]; bottom: string; tone?: 'green' | 'navy' | 'maroon'; delay?: number }) {
  const id = uid(useId());
  const col = tone === 'green' ? '#17683b' : tone === 'maroon' ? '#7f1b2b' : '#13306a';
  return (
    <svg className="stamp" viewBox="0 0 220 220" role="img" aria-label={`${center.join(' ')}. ${top}. ${bottom}`} style={{ '--delay': `${delay}ms` } as CSSProperties}>
      <defs>
        <filter id={`${id}f`} x="-6%" y="-6%" width="112%" height="112%">
          <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="11" result="n" />
          <feColorMatrix in="n" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  2.4 0 0 0 -0.42" result="speck" />
          <feComposite in="SourceGraphic" in2="speck" operator="in" result="inked" />
          <feDisplacementMap in="inked" in2="n" scale="2.4" xChannelSelector="R" yChannelSelector="G" />
        </filter>
        <path id={`${id}t`} d="M24 110a86 86 0 0 1 172 0" />
        <path id={`${id}b`} d="M18 110a92 92 0 0 0 184 0" />
      </defs>
      <g filter={`url(#${id}f)`} fill={col} stroke={col} transform="rotate(-9 110 110)">
        <circle cx="110" cy="110" r="104" fill="none" strokeWidth="5" />
        <circle cx="110" cy="110" r="96" fill="none" strokeWidth="1.5" />
        <circle cx="110" cy="110" r="64" fill="none" strokeWidth="1.5" />
        <text stroke="none" fontFamily="'Noto Sans Variable',sans-serif" fontSize="15" fontWeight="800" letterSpacing="3">
          <textPath href={`#${id}t`} startOffset="50%" textAnchor="middle">
            {top.toUpperCase()}
          </textPath>
        </text>
        <text stroke="none" fontFamily="'Noto Sans Variable',sans-serif" fontSize="15" fontWeight="800" letterSpacing="3">
          <textPath href={`#${id}b`} startOffset="50%" textAnchor="middle">
            {bottom.toUpperCase()}
          </textPath>
        </text>
        <path stroke="none" d="M19 110l5-5 5 5-5 5zM191 110l5-5 5 5-5 5z" />
        {center.map((line, i) => (
          <text key={line} stroke="none" x="110" y={center.length === 1 ? 118 : 100 + i * 28} textAnchor="middle" fontFamily="'Noto Sans Variable',sans-serif" fontSize={center.length === 1 ? 27 : 24} fontWeight="900" letterSpacing="1.5">
            {line.toUpperCase()}
          </text>
        ))}
      </g>
    </svg>
  );
}

/** A loose marker circle drawn around a figure, the way an invigilator circles a mark on a sheet. */
export function MarkerCircle({ children, delay = 0, tone = 'maroon' }: { children: ReactNode; delay?: number; tone?: 'maroon' | 'sun' }) {
  return (
    <span className={`marker ${tone}`} style={{ '--delay': `${delay}ms` } as CSSProperties}>
      {children}
      <svg viewBox="0 0 200 80" preserveAspectRatio="none" aria-hidden="true" focusable="false">
        <path pathLength="1" d="M18 44C10 14 70 4 118 8c58 4 82 26 62 48-22 22-96 24-146 10C6 58 6 30 40 18" />
      </svg>
    </span>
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
    qrToString(text, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0d2144', light: '#0000' } })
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
