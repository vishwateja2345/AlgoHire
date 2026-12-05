/* The tour's close: the portal's hero again, the answer sheet filled in, and one calm line. */
import { h } from '../../engine.js';
import { emblem, omrField, revealWords } from '../../kit.js';

export async function build(tl, seg) {
  const S = tl.scene(seg.sceneId, seg.start, seg.end, { tone: 'ink', chrome: false });
  const t0 = seg.start;
  omrField(S, S.root, { x: 900, y: 70, w: 1020, h: 940, t0: t0 + 0.3, every: seg.every ?? 0.035, strong: true });

  const mark = h('div', { class: 'abs', style: 'left:96px;top:150px' }, emblem(200, { ink: '#ffffff', accent: '#f2a21a' }));
  const name = h('div', { class: 'h1 abs', style: 'left:96px;top:400px;width:900px;font-size:148px', text: 'ParikshaHub' });
  const rule = h('div', { class: 'head-rule abs', style: 'left:96px;top:590px;width:0' });
  const kicker = h('div', { class: 'kicker abs', style: 'left:96px;top:640px', text: 'Saptagiri State Recruitment Board' });
  const line = h('div', { class: 'body abs', style: 'left:96px;top:716px;width:820px;font-size:44px' });
  S.root.append(mark, name, rule, kicker, line);
  S.pop(mark, t0 + 0.05, 0.45, 0.9);
  revealWords(S, name, 'ParikshaHub', t0 + 0.15, { size: 148, stagger: 0.08 });
  S.key(rule, 'w', t0 + 0.6, 0, 'linear').key(rule, 'w', t0 + 1.0, 120, 'out');
  S.fade(kicker, t0 + 0.7, 0.3);
  revealWords(S, line, seg.lede ?? '', t0 + 1.0, { size: 44, stagger: 0.06 });
  return S;
}
