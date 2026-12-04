import { useLayoutEffect, useRef, useState } from 'react';
import { fmtCount, fmtMarks2 } from '../../lib/format';
import { bucketIndex } from './model';
import type { Bucket } from './model';

/** width of an element in CSS pixels, kept current while it resizes (the chart is drawn in real pixels so its labels never shrink) */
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
const compact = (n: number): string => (n >= 100_000 ? `${Math.round(n / 1000)}k` : n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : fmtCount(n));

/** the plain-language description a screen reader (and the table under the chart) is built from */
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
  label: string;
}

/** Hand-drawn histogram of normalised marks: the candidate's band in saffron, the cut-off as a dashed rule, bands at or above it darker. */
export function Histogram({ hist, markX100, cutoffX100, label }: HistogramProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = hist.length;
  const W = Math.max(280, width || 640);
  const H = 232;
  const L = 40;
  const R = 10;
  const T = 36;
  const B = 34;
  const first = hist[0]!;
  const last = hist[n - 1]!;
  const span = last.to - first.from;
  const max = niceCeil(Math.max(1, ...hist.map((b) => b.count)));
  const px = (x100: number): number => L + ((x100 - first.from) / span) * (W - L - R);
  const py = (c: number): number => T + (H - T - B) * (1 - c / max);
  const bw = (W - L - R) / n;
  const youIdx = bucketIndex(hist, markX100);
  const tickEvery = [500, 1000, 2000, 2500, 5000].find((s) => span / s <= (W < 420 ? 6 : 9)) ?? 5000;
  const ticks: number[] = [];
  for (let v = Math.ceil(first.from / tickEvery) * tickEvery; v <= last.to; v += tickEvery) ticks.push(v);
  const hasCut = cutoffX100 !== null && cutoffX100 !== undefined && cutoffX100 >= first.from && cutoffX100 <= last.to;
  const xYou = px(Math.min(Math.max(markX100, first.from), last.to));
  const youText = `You ${fmtMarks2(markX100)}`;
  const cutText = `Cut-off ${hasCut ? fmtMarks2(cutoffX100) : ''}`;
  // labels sit on their own rows so they can never overlap, and flip sides near the right edge
  const flip = (x: number, chars: number): boolean => x + chars * 7 + 8 > W - R;

  return (
    <div ref={ref} className="hg">
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line className="hg-grid" x1={L} x2={W - R} y1={py(max * f)} y2={py(max * f)} />
            <text className="hg-tick" x={L - 6} y={py(max * f) + 4} textAnchor="end">
              {compact(max * f)}
            </text>
          </g>
        ))}
        {hist.map((b, i) => {
          const inSelected = hasCut && b.from >= (cutoffX100 as number);
          const h = Math.max(b.count > 0 ? 1 : 0, H - B - py(b.count));
          return (
            <rect key={b.from} className={`hg-bar${inSelected ? ' hi' : ''}${i === youIdx ? ' you' : ''}`} x={L + i * bw + 0.5} y={H - B - h} width={Math.max(1, bw - 1)} height={h}>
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
        <text className="hg-cap" x={L + (W - L - R) / 2} y={H - 4} textAnchor="middle">
          Normalised marks
        </text>
        {hasCut ? (
          <g>
            <line className="hg-cut" x1={px(cutoffX100 as number)} x2={px(cutoffX100 as number)} y1={17} y2={H - B} />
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
