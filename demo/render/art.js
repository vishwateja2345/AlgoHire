/* The portal's own line-art tiles (web/src/ui/graphics.tsx, TileArt), drawn the same way: 64 x 64, navy 2 px strokes, fills white / pale blue / saffron / maroon.
   apply, fee, hall, keys, result, sheet, verify, help. Use them where the portal does: to say what a role or a step is about. */
import { h, s } from './engine.js';

const sheetBubbles = [];
for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) sheetBubbles.push(['circle', (r * 3 + c * 5) % 4 === 0 ? 'f3 l' : 'f0 l', { cx: 20 + c * 9, cy: 26 + r * 8, r: 3 }]);

const ART = {
  apply: [
    ['rect', 'f0 l', { x: 12, y: 8, width: 32, height: 44, rx: 3 }],
    ['path', 'l', { d: 'M18 18h20M18 25h20M18 32h12' }],
    ['rect', 'f2 l', { x: 18, y: 38, width: 7, height: 7, rx: 1.5 }],
    ['path', 'l', { d: 'M19.5 41.5l2 2 3-4' }],
    ['path', 'f1 l', { d: 'M38 46l13-15 5 4-13 15-6 2z' }],
    ['path', 'f2 l', { d: 'M51 31l3-3 5 4-3 3z' }],
  ],
  fee: [
    ['path', 'f0 l', { d: 'M30 10h22v42l-4-3-4 3-4-3-4 3-4-3-2 2z' }],
    ['path', 'l', { d: 'M36 20h12M36 27h12M36 34h8' }],
    ['circle', 'f2 l', { cx: 24, cy: 38, r: 15 }],
    ['circle', 'l', { cx: 24, cy: 38, r: 10.5 }],
    ['path', 'l', { d: 'M19.5 33h9M19.5 37h9M20 33c5 0 6 5 1 6l6 6' }],
  ],
  hall: [
    ['path', 'f1 l', { d: 'M6 18a4 4 0 0 1 4-4h44a4 4 0 0 1 4 4v7a4.5 4.5 0 0 0 0 9v7a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4v-7a4.5 4.5 0 0 0 0-9z' }],
    ['path', 'l', { d: 'M40 14v6M40 26v4M40 36v4M40 45v5' }],
    ['path', 'l', { d: 'M13 24h18M13 31h14M13 38h10' }],
    ['rect', 'f3', { x: 45, y: 23, width: 5, height: 5 }],
    ['rect', 'f3', { x: 52, y: 23, width: 3, height: 5 }],
    ['rect', 'f3', { x: 45, y: 30, width: 3, height: 5 }],
    ['rect', 'f3', { x: 49, y: 30, width: 6, height: 5 }],
    ['rect', 'f3', { x: 45, y: 37, width: 5, height: 4 }],
  ],
  keys: [
    ['circle', 'f2 l', { cx: 20, cy: 22, r: 11 }],
    ['circle', 'f0 l', { cx: 20, cy: 22, r: 4 }],
    ['path', 'l', { d: 'M28 30l22 20M43 43l5-5M47 47l5-5' }],
    ['circle', 'f0 l', { cx: 12, cy: 54, r: 4.5 }],
    ['circle', 'f0 l', { cx: 26, cy: 54, r: 4.5 }],
    ['circle', 'f3 l', { cx: 40, cy: 54, r: 4.5 }],
    ['circle', 'f0 l', { cx: 54, cy: 54, r: 4.5 }],
  ],
  result: [
    ['rect', 'f0 l', { x: 10, y: 8, width: 38, height: 48, rx: 3 }],
    ['path', 'f2 l', { d: 'M29 14l3.2 6.6 7.2 1-5.2 5.1 1.2 7.2-6.4-3.4-6.4 3.4 1.2-7.2-5.2-5.1 7.2-1z' }],
    ['path', 'l', { d: 'M16 42h26M16 48h16' }],
    ['circle', 'f3 l', { cx: 46, cy: 46, r: 9 }],
    ['path', 'l', { d: 'M42 46l3 3 5-6', stroke: '#fff' }],
  ],
  sheet: [['rect', 'f0 l', { x: 10, y: 8, width: 44, height: 48, rx: 3 }], ['path', 'l', { d: 'M16 16h16' }], ...sheetBubbles],
  verify: [
    ['path', 'f1 l', { d: 'M32 6l20 7v14c0 14-8.5 22-20 26-11.5-4-20-12-20-26V13z' }],
    ['path', 'l', { d: 'M22 29l7 7 13-14', style: 'stroke-width:4' }],
    ['rect', 'f2 l', { x: 40, y: 42, width: 14, height: 14, rx: 2 }],
    ['path', 'l', { d: 'M44 46h2M48 46h2M44 50h6M44 53h2' }],
  ],
  help: [
    ['path', 'l', { d: 'M12 38v-6a20 20 0 0 1 40 0v6' }],
    ['rect', 'f2 l', { x: 8, y: 34, width: 9, height: 15, rx: 4 }],
    ['rect', 'f2 l', { x: 47, y: 34, width: 9, height: 15, rx: 4 }],
    ['path', 'l', { d: 'M52 47c0 8-6 10-14 10' }],
    ['rect', 'f0 l', { x: 30, y: 52, width: 10, height: 6, rx: 3 }],
    ['path', '', { d: 'M32 22a4 4 0 1 1 5 4c-1.4.8-1.8 1.6-1.8 3', style: 'fill:none;stroke:var(--maroon-700);stroke-width:2.6;stroke-linecap:round' }],
  ],
};
export const ART_KINDS = Object.keys(ART);

/** One of the portal's tile illustrations as an inline svg of `size` px. */
export function art(kind, size = 120) {
  const parts = ART[kind];
  if (!parts) throw new Error(`art: no illustration called "${kind}" (${ART_KINDS.join(', ')})`);
  return s('svg', { class: 'art', width: size, height: size, viewBox: '0 0 64 64', 'aria-hidden': 'true' }, ...parts.map(([tag, cls, attrs]) => s(tag, { class: cls, ...attrs })));
}

/** The portal's icon badge: the illustration on a tinted square (tone: 'blue' | 'sun' | 'maroon' | 'green'). */
export function artTile(kind, size = 140, tone = 'blue') {
  const bg = { blue: 'var(--blue-100)', sun: 'var(--sun-100)', maroon: 'var(--maroon-100)', green: 'var(--green-100)' }[tone];
  return h('div', { style: `width:${size}px;height:${size}px;border-radius:8px;display:grid;place-items:center;background:${bg};flex:none` }, art(kind, Math.round(size * 0.72)));
}
