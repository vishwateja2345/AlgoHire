/* A page of numbers: a page head and a grid of the portal's stat tiles that count up one after another. Every figure is real (DESIGN.md section 13). */
import { h } from '../../engine.js';
import { counter, head } from '../../kit.js';

export async function build(tl, seg) {
  const tone = seg.tone ?? 'paper';
  const dark = tone === 'ink' || tone === 'deep';
  const S = tl.scene(seg.sceneId, seg.start, seg.end, { tone });
  const t0 = seg.start;
  const hd = head(S, { kicker: seg.kicker, title: seg.title, x: 96, y: 112, w: 1500, size: 64, lines: 1, t0: t0 + 0.05 });

  const tiles = seg.tiles ?? [];
  const cols = seg.cols ?? 4;
  const rows = Math.ceil(tiles.length / cols);
  const gap = 24;
  const y0 = hd.bottom + 38;
  const w = (1728 - gap * (cols - 1)) / cols;
  const hh = Math.min(rows <= 2 ? 330 : 236, (1024 - y0 - gap * (rows - 1)) / rows);
  tiles.forEach((f, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const first = `${f.prefix ?? ''}${typeof f.value === 'number' ? '0' : f.value}${f.suffix ?? ''}`;
    const num = h('div', { class: 'v', style: `font-size:${f.size ?? Math.round(hh * 0.46)}px`, text: first });
    const tile = h('div', { class: `f-stat ${dark ? 'dark' : ''} ${f.tone ?? ''}`, style: `left:${96 + col * (w + gap)}px;top:${y0 + row * (hh + gap)}px;width:${w}px;height:${hh}px;justify-content:center` }, num, h('div', { class: 'k', text: f.label }));
    S.root.append(tile);
    const at = t0 + (seg.tilesAt ?? 0.6) + i * (seg.every ?? 0.2);
    S.rise(tile, at, 0.4, 20);
    if (typeof f.value === 'number') {
      const fmt = f.fmt ?? ((v) => (f.decimals ? v.toFixed(f.decimals) : Math.round(v).toLocaleString('en-US')));
      counter(S, num, { to: f.value, t0: at + 0.05, t1: at + 0.9, fmt: (v) => `${f.prefix ?? ''}${fmt(v)}${f.suffix ?? ''}` });
    }
  });
  return S;
}
