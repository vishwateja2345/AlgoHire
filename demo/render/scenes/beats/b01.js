/* Beat 1, Apply. A candidate applies; the application and its announcement are saved together.
   Real screen on the left (the camera closes in on the roll number, then the page scrolls on to what happens next); on the right, the guarantee drawn in the
   portal's own parts: the application and its announcement appear as the voice names them, both are marked saved in the same frame, one bracket joins them,
   one bubble fills in. Every moment sits on the word that names it (sfx/b01.js reads the recording). The number: 1,514 applicants in this exam. */
import { EASE, clamp, h, loadShot, s } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { C, bubble, callout, card, counter, frameWindow } from '../../kit.js';
import { K, SCROLL0, SCROLL_AT, SPEED } from '../../sfx/b01.js';

const T = BEAT_START[0];
const END = T + BEAT_DUR[0];
const PRE = 0.2; // the engine shows a scene this long before its start (the transition): the footage is already on screen then

const WIN = { x: 96, y: 214, w: 900, h: 786 };
const COL = { x: 1056, w: 768 };

function styles() {
  if (document.getElementById('b01-style')) return;
  document.head.append(
    h('style', { id: 'b01-style' }, `
.scene-b01 .pc .f-card-body { padding: 26px 26px 24px; }
.scene-b01 .pc-t { font: 800 40px/1.06 var(--sans); letter-spacing: -0.015em; color: var(--navy-900); }
.scene-b01 .pc-t .l2 { position: relative; height: 1.06em; }
.scene-b01 .pc-t .l2 span { position: absolute; left: 0; top: 0; white-space: nowrap; }
.scene-b01 .pc-t .dots { color: var(--ink-4); }
.scene-b01 .pc-t .word { opacity: 0; }
.scene-b01 .pc-v { margin-top: 20px; padding-top: 16px; border-top: 2px solid var(--line-2); font: 600 27px/1.2 var(--sans); color: var(--ink-2); white-space: nowrap; }
.scene-b01 .pc-v.mono { font: 500 30px/1.1 var(--mono); letter-spacing: 0.02em; color: var(--navy-900); }
.scene-b01 .pc-ring { position: absolute; border: 4px solid var(--sun-500); border-radius: 10px; opacity: 0; pointer-events: none; }
.scene-b01 .saved { position: absolute; font: 800 40px/1.05 var(--sans); letter-spacing: -0.01em; color: var(--navy-900); white-space: nowrap; }
.scene-b01 .rule { position: absolute; height: 2px; background: var(--line); }
.scene-b01 .pk { position: absolute; width: 18px; height: 18px; border-radius: 50%; background: var(--sun-500); opacity: 0; }
`),
  );
}

export async function build(tl) {
  styles();
  const shot = await loadShot('cand-application');
  const S = tl.scene('b01', T, END, { tone: 'paper' });

  /* ---- the real screen, edited: it plays at x1.5, the roll number is outlined as the voice says "applies", and the page scrolls on while the guarantee completes */
  const { pane } = frameWindow(S, { ...WIN, title: 'Candidate portal \u00b7 Application', tag: 'Real screen \u00b7 x1.5' });
  pane.play(shot, { at: T - PRE, from: SCROLL0 - (SCROLL_AT + PRE) * SPEED, speed: SPEED });
  const view = { cx: 1250, cy: 1010, z: 2.13 };
  pane.camera(T - PRE, pane.cover(1280, 760), 'inOut');
  pane.camera(T + 0.45, view, 'inOut');
  pane.camera(K.scroll, { ...view, z: view.z * 1.03 }, 'inOut');
  pane.camera(K.scroll + 1.55, { ...view, cy: 655, z: view.z * 1.06 }, 'inOut');
  pane.camera(END, { ...view, cy: 650, z: view.z * 1.09 }, 'inOut');
  const co = callout(S, pane, { rect: { x: 690, y: 1000, w: 520, h: 118 }, t0: K.callout, t1: K.calloutEnd, label: 'Roll number issued' });
  Object.assign(co.querySelector('.co-tag').style, { left: 'calc(100% + 20px)', bottom: 'auto', top: '50%', transform: 'translateY(-50%)' });

  /* ---- the number: one of 1,514 applicants, counted while the voice says who applies */
  const big = h('div', { class: 'num abs', style: `left:${COL.x}px;top:214px;font-size:124px;white-space:nowrap`, text: '0' });
  const cap = h('div', { class: 'lab abs', style: `left:${COL.x + 372}px;top:246px;line-height:1.3;width:330px`, html: 'applicants<br>in this exam' });
  const rule = h('div', { class: 'rule', style: `left:${COL.x}px;top:372px;width:${COL.w}px` });
  S.root.append(big, cap, rule);
  S.rise(big, T - 0.1, 0.35, 20);
  S.rise(cap, T + 0.05, 0.35, 14);
  S.fade(rule, T + 0.05, 0.3);
  counter(S, big, { to: 1514, t0: K.count0, t1: K.count1 });

  /* ---- the idea: the application, then its announcement, each as the voice names it; "saved" marks both in the same frame; a bracket joins them; one bubble fills */
  const cw = 364;
  const gap = 40;
  const cy0 = 500;
  const chh = 222;
  const mk = (x, name, later, value, mono, t) => {
    const c = card(S, { x, y: cy0, w: cw, h: chh });
    c.el.classList.add('pc');
    const dots = h('span', { class: 'dots', text: '\u2026' });
    const word = h('span', { class: 'word', text: later });
    c.body.append(h('div', { class: 'pc-t' }, h('div', { text: name }), h('div', { class: 'l2' }, dots, word)), h('div', { class: `pc-v${mono ? ' mono' : ''}`, text: value }));
    const ring = h('div', { class: 'pc-ring', style: `left:${x - 4}px;top:${cy0 - 4}px;width:${cw + 8}px;height:${chh + 8}px` });
    S.root.append(ring);
    S.pop(c.el, t);
    S.key(dots, 'o', K.flip, 1, 'linear').key(dots, 'o', K.flip + 0.12, 0, 'out');
    S.key(word, 'o', K.flip - 0.001, 0, 'linear').key(word, 'o', K.flip + 0.16, 1, 'out');
    S.key(word, 'y', K.flip - 0.001, 10, 'linear').key(word, 'y', K.flip + 0.2, 0, 'out');
    S.key(ring, 'o', K.flip - 0.001, 0, 'linear').key(ring, 'o', K.flip + 0.16, 1, 'out');
  };
  mk(COL.x, 'Application', 'saved', 'SG26000001', true, K.app);
  mk(COL.x + cw + gap, 'Announcement', 'queued', 'Application submitted', false, K.ann);

  const bx1 = COL.x + cw / 2;
  const bx2 = COL.x + cw + gap + cw / 2;
  const by0 = cy0 + chh + 16;
  const by1 = by0 + 30;
  const mid = (bx1 + bx2) / 2;
  const d = 68;
  const stem = by1 + 30;
  const r = 14;
  const svg = s('svg', { class: 'abs', width: 1920, height: 1080, viewBox: '0 0 1920 1080', style: 'left:0;top:0;overflow:visible;pointer-events:none' });
  const stroke = { fill: 'none', stroke: C.navy800, 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  const pathL = s('path', { d: `M${bx1} ${by0} V${by1 - r} Q${bx1} ${by1} ${bx1 + r} ${by1} H${mid}`, ...stroke });
  const pathR = s('path', { d: `M${bx2} ${by0} V${by1 - r} Q${bx2} ${by1} ${bx2 - r} ${by1} H${mid}`, ...stroke });
  const link = s('path', { d: `M${mid} ${by1} V${stem}`, ...stroke });
  svg.append(pathL, pathR, link);
  S.root.append(svg);
  /* "and its announcement": an outline draws round the place where the second card will land, so the eye is already there when it does */
  const slot = s('rect', { x: COL.x + cw + gap - 8, y: cy0 - 8, width: cw + 16, height: chh + 16, rx: 12, fill: 'none', stroke: C.ink4, 'stroke-width': 3 });
  svg.append(slot);
  S.draw(slot, K.slot, K.ann - K.slot - 0.05, 'inOut');
  S.key(slot, 'o', K.ann - 0.02, 1, 'linear').key(slot, 'o', K.ann + 0.14, 0, 'out');
  /* the two halves of the bracket draw toward each other from "are"; a saffron packet rides the head of each, and both drop into the bubble as "together" begins */
  const meet = K.tick - 0.08;
  S.draw(pathL, K.join, meet - K.join, 'inOut');
  S.draw(pathR, K.join, meet - K.join, 'inOut');
  S.draw(link, meet, K.tick - meet, 'out');
  const packets = [0, 1].map(() => h('i', { class: 'pk' }));
  S.root.append(...packets);
  const lens = [];
  S.fn((t) => {
    const f = EASE.inOut(clamp((t - K.join) / (meet - K.join)));
    const g = clamp((t - meet) / (K.tick - meet));
    const on = t > K.join && t < K.tick;
    [pathL, pathR].forEach((p, i) => {
      lens[i] ??= p.getTotalLength();
      const pt = p.getPointAtLength(lens[i] * f);
      const x = f >= 1 ? mid : pt.x;
      const y = f >= 1 ? by1 + (stem - by1) * g : pt.y;
      packets[i].style.left = `${(x - 9).toFixed(1)}px`;
      packets[i].style.top = `${(y - 9).toFixed(1)}px`;
      packets[i].style.opacity = on ? '1' : '0';
    });
  });

  const bub = bubble(S, S.root, { x: mid - d / 2, y: stem, d, t: K.tick, color: C.navy800, fill: C.sun500, ring: 4 });
  S.fade(bub, K.tick - 0.14, 0.14);
  const lab = h('div', { class: 'saved', style: `left:${mid + d / 2 + 22}px;top:${stem + d / 2 - 21}px`, text: 'Saved together' });
  S.root.append(lab);
  S.rise(lab, K.tick + 0.03, 0.3, 10);
}
