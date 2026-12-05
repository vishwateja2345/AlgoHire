/* The platform's mark: the one piece of artwork shared by the film and the portal. Everything else is in ../kit.js. */
import { h, s } from '../engine.js';

let uidn = 0;

/** The platform mark: a roundel whose centre is an answer sheet. Same artwork as the portal (web/src/ui/graphics.tsx). */
export function emblem(size = 96, { ink = '#ffffff', accent = '#f2a21a', paper = 'none' } = {}) {
  const id = `em${++uidn}`;
  const filled = [[1, 0], [3, 1], [0, 2], [2, 3]];
  const bubbles = [];
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const on = filled.some(([c, r]) => c === col && r === row);
      bubbles.push(s('circle', { cx: 86 + col * 14, cy: 72 + row * 17, r: 5, fill: on ? accent : 'none', stroke: ink, 'stroke-width': 1.6 }));
    }
  }
  const ticks = [0, 1, 2, 3, 4].map((i) => s('rect', { x: 64, y: 60 + i * 17, width: 6, height: 7, fill: ink }));
  const svg = s(
    'svg',
    { width: size, height: size, viewBox: '0 0 200 200', class: 'emblem' },
    s('defs', {}, s('path', { id: `${id}t`, d: 'M28 100a72 72 0 0 1 144 0' }), s('path', { id: `${id}b`, d: 'M20 100a80 80 0 0 0 160 0' })),
    s('circle', { cx: 100, cy: 100, r: 97, fill: paper, stroke: ink, 'stroke-width': 4 }),
    s('circle', { cx: 100, cy: 100, r: 90, fill: 'none', stroke: ink, 'stroke-width': 1 }),
    s('circle', { cx: 100, cy: 100, r: 64, fill: 'none', stroke: ink, 'stroke-width': 1.6 }),
    s('text', { 'font-family': "'Noto Sans Variable'", 'font-size': 12, 'font-weight': 800, 'letter-spacing': 4.2, fill: ink }, s('textPath', { href: `#${id}t`, startOffset: '50%', 'text-anchor': 'middle', text: 'PARIKSHAHUB' })),
    s('text', { 'font-family': "'Noto Sans Variable'", 'font-size': 9.6, 'font-weight': 700, 'letter-spacing': 2.6, fill: ink }, s('textPath', { href: `#${id}b`, startOffset: '50%', 'text-anchor': 'middle', text: 'SECURE · SEALED · VERIFIED' })),
    s('path', { d: 'M22 100l4-4 4 4-4 4zM170 100l4-4 4 4-4 4z', fill: accent }),
    s('rect', { x: 64, y: 52, width: 72, height: 96, rx: 4, fill: 'none', stroke: ink, 'stroke-width': 2.6 }),
    ...ticks,
    ...bubbles,
    s('path', { d: 'M82 134l8 7 16-16', fill: 'none', stroke: ink, 'stroke-width': 4.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
  );
  return svg;
}
