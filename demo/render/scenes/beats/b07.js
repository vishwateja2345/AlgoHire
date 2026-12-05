/* b07 · Seal. The marks of the three shifts are brought onto one scale (each shift's average and spread moved onto the overall ones), then the results are sealed until the announced minute.
   The idea is drawn from the real numbers of the final normalisation run: three bell curves, one per shift, slide into one. The hero is the real results desk: the publication gate
   ("the final normalisation matches the sheets scored now"), then the desk's own "next publication" and its live countdown. Nothing of any candidate's result is shown: it is sealed.
   Every moment is on a word of the recording (voice.js, via sfx/b07.js): the count on "Marks", the slide on "normalised", one curve on "shifts", the padlock on "sealed", "until",
   the desk's own minute on "announced" and the minute itself on "minute". */
import { EASE, clamp, h, lerp, loadShot, s } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { C, callout, frameWindow, stamp, stat, tag } from '../../kit.js';
import { FOOT, K } from '../../sfx/b07.js';

const T0 = BEAT_START[6];
const T1 = T0 + BEAT_DUR[6];

/* the final normalisation run, as the results desk shows it ("numbers per shift", in marks out of 150): candidates, average and standard deviation */
const SHIFTS = [
  { name: 'Shift 1', n: 485, mean: 83.15, sd: 24.45, color: C.navy700 },
  { name: 'Shift 2', n: 490, mean: 67.73, sd: 24.09, color: C.sun500 },
  { name: 'Shift 3', n: 487, mean: 77.69, sd: 24.55, color: C.blue500 },
];
const ALL = { mean: 76.16, sd: 25.19, n: 487.3 };

/* the chart: marks 0 to 150 along the bottom, candidates per mark up the side (the same scale for every shift) */
const CH = { x: 96, y: 196, w: 1728, h: 340 };
const X0 = 24;
const PX = 11.2;
const BASE = 290;
const KY = 28.4;
const X = (m) => X0 + m * PX;
const pdf = (m, mean, sd) => Math.exp(-0.5 * ((m - mean) / sd) ** 2) / (sd * Math.sqrt(2 * Math.PI));
const curve = (n, mean, sd) => {
  let d = '';
  for (let m = 0; m <= 150; m += 2) d += `${m === 0 ? 'M' : 'L'}${X(m).toFixed(1)} ${(BASE - n * pdf(m, mean, sd) * KY).toFixed(1)}`;
  return d;
};
const area = (d) => `${d}L${X(150).toFixed(1)} ${BASE}L${X(0).toFixed(1)} ${BASE}Z`;

/* source rectangles of the results desk (2560 x 1440): the fourth line of the publication gate once the page has scrolled, the "next publication" and "live now" panels at the top */
const GATE_ROW = { x: 587, y: 640, w: 1190, h: 128 };
const NEXT = { x: 1228, y: 385, w: 600, h: 178 };
const LIVE = { x: 1880, y: 385, w: 485, h: 125 };

export async function build(tl) {
  const shot = await loadShot('results-desk-sealed');
  const S = tl.scene('b07', T0, T1, { tone: 'paper' });

  /* ------------------------------------------------------------ the three shifts, slid onto one scale */
  const svg = s('svg', { class: 'abs', width: CH.w, height: CH.h, viewBox: `0 0 ${CH.w} ${CH.h}`, style: `left:${CH.x}px;top:${CH.y}px;overflow:visible` });
  S.root.append(svg);
  svg.append(s('line', { x1: X0 - 8, y1: BASE, x2: X(150) + 8, y2: BASE, stroke: C.ink3, 'stroke-width': 2 }));
  [0, 50, 100, 150].forEach((m) => {
    svg.append(s('line', { x1: X(m), y1: BASE, x2: X(m), y2: BASE + 9, stroke: C.ink3, 'stroke-width': 2 }));
    svg.append(s('text', { x: X(m), y: BASE + 40, 'text-anchor': 'middle', 'font-size': 24, 'font-weight': 600, fill: C.ink3, 'font-family': 'Noto Sans Variable', text: String(m) }));
  });
  svg.append(s('text', { x: X(75), y: BASE + 40, 'text-anchor': 'middle', 'font-size': 24, 'font-weight': 600, fill: C.ink4, 'font-family': 'Noto Sans Variable', text: 'marks out of 150' }));
  const lines = SHIFTS.map((sh) => s('path', { fill: 'none', stroke: sh.color, 'stroke-width': 5, 'stroke-linejoin': 'round' }));
  const commonD = curve(ALL.n, ALL.mean, ALL.sd);
  const common = s('path', { d: area(commonD), fill: C.blue100, 'fill-opacity': 0.8, stroke: 'none' });
  const commonLine = s('path', { d: commonD, fill: 'none', stroke: C.navy900, 'stroke-width': 7, 'stroke-linejoin': 'round' });
  const dots = SHIFTS.map((sh) => s('circle', { cy: BASE, r: 9, fill: sh.color }));
  svg.append(common, ...lines, commonLine, ...dots);
  S.key(svg, 'reveal', T0 - 0.35, 0, 'linear').key(svg, 'reveal', T0 + 0.35, 1, 'out');

  const names = SHIFTS.map((sh) => h('div', { class: 'abs', style: `font:700 26px/1 var(--sans);color:${sh.color === C.sun500 ? C.sun700 : sh.color};white-space:nowrap`, text: sh.name }));
  S.root.append(...names);
  let last = -1;
  S.fn((t) => {
    const p = EASE.inOut(clamp((t - K.slide) / (K.aligned - K.slide)));
    if (p === last) return;
    last = p;
    SHIFTS.forEach((sh, i) => {
      const mean = lerp(sh.mean, ALL.mean, p);
      const sd = lerp(sh.sd, ALL.sd, p);
      const d = curve(sh.n, mean, sd);
      lines[i].setAttribute('d', d);
      dots[i].setAttribute('cx', X(mean).toFixed(1));
      const cx = CH.x + X(mean);
      const w = names[i].offsetWidth || 96;
      const left = i === 1 ? cx - 24 - w : i === 0 ? cx + 20 : cx - w / 2;
      names[i].style.left = `${left.toFixed(1)}px`;
      names[i].style.top = `${CH.y + 34}px`;
      names[i].style.opacity = (1 - clamp((p - 0.04) / 0.3)).toFixed(3);
    });
    const q = clamp((p - 0.78) / 0.22);
    common.style.opacity = q.toFixed(3);
    commonLine.style.opacity = q.toFixed(3);
  });
  const note = h('div', { class: 'abs', style: `right:96px;top:${CH.y + 16}px;font:500 24px/1.25 var(--sans);color:var(--ink-3);text-align:right;white-space:nowrap`, text: 'Curves drawn from each shift\u2019s average and spread' });
  S.root.append(note);
  S.fade(note, T0 + 0.1, 0.3);

  /* "shifts" is the word that is said as the three are one */
  const one = tag('Normalised across 3 shifts', 'navy');
  one.style.cssText = `position:absolute;left:${CH.x + X(ALL.mean) - 246}px;top:${CH.y + 14}px`;
  S.root.append(one);
  S.pop(one, K.shifts, 0.3, 0.94);

  stat(S, { x: 96, y: 196, w: 420, value: 1462, label: 'sheets scored', size: 112, t0: T0 - 0.1, t1: K.marks + 0.15 });

  /* ------------------------------------------------------------ the real results desk */
  const { pane } = frameWindow(S, { x: 96, y: 552, w: 1140, h: 472, title: 'Results officer \u00b7 Results desk' });
  pane.play(shot, { at: T0 - 0.3, until: K.cut, from: FOOT.gate - 0.3 });
  pane.play(shot, { at: K.cut, until: K.loop, from: FOOT.status });
  pane.play(shot, { at: K.loop, until: T1 + 0.6, from: FOOT.again });
  const V = {
    gate: { cx: 1230, cy: 770, z: 2.9 },
    gateIn: { cx: 1230, cy: 770, z: 3.0 },
    status: { cx: 1800, cy: 545, z: 3.2 },
    statusIn: { cx: 1800, cy: 545, z: 3.28 },
    close: { cx: 2144, cy: 470, z: 4.7 },
    closeIn: { cx: 2144, cy: 470, z: 4.85 },
  };
  pane.camera(T0 - 0.3, V.gate, 'inOut');
  pane.camera(K.cut, V.gateIn, 'inOut');
  pane.camera(K.cut + (FOOT.top - FOOT.status) + 0.17, V.status, 'inOut');
  pane.camera(K.loop - 0.001, V.statusIn, 'inOut');
  pane.camera(K.loop, V.close, 'linear');
  pane.camera(T1 + 0.3, V.closeIn, 'inOut');
  callout(S, pane, { rect: GATE_ROW, t0: K.slide - 0.05, t1: K.cut - 0.3, label: 'Final normalisation passed', side: 'top', align: 'right', size: 28 });
  /* the desk's own minute, then its own "nothing is live": each one is lit while the rest of the screen dims */
  callout(S, pane, { rect: NEXT, t0: K.announced - 0.05, t1: K.live, label: 'Goes live 10:00 IST', side: 'bottom', size: 28, dim: true });
  callout(S, pane, { rect: LIVE, t0: K.live, t1: T1 + 0.5, dim: true });

  /* ------------------------------------------------------------ sealed until the minute */
  const shackle = s('path', { d: 'M34 66V44a26 26 0 0 1 52 0v22', fill: 'none', stroke: C.navy800, 'stroke-width': 13, 'stroke-linecap': 'round' });
  const lock = s(
    'svg',
    { class: 'abs', width: 120, height: 150, viewBox: '0 0 120 150', style: 'left:1284px;top:604px;overflow:visible' },
    shackle,
    s('rect', { x: 8, y: 64, width: 104, height: 80, rx: 12, fill: C.navy800 }),
    s('circle', { cx: 60, cy: 96, r: 10, fill: C.sun500 }),
    s('rect', { x: 55.5, y: 102, width: 9, height: 24, rx: 4, fill: C.sun500 }),
  );
  S.root.append(lock);
  S.fade(lock, K.lock - 0.35, 0.25);
  S.key(shackle, 'y', K.lock - 0.36, -24, 'linear').key(shackle, 'y', K.lock, -24, 'linear').key(shackle, 'y', K.lock + 0.14, 0, 'out');
  S.key(lock, 's', K.lock + 0.14, 1, 'linear').key(lock, 's', K.lock + 0.2, 0.94, 'out').key(lock, 's', K.lock + 0.42, 1, 'out');
  stamp(S, { text: 'Sealed', x: 1436, y: 630, tone: 'navy', size: 64, t: K.lock + 0.07 });

  const until = h('div', { class: 'lab', text: 'until' });
  const ten = h('div', { class: 'num', style: 'font-size:128px;margin-top:6px;white-space:nowrap' }, '10:00', h('span', { style: 'font-size:56px;color:var(--ink-3);margin-left:14px', text: 'IST' }));
  const date = h('div', { style: 'font:600 30px/1.2 var(--sans);color:var(--ink-2);margin-top:6px', text: 'Wed 10 Feb 2027' });
  S.root.append(h('div', { class: 'abs', style: 'left:1284px;top:796px;width:540px' }, until, ten, date));
  S.rise(until, K.until, 0.3, 14);
  S.rise(ten, K.minute, 0.34, 18);
  S.rise(date, K.minute + 0.08, 0.3, 12);
}
