/* Scene 1: the title. A hero in the portal's own layout (a saffron-barred kicker, a big white title, a lede, the answer-sheet field): the wordmark, what the platform is,
   a saffron scan line that reads the answer sheet and marks it row by row, and the film's three parts as three answers marked on a row, each on its key word.
   It says nothing about how many candidates it is built for: the film is general.
   The schedule (AT) is in ../sfx/s01.js with the sound: every time is on the word of the recorded voice that names it (render/voice.js), so the picture follows the voice.
   It is a fast film (DESIGN.md section 7): everything is already moving in the first frame, entrances are 0.3 to 0.4 s, and the camera is still moving when the voice has finished. */
import { bezierEase, clamp, h, s } from '../engine.js';
import { C, emblem, revealWords } from '../kit.js';
import { SCENES } from '../cues.js';
import { AT } from '../sfx/s01.js';
/** The home page's answer sheet (web/src/ui/graphics.tsx) at any size. Like the portal's it is scaled to cover its box and anchored right, so a tall, narrow box shows the
 *  right-hand blocks large; the left block is only a faded edge there and is not marked. Bubbles inside `hole` (a circle in canvas pixels, where the seal sits) are left out whole.
 *  Returns the filled bubbles in reading order (rows top to bottom) with their canvas position, and where each row is. */
function sheet(parent, { x, y, w, h: height, rows = 15, blocks = 3, fade = 0.26, hole = null }) {
  const answer = (r, b) => (r * 7 + b * 3 + (r % 3) * 5) % 4;
  const sc = Math.max(w / 640, height / 520);
  const ox = x + w - 640 * sc;
  const oy = y + (height - 520 * sc) / 2;
  const clear = (vx, vy) => hole && Math.hypot(ox + vx * sc - hole.cx, oy + vy * sc - hole.cy) < hole.r;
  const marks = s('g', { class: 'omr-marks' });
  for (let i = 0; i < rows * 2; i++) marks.append(s('rect', { x: 612, y: 14 + i * 16.6, width: 18, height: 7 }));
  const groups = [marks];
  const marked = [];
  for (let b = 0; b < blocks; b++) {
    const block = s('g', { transform: `translate(${24 + b * 190} 0)` });
    for (let r = 0; r < rows; r++) {
      const gy = 34 + r * 33;
      const row = s('g', { transform: `translate(0 ${gy})` });
      if (!clear(24 + b * 190, gy)) row.append(s('text', { class: 'omr-n', x: 0, y: 5, 'font-size': 12, text: String(1 + r + b * rows).padStart(2, '0') }));
      for (let c = 0; c < 4; c++) {
        const cx = 42 + c * 34;
        const gx = 24 + b * 190 + cx;
        if (clear(gx, gy)) continue;
        row.append(s('circle', { class: 'omr-b', cx, cy: 0, r: 10 }));
        if (b > 0 && answer(r, b) === c) {
          const on = s('circle', { cx, cy: 0, r: 10, fill: C.sun500, stroke: C.sun500, 'stroke-width': 1.4, style: 'transform-box:fill-box;transform-origin:center' });
          row.append(on);
          marked.push({ el: on, r, b, x: ox + gx * sc, y: oy + gy * sc });
        }
        row.append(s('text', { class: 'omr-l', x: cx, y: 3.6, 'font-size': 10, 'text-anchor': 'middle', text: 'ABCD'[c] }));
      }
      block.append(row);
    }
    groups.push(block);
  }
  const ramp = `linear-gradient(90deg, transparent, #000 ${Math.round(fade * 100)}%)`;
  const svg = s('svg', { class: 'omr', viewBox: '0 0 640 520', preserveAspectRatio: 'xMaxYMid slice', style: `left:${x}px;top:${y}px;width:${w}px;height:${height}px;-webkit-mask-image:${ramp};mask-image:${ramp}`, 'aria-hidden': 'true' }, ...groups);
  parent.append(svg);
  marked.sort((a, b) => a.r - b.r || a.b - b.b);
  return { svg, marked, rowY: (r) => oy + (34 + r * 33) * sc, left: ox + 24 * sc };
}

export async function build(tl) {
  const { start: T0, end: T1 } = SCENES.s01;
  const S = tl.scene('s01', T0, T1, { tone: 'ink', chrome: false });
  const stage = h('div', { class: 'abs', style: 'left:0;top:0;width:1920px;height:1080px;transform-origin:50% 48%' });
  S.root.append(stage);
  /* the camera takes a step in on the key word of each part, and on the last one it keeps moving (in and a little up, towards the row of answers) until the scene is over */
  const [pa, pb, pc] = AT.parts;
  const END = pc + 1.25;
  S.key(stage, 's', T0, 1, 'soft')
    .key(stage, 's', pa, 1.002, 'soft')
    .key(stage, 's', pa + 0.6, 1.011, 'out')
    .key(stage, 's', pb, 1.013, 'soft')
    .key(stage, 's', pb + 0.6, 1.021, 'out')
    .key(stage, 's', pc, 1.023, 'soft')
    .key(stage, 's', END, 1.039, 'inOut')
    .key(stage, 's', T1, 1.04, 'soft');
  S.key(stage, 'y', pc, 0, 'inOut').key(stage, 'y', END, -24, 'inOut');

  /* ---- the answer sheet, blank from the first frame. A saffron scan line reads down it, marking each row as it passes */
  const SEAL = 340;
  const sealAt = { cx: 1565, cy: 400 };
  const { marked, rowY } = sheet(stage, { x: 1170, y: 0, w: 750, h: 816, hole: { ...sealAt, r: SEAL / 2 + 38 } });
  const sweep = bezierEase(0.35, 0.15, 0.65, 0.85);
  const unsweep = (v) => {
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 40; k++) {
      const mid = (lo + hi) / 2;
      if (sweep(mid) < v) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  const [scan0, scan1] = AT.scan;
  const yA = rowY(0) - 26;
  const yB = rowY(14) + 26;
  const progress = (t) => clamp((t - scan0) / (scan1 - scan0));
  marked.forEach(({ el, y, b }) => {
    const t = scan0 + unsweep((y - yA) / (yB - yA)) * (scan1 - scan0) + (b - 1) * 0.03;
    S.key(el, 'o', t - 0.001, 0, 'linear').key(el, 'o', t + 0.12, 1, 'out');
    S.key(el, 's', t - 0.001, 0.3, 'linear').key(el, 's', t + 0.22, 1, 'out');
  });
  const ramp = 'linear-gradient(90deg, transparent, #000 26%)';
  const lane = h('div', { class: 'abs', style: `left:1170px;top:0;width:750px;height:880px;-webkit-mask-image:${ramp};mask-image:${ramp}` });
  const line = h('div', { class: 'abs', style: `left:0;top:0;width:100%;height:4px;background:${C.sun400};opacity:0` });
  /* a soft saffron trail behind the line, the rows it has just read */
  const trail = h('div', { class: 'abs', style: `left:0;top:-140px;width:100%;height:140px;background:linear-gradient(180deg, ${C.sun500}00, ${C.sun500}2e)` });
  line.append(trail);
  lane.append(line);
  stage.append(lane);
  S.fn((t) => {
    const a = clamp((t - (scan0 - 0.15)) / 0.15) * (1 - clamp((t - scan1) / 0.2));
    line.style.opacity = a.toFixed(3);
    line.style.transform = `translateY(${(yA + (yB - yA) * sweep(progress(t))).toFixed(2)}px)`;
  });

  /* ---- the emblem, a seal on the sheet: its four filled bubbles fill in as it lands */
  const seal = h('div', { class: 'abs', style: `left:${sealAt.cx - SEAL / 2}px;top:${sealAt.cy - SEAL / 2}px;width:${SEAL}px;height:${SEAL}px` }, h('div', { class: 'abs', style: 'left:0;top:0' }, emblem(SEAL, { ink: '#ffffff', accent: C.sun500, paper: C.navy900 })));
  stage.append(seal);
  S.pop(seal, AT.seal, 0.34, 0.9);
  [...seal.querySelectorAll('circle')]
    .filter((c) => c.getAttribute('fill') === C.sun500)
    .forEach((c, i) => {
      c.setAttribute('fill', 'none');
      const on = s('circle', { cx: c.getAttribute('cx'), cy: c.getAttribute('cy'), r: c.getAttribute('r'), fill: C.sun500, style: 'transform-box:fill-box;transform-origin:center' });
      c.after(on);
      const t = AT.seal + 0.3 + i * 0.05;
      S.key(on, 'o', t - 0.001, 0, 'linear').key(on, 'o', t + 0.1, 1, 'out');
      S.key(on, 's', t - 0.001, 0.2, 'linear').key(on, 's', t + 0.2, 1, 'out');
    });

  /* ---- the hero's words: kicker, title, lede (the block is centred in the space above the row of answers, level with the seal) */
  const kicker = h('div', { class: 'kicker abs', style: 'left:96px;top:254px', text: 'Saptagiri State Recruitment Board' });
  const title = h('div', { class: 'h1 abs nowrap', style: 'left:96px;top:308px;font-size:176px' });
  const lede1 = h('div', { text: 'A recruitment examination platform,' });
  const lede2 = h('div', { text: 'from application to published result.' });
  const lede = h('div', { class: 'body abs', style: `left:96px;top:517px;width:1000px;font-size:40px;line-height:1.4;color:${C.onNavy2}` }, lede1, lede2);
  stage.append(kicker, title, lede);
  S.slide(kicker, AT.kicker, 0.4, -24);
  revealWords(S, title, 'ParikshaHub', AT.title, { size: 176, dur: 0.46 });
  S.rise(lede1, AT.lede[0], 0.4, 20);
  S.rise(lede2, AT.lede[1], 0.4, 20);

  /* ---- the three parts of the film, as answers marked on a row of the sheet (the portal's journey strip, under the hero) */
  const parts = [
    ['A', 'How it\u2019s built', '13 services, one front door'],
    ['B', 'One candidate\u2019s journey', 'Ten steps, start to finish'],
    ['C', 'Then we break it', 'A worker killed three times'],
  ];
  const COL = 560;
  parts.forEach(([letter, name, sub], i) => {
    const x = 96 + i * (COL + 24);
    const tIn = AT.strip + i * 0.06;
    const tOn = AT.parts[i];
    const col = h('div', { class: 'abs', style: `left:${x}px;top:856px;width:${COL}px;height:130px` });
    const base = h('div', { class: 'abs', style: `left:0;top:0;width:${COL}px;height:4px;background:rgba(255,255,255,0.2)` });
    const lit = h('div', { class: 'abs', style: `left:0;top:0;width:0;height:4px;background:${C.sun500}` });
    const ring = h('div', { class: 'bub', style: 'left:0;top:30px;width:88px;height:88px;border:4px solid rgba(255,255,255,0.6)' });
    const dot = h('i', { style: `inset:0;background:${C.sun500}` });
    const glyph = 'position:absolute;inset:0;display:grid;place-items:center;font:800 44px/1 var(--sans)';
    const dim = h('span', { style: `${glyph};color:rgba(255,255,255,0.85)`, text: letter });
    const dark = h('span', { style: `${glyph};color:${C.navy950}`, text: letter });
    ring.append(dot, dim, dark);
    const words = h('div', { class: 'abs', style: 'left:116px;top:33px;width:440px' }, h('div', { style: 'font:700 36px/1.15 var(--sans);color:#fff;white-space:nowrap', text: name }), h('div', { style: `margin-top:8px;font:500 26px/1.25 var(--sans);color:${C.onNavy3};white-space:nowrap`, text: sub }));
    col.append(base, lit, ring, words);
    stage.append(col);
    S.key(base, 'w', tIn, 0, 'linear').key(base, 'w', tIn + 0.4, COL, 'out');
    S.fade(ring, tIn + 0.1, 0.3);
    S.key(words, 'o', tIn + 0.1, 0, 'linear').key(words, 'o', tIn + 0.4, 0.5, 'out').key(words, 'o', tOn, 0.5, 'linear').key(words, 'o', tOn + 0.3, 1, 'out');
    S.key(words, 'y', tIn + 0.1, 12, 'linear').key(words, 'y', tIn + 0.45, 0, 'out');
    S.key(lit, 'w', tOn, 0, 'linear').key(lit, 'w', tOn + 0.4, COL, 'out');
    S.key(dot, 's', tOn, 0, 'linear').key(dot, 's', tOn + 0.2, 1, 'out');
    S.key(dim, 'o', tOn, 1, 'linear').key(dim, 'o', tOn + 0.15, 0, 'out');
    S.key(dark, 'o', tOn, 0, 'linear').key(dark, 'o', tOn + 0.15, 1, 'out');
  });
}
