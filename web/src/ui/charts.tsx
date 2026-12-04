import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';
import { fmtCount, fmtHm } from '../lib/format';
import './charts.css';

/*
 * A small set of flat, labelled charts for operators: no animation, no gradients, no legends you have to decode.
 * One hue carries the data; grey is for the comparison series; red and amber are reserved for real trouble.
 * Every chart exposes its numbers as text (aria-label and the readout row), so none of them is picture-only.
 */

export type ChartTone = 'primary' | 'muted' | 'bad' | 'warn';

/** width of an element in CSS pixels, kept current while it resizes, so axis labels are drawn at 1:1 */
function useWidth<T extends HTMLElement>(fallback = 560): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [w, setW] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = (): void => setW(Math.max(240, Math.round(el.getBoundingClientRect().width)));
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** 232 -> axis 0..300 with ticks every 100, so gridlines always sit on round numbers */
export function niceScale(max: number, target = 4, integer = true): { top: number; ticks: number[] } {
  if (!Number.isFinite(max) || max <= 0) return { top: 1, ticks: [0, 1] };
  const raw = max / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const frac = raw / pow;
  let step = (frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10) * pow;
  if (integer) step = Math.max(1, step);
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 1000; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { top, ticks };
}

const compact = (n: number): string => (n >= 100_000 ? `${Math.round(n / 1000)}k` : n >= 10_000 ? `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k` : fmtCount(n));

/* ------------------------------------------------------------------ frame */
export function ChartFrame({ title, sub, children, foot, actions }: { title: ReactNode; sub?: ReactNode; children: ReactNode; foot?: ReactNode; actions?: ReactNode }) {
  return (
    <figure className="ch-frame">
      <figcaption className="ch-cap">
        <span className="ch-cap-text">
          <strong>{title}</strong>
          {sub ? <span className="ch-sub">{sub}</span> : null}
        </span>
        {actions ? <span className="ch-actions">{actions}</span> : null}
      </figcaption>
      {children}
      {foot ? <div className="ch-foot">{foot}</div> : null}
    </figure>
  );
}

/* ------------------------------------------------------------------ line chart */
export interface SeriesPoint {
  t: number;
  v: number;
}
export interface LineSeries {
  id: string;
  label: string;
  points: SeriesPoint[];
  tone?: ChartTone;
}

export function LineChart({
  title,
  series,
  height = 176,
  unit,
  format = fmtCount,
  area = false,
  empty = 'The chart fills in as readings arrive.',
}: {
  title: string;
  series: LineSeries[];
  height?: number;
  unit?: string;
  format?: (v: number) => string;
  area?: boolean;
  empty?: ReactNode;
}) {
  const [boxRef, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null); // a timestamp
  const live = series.filter((s) => s.points.length > 0);
  const lead = live[0];
  const enough = !!lead && lead.points.length >= 2;

  const m = { l: 44, r: 10, t: 8, b: 22 };
  const w = Math.max(160, width);
  const iw = w - m.l - m.r;
  const ih = height - m.t - m.b;

  if (!enough) {
    return (
      <div ref={boxRef} className="ch-line ch-empty" role="img" aria-label={`${title}: not enough readings yet`}>
        <p>{empty}</p>
      </div>
    );
  }

  const all = live.flatMap((s) => s.points);
  const t0 = Math.min(...all.map((p) => p.t));
  const t1 = Math.max(...all.map((p) => p.t));
  const dom = { t0, t1: t1 === t0 ? t0 + 1 : t1, scale: niceScale(Math.max(0, ...all.map((p) => p.v))) };

  const x = (t: number): number => m.l + ((t - dom.t0) / (dom.t1 - dom.t0)) * iw;
  const y = (v: number): number => m.t + ih - (v / dom.scale.top) * ih;
  const path = (pts: SeriesPoint[]): string => pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p.v).toFixed(1)}`).join(' ');
  const tickCount = w < 420 ? 3 : 5;
  const xTicks = Array.from({ length: tickCount }, (_, i) => dom.t0 + ((dom.t1 - dom.t0) * i) / (tickCount - 1));

  const nearest = (pts: SeriesPoint[], t: number): SeriesPoint | undefined => pts.reduce<SeriesPoint | undefined>((best, p) => (!best || Math.abs(p.t - t) < Math.abs(best.t - t) ? p : best), undefined);
  const at = hover ?? lead.points[lead.points.length - 1]!.t;
  const snapT = nearest(lead.points, at)!.t;

  const onMove = (e: PointerEvent<SVGRectElement>): void => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = dom.t0 + ((e.clientX - r.left) / r.width) * (dom.t1 - dom.t0);
    setHover(nearest(lead.points, t)!.t);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    const i = lead.points.findIndex((p) => p.t === snapT);
    if (e.key === 'ArrowLeft') setHover(lead.points[Math.max(0, i - 1)]!.t);
    else if (e.key === 'ArrowRight') setHover(lead.points[Math.min(lead.points.length - 1, i + 1)]!.t);
    else if (e.key === 'Escape') setHover(null);
    else return;
    e.preventDefault();
  };

  const last = lead.points[lead.points.length - 1]!.v;
  const peak = Math.max(...lead.points.map((p) => p.v));
  const summary = `${title}. ${lead.label}: now ${format(last)}${unit ? ` ${unit}` : ''}, highest ${format(peak)} in the last ${Math.max(1, Math.round((dom.t1 - dom.t0) / 60_000))} minutes.`;

  return (
    <div ref={boxRef} className="ch-line" tabIndex={0} onKeyDown={onKey} onBlur={() => setHover(null)} role="group" aria-label={summary}>
      <div className="ch-readout" aria-hidden="true">
        <span className="ch-legend">
          {live.map((s) => {
            const p = nearest(s.points, snapT);
            return (
              <span key={s.id} className="ch-key">
                <i className={`ch-swatch ${s.tone ?? 'primary'}`} />
                {s.label} <b>{p ? format(p.v) : '—'}</b>
                {unit ? <span className="ch-unit"> {unit}</span> : null}
              </span>
            );
          })}
        </span>
        <span className="ch-when">{hover === null ? 'Latest reading' : fmtHm(snapT)}</span>
      </div>
      <svg width={w} height={height} viewBox={`0 0 ${w} ${height}`} aria-hidden="true" focusable="false">
        {dom.scale.ticks.map((tv) => (
          <g key={tv}>
            <line className="ch-grid" x1={m.l} x2={w - m.r} y1={y(tv)} y2={y(tv)} />
            <text className="ch-axis" x={m.l - 6} y={y(tv)} textAnchor="end" dominantBaseline="middle">
              {compact(tv)}
            </text>
          </g>
        ))}
        {xTicks.map((t, i) => (
          <text key={i} className="ch-axis" x={x(t)} y={height - 5} textAnchor={i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'}>
            {fmtHm(t)}
          </text>
        ))}
        {area ? <path className="ch-area" d={`${path(lead.points)} L${x(lead.points[lead.points.length - 1]!.t).toFixed(1)} ${y(0)} L${x(lead.points[0]!.t).toFixed(1)} ${y(0)} Z`} /> : null}
        {[...live].reverse().map((s) => (
          <path key={s.id} className={`ch-path ${s.tone ?? 'primary'}`} d={path(s.points)} />
        ))}
        {hover !== null ? <line className="ch-cross" x1={x(snapT)} x2={x(snapT)} y1={m.t} y2={m.t + ih} /> : null}
        <rect x={m.l} y={m.t} width={iw} height={ih} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
      </svg>
    </div>
  );
}

