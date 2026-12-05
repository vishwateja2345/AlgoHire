/* The tour's cold open: the portal's hero, with every desk of the platform laid out as a tile (the public, then each role in the order the tour visits them). */
import { h } from '../../engine.js';
import { artTile, emblem, revealWords } from '../../kit.js';
import { SCRIPT } from '../script/index.js';

export async function build(tl, seg) {
  const S = tl.scene(seg.sceneId, seg.start, seg.end, { tone: 'ink', chrome: false });
  const t0 = seg.start;

  const mark = h('div', { class: 'abs', style: 'left:96px;top:96px' }, emblem(132, { ink: '#ffffff', accent: '#f2a21a' }));
  const kicker = h('div', { class: 'kicker abs', style: 'left:96px;top:300px', text: 'Saptagiri State Recruitment Board' });
  const title = h('div', { class: 'h1 abs', style: 'left:96px;top:366px;width:820px;font-size:116px' });
  const rule = h('div', { class: 'head-rule abs', style: 'left:96px;top:620px;width:0' });
  const lede = h('div', { class: 'body abs', style: 'left:96px;top:668px;width:800px;font-size:40px', text: seg.lede ?? '' });
  S.root.append(mark, kicker, title, rule, lede);
  S.pop(mark, t0, 0.45, 0.9);
  S.fade(kicker, t0 + 0.1, 0.3);
  revealWords(S, title, seg.title ?? '', t0 + 0.15, { size: 116, stagger: 0.08 });
  S.key(rule, 'w', t0 + 0.6, 0, 'linear').key(rule, 'w', t0 + 1.0, 120, 'out');
  S.rise(lede, t0 + 0.8, 0.4, 18);

  const desks = [{ name: 'The public', email: 'No sign-in needed', art: 'help', tone: 'blue' }, ...SCRIPT.filter((c) => c.role).map((c) => ({ name: c.role.name, email: c.role.email, art: c.role.art, tone: c.role.tone }))];
  const W = 400;
  const H = 128;
  const gap = 18;
  desks.forEach((d, i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const tile = h(
      'div',
      { class: 'f-card', style: `left:${1004 + col * (W + 20)}px;top:${96 + row * (H + gap)}px;width:${W}px;height:${H}px;display:flex;align-items:center;gap:18px;padding:0 20px 0 14px` },
      artTile(d.art, 96, d.tone),
      h('div', { style: 'min-width:0;font:700 32px/1.15 var(--sans);color:var(--navy-900)', text: d.name }),
    );
    S.root.append(tile);
    S.pop(tile, t0 + (seg.tilesAt ?? 1.1) + i * (seg.tilesEvery ?? 0.42), 0.35, 0.94);
  });
  return S;
}
