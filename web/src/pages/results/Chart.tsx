import { useLayoutEffect, useRef, useState } from 'react';
import { fmtCount, fmtMarks2 } from '../../lib/format';
import { bucketIndex } from './model';
import type { Bucket } from './model';

/** width of an element in CSS pixels, kept current while it resizes (the chart is drawn at 1:1 so its labels never shrink on screen) */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(Math.round(el.getBoundingClientRect().width));
    const ro = new ResizeObserver((es) => setW(Math.round(es[0]!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** 62,411 -> 70,000: a ceiling with one significant figure, so the gridlines read as round numbers */
function niceCeil(x: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(1, x)));
  return Math.ceil(x / p) * p;
}
const thousands = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000)}k` : fmtCount(n));

/** the plain-language description a screen reader gets instead of the drawing */
export function describeHistogram(hist: readonly Bucket[], candidates: number, markX100: number, cutoffX100: number | null | undefined, cutoffText: string): string {
  if (hist.length === 0) return '';
  const top = hist.reduce((b, h) => (h.count > b.count ? h : b), hist[0]!);
  const you = hist[bucketIndex(hist, markX100)];
  const band = (b: Bucket) => `${b.from / 100} to ${b.to / 100}`;
  const parts = [`Histogram of the normalised marks of ${fmtCount(candidates)} candidates in bands of ${(hist[0]!.to - hist[0]!.from) / 100} marks, from ${band({ ...hist[0]!, to: hist[hist.length - 1]!.to })}.`, `The most common band is ${band(top)}, with ${fmtCount(top.count)} candidates.`];
  if (you) parts.push(`Your marks, ${fmtMarks2(markX100)}, are in the band ${band(you)}, which holds ${fmtCount(you.count)} candidates.`);
  if (cutoffX100 !== null && cutoffX100 !== undefined) parts.push(`${cutoffText} ${fmtMarks2(cutoffX100)}.`);
  return parts.join(' ');
}

interface HistogramProps {
  hist: Bucket[];
  /** the candidate's own normalised marks, hundredths */
  markX100: number;
  /** the last selected marks of the candidate's post, hundredths */
  cutoffX100?: number | null;
  /** a shorter drawing, for the printed page */
  compact?: boolean;
}

/**
 * Normalised marks of every candidate, drawn by hand as SVG: the one picture on the report, because it shows what the numbers cannot,
 * where this candidate sits in the whole field and against the cut-off. Tones that survive a black-and-white printer: bands below the
 * cut-off light, bands at or above it darker; the candidate is a solid rule with a pin, the cut-off a dashed rule.
 */
export function Histogram({ hist, markX100, cutoffX100, compact = false }: HistogramProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = hist.length;
  const W = Math.max(300, width || 640);
  const small = W < 480;
  const H = compact ? 156 : small ? 214 : 236;
  const L = 44;
  const R = 12;
  const T = 42;
  const B = 44;
  const first = hist[0]!;
  const last = hist[n - 1]!;
  const span = last.to - first.from;
  const max = niceCeil(Math.max(1, ...hist.map((b) => b.count)));
  const px = (x100: number): number => L + ((x100 - first.from) / span) * (W - L - R);
  const py = (c: number): number => T + (H - T - B) * (1 - c / max);
  const bw = (W - L - R) / n;
  const youIdx = bucketIndex(hist, markX100);
  const tickEvery = [500, 1000, 2000, 2500, 5000].find((s) => span / s <= (small ? 6 : 9)) ?? 5000;
  const ticks: number[] = [];
  for (let v = Math.ceil(first.from / tickEvery) * tickEvery; v <= last.to; v += tickEvery) ticks.push(v);
  const hasCut = cutoffX100 !== null && cutoffX100 !== undefined && cutoffX100 >= first.from && cutoffX100 <= last.to;
  const xYou = px(Math.min(Math.max(markX100, first.from), last.to));
  const youText = `You ${fmtMarks2(markX100)}`;
  const cutText = `Cut-off ${hasCut ? fmtMarks2(cutoffX100) : ''}`;
  // the two labels sit on their own rows, so they can never overlap, and they flip sides near the right edge
  const flip = (x: number, chars: number): boolean => x + chars * 7 + 10 > W - R;

  return (
    <div ref={ref} className="hg">
      <svg viewBox={`0 0 ${W} ${H}`} width={W} aria-hidden="true" focusable="false">
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line className="hg-grid" x1={L} x2={W - R} y1={py(max * f)} y2={py(max * f)} />
            <text className="hg-tick" x={L - 6} y={py(max * f) + 4} textAnchor="end">
              {thousands(max * f)}
            </text>
          </g>
        ))}
        {hist.map((b, i) => {
          const atOrAbove = hasCut && b.from >= (cutoffX100 as number);
          const h = Math.max(b.count > 0 ? 1 : 0, H - B - py(b.count));
          return (
            <rect key={b.from} className={`hg-bar${atOrAbove ? ' hi' : ''}${i === youIdx ? ' you' : ''}`} x={L + i * bw + 0.5} y={H - B - h} width={Math.max(1, bw - 1)} height={h}>
              <title>{`${b.from / 100} to ${b.to / 100} marks: ${fmtCount(b.count)} candidates`}</title>
            </rect>
          );
        })}
        <line className="hg-axis" x1={L} x2={W - R} y1={H - B} y2={H - B} />
        {ticks.map((v) => (
          <g key={v}>
            <line className="hg-axis" x1={px(v)} x2={px(v)} y1={H - B} y2={H - B + 4} />
            <text className="hg-tick" x={px(v)} y={H - B + 17} textAnchor="middle">
              {v / 100}
            </text>
          </g>
        ))}
        <text className="hg-cap" x={L + (W - L - R) / 2} y={H - 6} textAnchor="middle">
          Normalised marks
        </text>
        {hasCut ? (
          <g>
            <line className="hg-cut" x1={px(cutoffX100 as number)} x2={px(cutoffX100 as number)} y1={19} y2={H - B} />
            <text className="hg-cuttext" x={px(cutoffX100 as number) + (flip(px(cutoffX100 as number), cutText.length) ? -5 : 5)} y={14} textAnchor={flip(px(cutoffX100 as number), cutText.length) ? 'end' : 'start'}>
              {cutText}
            </text>
          </g>
        ) : null}
        <g>
          <line className="hg-you" x1={xYou} x2={xYou} y1={T - 6} y2={H - B} />
          <path className="hg-pin" d={`M${xYou - 5} ${T - 14}h10l-5 8z`} />
          <text className="hg-youtext" x={xYou + (flip(xYou, youText.length) ? -9 : 9)} y={T - 6} textAnchor={flip(xYou, youText.length) ? 'end' : 'start'}>
            {youText}
          </text>
        </g>
      </svg>
    </div>
  );
}
