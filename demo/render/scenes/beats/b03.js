/* Beat 3, Seat. Seat allocation is repeatable: recompute it and the results match.
   A comparison: the saved run on the left, the recomputed run on the right, the real screen between them doing the recompute; the fingerprints
   light up in pairs as they match, and a green verdict lands. Every moment sits on the word that names it (sfx/b03.js reads the recording).
   The numbers: 1,514 seated, 1,605 seats, 30 centres, one seat each. */
import { h, loadShot } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { callout, counter, frameWindow, stamp, tag } from '../../kit.js';
import { FROM, K, SPEED } from '../../sfx/b03.js';

const T = BEAT_START[2];
const END = T + BEAT_DUR[2];
const PRE = 0.2; // the engine shows a scene this long before its start (the transition): the footage is already on screen then

const WIN = { x: 536, y: 214, w: 848, h: 640 };
const L = { x: 96, y: 214, w: 400, h: 786 };
const R = { x: 1424, y: 214, w: 400, h: 786 };

/* the first 32 characters of the real fingerprints (the allocation desk shows both runs, 64 characters each), in groups of eight */
const IN = ['5b743a32', '11edae04', '7fee1594', 'e2b48db2'];
const OUT = ['25e72a0d', 'd08b4bbd', '28c99a1b', 'edd5bf96'];

function styles() {
  if (document.getElementById('b03-style')) return;
  document.head.append(
    h('style', { id: 'b03-style' }, `
.scene-b03 .run-h { display: flex; align-items: center; justify-content: space-between; height: 84px; padding: 0 28px; border-bottom: 2px solid var(--line-2); font: 700 36px/1 var(--sans); letter-spacing: -0.01em; color: var(--navy-900); }
.scene-b03 .run-b { position: relative; padding: 26px 28px 0; }
.scene-b03 .run-n { font-size: 124px; line-height: 1; white-space: nowrap; }
.scene-b03 .run-s { margin-top: 6px; font: 600 32px/1.2 var(--sans); color: var(--ink-2); }
.scene-b03 .run-f { font: 700 34px/1.3 var(--sans); color: var(--navy-900); }
.scene-b03 .run-sep { height: 2px; background: var(--line-2); margin: 26px 0; }
.scene-b03 .run-fp { margin-bottom: 26px; }
.scene-b03 .run-fp .lab { margin-bottom: 8px; }
.scene-b03 .hex { font: 500 27px/1.6 var(--mono); color: var(--navy-900); white-space: nowrap; }
.scene-b03 .g { position: relative; display: inline-block; padding: 0 6px; margin: 0 -6px; z-index: 0; }
.scene-b03 .g .bg { position: absolute; left: 0; right: 0; top: 3px; bottom: 1px; background: var(--sun-100); border-radius: 4px; z-index: -1; opacity: 0; }
.scene-b03 .dots { color: var(--ink-3); }
.scene-b03 .run-empty { position: absolute; left: 28px; right: 28px; top: 30px; font: 400 34px/1.4 var(--sans); color: var(--ink-3); }
.scene-b03 .verdict-note { position: absolute; font: 600 32px/1.3 var(--sans); color: var(--ink-2); }
`),
  );
}

/** one run, as a card: the numbers, then its two fingerprints in groups of eight (each group can light up). Returns the elements to animate. */
function runCard(S, box, title, chip) {
  const el = h('div', { class: 'f-card', style: `left:${box.x}px;top:${box.y}px;width:${box.w}px;height:${box.h}px` });
  const head = h('div', { class: 'run-h' }, h('span', { text: title }), chip);
  const body = h('div', { class: 'run-b' });
  const num = h('div', { class: 'num run-n', text: '0' });
  const seated = h('div', { class: 'run-s', text: 'seated, one seat each' });
  const facts = h('div', { class: 'run-f', html: '30 centres<br>1,605 seats' });
  const sep1 = h('div', { class: 'run-sep' });
  const groups = [];
  const hex = (label, parts) => {
    const g = parts.map((p) => {
      const bg = h('i', { class: 'bg' });
      const t = h('b', { style: 'position:relative;font-weight:500', text: p });
      const span = h('span', { class: 'g' }, bg, t);
      groups.push({ bg, span });
      return span;
    });
    const blk = h('div', { class: 'run-fp' }, h('div', { class: 'lab', text: label }), h('div', { class: 'hex' }, g[0], ' ', g[1], h('br'), g[2], ' ', g[3], ' ', h('span', { class: 'dots', text: '\u2026' })));
    return blk;
  };
  const fp1 = hex('Input fingerprint', IN);
  const fp2 = hex('Seats fingerprint', OUT);
  body.append(num, seated, h('div', { class: 'run-sep' }), facts, sep1, fp1, fp2);
  el.append(head, body);
  S.root.append(el);
  return { el, head, num, seated, facts, seps: [body.children[2], sep1], blocks: [fp1, fp2], groups, body };
}

export async function build(tl) {
  styles();
  const shot = await loadShot('alloc-determinism');
  const S = tl.scene('b03', T, END, { tone: 'paper' });

  /* ---- the real screen, edited: it plays at x2 (the pointer's travel is cut short; the text that must be read stands still); its two real clicks land on "repeatable" and "Recompute" */
  const { pane } = frameWindow(S, { ...WIN, title: 'Controller \u00b7 Allocation desk', tag: 'Real screen \u00b7 x2' });
  pane.play(shot, { at: T - PRE, from: FROM, speed: SPEED });
  const tiles = pane.view({ x: 540, y: 440, w: 1000, h: 380 }, 1.0);
  const panel = pane.view({ x: 540, y: 820, w: 1000, h: 560 }, 1.0);
  const result = pane.view({ x: 1340, y: 880, w: 1150, h: 530 }, 1.0);
  pane.camera(T - PRE, { ...tiles, z: tiles.z * 0.85 }, 'inOut');
  pane.camera(T + 0.35, tiles, 'inOut');
  pane.camera(K.click1 + 0.05, { ...tiles, z: tiles.z * 1.02 }, 'inOut');
  pane.camera(K.click1 + 0.6, panel, 'inOut');
  pane.camera(K.click2 + 0.1, panel, 'inOut');
  pane.camera(K.fill + 0.55, result, 'inOut');
  pane.camera(END, { ...result, z: result.z * 1.05 }, 'inOut');
  callout(S, pane, { rect: { x: 556, y: 486, w: 640, h: 170 }, t0: K.seated, t1: K.seatedEnd, label: 'One seat each' });
  const co = callout(S, pane, { rect: { x: 1366, y: 1206, w: 1110, h: 196 }, t0: K.same, t1: END, label: 'Same result', tone: 'green', pad: 8 });
  Object.assign(co.querySelector('.co-tag').style, { left: 'auto', right: '10px', bottom: 'auto', top: '10px' });

  /* ---- the two runs */
  const a = runCard(S, L, 'Saved run', tag('5 Dec'));
  const b = runCard(S, R, 'Recomputed', tag('Now', 'now'));
  const empty = h('div', { class: 'run-empty', text: 'The result of the check appears here.' });
  b.body.append(empty);
  S.fade(empty, T + 0.1, 0.3);
  S.key(empty, 'o', K.click2, 1, 'linear').key(empty, 'o', K.click2 + 0.15, 0, 'out');

  /* a run's numbers, then its fingerprints, in quick succession */
  const reveal = (card, t0) => {
    S.fade(card.seated, t0 + 0.15);
    S.fade(card.facts, t0 + 0.2);
    card.seps.forEach((x, i) => S.fade(x, t0 + 0.2 + i * 0.05));
    card.blocks.forEach((x, i) => S.fade(x, t0 + 0.3 + i * 0.06));
  };

  /* saved run: its seats are counted while the voice says "Seat allocation", and its fingerprints are there for the comparison */
  S.fade(a.num, K.count0 - 0.1);
  counter(S, a.num, { to: 1514, t0: K.count0, t1: K.count1 });
  reveal(a, K.count0);
  a.groups.forEach((g) => S.fade(g.span, K.count0 + 0.3));

  /* recomputed run: filled in when the real screen shows its result, and counted as "results" is said; then each group lights up in both cards at the same moment, ending as "match" begins */
  S.fade(b.num, K.rcount0 - 0.05);
  counter(S, b.num, { to: 1514, t0: K.rcount0, t1: K.rcount1 });
  reveal(b, K.fill - 0.1);
  b.groups.forEach((g, i) => {
    const t = K.rcount1 + i * 0.06;
    S.key(g.span, 'o', t - 0.001, 0, 'linear').key(g.span, 'o', t + 0.18, 1, 'out');
    for (const bg of [g.bg, a.groups[i].bg]) S.key(bg, 'o', t, 0, 'linear').key(bg, 'o', t + 0.2, 1, 'out');
  });

  /* ---- the verdict */
  stamp(S, { text: 'Identical', x: WIN.x, y: 888, tone: 'green', size: 60, t: K.stamp });
  const note = h('div', { class: 'verdict-note', style: `left:${WIN.x + 488}px;top:878px;width:${WIN.w - 488}px`, html: 'Same applicants.<br>Same seed.<br>Same seats.' });
  S.root.append(note);
  S.fade(note, K.note, 0.3);
}
