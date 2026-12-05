/* Scene 2: the architecture, built up in the order the narration says it: thirteen services behind one gateway, a database each, the bus between them,
   one real flow (application.submitted, with its real consumers), and the three mechanisms that make the flows safe: outbox, inbox, retries. */
import { h, s } from '../engine.js';
import { SCENES } from '../cues.js';
import { chapter, rail } from './parts.js';

const TOP = ['Sign-in', 'Applications', 'Payments', 'Seat allocation', 'Admit cards', 'Scanning', 'Answer keys'];
const BOTTOM = ['Scoring', 'Results', 'Lookup', 'Messages', 'Departments', 'Audit trail'];
const CW = 200, CHH = 104, GAP = 24;
const TOP_Y = 262, BOT_Y = 722;
const BUS = { x: 140, y: 498, w: 1640, h: 60 };
const topX = (i) => 188 + i * (CW + GAP);
const botX = (i) => 300 + i * (CW + GAP);

/** a small database drum */
const drum = () =>
  s('svg', { width: 24, height: 28, viewBox: '0 0 24 28' },
    s('path', { d: 'M3 6c0-2.2 4-4 9-4s9 1.8 9 4v16c0 2.2-4 4-9 4s-9-1.8-9-4z', fill: '#0d2144', stroke: '#9dbbee', 'stroke-width': 1.6 }),
    s('path', { d: 'M3 6c0 2.2 4 4 9 4s9-1.8 9-4M3 14c0 2.2 4 4 9 4s9-1.8 9-4', fill: 'none', stroke: '#9dbbee', 'stroke-width': 1.6 }),
  );

const chipW = (t, px = 18) => Math.round(t.length * px * 0.55 + 26);
function miniChip(text, { x, y, kind = 'q', px = 18 }) {
  const colours = {
    state: 'background:#e1ebfb;color:#0d2144;font-weight:700',
    ev: 'background:#13306a;color:#ffb83d;border:1px solid #1a418a;font-weight:700',
    q: 'border:1px solid #2a4c93;color:#c3d6f3;font-weight:500',
    ok: 'background:#123b2f;color:#6fd3a0;border:1px solid #1f6a52;font-weight:700',
    bad: 'background:#4a1a22;color:#ff7a82;border:1px solid #8b2a37;font-weight:700',
    plain: 'color:#9dbbee;font-weight:600',
  };
  return h('div', { class: 'abs nowrap', style: `left:${x}px;top:${y}px;font-family:var(--sans);font-size:${px}px;line-height:1;padding:9px 12px;border-radius:7px;${colours[kind]}`, text });
}

export async function build(tl) {
  const { start: T0, end: T1 } = SCENES.s02;
  const S = tl.scene('s02', T0, T1);
  S.root.classList.add('dark');

  const ch = chapter(S, '01', 'Architecture');
  S.fade(ch, T0 + 0.1, 0.5);

  /* the enclosure and the gateway */
  const encl = h('div', { class: 'abs', style: 'left:130px;top:236px;width:1660px;height:628px;border:2px dashed #22407a;border-radius:24px' });
  const emblemLabel = h('div', { class: 'abs', style: 'left:160px;top:208px;padding:0 12px;background:#0d2144;font:700 16px/1 var(--sans);letter-spacing:0.16em;color:#9dbbee', text: '13 SERVICES · A DATABASE EACH' });
  const gw = h('div', { class: 'abs', style: 'left:640px;top:140px;width:640px;height:60px;border:2px solid #f2a21a;border-radius:12px;background:#0a1a38;display:flex;align-items:center;justify-content:center;gap:16px' }, h('b', { style: 'font:700 26px/1 var(--sans);color:#fff', text: 'One front door' }), h('span', { style: 'font:400 20px/1 var(--sans);color:#9dbbee', text: 'every request comes in here' }));
  const gwLine = s('svg', { width: 40, height: 40, style: 'position:absolute;left:940px;top:200px' }, s('path', { d: 'M20 2V34M12 26l8 8 8-8', fill: 'none', stroke: '#f2a21a', 'stroke-width': 2.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  S.root.append(encl, emblemLabel, gw, gwLine);
  S.rise(gw, T0 + 0.3, 0.7, 20);
  S.fade(encl, T0 + 0.5, 0.6);
  S.fade(emblemLabel, T0 + 0.7, 0.6);
  S.fade(gwLine, T0 + 0.8, 0.5);

  /* the services */
  const cards = {};
  const make = (name, x, y, i, at) => {
    const el = h('div', { class: 'abs', style: `left:${x}px;top:${y}px;width:${CW}px;height:${CHH}px;border:1.5px solid #2a4c93;border-radius:12px;background:#0a1a38` });
    const nm = h('div', { class: 'abs', style: 'left:18px;top:20px;width:150px;font:700 23px/1.14 var(--sans);color:#fff', text: name });
    const dbw = h('div', { class: 'abs', style: 'right:14px;bottom:12px' }, drum());
    el.append(nm, dbw);
    S.root.append(el);
    S.pop(el, at, 0.5, 0.92);
    S.fade(dbw, T0 + 3.2 + i * 0.1, 0.4);
    S.key(dbw, 's', T0 + 3.2 + i * 0.1, 0.6, 'linear').key(dbw, 's', T0 + 3.6 + i * 0.1, 1, 'out');
    cards[name] = { el, x, y };
  };
  TOP.forEach((n, i) => make(n, topX(i), TOP_Y, i, T0 + 0.7 + i * 0.12));
  BOTTOM.forEach((n, i) => make(n, botX(i), BOT_Y, i + 7, T0 + 0.7 + (i + 7) * 0.12));

  /* the bus, and the stubs to every service */
  const bus = h('div', { class: 'abs', style: `left:${BUS.x}px;top:${BUS.y}px;width:${BUS.w}px;height:${BUS.h}px;border:2px solid #3d74d6;border-radius:12px;background:#0f2a58` });
  const busL = h('div', { class: 'abs', style: 'left:26px;top:15px;font:700 28px/1 var(--sans);color:#fff', text: 'Message bus' });
  const busM = h('div', { class: 'abs', style: 'left:0;right:0;top:19px;text-align:center;font:400 22px/1 var(--sans);color:#9dbbee', text: 'services only ever talk through events' });
  bus.append(busL, busM);
  S.root.append(bus);
  S.key(bus, 'reveal', T0 + 5.0, 0, 'linear').key(bus, 'reveal', T0 + 5.9, 1, 'inOut');
  S.fade(bus, T0 + 5.0, 0.2);

  const stubs = s('svg', { width: 1920, height: 1080, style: 'position:absolute;left:0;top:0' });
  S.root.append(stubs);
  TOP.forEach((_, i) => {
    const p = s('path', { d: `M${topX(i) + CW / 2} ${TOP_Y + CHH}V${BUS.y}`, stroke: '#2a4c93', 'stroke-width': 2, fill: 'none' });
    stubs.append(p);
    S.draw(p, T0 + 5.4 + i * 0.05, 0.5);
  });
  BOTTOM.forEach((_, i) => {
    const p = s('path', { d: `M${botX(i) + CW / 2} ${BUS.y + BUS.h}V${BOT_Y}`, stroke: '#2a4c93', 'stroke-width': 2, fill: 'none' });
    stubs.append(p);
    S.draw(p, T0 + 5.6 + i * 0.05, 0.5);
  });

  /* one real flow: application.submitted from Applications to its three consumers */
  const cx = (name, row) => (row === 'top' ? topX(TOP.indexOf(name)) : botX(BOTTOM.indexOf(name))) + CW / 2;
  const busY = BUS.y + BUS.h / 2;
  const fromX = cx('Applications', 'top');
  const flows = [
    { to: cx('Payments', 'top'), toY: TOP_Y + CHH, name: 'Payments' },
    { to: cx('Lookup', 'bottom'), toY: BOT_Y, name: 'Lookup' },
    { to: cx('Audit trail', 'bottom'), toY: BOT_Y, name: 'Audit trail' },
  ];
  const evChip = miniChip('Application submitted', { x: fromX - 120, y: 420, kind: 'ev', px: 21 });
  S.root.append(evChip);
  S.rise(evChip, T0 + 5.6, 0.5, 10).out(evChip, T0 + 8.4, 0.5);
  flows.forEach((f, i) => {
    const dot = h('div', { class: 'abs', style: 'left:-9px;top:-9px;width:18px;height:18px;border-radius:50%;background:#ffb83d' });
    S.root.append(dot);
    const t = T0 + 6.2 + i * 0.12;
    const down = 0.5, along = 0.5 + Math.abs(f.to - fromX) / 1100, up = 0.45;
    const t1 = t + down, t2 = t1 + along, t3 = t2 + up;
    S.key(dot, 'o', t - 0.01, 0, 'linear').key(dot, 'o', t, 1, 'linear').key(dot, 'o', t3, 1, 'linear').key(dot, 'o', t3 + 0.25, 0, 'out');
    S.key(dot, 'x', t, fromX, 'linear').key(dot, 'x', t1, fromX, 'linear').key(dot, 'x', t2, f.to, 'soft').key(dot, 'x', t3, f.to, 'linear');
    S.key(dot, 'y', t, TOP_Y + CHH, 'linear').key(dot, 'y', t1, busY, 'soft').key(dot, 'y', t2, busY, 'linear').key(dot, 'y', t3, f.toY, 'soft');
    const flash = h('div', { class: 'abs', style: `left:${f.to - CW / 2}px;top:${f.toY === BOT_Y ? BOT_Y : TOP_Y}px;width:${CW}px;height:${CHH}px;border:3px solid #ffb83d;border-radius:12px` });
    S.root.append(flash);
    S.key(flash, 'o', t3 - 0.01, 0, 'linear').key(flash, 'o', t3 + 0.15, 1, 'out').key(flash, 'o', t3 + 1.1, 0, 'in');
  });

  /* the three mechanisms, along the bottom */
  const mech = (x, at, title, caption, build) => {
    const card = h('div', { class: 'abs', style: `left:${x}px;top:884px;width:520px;height:142px;border:1px solid #22407a;border-radius:14px;background:#0a1a38` });
    card.append(h('div', { class: 'abs', style: 'left:22px;top:14px;font:700 22px/1 var(--sans);color:#fff', text: title }));
    build(card);
    card.append(h('div', { class: 'abs', style: 'left:22px;bottom:14px;font:500 18px/1 var(--sans);color:#9dbbee', text: caption }));
    S.root.append(card);
    S.rise(card, at, 0.7, 24);
    return card;
  };
  mech(140, T0 + 10.0, 'Saved together', 'the record and its announcement never disagree', (card) => {
    card.append(h('div', { class: 'abs', style: 'left:22px;top:48px;width:280px;height:50px;border:1.5px dashed #3d74d6;border-radius:9px' }));
    card.append(miniChip('record', { x: 32, y: 57, kind: 'state', px: 17 }), miniChip('announcement', { x: 120, y: 57, kind: 'ev', px: 17 }));
    card.append(h('div', { class: 'abs', style: 'left:318px;top:60px;font:600 20px/1 var(--sans);color:#9dbbee', text: '→  one save  →  bus' }));
  });
  mech(700, T0 + 15.2, 'Seen it already?', 'arrives twice, acted on once', (card) => {
    card.append(miniChip('message', { x: 22, y: 56, kind: 'ev', px: 17 }), miniChip('same again', { x: 22 + chipW('message', 17) + 8, y: 56, kind: 'ev', px: 17 }));
    card.append(h('div', { class: 'abs', style: 'left:246px;top:60px;font:600 20px/1 var(--sans);color:#9dbbee', text: '→' }));
    card.append(miniChip('already seen', { x: 276, y: 56, kind: 'q', px: 17 }), miniChip('acted on once', { x: 392, y: 56, kind: 'ok', px: 17 }));
  });
  mech(1260, T0 + 20.5, 'Retry, then set aside', 'after 8 tries a person looks · urgent cards go first', (card) => {
    ['1 s', '5 s', '20 s', '60 s', '5 min'].forEach((t, i) => card.append(miniChip(t, { x: 22 + i * 74, y: 56, kind: 'q', px: 16 })));
    card.append(miniChip('set aside', { x: 22 + 5 * 74 + 4, y: 56, kind: 'bad', px: 16 }));
  });

  S.out(S.root, T1 - 0.4, 0.4, 'in');
  rail(S, { chapters: [{ start: 9, end: 39 }, { start: 39, end: 111 }, { start: 111, end: 167 }, { start: 167, end: 176 }] });
  void T1;
}
