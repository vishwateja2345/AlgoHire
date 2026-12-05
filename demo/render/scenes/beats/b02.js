/* Beat 2, Pay. He pays; a repeated bank callback still means one charge.
   A ledger: real screen on top (the fee page, then the receipt), the books below. The bank's callback arrives twice with the same reference; the
   second is marked "Seen already: ignored", and the books keep one line. Every moment sits on the word that names it (sfx/b02.js reads the recording).
   The numbers: 500 rupees, and 13 payments for 6,500 net. */
import { h, loadShot } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { C, bubble, callout, counter, frameWindow, tag } from '../../kit.js';
import { FROM, K, SPEED } from '../../sfx/b02.js';

const T = BEAT_START[1];
const END = T + BEAT_DUR[1];
const PRE = 0.2; // the engine shows a scene this long before its start (the transition): the footage is already on screen then

const WIN = { x: 96, y: 214, w: 1000, h: 446 };
const LEDGER = { x: 96, y: 704, w: 1728 };

function styles() {
  if (document.getElementById('b02-style')) return;
  document.head.append(
    h('style', { id: 'b02-style' }, `
.scene-b02 .lg { position: absolute; background: var(--paper); border: 2px solid var(--line); border-radius: 6px; overflow: hidden; box-shadow: 0 2px 4px rgba(13, 33, 68, 0.08); }
.scene-b02 .lg-h, .scene-b02 .lg-r { display: grid; grid-template-columns: 520px 420px 190px 1fr; align-items: center; }
.scene-b02 .lg-h { height: 56px; background: var(--navy-800); color: #fff; font: 600 24px/1 var(--sans); letter-spacing: 0.04em; text-transform: uppercase; }
.scene-b02 .lg-h > div, .scene-b02 .lg-r > div { padding: 0 26px; position: relative; align-self: stretch; display: flex; align-items: center; }
.scene-b02 .lg-r { position: absolute; left: 0; right: 0; height: 76px; font: 500 32px/1.1 var(--sans); color: var(--ink); background: var(--paper); }
.scene-b02 .lg-r.alt { background: var(--blue-50); }
.scene-b02 .lg .r { justify-content: flex-end; }
.scene-b02 .lg .mono { font: 500 30px/1 var(--mono); letter-spacing: 0.02em; }
.scene-b02 .ref { position: relative; padding: 5px 10px; border-radius: 4px; }
.scene-b02 .ref .hl { position: absolute; left: 0; top: 0; right: 0; bottom: 0; border-radius: 4px; background: var(--sun-100); box-shadow: inset 0 0 0 2px var(--sun-500); }
.scene-b02 .ref .rt { position: relative; }
.scene-b02 .same { position: absolute; left: 568px; top: 114px; width: 4px; height: 36px; border-radius: 2px; background: var(--sun-500); transform-origin: 50% 0; }
.scene-b02 .lg-line { position: absolute; left: 0; right: 0; height: 2px; background: var(--line-2); }
.scene-b02 .lg-books { height: 96px; border-top: 6px double var(--navy-800); }
.scene-b02 .lg-books .what { font: 800 36px/1 var(--sans); letter-spacing: -0.01em; color: var(--navy-900); }
.scene-b02 .lg-books .amt { font: 800 52px/1 var(--sans); letter-spacing: -0.02em; color: var(--navy-900); }
.scene-b02 .amt-s { position: relative; display: inline-block; }
.scene-b02 .strike { position: absolute; left: -6px; right: -6px; top: 50%; height: 4px; margin-top: -2px; background: var(--red-700); transform-origin: 0 50%; transform: scaleX(0); }
.scene-b02 .one { font: 800 40px/1 var(--sans); letter-spacing: -0.01em; color: var(--navy-900); position: absolute; left: 100px; top: 50%; margin-top: -20px; white-space: nowrap; }
.scene-b02 .cap { position: absolute; font: 700 24px/1.2 var(--sans); letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-3); }
.scene-b02 .stl { position: absolute; height: 2px; background: var(--line); }
`),
  );
}

export async function build(tl) {
  styles();
  const shot = await loadShot('cand-fee');
  const S = tl.scene('b02', T, END, { tone: 'paper' });

  /* ---- the real screen, edited: it plays at x1.5; the payment is outlined as "pays" is said, the reference as "repeated" is, and the page scrolls to the receipt as "charge" ends */
  const { pane } = frameWindow(S, { ...WIN, title: 'Candidate portal \u00b7 Fee and receipts', tag: 'Real screen \u00b7 x1.5' });
  pane.play(shot, { at: T - PRE, from: FROM, speed: SPEED });
  const card = pane.view({ x: 670, y: 810, w: 1260, h: 250 }, 1.0);
  const receipt = pane.view({ x: 690, y: 690, w: 1700, h: 620 }, 1.0);
  pane.camera(T - PRE, pane.cover(1280, 800), 'inOut');
  pane.camera(T + 0.4, card, 'inOut');
  pane.camera(K.scroll - 0.1, { ...card, z: card.z * 1.03 }, 'inOut');
  pane.camera(K.total - 0.1, receipt, 'inOut');
  pane.camera(END, { ...receipt, z: receipt.z * 1.05 }, 'inOut');
  callout(S, pane, { rect: { x: 690, y: 846, w: 830, h: 112 }, t0: K.paid, t1: K.paidEnd, label: 'Payment received' });
  callout(S, pane, { rect: { x: 690, y: 966, w: 470, h: 68 }, t0: K.ref, t1: K.refEnd, label: 'Payment reference', side: 'bottom' });

  /* ---- the number: the fee, once */
  const big = h('div', { class: 'num abs', style: 'left:1160px;top:196px;font-size:230px;white-space:nowrap', text: '\u20b90' });
  const cap = h('div', { class: 'cap', style: 'left:1164px;top:432px', text: 'Paid at the bank' });
  S.root.append(big, cap);
  S.rise(big, T - 0.1, 0.35, 24);
  S.rise(cap, T + 0.2, 0.35, 12);
  counter(S, big, { to: 500, t0: K.amount0, t1: K.amount1, fmt: (n) => `\u20b9${Math.round(n)}` });

  /* ---- the exam so far: 13 payments, 6,500 net (not everyone pays through the bank in this demo) */
  const sl = h('div', { class: 'stl', style: 'left:1160px;top:532px;width:664px' });
  const inExam = h('div', { class: 'cap', style: 'left:1164px;top:494px', text: 'In this exam' });
  S.root.append(sl, inExam);
  S.fade(sl, K.total - 0.1, 0.3);
  S.fade(inExam, K.total - 0.1, 0.3);
  const mini = (x, to, fmt, label) => {
    const v = h('div', { class: 'num abs', style: `left:${x}px;top:554px;font-size:76px;white-space:nowrap`, text: fmt(0) });
    const l = h('div', { class: 'cap', style: `left:${x + 3}px;top:636px`, text: label });
    S.root.append(v, l);
    S.rise(v, K.total, 0.35, 14);
    S.rise(l, K.total + 0.1, 0.35, 8);
    counter(S, v, { to, t0: K.total, t1: K.total + 1.1, fmt });
  };
  mini(1160, 13, (n) => String(Math.round(n)), 'payments received');
  mini(1496, 6500, (n) => `\u20b9${Math.round(n).toLocaleString('en-US')}`, 'net, no refunds');

  /* ---- the books */
  const lg = h('div', { class: 'lg', style: `left:${LEDGER.x}px;top:${LEDGER.y}px;width:${LEDGER.w}px;height:310px` });
  const head = h('div', { class: 'lg-h' }, h('div', { text: 'From the bank' }), h('div', { text: 'Payment reference' }), h('div', { class: 'r', text: 'Amount' }), h('div', { text: 'What the books did' }));
  lg.append(head);
  for (const y of [56 + 76, 56 + 152]) lg.append(h('div', { class: 'lg-line', style: `top:${y}px` }));
  S.root.append(lg);

  const chips = [];
  const ref = () => {
    const hl = h('i', { class: 'hl' });
    chips.push(hl);
    return h('span', { class: 'ref mono' }, hl, h('span', { class: 'rt', text: '3A31-6C5B-73D4' }));
  };
  const mkRow = (top, alt, cells) => {
    const r = h('div', { class: `lg-r${alt ? ' alt' : ''}`, style: `top:${top}px` }, ...cells);
    lg.append(r);
    return r;
  };
  const tagRec = tag('Recorded', 'ok');
  const tagDup = tag('Seen already: ignored', 'warn');
  const strike = h('i', { class: 'strike' });
  const amt2 = h('span', { class: 'amt-s', text: '\u20b9500' });
  amt2.append(strike);
  const cell = (child, cls = '') => h('div', { class: cls }, child);
  const r1c = [cell('Bank callback'), cell(ref()), cell('\u20b9500', 'r'), cell(tagRec)];
  const r2c = [cell('Bank callback, again'), cell(ref()), cell(amt2, 'r'), cell(tagDup)];
  const row1 = mkRow(56, false, r1c);
  const row2 = mkRow(56 + 76, true, r2c);
  S.slide(row1, K.row1, 0.4, -90);
  S.slide(row2, K.row2, 0.4, -90);

  /* "bank callback": the two references light up and a bar joins them: the same reference, which is how the books know it is a repeat */
  const same = h('i', { class: 'same' });
  lg.append(same);
  S.fade(chips[0], K.same0, 0.2);
  S.fade(chips[1], K.same1, 0.2);
  S.key(same, 'sy', K.same0 + 0.06, 0, 'linear').key(same, 'sy', K.same1, 1, 'inOut');
  S.key(same, 'o', K.same0 + 0.06, 0, 'linear').key(same, 'o', K.same0 + 0.1, 1, 'linear').key(same, 'o', K.dup, 1, 'linear').key(same, 'o', K.dup + 0.3, 0.45, 'out');

  S.pop(tagRec, K.rec, 0.3, 0.8);
  S.pop(tagDup, K.dup, 0.3, 0.8);
  S.key(strike, 'sx', K.dup, 0, 'linear').key(strike, 'sx', K.dup + 0.25, 1, 'out');
  for (const c of r2c.slice(0, 3)) S.key(c, 'o', K.dup, 1, 'linear').key(c, 'o', K.dup + 0.3, 0.45, 'out');

  const bd = 60;
  const books = h('div', { class: 'lg-r lg-books', style: `top:${56 + 152}px` });
  const bc4 = h('div', {});
  books.append(h('div', { class: 'what', text: 'In the books' }), h('div', { class: 'mono', text: 'R-000001' }), h('div', { class: 'r amt', text: '\u20b9500' }), bc4);
  lg.append(books);
  S.rise(books, K.books, 0.35, 18);
  bubble(S, bc4, { x: 22, y: 15, d: bd, t: K.tick, color: C.navy800, fill: C.sun500, ring: 4 });
  const one = h('div', { class: 'one', text: 'One charge' });
  bc4.append(one);
  S.rise(one, K.tick, 0.3, 10);
}
