/* Scene 2, "How it is built" (8 to 34 s): the architecture as one diagram that builds as the narration speaks (cues S02.1 to S02.5).
   The skeleton (the front door over thirteen service cards, each with its own database) is the anchor: it opens large, steps back to the top of the frame while a close-up
   panel under it does the next idea, and lights up as a whole when the last promise is kept. Every moment is in sfx/s02.js (K), derived from the cue times, and the sound lands on the same frames.
   Everything is a pure function of the video time. */
import { EASE, h, s } from '../engine.js';
import { SCENES } from '../cues.js';
import { K } from '../sfx/s02.js';
import { C, art, bubble, card, counter } from '../kit.js';

const T0 = SCENES.s02.start;

/* the skeleton at rest (the "compact" drawing); the opening state is the same drawing, scaled up and centred */
const CW = 200, CH = 140, GAP = 24, PITCH = CW + GAP;
const X0 = 188;
const WS = 7 * CW + 6 * GAP;
const DOOR_Y = 112, DOOR_H = 60;
const R1 = 204, R2 = 432;
const RAIL_Y = 379, RAIL_H = 18, RAIL_C = RAIL_Y + RAIL_H / 2;
const WALL_END = R2 + CH + 8;
const BIG = { s: 1.12, y: 215 };
const PANEL = { x: X0, y: 636, w: WS, h: 388 };
const DIM = { card: 0.5, bar: 0.6, line: 0.5, wall: 0.4 };

/* the thirteen services, in the product's own words (web/src/lib/labels.ts), with their row and column; the front door is the stateless fourteenth and has no database */
const SERVICES = [
  ['Sign-in', 1, 0], ['Applications', 1, 1], ['Payments', 1, 2], ['Seat\nallocation', 1, 3], ['Admit cards', 1, 4], ['Answer\nsheets', 1, 5], ['Answer keys', 1, 6],
  ['Scoring', 2, 1], ['Results', 2, 2], ['Lookup', 2, 3], ['Messages', 2, 4], ['Departments', 2, 5], ['Audit trail', 2, 6],
];
const colX = (c) => X0 + c * PITCH;
const colC = (c) => colX(c) + CW / 2;

const CSS = `
.s2-world { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; transform-origin: 960px 520px; }
.s2-skel { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; transform-origin: 960px 342px; }
.s2-door { position: absolute; display: flex; align-items: center; justify-content: space-between; padding: 0 32px; background: var(--navy-900); border-radius: 8px; color: #fff; }
.s2-door b { font: 800 36px/1 var(--sans); letter-spacing: -0.01em; }
.s2-door b, .s2-door span { position: relative; }
.s2-doorlit { position: absolute; left: 0; top: 0; right: 0; bottom: 0; background: var(--navy-700); border-radius: 8px; pointer-events: none; }
.s2-door span { font: 500 26px/1 var(--sans); color: var(--on-navy-2); }
.s2-ring { position: absolute; border: 4px solid var(--sun-500); border-radius: 12px; pointer-events: none; }
.s2-card { position: absolute; width: 200px; height: 140px; background: var(--paper); border: 2px solid var(--line); border-radius: 8px; box-shadow: 0 2px 4px rgba(13, 33, 68, 0.08); }
.s2-name { position: absolute; left: 16px; top: 14px; font: 700 26px/1.14 var(--sans); letter-spacing: -0.01em; color: var(--navy-800); white-space: pre-line; }
.s2-num { position: absolute; left: 16px; bottom: 12px; font: 700 24px/1 var(--sans); letter-spacing: 0.06em; color: var(--ink-3); }
.s2-db { position: absolute; right: 14px; bottom: 12px; width: 48px; height: 54px; }
.s2-db svg { display: block; }
.s2-lock { position: absolute; left: 11px; top: 13px; width: 26px; height: 30px; }
.s2-wall { position: absolute; width: 6px; background: var(--navy-800); border-radius: 3px; transform-origin: 50% 0; }
.s2-rail { position: absolute; height: 18px; background: var(--navy-800); border-radius: 9px; }
.s2-pill { position: absolute; display: flex; align-items: center; height: 44px; padding: 0 18px; background: var(--paper); border: 3px solid var(--navy-800); border-radius: 8px; font: 700 24px/1 var(--sans); letter-spacing: 0.1em; text-transform: uppercase; color: var(--navy-800); white-space: nowrap; }
.s2-stub { position: absolute; width: 3px; background: var(--navy-800); }
.s2-pk { position: absolute; }
.s2-pk svg { display: block; }
.s2-tag { position: absolute; background: var(--navy-900); color: #fff; font: 700 30px/1.12 var(--sans); padding: 10px 16px 11px; border-radius: 4px; white-space: nowrap; }
.s2-count { position: absolute; width: 200px; height: 140px; }
.s2-count b { position: absolute; left: 2px; top: 0; font: 800 88px/0.9 var(--sans); letter-spacing: -0.03em; color: var(--navy-900); }
.s2-count span { position: absolute; left: 2px; top: 84px; width: 200px; font: 600 24px/1.2 var(--sans); color: var(--ink-2); }
.s2-legend { position: absolute; width: 200px; height: 140px; }
.s2-legend i { position: absolute; left: 2px; top: 0; }
.s2-legend span { position: absolute; left: 2px; top: 34px; font: 600 24px/1.2 var(--sans); color: var(--ink-3); }
.s2-legend b { position: absolute; left: 2px; top: 64px; width: 200px; font: 700 28px/1.14 var(--sans); color: var(--navy-900); }
.s2-headr { position: absolute; right: 26px; top: 16px; display: flex; align-items: center; gap: 12px; }
.s2-headr svg { display: block; }
.s2-row { position: absolute; height: 100px; background: var(--blue-50); border: 2px solid var(--line); border-radius: 8px; }
.s2-row .ic { position: absolute; left: 22px; top: 0; bottom: 0; width: 44px; display: flex; align-items: center; justify-content: center; }
.s2-row .t { position: absolute; left: 88px; top: 12px; font: 600 36px/1.15 var(--sans); color: var(--ink); white-space: nowrap; }
.s2-row .u { position: absolute; left: 88px; top: 57px; font: 500 26px/1.2 var(--sans); color: var(--ink-3); white-space: nowrap; }
.s2-row.ghost { background: transparent; border-style: dashed; border-color: var(--ink-4); }
.s2-bar { position: absolute; height: 44px; padding: 0 24px; background: var(--navy-800); color: #fff; border-radius: 8px; font: 600 24px/44px var(--sans); letter-spacing: 0.06em; text-transform: uppercase; white-space: nowrap; }
.s2-slab { position: absolute; background: var(--navy-900); color: #fff; border-radius: 8px; transform-origin: 0 50%; }
.s2-slab .big { position: absolute; font: 800 56px/1.05 var(--sans); letter-spacing: -0.02em; white-space: nowrap; }
.s2-slab .sub { position: absolute; font: 500 30px/1.2 var(--sans); color: var(--on-navy-2); white-space: nowrap; }
.s2-slab .st { position: absolute; font: 800 34px/1 var(--sans); letter-spacing: 0.04em; text-transform: uppercase; white-space: nowrap; }
.s2-slab .su { position: absolute; font: 700 24px/1 var(--sans); letter-spacing: 0.1em; text-transform: uppercase; color: var(--sun-400); white-space: nowrap; }
.s2-tbl { position: absolute; background: var(--paper); border: 2px solid var(--line); border-radius: 8px; overflow: hidden; }
.s2-th { position: absolute; left: 0; top: 0; display: block; background: var(--navy-800); color: #fff; font: 600 24px/48px var(--sans); letter-spacing: 0.04em; text-transform: uppercase; }
.s2-th span { position: absolute; top: 0; white-space: nowrap; }
.s2-tr { position: absolute; left: 0; height: 100px; border-bottom: 2px solid var(--line-2); background: var(--paper); }
.s2-tr.alt { background: var(--blue-50); }
.s2-tr .ic { position: absolute; left: 22px; top: 0; bottom: 0; width: 44px; display: flex; align-items: center; justify-content: center; }
.s2-tr .t { position: absolute; left: 88px; top: 12px; font: 600 34px/1.15 var(--sans); color: var(--ink); white-space: nowrap; }
.s2-tr .u { position: absolute; left: 88px; top: 57px; font: 500 26px/1.2 var(--sans); color: var(--ink-3); white-space: nowrap; }
.s2-big { position: absolute; font: 800 56px/1.05 var(--sans); letter-spacing: -0.02em; color: var(--navy-900); white-space: nowrap; }
.s2-sub { position: absolute; font: 500 30px/1.2 var(--sans); color: var(--ink-2); white-space: nowrap; }
.s2-ok { position: absolute; font: 700 30px/1 var(--sans); color: var(--green-700); white-space: nowrap; }
.s2-st { position: absolute; width: 54px; height: 54px; border-radius: 50%; border: 3px solid var(--navy-800); background: var(--paper); display: flex; align-items: center; justify-content: center; font: 700 26px/1 var(--sans); color: var(--navy-800); }
.s2-st.fail { border-color: var(--red-700); background: var(--red-100); color: var(--red-700); }
.s2-wait { position: absolute; width: 120px; margin-left: -60px; text-align: center; font: 700 28px/1 var(--sans); color: var(--navy-800); white-space: nowrap; }
.s2-lane { position: absolute; height: 88px; border-radius: 8px; border: 2px solid var(--line-2); background: var(--blue-50); }
.s2-tk { position: absolute; left: -42px; top: -42px; width: 84px; height: 84px; }
.s2-tk svg { display: block; }
.scene-s02 .f-status small { font-size: 26px; letter-spacing: 0.04em; }
`;

function ensureStyle() {
  if (document.getElementById('s2-style')) return;
  const st = document.createElement('style');
  st.id = 's2-style';
  st.textContent = CSS;
  document.head.append(st);
}

const box = (cls, x, y, w, hh, extra = '') => h('div', { class: cls, style: `left:${x}px;top:${y}px;${w != null ? `width:${w}px;` : ''}${hh != null ? `height:${hh}px;` : ''}${extra}` });

/* the small drawings: a flat database cylinder, a padlock, a packet (an envelope), a document with a folded corner, an in-tray */
const dbIcon = (w = 48, hh = 54, sw = 3) =>
  s('svg', { width: w, height: hh, viewBox: '0 0 48 54', 'aria-hidden': 'true' },
    s('path', { d: 'M3 9v36c0 4.4 9.4 8 21 8s21-3.6 21-8V9', fill: C.blue100, stroke: C.navy800, 'stroke-width': sw, 'stroke-linejoin': 'round' }),
    s('path', { d: 'M3 27c0 4.4 9.4 8 21 8s21-3.6 21-8', fill: 'none', stroke: C.navy800, 'stroke-width': sw }),
    s('ellipse', { cx: 24, cy: 9, rx: 21, ry: 8, fill: '#ffffff', stroke: C.navy800, 'stroke-width': sw }));
const lockIcon = () =>
  s('svg', { width: 26, height: 30, viewBox: '0 0 26 30', 'aria-hidden': 'true' },
    s('path', { d: 'M7 13V9a6 6 0 0 1 12 0v4', fill: 'none', stroke: C.navy900, 'stroke-width': 3, 'stroke-linecap': 'round' }),
    s('rect', { x: 2, y: 13, width: 22, height: 16, rx: 3, fill: C.navy900 }),
    s('circle', { cx: 13, cy: 20.5, r: 2.5, fill: '#ffffff' }));
const envelope = (w = 30, hh = 22, sw = 2) =>
  s('svg', { width: w, height: hh, viewBox: '0 0 30 22', 'aria-hidden': 'true' },
    s('rect', { x: 1.5, y: 1.5, width: 27, height: 19, rx: 3, fill: C.sun500, stroke: C.navy900, 'stroke-width': sw }),
    s('path', { d: 'M3 4l12 9 12-9', fill: 'none', stroke: C.navy900, 'stroke-width': sw, 'stroke-linejoin': 'round' }));
const docIcon = () =>
  s('svg', { width: 36, height: 44, viewBox: '0 0 36 44', 'aria-hidden': 'true' },
    s('path', { d: 'M4 2h19l9 9v31H4z', fill: '#ffffff', stroke: C.navy800, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }),
    s('path', { d: 'M23 2v9h9', fill: 'none', stroke: C.navy800, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }),
    s('path', { d: 'M10 20h16M10 27h16M10 34h10', fill: 'none', stroke: C.navy800, 'stroke-width': 2.5, 'stroke-linecap': 'round' }));
const trayIcon = () =>
  s('svg', { width: 210, height: 108, viewBox: '0 0 210 108', 'aria-hidden': 'true' },
    s('path', { d: 'M6 14h198l-14 86H20z', fill: C.blue50, stroke: C.navy800, 'stroke-width': 3, 'stroke-linejoin': 'round' }),
    s('path', { d: 'M6 14h198', stroke: C.navy800, 'stroke-width': 6, 'stroke-linecap': 'round' }));

export async function build(tl) {
  ensureStyle();
  const S = tl.scene('s02', T0, SCENES.s02.end, { tone: 'paper' });
  const R = S.root;
  const world = h('div', { class: 's2-world' });
  const skel = h('div', { class: 's2-skel' });
  world.append(skel);
  R.append(world);

  /** keyframes on one property: [[t, v], ...] */
  const key = (el, prop, pairs, ease = 'out') => {
    for (const [t, v] of pairs) S.key(el, prop, t, v, ease);
    return el;
  };
  /** move an element's centre along a polyline from t0 for dur seconds, with an eased progress; it is only visible while it travels */
  const route = (el, pts, t0, dur, ease = 'inOut', { fadeIn = 0.1, fadeOut = 0.12 } = {}) => {
    const e = EASE[ease];
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const total = cum[cum.length - 1];
    const at = (d) => {
      let i = 1;
      while (i < cum.length - 1 && cum[i] < d) i++;
      const p = (d - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]);
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * p, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * p];
    };
    const n = Math.max(8, Math.ceil(dur * 30));
    for (let k = 0; k <= n; k++) {
      const u = k / n;
      const [x, y] = at(e(u) * total);
      S.key(el, 'x', t0 + u * dur, x, 'linear');
      S.key(el, 'y', t0 + u * dur, y, 'linear');
    }
    key(el, 'o', [[t0 - 0.001, 0], [t0 + fadeIn, 1], [t0 + dur - fadeOut, 1], [t0 + dur, 0]], 'linear');
    return el;
  };
  const packet = (parent, w = 30, hh = 22) => {
    const el = h('div', { class: 's2-pk', style: `width:${w}px;height:${hh}px;left:${-w / 2}px;top:${-hh / 2}px` }, envelope(w, hh));
    parent.append(el);
    return el;
  };
  const ringAround = (x, y, w, hh, pad = 6) => {
    const el = box('s2-ring', x - pad, y - pad, w + 2 * pad, hh + 2 * pad);
    skel.append(el);
    S.key(el, 'o', T0 - 1, 0, 'linear');
    return el;
  };
  const dimmed = []; // everything that recedes while a close-up is on and lights again at the end
  const recede = (el, to) => dimmed.push({ el, to });

  /* ------------------------------------------------------------------ the camera: opens large, steps back for the close-ups */
  const back = K.back, backEnd = K.back + 0.75;
  S.key(skel, 's', T0, 1.1, 'linear').key(skel, 's', back, 1.125, 'linear').key(skel, 's', backEnd, 1, 'inOut');
  S.key(skel, 'y', T0, BIG.y, 'linear').key(skel, 'y', back, BIG.y, 'linear').key(skel, 'y', backEnd, 0, 'inOut');
  /* the whole stage drifts in after the step back, and closes in as the last line is said: the eye is carried to the lit system */
  S.key(world, 's', backEnd, 1, 'linear').key(world, 's', K.lit - 0.15, 1.012, 'linear').key(world, 's', SCENES.s02.end, 1.035, 'inOut');

  /* ------------------------------------------------------------------ 1. thirteen services, one front door, a database each (S02.1) */
  const door = box('s2-door', X0, DOOR_Y, WS, DOOR_H);
  door.append(h('b', { text: 'One front door' }), h('span', { text: 'One entry for every browser and tablet' }));
  skel.append(door);
  S.rise(door, K.door, 0.3, -40);
  recede(door, DIM.bar);
  const doorRing = ringAround(X0, DOOR_Y, WS, DOOR_H);
  key(doorRing, 'o', [[K.doorRing - 0.05, 0], [K.doorRing + 0.2, 1], [K.doorRing + 0.8, 1], [K.doorRing + 1.05, 0]]);
  /* the door lights as it is named: a lighter navy sweeps across it from the left, under its words */
  const doorLit = h('div', { class: 's2-doorlit' });
  door.prepend(doorLit);
  key(doorLit, 'o', [[K.doorLit - 0.001, 0], [K.doorLit + 0.15, 1], [K.doorLit + 0.75, 1], [K.doorLit + 1.0, 0]]);
  S.key(doorLit, 'reveal', K.doorLit, 0, 'linear').key(doorLit, 'reveal', K.doorLit + 0.5, 1, 'inOut');

  const cardEls = {};
  const order = [];
  SERVICES.forEach(([label, row, col], i) => {
    const name = label.replace('\n', ' ');
    const x = colX(col);
    const y = row === 1 ? R1 : R2;
    const el = box('s2-card', x, y, CW, CH);
    const db = h('div', { class: 's2-db' }, dbIcon());
    const lock = h('div', { class: 's2-lock' }, lockIcon());
    db.append(lock);
    el.append(h('div', { class: 's2-name', text: label }), h('div', { class: 's2-num', text: String(i + 1).padStart(2, '0') }), db);
    skel.append(el);
    S.pop(el, K.card + i * 0.05, 0.32, 0.9);
    S.pop(db, K.db + i * 0.045, 0.3, 0.5);
    S.pop(lock, K.lock + i * 0.04, 0.26, 0.4);
    cardEls[name] = { el, db, x, y, cx: x + CW / 2, row, col, ring: ringAround(x, y, CW, CH) };
    order.push(name);
  });
  /* the count, in the one empty cell of the grid */
  const count = box('s2-count', X0, R2, CW, CH);
  const countNum = h('b', { text: '0' });
  count.append(countNum, h('span', { text: 'services, one database each' }));
  skel.append(count);
  counter(S, countNum, { to: 13, t0: K.card, t1: K.count, fmt: (n) => String(Math.round(n)), ease: 'linear' });

  /* "its own database": a ring around one cylinder and a label */
  const sc = cardEls.Scoring;
  const dbRing = ringAround(sc.x + CW - 14 - 48, sc.y + CH - 12 - 54, 48, 54, 7);
  const dbLead = box('s2-stub', sc.x + CW - 14 - 24 - 1.5, sc.y + CH - 4, 3, 30, `background:${C.sun500}`);
  const dbTag = box('s2-tag', sc.x + 56, sc.y + CH + 26);
  dbTag.textContent = 'Its own database';
  skel.append(dbLead, dbTag);
  for (const el of [dbRing, dbLead, dbTag]) key(el, 'o', [[K.dbTag - 0.001, 0], [K.dbTag + 0.2, 1], [K.dbTagEnd, 1], [K.dbTagEnd + 0.25, 0]]);

  /* ------------------------------------------------------------------ 2. walls between the databases; one shared rail of announcements (S02.2) */
  for (let k = 0; k < 6; k++) {
    const x = colX(k) + CW + GAP / 2 - 3;
    const yTop = DOOR_Y + DOOR_H;
    const yMid = RAIL_Y + RAIL_H + 13;
    const top = box('s2-wall', x, yTop, 6, RAIL_Y - 13 - yTop);
    const bot = box('s2-wall', x, yMid, 6, WALL_END - yMid);
    skel.append(top, bot);
    const t = K.wall + k * 0.05;
    for (const [el, d] of [[top, 0], [bot, 0.12]]) {
      key(el, 'sy', [[t + d, 0.001], [t + d + 0.35, 1]]);
      key(el, 'o', [[t + d - 0.001, 0], [t + d, 1]], 'linear');
      recede(el, DIM.wall);
    }
  }
  const rail = box('s2-rail', X0, RAIL_Y, WS, RAIL_H);
  skel.append(rail);
  S.key(rail, 'reveal', K.rail, 0, 'linear').key(rail, 'reveal', K.rail + 0.4, 1, 'inOut');
  recede(rail, DIM.bar);
  const pill = box('s2-pill', X0, RAIL_C - 22);
  pill.textContent = 'Announcements';
  skel.append(pill);
  S.fade(pill, K.rail + 0.05, 0.3);
  recede(pill, DIM.bar);
  const railRing = ringAround(X0, RAIL_Y, WS, RAIL_H, 7);
  key(railRing, 'o', [[K.send - 0.3, 0], [K.send - 0.05, 1], [K.back + 0.2, 1], [K.back + 0.5, 0], [K.leave - 0.1, 0], [K.leave + 0.15, 1], [K.hear, 1], [K.hear + 0.3, 0], [K.lit + 0.1, 0], [K.lit + 0.35, 1]]);

  for (let col = 1; col <= 6; col++) {
    const cx = colC(col);
    const up = box('s2-stub', cx - 1.5, R1 + CH, 3, RAIL_Y - (R1 + CH));
    const dn = box('s2-stub', cx - 1.5, RAIL_Y + RAIL_H, 3, R2 - (RAIL_Y + RAIL_H));
    skel.append(up, dn);
    for (const el of [up, dn]) {
      S.key(el, 'revealY', K.rail + 0.15 + col * 0.04, 0, 'linear').key(el, 'revealY', K.rail + 0.45 + col * 0.04, 1, 'out');
      recede(el, DIM.line);
    }
  }

  /* one announcement, "Application submitted", heard by three services */
  const legend = box('s2-legend', X0, R2, CW, CH);
  legend.append(h('i', {}, envelope(36, 26)), h('span', { text: 'Announcement:' }), h('b', { text: 'Application submitted' }));
  skel.append(legend);
  key(legend, 'o', [[K.send - 0.26, 0], [K.send - 0.05, 1], [K.back - 0.2, 1], [K.back + 0.05, 0]]);

  const app = cardEls.Applications;
  const pay = cardEls.Payments;
  const heard = [['Payments', K.send, K.land[0] - K.send], ['Lookup', K.send + 0.04, K.land[1] - K.send - 0.04], ['Audit trail', K.send + 0.08, K.land[2] - K.send - 0.08]];
  heard.forEach(([name, t0, dur], i) => {
    const c = cardEls[name];
    route(packet(skel), [[app.cx, R1 + CH], [app.cx, RAIL_C], [c.cx, RAIL_C], [c.cx, c.row === 1 ? R1 + CH : R2]], t0, dur, 'inOut');
    const land = K.land[i];
    const seq = [[land - 0.1, 0], [land + 0.1, 1], [K.back + 0.2, 1], [K.back + 0.5, 0]];
    if (name === 'Payments') seq.push([K.hear - 0.2, 0], [K.hear + 0.1, 1], [K.panel2End, 1], [K.panel2End + 0.25, 0]);
    key(c.ring, 'o', seq);
  });
  /* the saved announcement leaves Applications for Payments: the hand-off from the close-up of one to the close-up of the next */
  route(packet(skel), [[app.cx, R1 + CH], [app.cx, RAIL_C], [pay.cx, RAIL_C], [pay.cx, R1 + CH]], K.leave, K.hear - K.leave, 'inOut');
  key(app.ring, 'o', [[K.send - 0.2, 0], [K.send + 0.05, 1], [K.leave + 0.3, 1], [K.leave + 0.7, 0]]);
  key(cardEls['Admit cards'].ring, 'o', [[K.panel3, 0], [K.panel3 + 0.25, 1], [K.lit + 0.3, 1], [K.lit + 0.6, 0]]);

  /* ------------------------------------------------------------------ cards recede while a close-up is on: the one in focus stays lit; at the end everything lights */
  const lit = {
    Applications: [[back, 1], [K.leave + 0.3, 1], [K.leave + 0.75, DIM.card]],
    Payments: [[back, 1], [back + 0.45, DIM.card], [K.leave + 0.3, DIM.card], [K.leave + 0.75, 1], [K.panel2End, 1], [K.panel2End + 0.4, DIM.card]],
    'Admit cards': [[back, 1], [back + 0.45, DIM.card], [K.panel3, DIM.card], [K.panel3 + 0.4, 1]],
  };
  order.forEach((name, i) => {
    const seq = lit[name] ?? [[back, 1], [back + 0.45, DIM.card]];
    const last = seq[seq.length - 1][1];
    key(cardEls[name].el, 'o', [...seq, [K.lit + i * 0.035, last], [K.lit + i * 0.035 + 0.25, 1]], 'inOut');
  });
  for (const { el, to } of dimmed) key(el, 'o', [[back, 1], [back + 0.45, to], [K.lit, to], [K.lit + 0.3, 1]], 'inOut');
  /* the count and the legend share a cell: the count first, the legend while the announcement travels, the count (dimmed) after */
  key(count, 'o', [[K.card - 0.01, 0], [K.card + 0.1, 1], [K.send - 0.26, 1], [K.send - 0.05, 0], [back + 0.1, 0], [back + 0.4, DIM.card], [K.lit, DIM.card], [K.lit + 0.3, 1]], 'inOut');

  /* ------------------------------------------------------------------ the close-up panel under the skeleton */
  const panel = (title, tIn, tOut, { dbLabel = true } = {}) => {
    const P = card(S, { x: PANEL.x, y: PANEL.y, w: PANEL.w, h: PANEL.h, title, pad: false, parent: world });
    if (dbLabel) P.el.append(h('div', { class: 's2-headr' }, dbIcon(22, 25, 3), h('span', { class: 'lab', text: 'Its own database' })));
    S.rise(P.el, tIn, 0.35, 24);
    if (tOut) {
      key(P.el, 'o', [[tOut, 1], [tOut + 0.25, 0]], 'in');
      key(P.el, 'y', [[tOut, 0], [tOut + 0.25, 12]], 'in');
    }
    return P;
  };
  const rowOf = (parent, x, y, w, icon, title, sub, cls = '') => {
    const r = box(`s2-row ${cls}`, x, y, w);
    r.append(h('div', { class: 'ic' }, icon), h('div', { class: 't', text: title }), h('div', { class: 'u', text: sub }));
    parent.append(r);
    return r;
  };
  const tick = (parent, o) => {
    const b = bubble(S, parent, { color: C.green700, fill: C.green700, ...o });
    S.fade(b, o.t - 0.2, 0.15);
    return b;
  };
  const CY = 227;

  /* ---- 3. a record and its announcement, saved together (S02.3) */
  const P1 = panel('Applications', K.panel1, K.panel1End);
  const R_A = 127, R_B = 251, MID1 = (R_A + R_B + 100) / 2;
  const bar = h('div', { class: 's2-bar', style: 'left:40px;top:75px;width:700px', text: 'One action' });
  P1.el.append(bar);
  S.key(bar, 'reveal', K.bar, 0, 'linear').key(bar, 'reveal', K.bar + 0.3, 1, 'out');
  S.key(bar, 'o', K.bar - 0.001, 0, 'linear').key(bar, 'o', K.bar, 1, 'linear');
  const rowA = rowOf(P1.el, 40, R_A, 700, docIcon(), 'Record saved', 'The application');
  const rowB = rowOf(P1.el, 40, R_B, 700, envelope(44, 32, 2.5), 'Announcement saved', 'Application submitted');
  for (const row of [rowA, rowB]) {
    const agree = h('div', { style: `position:absolute;inset:0;border-radius:6px;background:${C.green100}` });
    row.prepend(agree);
    S.fade(agree, K.both - 0.32, 0.32);
  }
  S.slide(rowA, K.rowA, 0.3, -28);
  S.slide(rowB, K.rowB, 0.3, -28);
  const brace = s('svg', { width: 56, height: 224, viewBox: '0 0 56 224', style: `position:absolute;left:764px;top:${R_A}px;overflow:visible` });
  const bracePath = s('path', { d: 'M2 4Q28 4 28 34L28 90Q28 112 52 112Q28 112 28 134L28 190Q28 220 2 220', fill: 'none', stroke: C.navy800, 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  brace.append(bracePath);
  P1.el.append(brace);
  S.draw(bracePath, K.brace, 0.4, 'inOut');
  tick(P1.el, { x: 700 - 22 - 14, y: R_A + 34, d: 32, t: K.tickA, ring: 3 });
  tick(P1.el, { x: 700 - 22 - 14, y: R_B + 34, d: 32, t: K.tickB, ring: 3 });
  const slab = box('s2-slab', 836, MID1 - 92, 664, 184);
  P1.el.append(slab);
  S.key(slab, 'o', K.saved - 0.001, 0, 'linear').key(slab, 'o', K.saved + 0.08, 1, 'out');
  S.key(slab, 's', K.saved - 0.001, 1.08, 'linear').key(slab, 's', K.saved + 0.26, 1, 'out');
  const sBub = bubble(S, slab, { x: 30, y: 50, d: 84, t: K.saved + 0.12, color: C.greenOnNavy, fill: C.greenOnNavy, ring: 6 });
  S.fade(sBub, K.saved, 0.1);
  const sBig = h('div', { class: 'big', style: 'left:146px;top:38px', text: 'Saved together' });
  const sSub = h('div', { class: 'sub', style: 'left:148px;top:108px', text: 'Both kept, or neither.' });
  slab.append(sBig, sSub);
  S.rise(sBig, K.saved + 0.05, 0.3, 14);
  S.rise(sSub, K.both, 0.3, 12);

  /* ---- 4. the same announcement arrives twice: acted on once (S02.4) */
  const P2 = panel('Payments', K.panel2, K.panel2End);
  const laneSvg = s('svg', { width: 340, height: 40, viewBox: '0 0 340 40', style: `position:absolute;left:30px;top:${CY - 20}px;overflow:visible` });
  const lanePath = s('path', { d: 'M10 20H290', fill: 'none', stroke: C.navy800, 'stroke-width': 3, 'stroke-linecap': 'round' });
  const laneHead = s('path', { d: 'M278 9l13 11-13 11', fill: 'none', stroke: C.navy800, 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  laneSvg.append(lanePath, laneHead);
  const laneLab = h('div', { class: 'lab', style: `position:absolute;left:40px;top:${CY - 64}px`, text: 'Announcements' });
  P2.el.append(laneSvg, laneLab);
  S.draw(lanePath, K.lane, 0.3, 'inOut');
  S.fade(laneHead, K.lane + 0.2, 0.2);
  S.fade(laneLab, K.lane, 0.25);
  const ROW_X = 330, ROW_W = 870, INNER = ROW_W - 4;
  const tbl = box('s2-tbl', ROW_X, CY - 124, ROW_W, 252);
  const thead = box('s2-th', 0, 0, INNER, 48);
  thead.append(h('span', { style: 'left:24px', text: 'Message seen' }), h('span', { style: 'left:540px', text: 'What happened' }));
  const rowIcon = () => h('div', { class: 'ic' }, envelope(44, 32, 2.5));
  const tr1 = box('s2-tr', 0, 48, INNER);
  tr1.append(rowIcon(), h('div', { class: 't', text: 'Application submitted' }), h('div', { class: 'u', text: 'First arrival' }));
  const tr2 = box('s2-tr alt', 0, 148, INNER);
  tr2.append(rowIcon(), h('div', { class: 't', text: 'Application submitted' }), h('div', { class: 'u', text: 'The same message, again' }));
  tbl.append(tr1, tr2, thead);
  P2.el.append(tbl);
  S.fade(tbl, K.header, 0.2);
  S.key(thead, 'reveal', K.header, 0, 'linear').key(thead, 'reveal', K.header + 0.3, 1, 'out');
  S.slide(tr1, K.arrive1, 0.3, -16);
  S.slide(tr2, K.arrive2, 0.3, -16);
  route(packet(P2.el, 38, 28), [[50, CY], [ROW_X - 10, CY]], K.pk1, K.arrive1 - K.pk1, 'inOut', { fadeIn: 0.08, fadeOut: 0.1 });
  route(packet(P2.el, 38, 28), [[50, CY], [ROW_X - 10, CY]], K.pk2, K.arrive2 - K.pk2, 'inOut', { fadeIn: 0.08, fadeOut: 0.1 });
  tick(tr1, { x: 538, y: 30, d: 40, t: K.acted, ring: 4 });
  const acted = h('div', { class: 's2-ok', style: 'left:594px;top:40px', text: 'Acted on' });
  tr1.append(acted);
  S.fade(acted, K.acted, 0.2);
  const seen = box('s2-slab', 498, 154, 360, 88, `box-shadow:0 0 0 4px ${C.sun500}`);
  seen.append(h('div', { class: 'st', style: 'left:26px;top:14px', text: 'Seen already' }), h('div', { class: 'su', style: 'left:26px;top:54px', text: 'Ignored' }));
  tbl.append(seen);
  S.key(seen, 'o', K.stamp - 0.001, 0, 'linear').key(seen, 'o', K.stamp + 0.08, 1, 'out');
  S.key(seen, 's', K.stamp - 0.001, 1.14, 'linear').key(seen, 's', K.stamp + 0.24, 1, 'out');
  /* the two messages are the same: both rows take a saffron tint and a link joins them, until the first is acted on */
  for (const row of [tr1, tr2]) {
    const same = h('div', { style: `position:absolute;left:0;top:0;right:0;bottom:0;background:${C.sun100}` });
    row.prepend(same);
    key(same, 'o', [[K.match - 0.001, 0], [K.match + 0.4, 0.9], [K.acted - 0.05, 0.9], [K.acted + 0.15, 0]], 'linear');
  }
  const sameSvg = s('svg', { width: 20, height: 60, viewBox: '0 0 20 60', style: 'position:absolute;left:34px;top:118px;overflow:visible' });
  const samePath = s('path', { d: 'M10 2V58', fill: 'none', stroke: C.sun500, 'stroke-width': 4, 'stroke-linecap': 'round' });
  sameSvg.append(samePath);
  tbl.append(sameSvg);
  S.draw(samePath, K.match, 0.3, 'inOut');
  S.key(samePath, 'o', K.acted, 1, 'linear').key(samePath, 'o', K.acted + 0.2, 0, 'linear');
  /* the tally: two arrivals, one action */
  const N2 = 'position:absolute;font:800 104px/0.95 var(--sans);letter-spacing:-0.03em';
  const L2 = 'position:absolute;font:600 30px/1 var(--sans)';
  const arrivedNum = h('div', { style: `${N2};left:1236px;top:${CY - 118}px;color:var(--navy-900)`, text: '0' });
  const arrivedLab = h('div', { style: `${L2};left:1322px;top:${CY - 72}px;color:var(--ink-2)`, text: 'arrived' });
  const actedNum = h('div', { style: `${N2};left:1236px;top:${CY + 8}px;color:var(--green-700)`, text: '0' });
  const actedLab = h('div', { style: `${L2};left:1322px;top:${CY + 54}px;color:var(--green-700)`, text: 'acted on' });
  const fee = h('div', { style: `position:absolute;left:1460px;top:${CY + 32}px;width:64px;height:64px` }, art('fee', 64));
  const onceRing = box('s2-ring', 1222, CY + 2, 308, 112);
  P2.el.append(arrivedNum, arrivedLab, actedNum, actedLab, fee, onceRing);
  for (const el of [arrivedNum, arrivedLab, actedNum, actedLab]) S.rise(el, K.count0, 0.3, 12);
  S.pop(fee, K.acted, 0.3, 0.8);
  for (const [el, t] of [[arrivedNum, K.arrive1], [arrivedNum, K.arrive2], [actedNum, K.acted]]) S.key(el, 's', t - 0.001, 1.22, 'linear').key(el, 's', t + 0.24, 1, 'out');
  S.fn((t) => {
    const a = t >= K.arrive2 ? '2' : t >= K.arrive1 ? '1' : '0';
    if (arrivedNum.textContent !== a) arrivedNum.textContent = a;
    const b = t >= K.acted ? '1' : '0';
    if (actedNum.textContent !== b) actedNum.textContent = b;
  });
  key(onceRing, 'o', [[K.once - 0.001, 0], [K.once + 0.2, 1]]);

  /* ---- 5. slow work in the background: retried, then set aside after eight tries (S02.5) */
  const P3 = panel('Background work', K.panel3, null, { dbLabel: false });
  const TRK = 160;
  const waits = ['1 s', '5 s', '20 s', '60 s', '5 min', '5 min', '5 min'];
  const sx = [66];
  for (const g of [100, 120, 150, 180, 200, 200, 200]) sx.push(sx[sx.length - 1] + g);
  const trackSvg = s('svg', { width: 1300, height: 20, viewBox: '0 0 1300 20', style: `position:absolute;left:0;top:${TRK - 10}px;overflow:visible` });
  const trackPath = s('path', { d: `M${sx[0]} 10H1294`, fill: 'none', stroke: C.navy800, 'stroke-width': 3, 'stroke-linecap': 'round' });
  trackSvg.append(trackPath);
  P3.el.append(trackSvg);
  S.draw(trackPath, K.track, 0.4, 'inOut');
  const tTry = (k) => K.tries + k * K.tryStep;
  sx.forEach((x, k) => {
    const st = box('s2-st', x - 27, TRK - 27, 54, 54);
    st.textContent = String(k + 1);
    const bad = box('s2-st fail', x - 27, TRK - 27, 54, 54);
    bad.textContent = String(k + 1);
    P3.el.append(st, bad);
    S.pop(st, K.track + 0.1 + k * 0.04, 0.28, 0.7);
    key(bad, 'o', [[tTry(k) - 0.001, 0], [tTry(k), 1]], 'linear');
    if (k < waits.length) {
      const w = h('div', { class: 's2-wait', style: `left:${(x + sx[k + 1]) / 2}px;top:${TRK - 78}px`, text: waits[k] });
      P3.el.append(w);
      S.pop(w, tTry(k) + 0.03, 0.26, 0.85);
    }
  });
  const job = packet(P3.el, 40, 29);
  sx.forEach((x, k) => {
    S.key(job, 'x', tTry(k) - (k ? 0.22 : 0.28), k ? sx[k - 1] : sx[0] - 46, 'linear');
    S.key(job, 'x', tTry(k), x, 'inOut');
    S.key(job, 'y', tTry(k), TRK, 'linear');
  });
  const dropFrom = tTry(7) + 0.1;
  S.key(job, 'x', dropFrom, sx[7], 'linear').key(job, 'x', K.drop, 1401, 'inOut');
  S.key(job, 'y', dropFrom, TRK, 'linear').key(job, 'y', K.drop, 128, 'inOut');
  S.key(job, 's', dropFrom, 1, 'linear').key(job, 's', K.drop, 0.6, 'inOut');
  key(job, 'o', [[tTry(0) - 0.3, 0], [tTry(0) - 0.2, 1], [K.drop - 0.06, 1], [K.drop + 0.06, 0]], 'linear');
  const tray = h('div', { style: 'position:absolute;left:1296px;top:100px;width:210px;height:108px' }, trayIcon());
  const trayName = h('div', { style: 'position:absolute;left:1296px;top:132px;width:210px;text-align:center;font:700 30px/1 var(--sans);color:var(--navy-900)', text: 'Set aside' });
  const traySub = h('div', { style: 'position:absolute;left:1296px;top:170px;width:210px;text-align:center;font:500 24px/1 var(--sans);color:var(--ink-3)', text: 'after 8 tries' });
  const trayRing = box('s2-ring', 1290, 96, 222, 118);
  P3.el.append(tray, trayName, traySub, trayRing);
  S.slide(tray, K.tray, 0.3, 20);
  S.fade(trayName, K.tray + 0.1, 0.25);
  S.fade(traySub, K.tray + 0.15, 0.25);
  key(trayRing, 'o', [[K.drop - 0.05, 0], [K.drop + 0.1, 1]]);

  /* the queue: admit cards waiting their turn, worked off one at a time, and new work keeps arriving at the back */
  const LANE_X = 210, LANE_W = 1296, BULK = 288, FRONT = 1240, PITCH_T = 92, WAITING = 11;
  const laneB = box('s2-lane', LANE_X, BULK - 44, LANE_W);
  const tagB = h('span', { class: 'f-tag', style: `position:absolute;left:40px;top:${BULK - 19}px`, text: 'Waiting' });
  P3.el.append(laneB, tagB);
  S.fade(laneB, K.bulk, 0.25);
  S.fade(tagB, K.bulk, 0.25);
  for (let i = 0; i < WAITING + K.exit.length; i++) {
    const tk = h('div', { class: 's2-tk' }, art('hall', 84));
    P3.el.append(tk);
    const fresh = i >= WAITING; // arrives at the back after exit number `m`
    const m = i - WAITING;
    const pos = (n) => FRONT - PITCH_T * (i - n); // where card i stands after n cards have left
    const tIn = fresh ? K.exit[m] + 0.3 : K.bulk + 0.05 + i * 0.06;
    if (fresh) S.key(tk, 'x', tIn, pos(m + 1), 'linear');
    else S.key(tk, 'x', tIn, LANE_X + 40, 'linear').key(tk, 'x', tIn + 0.55 + i * 0.03, pos(0), 'out');
    S.key(tk, 'y', tIn, BULK, 'linear');
    key(tk, 'o', [[tIn - 0.001, 0], [tIn + 0.15, 1]], 'linear');
    K.exit.forEach((te, j) => {
      if (i === j) {
        S.key(tk, 'x', te, pos(j), 'linear').key(tk, 'x', te + 0.4, pos(j) + 150, 'in');
        key(tk, 'o', [[te + 0.05, 1], [te + 0.38, 0]], 'linear');
      } else if (i > j && (!fresh || j > m)) {
        S.key(tk, 'x', te + 0.05, pos(j), 'linear').key(tk, 'x', te + 0.45, pos(j + 1), 'out');
      }
    });
  }
}
