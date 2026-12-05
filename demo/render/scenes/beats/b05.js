/* b05 · Check-in. A tablet at the gate scans a QR code and the answer comes from the desk's own copy of the cards, so it never waits for another service.
   The hero is the real tablet (a recorded clip of the real admit card is its camera: said so on screen). Beside it: the live count of the shift (12 to 13 of 18), the short local path the answer
   takes, and the exam-day totals (1,462 present, 52 absent). Every moment is on a word of the recording (voice.js, via sfx/b05.js): the tap on "scans", the camera on "QR", ADMIT as "gate" ends,
   the path to other services on "other services". When the voice is done the real page scrolls back to its top, where the desk's own count says 13 present. */
import { EASE, clamp, h, loadShot, num } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { C, art, bubble, callout, stamp, tabletFrame } from '../../kit.js';
import { FOOT, K } from '../../sfx/b05.js';

const T0 = BEAT_START[4];
const T1 = T0 + BEAT_DUR[4];
/** the second of the clip on screen at video time t (the clip is played at x1 around the scan) */
const foot = (t) => FOOT.verdict + (t - K.verdict);

/* source rectangles (the tablet shot is 1640 x 2360): the button that starts the camera, the code in the camera, the desk's answer once the page has scrolled to the camera, and the live count at the top of the page */
const BUTTON = { x: 77, y: 1606, w: 735, h: 88 };
const TARGET = { x: 596, y: 756, w: 448, h: 448 };
const ANSWER = { x: 69, y: 1417, w: 1436, h: 585 };
const COUNT = { x: 70, y: 972, w: 520, h: 100 };

const RX = 760;
const PY = 538;
const CARD = { x: RX + 76, w: 416, h: 152 };
const SLOT = { x: CARD.x + CARD.w + 94, y: PY - 14, w: 470, h: 170 };
const GHOST = { y: PY + 208, h: 100 };

/** a figure that waits as a dash and counts up from t0 to t1 */
function figure(S, { x, y, w, label, to, t0, t1 }) {
  const el = h('div', { class: 'num', style: 'font-size:104px;white-space:nowrap;color:var(--ink-4)', text: '\u2013' });
  S.root.append(h('div', { class: 'abs', style: `left:${x}px;top:${y}px;width:${w}px` }, el, h('div', { class: 'lab', style: 'margin-top:14px;line-height:1.25', text: label })));
  let last = null;
  S.fn((t) => {
    const v = t < t0 ? '\u2013' : num(to * EASE.out(clamp((t - t0) / (t1 - t0))));
    if (v === last) return;
    last = v;
    el.textContent = v;
    el.style.color = t < t0 ? 'var(--ink-4)' : '';
  });
}

export async function build(tl) {
  const shot = await loadShot('checkin-desk');
  const S = tl.scene('b05', T0, T1, { tone: 'paper' });

  /* ------------------------------------------------------------ the tablet */
  const { pane } = tabletFrame(S, { x: 96, y: 196, w: 580, h: 790, bezel: 16 });
  pane.play(shot, { at: T0 - 0.3, until: K.scroll, from: foot(T0 - 0.3) });
  pane.play(shot, { at: K.scroll, until: T1 + 0.6, from: FOOT.scroll });
  const V = {
    page: { cx: 572, cy: 1290, z: 1.3 },
    desk: { cx: 572, cy: 1320, z: 1.55 },
    deskIn: { cx: 572, cy: 1284, z: 1.63 },
    scan: { cx: 820, cy: 1080, z: 2.15 },
    answer: { cx: 800, cy: 1100, z: 1.1 },
    answerIn: { cx: 780, cy: 1100, z: 1.2 },
    count: { cx: 700, cy: 1200, z: 1.32 },
    countIn: { cx: 700, cy: 1200, z: 1.4 },
  };
  pane.camera(T0 - 0.3, V.page, 'inOut');
  pane.camera(K.tap - 0.1, V.desk, 'inOut');
  pane.camera(K.read - 0.7, V.deskIn, 'inOut');
  pane.camera(K.read - 0.1, V.scan, 'inOut');
  pane.camera(K.verdict, V.scan, 'inOut');
  pane.camera(K.verdict + 0.5, V.answer, 'inOut');
  pane.camera(K.scroll, V.answerIn, 'inOut');
  pane.camera(K.rest, V.count, 'inOut');
  pane.camera(T1 + 0.5, V.countIn, 'inOut');

  /* the tap on "Scan with camera" is on "scans"; the page scrolls to the camera from the clip's 3.05 s, so the ring lets go before that */
  callout(S, pane, { rect: BUTTON, t0: K.tap - 0.05, t1: K.camera - 0.35, label: 'Tap to scan', side: 'top', size: 26, pad: 8 });
  /* the page is still scrolling to the camera until the clip's 3.3 s: the ring waits for it */
  callout(S, pane, { rect: TARGET, t0: K.qr + 0.07, t1: K.verdict + 0.25, label: 'QR code', side: 'top', size: 28, pad: 10 });
  callout(S, pane, { rect: ANSWER, t0: K.verdict + 0.42, t1: K.scroll - 0.1, tone: 'green', label: 'Marked present at 13:52', side: 'top', align: 'right', size: 26, pad: 8 });
  callout(S, pane, { rect: COUNT, t0: K.rest - 0.1, t1: T1 + 0.5, tone: 'green', label: 'Present: 13 of 18', side: 'top', size: 26, pad: 10 });

  /* the honest tag: the camera is a clip of the real card; the card, the scan and the check-in are the real product */
  S.root.append(h('div', { class: 'abs', style: 'left:96px;top:996px;width:580px;display:flex;align-items:center;justify-content:center;gap:12px;font:600 26px/1.2 var(--sans);color:var(--ink-2);white-space:nowrap' }, h('i', { style: 'display:block;width:12px;height:12px;border-radius:50%;background:var(--sun-500);flex:none' }), 'Camera feed: a clip of the real card'));

  /* ------------------------------------------------------------ the live count of the shift */
  S.root.append(h('div', { class: 'kicker abs', style: `left:${RX}px;top:196px`, text: 'Exam-day check-in \u00b7 Centre C-001 \u00b7 Shift 2' }));

  const SIZE = 190;
  const digits = h('div', { class: 'abs num', style: `left:${RX}px;top:246px;height:${SIZE}px;display:flex;align-items:flex-start;font-size:${SIZE}px` });
  const rollBox = h('span', { style: `position:relative;display:block;width:0.62em;height:${SIZE}px;overflow:hidden` });
  const was = h('span', { style: 'position:absolute;left:0;top:0', text: '2' });
  const now = h('span', { style: 'position:absolute;left:0;top:0;color:var(--green-700)', text: '3' });
  rollBox.append(was, now);
  digits.append(h('span', { text: '1' }), rollBox);
  S.root.append(digits, h('div', { class: 'abs', style: `left:${RX + 262}px;top:322px;font:700 56px/1.1 var(--sans);color:var(--ink-2);white-space:nowrap` }, 'of 18 present'));
  S.key(was, 'y', K.verdict - 0.001, 0, 'linear').key(was, 'y', K.verdict + 0.32, -SIZE, 'out');
  S.key(now, 'y', K.verdict - 0.001, SIZE, 'linear').key(now, 'y', K.verdict + 0.32, 0, 'out');
  S.key(now, 'o', K.verdict - 0.002, 0, 'linear').key(now, 'o', K.verdict - 0.001, 1, 'linear');

  /* eighteen seats: a bubble filled in for each candidate present, the thirteenth when the card is admitted */
  for (let i = 0; i < 18; i++) bubble(S, S.root, { x: RX + i * 56, y: 446, d: 40, ring: 3, color: C.navy800, fill: C.navy800, t: i < 12 ? T0 + 0.05 + i * 0.04 : null });
  const thirteenth = bubble(S, S.root, { x: RX + 12 * 56, y: 446, d: 40, ring: 3, color: C.green600, fill: C.green600, t: K.verdict + 0.04 });
  S.key(thirteenth, 'o', K.verdict - 0.001, 0, 'linear').key(thirteenth, 'o', K.verdict + 0.04, 1, 'out');

  const rule1 = h('div', { class: 'abs', style: `left:${RX}px;top:508px;width:1064px;height:2px;background:var(--line);transform-origin:0 50%` });
  S.root.append(rule1);
  S.key(rule1, 'sx', T0 + 0.05, 0, 'linear').key(rule1, 'sx', T0 + 0.35, 1, 'out');

  /* ------------------------------------------------------------ the short local path: the scan, the desk's own copy, the answer on the spot */
  const copy = h(
    'div',
    { class: 'f-card', style: `left:${CARD.x}px;top:${PY}px;width:${CARD.w}px;height:${CARD.h}px;display:flex;align-items:center;gap:18px;padding:0 22px;overflow:visible` },
    art('hall', 72),
    h('div', {}, h('div', { style: 'font:700 30px/1.2 var(--sans);color:var(--navy-800);white-space:nowrap', text: 'The desk\u2019s own copy' }), h('div', { style: 'font:500 26px/1.3 var(--sans);color:var(--ink-3);white-space:nowrap', text: 'of every admit card' })),
  );
  const focus = h('div', { class: 'abs', style: `left:${CARD.x - 8}px;top:${PY - 8}px;width:${CARD.w + 16}px;height:${CARD.h + 16}px;border:4px solid var(--sun-500);border-radius:12px` });
  const slot = h('div', { class: 'abs', style: `left:${SLOT.x}px;top:${SLOT.y}px;width:${SLOT.w}px;height:${SLOT.h}px;border:2px dashed var(--line);border-radius:8px` });
  const W1 = CARD.x - (RX - 76);
  const W2 = SLOT.x - (CARD.x + CARD.w);
  const wire1 = h('div', { class: 'abs', style: `left:${RX - 76}px;top:${PY + 74}px;width:${W1}px;height:4px;background:var(--navy-800);transform-origin:0 50%` });
  const wire2 = h('div', { class: 'abs', style: `left:${CARD.x + CARD.w}px;top:${PY + 74}px;width:${W2}px;height:4px;background:var(--navy-800);transform-origin:0 50%` });
  const packet = h('div', { class: 'abs', style: `left:${RX - 85}px;top:${PY + 67}px;width:18px;height:18px;border-radius:50%;background:var(--sun-500)` });
  const packet2 = h('div', { class: 'abs', style: `left:${CARD.x + CARD.w - 9}px;top:${PY + 67}px;width:18px;height:18px;border-radius:50%;background:var(--sun-500)` });
  S.root.append(slot, wire1, wire2, copy, focus, packet, packet2);
  S.key(wire1, 'sx', K.camera, 0, 'linear').key(wire1, 'sx', K.camera + 0.3, 1, 'out');
  S.key(wire2, 'sx', K.camera + 0.12, 0, 'linear').key(wire2, 'sx', K.camera + 0.42, 1, 'out');
  /* the code goes in, the answer comes straight back */
  const go = K.read - 0.45;
  S.key(packet, 'o', go, 0, 'linear').key(packet, 'o', go + 0.03, 1, 'linear').key(packet, 'o', K.read, 1, 'linear').key(packet, 'o', K.read + 0.02, 0, 'linear');
  S.key(packet, 'x', go, 0, 'linear').key(packet, 'x', K.read, W1, 'inOut');
  S.key(packet2, 'o', K.read, 0, 'linear').key(packet2, 'o', K.read + 0.02, 1, 'linear').key(packet2, 'o', K.verdict + 0.08, 1, 'linear').key(packet2, 'o', K.verdict + 0.1, 0, 'linear');
  S.key(packet2, 'x', K.read, 0, 'linear').key(packet2, 'x', K.verdict + 0.08, W2, 'out');
  S.key(focus, 'o', K.read - 0.001, 0, 'linear').key(focus, 'o', K.read + 0.08, 1, 'out');
  stamp(S, { text: 'Admit', sub: 'Answered on the spot', x: SLOT.x, y: SLOT.y, tone: 'green', size: 72, t: K.verdict });
  S.key(slot, 'o', K.verdict - 0.001, 1, 'linear').key(slot, 'o', K.verdict, 0, 'linear');

  /* every other service is simply not asked: the path to them is drawn, and nothing travels along it */
  const ghost = h(
    'div',
    { class: 'abs', style: `left:${CARD.x}px;top:${GHOST.y}px;width:${CARD.w}px;height:${GHOST.h}px;border:2px dashed var(--ink-4);border-radius:8px;display:flex;flex-direction:column;justify-content:center;padding:0 24px;white-space:nowrap` },
    h('div', { style: 'font:700 30px/1.2 var(--sans);color:var(--ink-3)', text: 'Other services' }),
  );
  const notAsked = h('div', { style: 'font:500 26px/1.3 var(--sans);color:var(--ink-3)', text: 'not asked' });
  ghost.append(notAsked);
  const link = h('div', { class: 'abs', style: `left:${CARD.x + CARD.w / 2 - 2}px;top:${PY + CARD.h}px;width:0;height:${GHOST.y - (PY + CARD.h)}px;border-left:4px dashed var(--ink-4);transform-origin:50% 0` });
  S.root.append(link, ghost);
  S.key(link, 'sy', K.other, 0, 'linear').key(link, 'sy', K.other + 0.25, 1, 'out');
  S.key(notAsked, 'o', K.services, 0, 'linear').key(notAsked, 'o', K.services + 0.25, 1, 'out');
  S.key(ghost, 's', K.other, 0.96, 'linear').key(ghost, 's', K.other + 0.3, 1, 'out');
  S.key(ghost, 'o', T0 - 1, 0.55, 'linear').key(ghost, 'o', K.other - 0.001, 0.55, 'linear').key(ghost, 'o', K.other + 0.2, 1, 'out');

  /* ------------------------------------------------------------ the whole exam day: the totals count up as the page scrolls back to the live count */
  const rule2 = h('div', { class: 'abs', style: `left:${RX}px;top:852px;width:1064px;height:2px;background:var(--line);transform-origin:0 50%` });
  S.root.append(rule2);
  S.key(rule2, 'sx', T0 + 0.1, 0, 'linear').key(rule2, 'sx', T0 + 0.4, 1, 'out');
  figure(S, { x: RX, y: 874, w: 520, label: 'present on exam day', to: 1462, t0: K.totals, t1: K.totals + 1.0 });
  figure(S, { x: RX + 560, y: 874, w: 360, label: 'absent', to: 52, t0: K.totals + 0.06, t1: K.totals + 0.9 });
}
