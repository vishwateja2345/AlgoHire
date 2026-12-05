/* b06 · Sheet. Thirty hubs upload the answer sheets of exam day. A hub whose upload breaks carries on where it stopped; a sheet that arrives twice is stored once.
   The hero is the real scanning desk: the summary (1,462 received, 1,462 read, none held for review), then its table of hubs with the column of sheets sent again.
   Beside it, the thirty hubs light up with the voice ("hubs"), their sheets add up as it says "upload sheets" to the 1,462 the desk shows, the two rules land on "resume" and "ignored",
   and the last number, nothing held for review, lands as the sentence ends. Every moment is on a word of the recording (voice.js, via sfx/b06.js). */
import { h, loadShot, num } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { callout, frameWindow } from '../../kit.js';
import { FOOT, K } from '../../sfx/b06.js';

const T0 = BEAT_START[5];
const T1 = T0 + BEAT_DUR[5];

/* "Sheets stored" of each of the thirty hubs, as the scanning desk's table of hubs shows them (they add up to the 1,462 sheets received) */
const HUBS = [52, 60, 41, 38, 50, 27, 44, 18, 71, 38, 62, 32, 35, 50, 66, 79, 44, 29, 18, 36, 76, 70, 66, 21, 32, 56, 49, 51, 49, 102];
const CUM = HUBS.reduce((acc, n) => (acc.push((acc.at(-1) ?? 0) + n), acc), []);
if (HUBS.length !== 30 || CUM.at(-1) !== 1462) throw new Error('b06: the thirty hubs must add up to the 1,462 sheets the product shows');

const TILE = { w: 110, h: 100, gap: 12, x: 96, y: 404 };
const pad2 = (n) => String(n).padStart(2, '0');

/** a sweep across the grid, left to right: all thirty hubs are lit by the end of the word "hubs" */
const LIT = HUBS.map((_, i) => K.first + (i % 6) * 0.062 + Math.floor(i / 6) * 0.016);
/** the hubs' sheets, one after another, the last as "sheets" ends */
const SENT = HUBS.map((_, i) => K.upload + i * K.step);

export async function build(tl) {
  const shot = await loadShot('scanning-desk');
  const S = tl.scene('b06', T0, T1, { tone: 'paper' });

  /* ------------------------------------------------------------ the real scanning desk */
  const { pane } = frameWindow(S, { x: 860, y: 196, w: 964, h: 640, title: 'Scanning supervisor \u00b7 Scanning and review' });
  pane.play(shot, { at: T0 - 0.3, until: K.cut, from: FOOT.summary });
  pane.play(shot, { at: K.cut, until: K.table, from: FOOT.approach });
  pane.play(shot, { at: K.table, until: T1 + 0.6, from: FOOT.still });
  const V = {
    wide: { cx: 1280, cy: 640, z: 1.25 },
    stats: { cx: 1210, cy: 600, z: 1.8 },
    statsIn: { cx: 1210, cy: 600, z: 1.9 },
    table: { cx: 1235, cy: 1000, z: 1.9 },
    tableIn: { cx: 1260, cy: 1010, z: 1.97 },
    column: { cx: 1420, cy: 1060, z: 2.3 },
    top: { cx: 1887, cy: 520, z: 1.9 },
  };
  pane.camera(T0 - 0.3, V.wide, 'inOut');
  pane.camera(K.first, V.stats, 'inOut');
  pane.camera(K.cut - 0.001, V.statsIn, 'inOut');
  pane.camera(K.cut, V.table, 'linear');
  pane.camera(K.settled - 0.2, V.tableIn, 'inOut');
  pane.camera(K.ignored + 0.02, V.column, 'inOut');
  pane.camera(K.done - 0.05, V.top, 'inOut');
  callout(S, pane, { rect: { x: 580, y: 478, w: 1260, h: 72 }, t0: K.first - 0.1, t1: K.cut - 0.3, label: '1,462 received, 1,462 read', side: 'top', size: 28 });
  /* the click on the tab that holds the table of hubs; the page starts to scroll as the table opens, so the ring lets go before */
  callout(S, pane, { rect: { x: 811, y: 680, w: 306, h: 82 }, t0: K.cut + 0.02, t1: K.table - 0.2, pad: 8 });
  callout(S, pane, { rect: { x: 1556, y: 1004, w: 286, h: 352 }, t0: K.duplicates - 0.11, t1: K.ignored - 0.1, label: 'Already received: 0', side: 'top', align: 'right', size: 28 });
  /* the desk's own "held for review" (the page has scrolled: it is at the top of the view the camera ends on) */
  callout(S, pane, { rect: { x: 1880, y: 208, w: 596, h: 70 }, t0: K.done - 0.08, t1: T1 + 0.5, tone: 'green', label: 'Held for review: 0', side: 'top', align: 'right', size: 28 });

  /* ------------------------------------------------------------ the three numbers */
  const column = (x, w, label, numEl) => {
    const g = h('div', { class: 'abs', style: `left:${x}px;top:196px;width:${w}px` }, numEl, h('div', { class: 'lab', style: 'margin-top:12px;line-height:1.25', html: label }));
    S.root.append(g);
    return g;
  };
  const numStyle = 'font-size:104px;white-space:nowrap';
  const hubsNum = h('div', { class: 'num', style: numStyle, text: '0' });
  const sheetsNum = h('div', { class: 'num', style: numStyle, text: '0' });
  const heldNum = h('div', { class: 'num', style: `${numStyle};color:var(--ink-4)`, text: '\u2013' });
  column(96, 150, 'hubs', hubsNum);
  column(270, 340, 'sheets received<br>and read', sheetsNum);
  column(634, 182, 'held for<br>review', heldNum);

  /* ------------------------------------------------------------ the thirty hubs */
  HUBS.forEach((sheets, i) => {
    const x = TILE.x + (i % 6) * (TILE.w + TILE.gap);
    const y = TILE.y + Math.floor(i / 6) * (TILE.h + TILE.gap);
    const box = `left:${x}px;top:${y}px;width:${TILE.w}px;height:${TILE.h}px;border-radius:6px`;
    const label = (color) => h('div', { style: `position:absolute;left:10px;top:9px;font:600 24px/1 var(--sans);color:${color};white-space:nowrap`, text: `Hub ${pad2(i + 1)}` });
    const base = h('div', { class: 'abs', style: `${box};border:2px solid var(--line);background:var(--paper)` }, label('var(--ink-4)'));
    const lit = h(
      'div',
      { class: 'abs', style: `${box};border:2px solid var(--navy-700);background:var(--blue-100)` },
      label('var(--navy-800)'),
      h('i', { style: 'position:absolute;right:10px;bottom:13px;width:16px;height:16px;border-radius:50%;background:var(--sun-500);display:block' }),
    );
    const count = h('div', { class: 'abs', style: `left:${x + 12}px;top:${y + TILE.h - 49}px;font:800 36px/1 var(--sans);letter-spacing:-0.02em;color:var(--navy-900);transform-origin:0 100%`, text: String(sheets) });
    S.root.append(base, lit, count);
    const t = LIT[i];
    S.key(lit, 'o', t - 0.001, 0, 'linear').key(lit, 'o', t + 0.12, 1, 'out');
    S.key(lit, 's', t - 0.001, 1.07, 'linear').key(lit, 's', t + 0.24, 1, 'out');
    const u = SENT[i];
    S.key(count, 'o', u - 0.001, 0, 'linear').key(count, 'o', u + 0.08, 1, 'out');
    S.key(count, 's', u - 0.001, 1.25, 'linear').key(count, 's', u + 0.2, 1, 'out');
  });
  let shown = '';
  S.fn((t) => {
    const lit = LIT.filter((x) => t >= x).length;
    const sent = SENT.filter((x) => t >= x - 1e-6).length;
    const key = `${lit}/${sent}`;
    if (key === shown) return;
    shown = key;
    hubsNum.textContent = String(lit);
    sheetsNum.textContent = num(sent ? CUM[sent - 1] : 0);
  });

  /* nothing is held for review: the last of the three numbers lands as the sentence ends */
  S.fn((t) => {
    const done = t >= K.done;
    const text = done ? '0' : '\u2013';
    if (heldNum.textContent !== text) {
      heldNum.textContent = text;
      heldNum.style.color = done ? 'var(--green-700)' : 'var(--ink-4)';
    }
  });
  S.key(heldNum, 's', K.done - 0.001, 1.16, 'linear').key(heldNum, 's', K.done + 0.26, 1, 'out');
  heldNum.style.transformOrigin = '0 50%';

  /* ------------------------------------------------------------ the two rules the hubs rely on */
  const rule = (text, x, y, t) => {
    const dot = h('i', { style: 'position:absolute;left:5px;top:5px;right:5px;bottom:5px;border-radius:50%;background:var(--green-700);display:block' });
    const ring = h('span', { style: 'position:relative;display:block;width:44px;height:44px;border:4px solid var(--green-700);border-radius:50%;flex:none' }, dot);
    const el = h('div', { class: 'abs', style: `left:${x}px;top:${y}px;display:flex;align-items:center;gap:16px;white-space:nowrap` }, ring, h('span', { class: 'f-tag ok', style: 'font-size:30px;padding:10px 20px 9px', text }));
    S.root.append(el);
    S.fade(el, t, 0.25);
    S.key(el, 'x', t, 14, 'linear').key(el, 'x', t + 0.3, 0, 'out');
    S.key(dot, 's', t + 0.05, 0, 'linear').key(dot, 's', t + 0.23, 1, 'out');
    return el;
  };
  rule('Resumes where it stopped', 860, 868, K.resume);
  rule('Duplicate ignored', 860, 940, K.ignored);
}
