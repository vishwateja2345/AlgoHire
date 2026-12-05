/* Scene 1: the title. What this is, and the three parts of what follows. */
import { h } from '../engine.js';
import { SCENES } from '../cues.js';
import { emblem } from './parts.js';

export async function build(tl) {
  const { start: T0, end: T1 } = SCENES.s01;
  const S = tl.scene('s01', T0, T1);
  S.root.classList.add('dark');

  const mark = h('div', { class: 'abs', style: 'left:170px;top:330px' }, emblem(250));
  S.root.append(mark);
  S.pop(mark, T0 + 0.2, 0.9, 0.9);

  const title = h('div', { class: 'abs', style: 'left:520px;top:318px;font:700 148px/1 var(--sans);letter-spacing:-0.025em;color:#fff', text: 'ParikshaHub' });
  const rule = h('div', { class: 'abs', style: 'left:526px;top:490px;width:150px;height:6px;background:#f2a21a' });
  const sub = h('div', { class: 'abs', style: 'left:522px;top:530px;font:400 38px/1.3 var(--sans);color:#c3d6f3', text: 'The examination platform of the Saptagiri State Recruitment Board' });
  const sub2 = h('div', { class: 'abs', style: 'left:522px;top:584px;font:400 30px/1.3 var(--sans);color:#9dbbee', text: 'Combined Recruitment Examination 2026 · designed for 9,00,000 candidates' });
  S.root.append(title, rule, sub, sub2);
  S.rise(title, T0 + 0.5, 0.9, 34);
  S.key(rule, 'sx', T0 + 1.2, 0, 'linear').key(rule, 'sx', T0 + 1.9, 1, 'out');
  rule.style.transformOrigin = '0 50%';
  S.fade(rule, T0 + 1.2, 0.2);
  S.rise(sub, T0 + 1.5, 0.8, 20);
  S.rise(sub2, T0 + 1.9, 0.8, 20);

  const parts = [
    ['01', 'How it is built'],
    ['02', 'One candidate, end to end'],
    ['03', 'Break it, on purpose'],
  ];
  parts.forEach(([n, label], i) => {
    const x = 522 + i * 460;
    const cell = h('div', { class: 'abs', style: `left:${x}px;top:790px;width:420px` }, h('div', { style: 'font:700 24px/1 var(--sans);color:#f2a21a;letter-spacing:0.08em', text: n }), h('div', { style: 'margin-top:12px;font:600 30px/1.2 var(--sans);color:#fff', text: label }));
    const line = h('div', { class: 'abs', style: `left:${x}px;top:772px;width:420px;height:2px;background:#22407a` });
    S.root.append(line, cell);
    S.fade(line, T0 + 4.6 + i * 1.1, 0.4);
    S.rise(cell, T0 + 4.7 + i * 1.1, 0.6, 16);
  });
  S.out(S.root, T1 - 0.4, 0.4, 'in');
}
