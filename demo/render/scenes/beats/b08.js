/* b08 · Result. "At the announced minute, the seal opens for everyone at once. The candidate sees their rank and selection status."
   Left, a navy panel (the portal's hero colour) that holds the moment: a ring that closes on 10:00:00, the report's figures, the rank that replaces its zero, the verdict.
   Right, the real candidate portal exactly as recorded: its own countdown reaches zero, the report opens and settles; the camera then goes to the part each word
   names (the rank, the verdict, the cut-off). Across the bottom, one bubble for each of the 1,462 results: hollow while sealed, all filled in the same frame, then the cut-off.
   Every landing is on its word: K comes from the recorded voice (voice.js). */
import { EASE, clamp, h, loadShot, s } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { C, SAFE, callout, counter, frameWindow, stamp } from '../../kit.js';
import { K } from '../../sfx/b08.js';

const I = 7;
const T0 = BEAT_START[I]; // 73.5
const T1 = T0 + BEAT_DUR[I]; // 81.5
const { ann: TANN, zero: TZ, pub: TPUB, one: TONE, count: TCOUNT, rank: TRANK, sel: TSEL, cutoff: TCUT } = K;
/* the recording's own countdown reaches zero at 16.9 s and its report has settled at 17.45 s: it is played as it happened, so that its zero is the seal's; the page then waits
   for the candidate (nothing changes in the recording for 3.4 s), so that frame is held */
const REC = { zero: 16.9, settled: 17.46 };
const FROM = REC.zero - (TZ - T0);
const TSETTLED = TZ + (REC.settled - REC.zero);

/* the real page, in the recording's own pixels (2560 x 1440) */
const R = {
  card: { x: 690, y: 940, w: 700, h: 230 }, // the countdown card
  published: { x: 1930, y: 418, w: 470, h: 82 }, // "Published Wed 10 Feb 2027, 10:00 IST"
  rank: { x: 1375, y: 695, w: 555, h: 232 }, // 27 of 1,462
  verdict: { x: 735, y: 958, w: 560, h: 140 }, // SELECTED, Revenue: Field Inspector
  cutoff: { x: 760, y: 1108, w: 1095, h: 80 }, // "Cut-off for this post ... 140 places inside the cut-off rank and 18.33 marks above"
  next: { x: 982, y: 1264, w: 898, h: 40 }, // "The Board sends the selection list to the recruiting department directly."
};

/* geometry */
const PANEL = { x: SAFE.x, y: SAFE.y, w: 676, h: 640 };
const WIN = { x: 736, y: SAFE.y, w: SAFE.x + SAFE.w - 736, h: 640 };
const RING = { d: 300, x: PANEL.x + 40, y: PANEL.y + 38, stroke: 20 };
const COL = { x: RING.x + RING.d + 30, w: 260 };
const DOTS = { n: 1462, rows: 10, x0: 190, x1: SAFE.x + SAFE.w, y0: 912 };

const box = (cls, style, text) => h('div', { class: cls, style, text });
const FIG = 'font:800 60px/1 var(--sans);letter-spacing:-0.02em;color:#fff;white-space:nowrap';
const FIGLAB = 'margin-top:6px;font:600 26px/1.2 var(--sans);color:var(--on-navy-3)';

function padlock(parent, { x, y, size = 64 }) {
  const svg = s('svg', { class: 'abs', width: size, height: size * 1.12, viewBox: '0 0 64 72', style: `left:${x}px;top:${y}px;overflow:visible`, 'aria-hidden': 'true' });
  const shackle = s('path', { d: 'M18 31V21a14 14 0 0 1 28 0v10', fill: 'none', stroke: C.navy800, 'stroke-width': 5.5, 'stroke-linecap': 'round' });
  shackle.style.transformOrigin = '18px 31px';
  const body = s('g', {}, s('rect', { x: 8, y: 30, width: 48, height: 36, rx: 6, fill: C.sun500, stroke: C.navy800, 'stroke-width': 3 }), s('circle', { cx: 32, cy: 45, r: 4.6, fill: C.navy800 }), s('rect', { x: 30, y: 47, width: 4, height: 11, rx: 2, fill: C.navy800 }));
  svg.append(shackle, body);
  parent.append(svg);
  return { svg, shackle };
}

export async function build(tl) {
  const shot = await loadShot('cand-result-live');
  const S = tl.scene('b08', T0, T1, { tone: 'paper' });
  const A = T0 - 0.12; // the scene is on screen from 0.15 s before its start: what matters is already arriving

  /* ---------------------------------------------------------------- the panel */
  const panel = box('abs', `left:${PANEL.x}px;top:${PANEL.y}px;width:${PANEL.w}px;height:${PANEL.h}px;background:var(--navy-900);border-radius:8px;overflow:hidden`);
  S.root.append(panel);
  S.rise(panel, A, 0.3, 24);

  /* the seal opening: a ring leaves the countdown and crosses the panel */
  const shock = box('abs', `left:${RING.x + RING.d / 2 - PANEL.x - 150}px;top:${RING.y + RING.d / 2 - PANEL.y - 150}px;width:300px;height:300px;box-sizing:border-box;border:8px solid ${C.greenOnNavy};border-radius:50%;opacity:0`);
  panel.append(shock);
  S.key(shock, 'o', TZ - 0.001, 0, 'linear').key(shock, 'o', TZ, 1, 'linear').key(shock, 'o', TZ + 0.8, 0, 'out');
  S.key(shock, 's', TZ - 0.001, 1, 'linear').key(shock, 's', TZ + 0.8, 3, 'out');
  /* the verdict lands with the same pulse, around the stamp */
  const pulse = box('abs', `left:40px;top:394px;width:596px;height:190px;box-sizing:border-box;border:5px solid ${C.greenOnNavy};border-radius:12px;opacity:0`);
  panel.append(pulse);
  S.key(pulse, 'o', TSEL - 0.001, 0, 'linear').key(pulse, 'o', TSEL, 0.9, 'linear').key(pulse, 'o', TSEL + 0.55, 0, 'out');
  S.key(pulse, 's', TSEL - 0.001, 1, 'linear').key(pulse, 's', TSEL + 0.55, 1.12, 'out');

  /* the ring fills as the minute approaches and closes at zero */
  const rc = RING.d / 2;
  const rr = (RING.d - RING.stroke) / 2;
  const circ = 2 * Math.PI * rr;
  const ring = s('svg', { class: 'abs', width: RING.d, height: RING.d, viewBox: `0 0 ${RING.d} ${RING.d}`, style: `left:${RING.x}px;top:${RING.y}px` });
  const ringFg = s('circle', { cx: rc, cy: rc, r: rr, fill: 'none', 'stroke-width': RING.stroke, 'stroke-linecap': 'round', stroke: C.sun500, transform: `rotate(-90 ${rc} ${rc})`, 'stroke-dasharray': circ });
  ring.append(s('circle', { cx: rc, cy: rc, r: rr, fill: 'none', 'stroke-width': RING.stroke, stroke: 'rgba(255,255,255,0.14)' }), ringFg);
  S.root.append(ring);
  S.rise(ring, A + 0.04, 0.3, 24);
  S.key(ring, 's', TZ - 0.001, 1, 'linear').key(ring, 's', TZ + 0.12, 1.05, 'out').key(ring, 's', TZ + 0.6, 1, 'out');

  /* the digit rolls in each second; at zero the 0 lands; then the rank counts up to 27 */
  const digitWrap = box('abs', `left:${RING.x}px;top:${RING.y}px;width:${RING.d}px;height:${RING.d}px`);
  const digit = box('', 'width:100%;height:100%;display:flex;align-items:center;justify-content:center;font:800 196px/1 var(--sans);letter-spacing:-0.03em;color:#fff;padding-bottom:6px', '2');
  digitWrap.append(digit);
  S.root.append(digitWrap);
  S.rise(digitWrap, A + 0.08, 0.3, 16);
  let lastTxt = '';
  S.fn((t) => {
    let txt;
    let a = 1;
    let dy = 0;
    let sc = 1;
    if (t < TZ) {
      const n = Math.max(1, Math.ceil(TZ - t - 1e-6));
      txt = String(n);
      const p = EASE.out(clamp((t - (TZ - n)) / 0.25));
      a = 0.25 + 0.75 * p;
      dy = (1 - p) * 34;
    } else if (t < TCOUNT) {
      txt = '0';
      sc = 1 + 0.14 * (1 - EASE.out(clamp((t - TZ) / 0.24))); // the zero lands like a verdict: a 14 % settle
    } else txt = String(Math.round(27 * EASE.out(clamp((t - TCOUNT) / (TRANK - TCOUNT)))));
    if (txt !== lastTxt) {
      lastTxt = txt;
      digit.textContent = txt;
    }
    digit.style.fontSize = t < TCOUNT ? '196px' : '176px';
    digit.style.opacity = a.toFixed(3);
    digit.style.transform = `translateY(${dy.toFixed(2)}px) scale(${sc.toFixed(4)})`;
    const v = clamp(1 - (TZ - t) / 3); // a three-second ring: a third full at "2", two thirds at "1", closed at zero
    ringFg.style.strokeDashoffset = (circ * (1 - v)).toFixed(2);
    ringFg.style.opacity = v < 0.004 ? '0' : '1';
    ringFg.setAttribute('stroke', t >= TZ ? C.greenOnNavy : C.sun500);
  });

  const capStyle = `left:${RING.x}px;top:${RING.y + RING.d + 16}px;width:600px;color:var(--on-navy-3)`;
  const cap1 = box('abs lab', capStyle, 'Seconds to the announced minute');
  const cap2 = box('abs lab', capStyle, 'Rank among 1,462 candidates');
  S.root.append(cap1, cap2);
  S.fade(cap1, A + 0.12, 0.25).key(cap1, 'o', TCOUNT - 0.1, 1, 'linear').key(cap1, 'o', TCOUNT + 0.1, 0, 'linear');
  S.fade(cap2, TCOUNT + 0.2, 0.3);

  /* beside the ring: the minute being counted to; once it has been reached, the report's own figures count in its place */
  const clock = box('', 'font:800 52px/1 var(--sans);letter-spacing:-0.02em;color:#fff;transform-origin:0 50%', '10:00:00');
  const when = h(
    'div',
    { class: 'abs', style: `left:${COL.x}px;top:${RING.y + 70}px;width:${COL.w}px` },
    box('lab', 'color:var(--on-navy-3)', 'Announced minute'),
    h('div', { style: 'margin-top:14px;display:flex;align-items:baseline;gap:10px;white-space:nowrap' }, clock, box('', 'font:700 26px/1 var(--sans);letter-spacing:0.04em;color:var(--on-navy-2)', 'IST')),
    box('', 'margin-top:12px;font:500 26px/1.2 var(--sans);color:var(--on-navy-2)', 'Wed 10 Feb 2027'),
  );
  S.root.append(when);
  S.fade(when, A + 0.12, 0.25).key(when, 'o', TZ + 0.35, 1, 'linear').key(when, 'o', TZ + 0.55, 0, 'linear');
  S.key(clock, 's', TANN - 0.001, 1, 'linear').key(clock, 's', TANN + 0.12, 1.08, 'out').key(clock, 's', TANN + 0.45, 1, 'inOut'); // "announced": the minute is named
  const marks = box('', FIG, '0.00');
  const pct = box('', FIG, '0.0%');
  const figs = h('div', { class: 'abs', style: `left:${COL.x}px;top:${RING.y + 38}px;width:${COL.w}px` }, h('div', {}, marks, box('', FIGLAB, 'Normalised marks')), h('div', { style: 'margin-top:34px' }, pct, box('', FIGLAB, 'Percentile')));
  S.root.append(figs);
  const TFIG = TZ + 0.5;
  S.rise(figs, TFIG, 0.3, 18);
  counter(S, marks, { to: 125.59, t0: TFIG, t1: TFIG + 1, fmt: (n) => n.toFixed(2) });
  counter(S, pct, { to: 98.1, t0: TFIG, t1: TFIG + 1, fmt: (n) => `${n.toFixed(1)}%` });

  /* the verdict slot: sealed until zero, published, then the verdict */
  const slotY = PANEL.y + 402;
  const sealed = stamp(S, { text: 'Sealed', x: PANEL.x + 40, y: slotY + 12, tone: 'navy', size: 52, t: A + 0.3 });
  S.key(sealed, 'o', TZ, 1, 'linear').key(sealed, 'o', TZ + 0.1, 0, 'linear');
  const published = stamp(S, { text: 'Published', x: PANEL.x + 40, y: slotY + 12, tone: 'saffron', size: 52, t: TZ + 0.15 });
  S.key(published, 'o', TSEL - 0.05, 1, 'linear').key(published, 'o', TSEL + 0.08, 0, 'linear');
  stamp(S, { text: 'Selected', sub: 'Revenue: Field Inspector', x: PANEL.x + 40, y: slotY - 8, tone: 'green', size: 84, t: TSEL });

  /* ---------------------------------------------------------------- the real screen */
  const { frame, pane } = frameWindow(S, { x: WIN.x, y: WIN.y, w: WIN.w, h: WIN.h, title: 'Candidate portal · My result', tag: 'Real screen' });
  S.rise(frame, A + 0.02, 0.34, 30);
  pane.play(shot, { at: T0 - 0.6, until: T0, from: FROM, speed: 0 });
  pane.play(shot, { at: T0, until: TSETTLED, from: FROM }); // as it happened: the countdown, zero, the report opening
  pane.play(shot, { at: TSETTLED, from: REC.settled, speed: 0 }); // the page then waits for the candidate: that frame is held

  const ctx = pane.view({ x: 560, y: 600, w: 1940, h: 760 }, 1);
  const card = pane.view({ x: 607, y: 791, w: 1146, h: 598 }, 1);
  const wide = pane.view({ x: 690, y: 370, w: 1760, h: 1000 }, 1); // the whole report
  const rankV = pane.view({ x: 1300, y: 600, w: 1140, h: 420 }, 1);
  const verdV = pane.view({ x: 735, y: 940, w: 1340, h: 500 }, 1);
  const cutV = pane.view({ x: 720, y: 1090, w: 1180, h: 130 }, 1);
  pane.camera(T0, ctx, 'inOut');
  pane.camera(TANN + 0.1, card, 'inOut'); // "announced": in on the card that counts down
  pane.camera(TZ - 0.1, { ...card, z: card.z * 1.03 }, 'inOut');
  pane.camera(TZ + 0.6, wide, 'out'); // the seal opens: out to the whole report
  pane.camera(TRANK - 0.14, rankV, 'inOut'); // one long push in to the rank, in time for the word
  pane.camera(TRANK + 0.15, rankV, 'linear');
  pane.camera(TSEL - 0.03, verdV, 'inOut'); // down to the verdict, in time for the word
  pane.camera(T1 - 0.1, cutV, 'inOut'); // and slowly on to the reason

  callout(S, pane, { rect: R.card, t0: TANN - 0.06, t1: TZ - 0.45, label: 'Opens at 10:00 IST', side: 'top', align: 'right' });
  const pubCo = callout(S, pane, { rect: R.published, t0: TPUB, t1: TCOUNT - 0.25, label: 'Published 10:00 IST', side: 'top' });
  Object.assign(pubCo.querySelector('.co-tag').style, { left: 'auto', right: 'calc(100% + 18px)', bottom: 'auto', top: '50%', transform: 'translateY(-50%)' }); // in the blank to the left of the line, not over the boxes below
  callout(S, pane, { rect: R.rank, t0: TRANK - 0.1, t1: TRANK + 0.3 });
  callout(S, pane, { rect: R.verdict, pad: 8, t0: TSEL - 0.1, t1: TCUT - 0.12, tone: 'green' });
  callout(S, pane, { rect: R.cutoff, pad: 8, t0: TCUT - 0.1, t1: TCUT + 0.9, tone: 'green' }); // rings only: a label would cover the page's own words
  callout(S, pane, { rect: R.next, pad: 8, t0: TCUT + 0.92, t1: T1 + 1 }); // the page's own hand-over to the next beat: the Board sends the list to the department
  /* from the verdict on the camera rests on the bottom of the page, so the top of the window cuts through the boxes above: a soft edge, not a slice through numerals */
  const topFade = h('div', { style: 'position:absolute;left:0;top:0;right:0;height:46px;background:linear-gradient(#fff 30%,rgba(255,255,255,0));pointer-events:none;opacity:0' });
  pane.el.append(topFade);
  S.key(topFade, 'o', TSEL - 0.2, 0, 'linear').key(topFade, 'o', TSEL + 0.1, 1, 'out');

  /* ---------------------------------------------------------------- 1,462 bubbles, one per result, in rank order from the left */
  const { n, rows, x0, x1, y0 } = DOTS;
  const cols = Math.ceil(n / rows);
  const pitch = (x1 - x0) / cols;
  const r = 4;
  const at = (k) => ({ cx: x0 + (Math.floor(k / rows) + 0.5) * pitch, cy: y0 + ((k % rows) + 0.5) * pitch });
  const circle = (c, rad) => `M${(c.cx - rad).toFixed(2)} ${c.cy.toFixed(2)}a${rad} ${rad} 0 1 0 ${2 * rad} 0a${rad} ${rad} 0 1 0 ${-2 * rad} 0z`;
  const sheetH = rows * pitch;
  const poleX = x0 + (Math.floor(166 / rows) + 1) * pitch; // the right edge of the column that holds result 167, the cut-off
  /* behind the bubbles: the part of the list inside the cut-off, tinted green from the left */
  const band = box('abs', `left:${x0 - 4}px;top:${y0 - 3}px;width:${poleX - x0 + 4}px;height:${sheetH + 6}px;background:var(--green-100);border-radius:3px 0 0 3px`);
  S.root.append(band);
  S.key(band, 'reveal', TCUT - 0.001, 0, 'linear').key(band, 'reveal', TCUT + 0.45, 1, 'out');
  const ringPath = [];
  const dotPath = [];
  for (let k = 0; k < n; k++) {
    ringPath.push(circle(at(k), r));
    dotPath.push(circle(at(k), r - 0.9));
  }
  const sheet = s('svg', { class: 'abs', width: x1 - SAFE.x, height: sheetH + 4, viewBox: `${SAFE.x} ${y0 - 2} ${x1 - SAFE.x} ${sheetH + 4}`, style: `left:${SAFE.x}px;top:${y0 - 2}px` });
  const rings = s('path', { d: ringPath.join(''), fill: 'none', stroke: C.ink4, 'stroke-width': 1.3, opacity: 0.75 });
  const fills = s('path', { d: dotPath.join(''), fill: C.sun500 });
  const mine = at(26);
  const me = s('g', {}, s('circle', { cx: mine.cx, cy: mine.cy, r: 8.5, fill: C.navy800 }), s('circle', { cx: mine.cx, cy: mine.cy, r: 14, fill: 'none', stroke: C.navy800, 'stroke-width': 3 }));
  sheet.append(rings, fills, me);
  S.root.append(sheet);
  S.fade(sheet, A + 0.1, 0.3);
  S.key(sheet, 's', TZ - 0.001, 1, 'linear').key(sheet, 's', TZ + 0.08, 1.03, 'out').key(sheet, 's', TZ + 0.5, 1, 'inOut'); // all 1,462 open in one frame, with a thump
  S.key(fills, 'o', TZ - 0.001, 0, 'linear').key(fills, 'o', TZ + 0.06, 1, 'out');
  S.key(me, 'o', TRANK - 0.001, 0, 'linear').key(me, 'o', TRANK + 0.25, 1, 'out');

  const lock = padlock(S.root, { x: SAFE.x, y: y0 + 14, size: 76 });
  S.fade(lock.svg, A + 0.1, 0.3);
  S.key(lock.shackle, 'y', TZ, 0, 'linear').key(lock.shackle, 'y', TZ + 0.25, -9, 'out');
  S.key(lock.shackle, 'r', TZ, 0, 'linear').key(lock.shackle, 'r', TZ + 0.25, -34, 'out');

  const noteStyle = `right:${1920 - (SAFE.x + SAFE.w)}px;top:${y0 - 38}px;text-align:right`;
  const sealedNote = box('abs lab', `${noteStyle};color:var(--ink-3)`, '1,462 results, sealed until 10:00 IST');
  const openNote = box('abs lab', `${noteStyle};color:var(--navy-800)`, '1,462 results, live for everyone at once');
  S.root.append(sealedNote, openNote);
  S.fade(sealedNote, A + 0.12, 0.25).key(sealedNote, 'o', TZ, 1, 'linear').key(sealedNote, 'o', TZ + 0.08, 0, 'linear');
  S.fade(openNote, TONE, 0.3); // "everyone"
  const mineTag = h('div', { class: 'abs', style: `left:${mine.cx - 60}px;top:${y0 - 48}px;width:120px;text-align:center` }, box('f-tag navy', 'display:inline-block', 'Rank 27'));
  S.root.append(mineTag);
  S.fade(mineTag, TRANK, 0.3); // "rank"

  /* "status": the cut-off, a flag on the list at result 167; the 140 places between that and rank 27 count */
  const places = h('span', { style: 'display:inline-block;min-width:3ch;text-align:right;font-variant-numeric:tabular-nums' }, '0');
  const flag = h('div', { class: 'abs', style: `left:${poleX - 1.5}px;top:${y0 - 48}px` }, box('f-tag ok', 'border-radius:0 4px 4px 0', ''));
  flag.firstChild.append('Cut-off rank 167 \u00b7 ', places, ' places inside');
  const pole = box('abs', `left:${poleX - 1.5}px;top:${y0 - 1}px;width:3px;height:${sheetH + 12}px;background:var(--green-600)`);
  S.root.append(pole, flag);
  S.rise(flag, TCUT - 0.05, 0.3, 10);
  S.key(pole, 'revealY', TCUT - 0.001, 0, 'linear').key(pole, 'revealY', TCUT + 0.3, 1, 'out');
  counter(S, places, { to: 140, t0: TCUT, t1: TCUT + 0.9 });
}
