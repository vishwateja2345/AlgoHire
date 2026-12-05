/* Beat 4, Card. Replacement cards go first; a replaced card stops verifying instantly.
   A priority lane: a replacement card overtakes the bulk release and is first through the gate. Then the check, on the real screen (the QR code, then the page that
   reads it) and drawn beside it: the replaced card reads INVALID, the current card VALID. Every moment sits on the word that names it (sfx/b04.js reads the recording).
   The numbers: 1,514 cards in 4 s, 414 a second (the cards desk's own figure). */
import { EASE, clamp, h, loadShot, rand, s } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { C, callout, card, counter, frameWindow, stamp, tag } from '../../kit.js';
import { FA, FB, K, SPEED } from '../../sfx/b04.js';

const T = BEAT_START[3];
const END = T + BEAT_DUR[3];
const PRE = 0.2; // the engine shows a scene this long before its start (the transition): everything is already on screen then

const WIN = { x: 96, y: 516, w: 900, h: 494 };
const SLOT = { x: 1056, w: 768 }; // the numbers, then the two cards, take turns in this slot
const PRI = { y: 232, h: 92 }; // the lanes run from x 560 to 1760
const BULK = { y: 346, h: 92 };
const XS = 590; // the bulk cards' runway
const PITCH = 92;
const N = 12;
const V = 150; // px a second

function styles() {
  if (document.getElementById('b04-style')) return;
  document.head.append(
    h('style', { id: 'b04-style' }, `
.scene-b04 .lane { position: absolute; left: 560px; width: 1200px; height: 92px; border-radius: 6px; }
.scene-b04 .lane.pri { top: 232px; background: var(--sun-100); }
.scene-b04 .lane.bulk { top: 346px; background: var(--bg-strip); }
.scene-b04 .lane-l { position: absolute; left: 96px; font: 700 24px/1 var(--sans); letter-spacing: 0.1em; text-transform: uppercase; }
.scene-b04 .gate { position: absolute; left: 1760px; width: 6px; border-radius: 3px; background: var(--navy-800); }
.scene-b04 .gate-l { position: absolute; left: 1703px; width: 120px; text-align: center; font: 700 24px/1 var(--sans); letter-spacing: 0.1em; text-transform: uppercase; color: var(--navy-800); }
.scene-b04 .rep-clip { position: absolute; left: 560px; top: 232px; width: 1200px; height: 92px; overflow: hidden; border-radius: 6px; }
.scene-b04 .rep { position: absolute; top: 0; height: 92px; display: flex; align-items: center; gap: 12px; }
.scene-b04 .rep .at { position: relative; flex: none; }
.scene-b04 .rep .f-tag { width: 224px; text-align: center; padding-left: 0; padding-right: 0; }
.scene-b04 .at { position: absolute; background: var(--paper); border: 2px solid var(--line); border-radius: 4px; overflow: hidden; }
.scene-b04 .at i { position: absolute; display: block; }
.scene-b04 .at .hd { left: 0; right: 0; top: 0; height: 17%; background: var(--navy-800); }
.scene-b04 .at .ph { right: 9%; top: 27%; width: 30%; height: 28%; background: var(--blue-100); }
.scene-b04 .at .l1 { left: 9%; top: 28%; width: 44%; height: 5%; background: var(--line); }
.scene-b04 .at .l2 { left: 9%; top: 39%; width: 34%; height: 5%; background: var(--line); }
.scene-b04 .at .l3 { left: 9%; top: 50%; width: 40%; height: 5%; background: var(--line); }
.scene-b04 .at .q { left: 9%; bottom: 9%; width: 30%; height: 24%; background: var(--navy-900); opacity: 0.85; }
.scene-b04 .at svg.qr { position: absolute; left: 9%; bottom: 7%; }
.scene-b04 .at.old .hd { background: var(--ink-4); }
.scene-b04 .at.rep { border: 3px solid var(--sun-500); }
.scene-b04 .at.rep .hd { background: var(--sun-500); }
.scene-b04 .b04-cap { position: absolute; font: 600 44px/1.1 var(--sans); color: var(--ink-2); white-space: nowrap; }
.scene-b04 .rate { position: absolute; font: 600 44px/1 var(--sans); color: var(--ink-2); white-space: nowrap; }
.scene-b04 .rate b { font: 800 104px/1 var(--sans); letter-spacing: -0.02em; color: var(--navy-900); margin-right: 14px; vertical-align: -6px; }
.scene-b04 .rule { position: absolute; height: 2px; background: var(--line-2); }
.scene-b04 .row-t { position: absolute; left: 186px; top: 32px; font: 800 40px/1.1 var(--sans); letter-spacing: -0.01em; color: var(--navy-900); white-space: nowrap; }
`),
  );
}

/** a QR-like pattern (not a real code): three finder squares and a scatter of modules, as one svg path */
function qrPath(seed, n = 21) {
  const rnd = rand(seed);
  const m = Array.from({ length: n }, () => Array.from({ length: n }, () => (rnd() < 0.5 ? 1 : 0)));
  const finder = (ox, oy) => {
    for (let y = -1; y <= 7; y++) {
      for (let x = -1; x <= 7; x++) {
        const X = ox + x;
        const Y = oy + y;
        if (X < 0 || Y < 0 || X >= n || Y >= n) continue;
        const inside = x >= 0 && x <= 6 && y >= 0 && y <= 6;
        m[Y][X] = inside && (x === 0 || x === 6 || y === 0 || y === 6 || (x >= 2 && x <= 4 && y >= 2 && y <= 4)) ? 1 : 0;
      }
    }
  };
  finder(0, 0);
  finder(n - 7, 0);
  finder(0, n - 7);
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y][x]) d += `M${x} ${y}h1v1h-1z`;
  return d;
}

/** a drawn admit card: header band, photograph, lines, and a QR code (or a block, for the small ones) */
function token(w, ht, { kind = 'cur', qr = null } = {}) {
  const el = h('div', { class: `at ${kind}`, style: `width:${w}px;height:${ht}px` }, h('i', { class: 'hd' }), h('i', { class: 'ph' }), h('i', { class: 'l1' }), h('i', { class: 'l2' }), h('i', { class: 'l3' }));
  if (qr) {
    const q = Math.round(w * 0.4);
    el.append(s('svg', { class: 'qr', viewBox: '0 0 21 21', width: q, height: q, 'shape-rendering': 'crispEdges' }, s('path', { d: qr, fill: kind === 'old' ? C.ink4 : C.navy900 })));
  } else el.append(h('i', { class: 'q' }));
  return el;
}

export async function build(tl) {
  styles();
  const A = await loadShot('cand-card');
  const B = await loadShot('verify-card');
  const S = tl.scene('b04', T, END, { tone: 'paper' });

  /* ---- the lanes: bulk cards flow to the gate; a replacement card takes the priority lane and gets there first */
  S.root.append(h('div', { class: 'lane pri' }), h('div', { class: 'lane bulk' }));
  S.root.append(h('div', { class: 'lane-l', style: `top:${PRI.y + 34}px;color:var(--sun-700)`, text: 'Priority lane' }), h('div', { class: 'lane-l', style: `top:${BULK.y + 34}px;color:var(--ink-3)`, text: 'Bulk release' }));
  const gate = h('div', { class: 'gate', style: `top:${PRI.y - 10}px;height:${BULK.y + BULK.h - PRI.y + 20}px` });
  const glow = h('div', { class: 'gate', style: `top:${PRI.y - 10}px;height:${BULK.y + BULK.h - PRI.y + 20}px;background:var(--sun-500)` });
  S.root.append(gate, glow, h('div', { class: 'gate-l', style: `top:${BULK.y + BULK.h + 20}px`, text: 'Issued' }));
  S.key(glow, 'o', K.gate, 0, 'linear').key(glow, 'o', K.gate + 0.08, 1, 'out').key(glow, 'o', K.gate + 0.6, 0, 'in');

  const bulk = Array.from({ length: N }, () => token(56, 72));
  bulk.forEach((el) => {
    el.style.top = `${BULK.y + 10}px`;
    S.root.append(el);
  });
  const RUN = N * PITCH;
  S.fn((t, raw) => {
    const now = raw ?? t;
    bulk.forEach((el, i) => {
      const x = XS + ((((i * PITCH + V * (now - (T - PRE))) % RUN) + RUN) % RUN);
      el.style.left = `${x.toFixed(1)}px`;
      el.style.opacity = (Math.min(1, (x - XS) / 36) * Math.min(1, (XS + RUN - x) / 36)).toFixed(3);
    });
  });

  const REPW = 64;
  const rep = h('div', { class: 'rep' }, tag('Replacement', 'now'), token(REPW, 80, { kind: 'rep' }));
  const clip = h('div', { class: 'rep-clip' }, rep);
  S.root.append(clip);
  S.pop(rep, K.rep, 0.3, 0.9);
  const x0 = 250;
  const x1 = 1760 - 560 - 14 - REPW - 236; // the group's left edge, inside the clip: its token ends 14 px short of the gate
  S.fn((t, raw) => {
    const q = clamp(((raw ?? t) - K.go) / (K.gate - K.go));
    rep.style.left = `${(x0 + (x1 - x0) * EASE.snap(q)).toFixed(1)}px`;
  });

  /* ---- the real screen, edited: the QR code at x1.5, then the page that checks a card, where the click is the point (x1) */
  const { pane, titleEl, tagEl } = frameWindow(S, { ...WIN, title: 'Candidate portal \u00b7 Admit card', tag: 'Real screen \u00b7 x1.5' });
  pane.play(A, { at: T - PRE, until: K.cut, from: FA, speed: SPEED });
  pane.play(B, { at: K.cut, from: FB, speed: 1 });
  S.fn((t) => {
    const b = t >= K.cut;
    const ti = b ? 'Public \u00b7 Verify an admit card' : 'Candidate portal \u00b7 Admit card';
    if (titleEl.textContent !== ti) titleEl.textContent = ti;
    const tg = b ? 'Real screen' : 'Real screen \u00b7 x1.5';
    if (tagEl.textContent !== tg) tagEl.textContent = tg;
  });
  const A1 = pane.view({ x: 660, y: 700, w: 1440, h: 330 }, 1.0);
  const QR = pane.view({ x: 730, y: 280, w: 1100, h: 640 }, 1.0);
  const FORM = pane.view({ x: 617, y: 780, w: 1330, h: 640 }, 1.0);
  const BANNER = pane.view({ x: 600, y: 100, w: 1360, h: 440 }, 1.0);
  pane.camera(T - PRE, { ...A1, z: A1.z * 0.85 }, 'inOut');
  pane.camera(K.click1, A1, 'inOut'); // a push onto the button that is about to be pressed
  pane.camera(K.click1 + 0.55, QR, 'inOut'); // the dialog opens and the camera goes in on its QR code
  pane.camera(K.cut - 0.01, { ...QR, z: QR.z * 1.05 }, 'inOut');
  pane.camera(K.cut, FORM, 'linear'); // the page cuts, and so does the camera
  pane.camera(K.click2, { ...FORM, z: FORM.z * 1.08 }, 'inOut');
  pane.camera(K.result, BANNER, 'linear'); // the result jumps to the top of the page
  pane.camera(END, { ...BANNER, z: BANNER.z * 1.05 }, 'inOut');
  const co1 = callout(S, pane, { mark: A.mark('qr'), t0: K.qr, t1: K.qrEnd, label: 'Card QR code', size: 28 });
  Object.assign(co1.querySelector('.co-tag').style, { left: 'auto', right: 'calc(100% + 12px)', bottom: 'auto', top: '50%', transform: 'translateY(-50%)' }); // in the dialog's blank margin, off its title
  const co2 = callout(S, pane, { rect: { x: 615, y: 128, w: 1330, h: 365 }, t0: K.callout2, t1: END, label: 'Current card: valid', tone: 'saffron', pad: 6 });
  Object.assign(co2.querySelector('.co-tag').style, { left: 'auto', right: '8px', bottom: 'auto', top: '8px' });

  /* ---- the numbers, then the two cards, in the same slot */
  const panel = card(S, { x: SLOT.x, y: WIN.y, w: SLOT.w, h: WIN.h, pad: false });
  const big = h('div', { class: 'num abs', style: 'left:36px;top:60px;font-size:192px;white-space:nowrap', text: '0' });
  const rateNum = h('b', { text: '0' });
  panel.el.append(
    h('div', { class: 'lab abs', style: 'left:40px;top:30px', text: 'The bulk release' }),
    big,
    h('div', { class: 'b04-cap', style: 'left:42px;top:268px', text: 'cards in 4 s' }),
    h('div', { class: 'rule', style: 'left:40px;top:346px;width:688px' }),
    h('div', { class: 'rate', style: 'left:42px;top:368px' }, rateNum, 'a second'),
  );
  counter(S, big, { to: 1514, t0: K.count0, t1: K.count1 });
  counter(S, rateNum, { to: 414, t0: K.count0, t1: K.count1 });
  S.key(panel.el, 'o', K.swap - 0.12, 1, 'linear').key(panel.el, 'o', K.swap + 0.04, 0, 'in');
  S.key(panel.el, 'x', K.swap - 0.12, 0, 'linear').key(panel.el, 'x', K.swap + 0.04, -40, 'in');

  const row = (y, name, sub, kind, seed, delay) => {
    const c = card(S, { x: SLOT.x, y, w: SLOT.w, h: 232, pad: false });
    const tok = token(112, 152, { kind, qr: qrPath(seed) });
    tok.style.left = '34px';
    tok.style.top = '40px';
    c.el.append(tok, h('div', { class: 'row-t', text: name }), h('div', { class: 'lab abs', style: 'left:188px;top:84px', text: sub }));
    S.slide(c.el, K.swap + delay, 0.3, 40);
    return { el: c.el, tok };
  };
  const r1 = row(WIN.y, 'Replaced card', 'Its QR code now reads', 'old', 7, 0);
  const r2 = row(WIN.y + 262, 'Current card', 'Its QR code reads', 'cur', 21, 0.06);
  stamp(S, { text: 'Invalid', x: 188, y: 118, tone: 'red', size: 54, t: K.invalid, parent: r1.el });
  stamp(S, { text: 'Valid', x: 188, y: 118, tone: 'green', size: 54, t: K.valid, parent: r2.el });
  S.key(r1.tok, 'o', K.invalid, 1, 'linear').key(r1.tok, 'o', K.invalid + 0.25, 0.5, 'out');
}
