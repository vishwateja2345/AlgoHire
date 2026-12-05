/* Scene 5: the close. The ten rules held on the exam that was just run, and the one command that runs everything. */
import { h, loadShot } from '../engine.js';
import { SCENES } from '../cues.js';
import { browser, chapter, emblem, rail } from './parts.js';

export async function build(tl) {
  const { start: T0, end: T1 } = SCENES.s05;
  const S = tl.scene('s05', T0, T1);
  S.root.classList.add('dark');
  const shot = await loadShot('control-integrity');

  const ch = chapter(S, '04', 'Invariants');
  S.fade(ch, T0 + 0.1, 0.5);

  const { frame, pane } = browser(S, { x: 1010, y: 190, w: 814, h: 622, url: 'Controller · Integrity checks', dark: true });
  pane.play(shot, { at: T0 + 0.3, from: 4.2, speed: 1 });
  pane.camera(T0, { cx: 1540, cy: 880, z: 1.2 });
  pane.camera(T0 + 2.5, { cx: 1540, cy: 1000, z: 1.2 });
  S.rise(frame, T0 + 0.3, 0.8, 30);

  const stats = [
    ['10', 'invariants, each with a check that can fail'],
    ['22', 'scenarios, from a killed worker to a full load'],
    ['1', 'command runs them all, and exits non-zero on any failure'],
  ];
  stats.forEach(([n, label], i) => {
    const y = 210 + i * 190;
    const num = h('div', { class: 'abs', style: `left:96px;top:${y}px;font:700 132px/1 var(--sans);color:#fff;letter-spacing:-0.03em`, text: n });
    const lab = h('div', { class: 'abs', style: `left:330px;top:${y + 40}px;width:620px;font:400 33px/1.3 var(--sans);color:#c3d6f3`, text: label });
    S.root.append(num, lab);
    S.rise(num, T0 + 0.6 + i * 0.5, 0.7, 24);
    S.rise(lab, T0 + 0.8 + i * 0.5, 0.7, 18);
  });

  const mark = h('div', { class: 'abs', style: 'left:96px;top:868px' }, emblem(84));
  const line = h('div', { class: 'abs', style: 'left:206px;top:872px;font:700 46px/1.1 var(--sans);color:#fff;letter-spacing:-0.01em', text: 'Nothing lost. Nothing counted twice.' });
  S.root.append(mark, line);
  S.pop(mark, T0 + 2.6, 0.8, 0.9);
  S.rise(line, T0 + 3.0, 0.8, 20);
  S.out(S.root, T1 - 0.5, 0.5, 'in');
  rail(S, { chapters: [{ start: 9, end: 39 }, { start: 39, end: 111 }, { start: 111, end: 167 }, { start: 167, end: 176 }] });
}
