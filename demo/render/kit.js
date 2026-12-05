/* The film's shared building blocks. Scenes build their own compositions from these so that every part of the film looks like the same hand made it, and like the portal it shows.
   Nothing here touches the clock: every function either builds DOM once or registers keyframes / per-frame callbacks on a scene (S).
   Read ../DESIGN.md first: it says what the look is, and what it is not. */
import { EASE, clamp, h, lerp, s } from './engine.js';
import { emblem } from './scenes/parts.js';

export { emblem };
export { art, artTile, ART_KINDS } from './art.js';
/* ------------------------------------------------------------------ tokens (the portal's values, for scripts that need numbers; CSS has the same ones as variables) */
export const C = {
  navy950: '#081326', navy900: '#0d2144', navy800: '#13306a', navy700: '#1a418a', navy600: '#2455ad',
  blue500: '#3d74d6', blue300: '#9dbbee', blue100: '#e1ebfb', blue50: '#f0f5fd',
  sun700: '#b86d00', sun600: '#d98300', sun500: '#f2a21a', sun400: '#ffb83d', sun100: '#ffefcf',
  green700: '#17683b', green600: '#1e7d49', green100: '#dcf1e3', greenOnNavy: '#5fd3a0',
  red700: '#a5222b', red600: '#c22f39', red100: '#fbe3e5', redOnNavy: '#ff7a82',
  ink: '#16203a', ink2: '#44506b', ink3: '#5e6b85', ink4: '#8d97ad',
  line: '#d3dae7', line2: '#e6ebf3', bg: '#f3f6fb', bgStrip: '#e7ecf4', paper: '#ffffff',
  onNavy: '#ffffff', onNavy2: '#d6e1f8', onNavy3: '#9fb1d6',
};
/** the canvas: 1920 x 1080. Content lives inside a safe area:
 *  SAFE       under the masthead and the journey header (scenes b01 to b10)
 *  SAFE_FULL  under the masthead only (the other scenes)
 *  Scenes that switch the masthead off (`chrome: false`: the title and the close) own the whole canvas inside a 96 px margin. */
export const W = 1920;
export const H = 1080;
export const SAFE = { x: 96, y: 196, w: 1728, h: 828 };
export const SAFE_FULL = { x: 96, y: 108, w: 1728, h: 916 };

/* ------------------------------------------------------------------ the masthead: the portal's header as a persistent frame, and the film's progress as its saffron rule
   (the Timeline calls this for every scene whose `chrome` is not false; it lives in the scene's background, so a push between beats leaves it in place) */
export function decorate(S) {
  if (!S.tone || S.opts.chrome === false) return;
  const dark = S.tone === 'ink' || S.tone === 'deep';
  const film = S.tl.film ?? {};
  const edges = film.edges ?? [0, S.tl.duration || 1];
  const parts = film.parts ?? [];
  const part = h('div', { class: 'mast-part' });
  const rule = h('div', { class: 'mast-rule' });
  const segs = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const seg = h('div', { class: 'seg', style: `flex:${edges[i + 1] - edges[i]};background:${dark ? 'rgba(255,255,255,0.16)' : C.line}` }, h('i'));
    rule.append(seg);
    segs.push({ fill: seg.firstChild, a: edges[i], b: edges[i + 1] });
  }
  S.bg.append(
    h('div', { class: 'mast' }, emblem(46, { ink: dark ? '#ffffff' : C.navy900, accent: C.sun500, paper: dark ? 'none' : '#ffffff' }), h('span', { class: 'mast-name', text: 'ParikshaHub' }), h('span', { class: 'mast-org', text: 'Saptagiri State Recruitment Board' }), part, rule),
  );
  let label = null;
  S.fn((t, raw) => {
    const now = raw ?? t;
    for (const g of segs) g.fill.style.width = `${(clamp((now - g.a) / (g.b - g.a)) * 100).toFixed(3)}%`;
    let cur = '';
    for (const p of parts) if (now >= p.t - 1e-6) cur = p.label;
    if (cur !== label) {
      label = cur;
      part.textContent = cur;
    }
  });
}

/* ------------------------------------------------------------------ footage windows */
/** A window onto footage: a navy title bar with the page's name (plain words), a "real screen" tag, and a Pane inside it. Returns { frame, pane, bar, titleEl, tagEl }. */
export function frameWindow(S, { x, y, w, h: height, title = '', tag = 'Real screen', bar = 52, parent }) {
  const frame = h('div', { class: 'fw', style: `left:${x}px;top:${y}px;width:${w}px;height:${height}px` });
  const titleEl = h('span', { class: 'fw-title', text: title });
  const tagEl = tag ? h('span', { class: 'fw-tag', text: tag }) : null;
  frame.append(h('div', { class: 'fw-bar', style: `height:${bar}px` }, titleEl, tagEl));
  (parent ?? S.root).append(frame);
  const pane = S.pane({ parent: frame, w, h: height - bar, x: 0, y: bar });
  return { frame, pane, bar, titleEl, tagEl };
}

/** A tablet with a Pane for its screen. */
export function tabletFrame(S, { x, y, w, h: height, bezel = 22 }) {
  const frame = h('div', { class: 'tablet', style: `left:${x}px;top:${y}px;width:${w}px;height:${height}px` }, h('i'));
  S.root.append(frame);
  const pane = S.pane({ parent: frame, w: w - 2 * bezel, h: height - 2 * bezel - 6, x: bezel, y: bezel + 6, radius: 22 });
  return { frame, pane };
}

/* ------------------------------------------------------------------ annotations on footage */
/**
 * An outline (and an optional label) that sits on an element of the footage and follows it as the camera moves: the portal's saffron focus ring.
 *   rect   the element's rectangle in the source frame's pixels (2560 x 1440 for a page recorded at 1280 x 720), or `mark` = shot.mark('name')
 *   t0,t1  when it is on: it closes in on the element at t0 and lets go at t1
 *   label  short, plain words (the label is the point of the annotation)
 *   tone   'saffron' | 'green' | 'red' | 'navy'; side: 'top' | 'bottom'; align: 'left' | 'right'; dim: darken everything else while it is on
 * A mark is where the element was when it was recorded: check on a still that the page has not scrolled since.
 */
export function callout(S, pane, o) {
  const { t0, t1, label = '', tone = 'saffron', pad = 14, side = 'top', align = 'left', dim = false, size = 30 } = o;
  const rect = o.rect ?? o.mark.rect;
  const el = h('div', { class: `co ${tone}${side === 'bottom' ? ' below' : ''}${align === 'right' ? ' right' : ''}` });
  const box = h('div', { class: 'co-box' });
  if (label) box.append(h('div', { class: 'co-tag', style: `font-size:${size}px`, text: label }));
  el.append(box);
  pane.el.append(el);
  el.style.display = 'none';
  S.fn((t) => {
    if (t < t0 - 0.02 || t > t1 + 0.5 || !pane.plays.length) {
      if (el.style.display !== 'none') el.style.display = 'none';
      return;
    }
    el.style.display = 'block';
    const r = pane.project(t, rect);
    const p = EASE.out(clamp((t - t0) / 0.3));
    const q = EASE.in(clamp((t - t1) / 0.25));
    const a = p * (1 - q);
    const g = pad + (1 - p) * 26;
    el.style.opacity = a.toFixed(3);
    box.style.left = `${(r.x - g).toFixed(1)}px`;
    box.style.top = `${(r.y - g).toFixed(1)}px`;
    box.style.width = `${(r.w + 2 * g).toFixed(1)}px`;
    box.style.height = `${(r.h + 2 * g).toFixed(1)}px`;
    box.style.boxShadow = dim ? `0 0 0 3000px rgba(8,19,38,${(0.46 * a).toFixed(3)})` : 'none';
  });
  return el;
}

/* ------------------------------------------------------------------ page heads, verdicts, answer-sheet bubbles */
/**
 * The film's page head, the same grammar as every page of the portal: a saffron-barred kicker, a bold title, and the saffron rule that draws itself under it.
 *   kicker  the small line above ("02 · One candidate")      title  the headline (the words rise out of a mask)
 *   x, y    top-left of the kicker                           size   title font size in px (default 84)      lines  how many lines the title takes (it sets where the rule goes)
 *   w       the title's width                                t0     when it starts
 * Returns { kicker, title, rule, bottom }: `bottom` is the y under the rule, for placing what follows.
 */
export function head(S, { kicker, title, x = 96, y = 120, w = 1000, size = 84, lines = 1, t0 = 0.2, rule = true, parent }) {
  const p = parent ?? S.root;
  const k = kicker ? h('div', { class: 'kicker abs', style: `left:${x}px;top:${y}px`, text: kicker }) : null;
  const ty = y + (kicker ? 60 : 0);
  const t = h('div', { class: 'h1 abs', style: `left:${x}px;top:${ty}px;width:${w}px;font-size:${size}px` });
  const ry = ty + Math.round(lines * size * 1.04) + 26;
  const r = rule ? h('div', { class: 'head-rule abs', style: `left:${x}px;top:${ry}px;width:0` }) : null;
  p.append(...[k, t, r].filter(Boolean));
  if (k) {
    S.fade(k, t0, 0.3);
    S.key(k, 'x', t0, -18, 'linear').key(k, 'x', t0 + 0.35, 0, 'out');
  }
  revealWords(S, t, title, t0 + 0.06, { size, stagger: 0.045 });
  if (r) S.key(r, 'w', t0 + 0.3, 0, 'linear').key(r, 'w', t0 + 0.75, 120, 'out');
  return { kicker: k, title: t, rule: r, bottom: ry + 8 };
}

/** A verdict that lands at `t`: the portal's status banner at film scale (VALID, SEALED, SELECTED). A short settle, no bounce. `size` is the font size in px; `sub` a small line under the word. */
export function stamp(S, { text, sub, x, y, tone = 'green', size = 72, t, dur = 0.24, parent }) {
  const el = h('div', { class: `f-status ${tone}`, style: `left:${x}px;top:${y}px;font-size:${size}px` }, text, sub ? h('small', { text: sub }) : null);
  (parent ?? S.root).append(el);
  S.key(el, 'o', t - 0.001, 0, 'linear').key(el, 'o', t + 0.08, 1, 'out');
  S.key(el, 's', t - 0.001, 1.14, 'linear').key(el, 's', t + dur, 1, 'out');
  return el;
}
export const status = stamp;

/** An answer-sheet bubble: a ring, and a dot that fills it at `t` (leave `t` out for an empty one). The film's tick: a rule that holds is a bubble filled in. */
export function bubble(S, parent, { x, y, d = 34, t = null, color = 'currentColor', fill = 'currentColor', ring = 3 }) {
  const el = h('div', { class: 'bub', style: `left:${x}px;top:${y}px;width:${d}px;height:${d}px;border:${ring}px solid ${color}` });
  const dot = h('i', { style: `background:${fill}` });
  el.append(dot);
  parent.append(el);
  if (t !== null) S.key(dot, 's', t, 0, 'linear').key(dot, 's', t + 0.18, 1, 'out');
  return el;
}

/**
 * The home page's answer-sheet backdrop, at any size: timing marks down the right edge and numbered questions with A to D bubbles, one filled in saffron per row.
 * It is a navy-scene backdrop (pale lines on navy). With `t0` the filled bubbles appear one after another, `every` seconds apart (blocks left to right, rows top to bottom).
 * Returns the svg. Put it at x, y, w, h (the drawing is 640 x 520 and scales to fit, anchored to the right).
 */
export function omrField(S, parent, { x = 0, y = 0, w = 1100, h: height = 892, rows = 15, blocks = 3, t0 = null, every = 0.1, strong = false } = {}) {
  const fill = (r, b) => (r * 7 + b * 3 + (r % 3) * 5) % 4;
  const g = [];
  const marks = s('g', { class: 'omr-marks' });
  for (let i = 0; i < rows * 2; i++) marks.append(s('rect', { x: 612, y: 14 + i * 16.6, width: 18, height: 7 }));
  g.push(marks);
  let n = 0;
  for (let b = 0; b < blocks; b++) {
    const block = s('g', { transform: `translate(${24 + b * 190} 0)` });
    for (let r = 0; r < rows; r++) {
      const row = s('g', { transform: `translate(0 ${34 + r * 33})` });
      row.append(s('text', { class: 'omr-n', x: 0, y: 5, 'font-size': 12, text: String(1 + r + b * rows).padStart(2, '0') }));
      for (let c = 0; c < 4; c++) {
        const cx = 42 + c * 34;
        row.append(s('circle', { class: 'omr-b', cx, cy: 0, r: 10 }));
        if (fill(r, b) === c) {
          const on = s('circle', { class: `omr-on${strong ? ' strong' : ''}`, cx, cy: 0, r: 10 });
          row.append(on);
          if (t0 !== null) {
            const at = t0 + n * every;
            S.key(on, 'o', at - 0.001, 0, 'linear').key(on, 'o', at + 0.16, 1, 'out');
          }
          n++;
        }
        row.append(s('text', { class: 'omr-l', x: cx, y: 3.6, 'font-size': 10, 'text-anchor': 'middle', text: 'ABCD'[c] }));
      }
      block.append(row);
    }
    g.push(block);
  }
  const svg = s('svg', { class: 'omr', viewBox: '0 0 640 520', preserveAspectRatio: 'xMaxYMid meet', style: `left:${x}px;top:${y}px;width:${w}px;height:${height}px`, 'aria-hidden': 'true' }, ...g);
  parent.append(svg);
  return svg;
}

/* ------------------------------------------------------------------ the portal's components, built for you (position them with x, y, w; they are absolutely placed) */
/** a card: white, hairline border, a head with a title (and an optional small label on the right). Returns { el, head, body }; put your content in `body` (or `el` for a headless card). */
export function card(S, { x, y, w, h: height, title, label, dark = false, parent, pad = true }) {
  const el = h('div', { class: `f-card${dark ? ' dark' : ''}`, style: `left:${x}px;top:${y}px;width:${w}px;${height ? `height:${height}px` : ''}` });
  const hd = title ? h('div', { class: 'f-card-head' }, h('span', { text: title }), label ? h('span', { class: 'lab', text: label }) : null) : null;
  const body = h('div', { class: pad ? 'f-card-body' : '' });
  el.append(...[hd, body].filter(Boolean));
  (parent ?? S.root).append(el);
  return { el, head: hd, body };
}

/** a tag: the portal's uppercase status tag. cls: '' | 'doing' | 'todo' | 'now' | 'ok' | 'warn' | 'bad' | 'navy' */
export const tag = (text, cls = '') => h('span', { class: `f-tag ${cls}`, text });

/** a table drawn as the portal draws them: columns = ['Name', ...]; rows = [['a', 'b'], ...]; right = indexes of right-aligned (numeric) columns */
export function table(columns, rows, { x = 0, y = 0, w, right = [], parent, S } = {}) {
  const t = h('table', { class: 'f-dt', style: `left:${x}px;top:${y}px;${w ? `width:${w}px` : ''}` });
  t.append(h('thead', {}, h('tr', {}, ...columns.map((c, i) => h('th', { class: right.includes(i) ? 'r' : '', text: c })))));
  t.append(h('tbody', {}, ...rows.map((r) => h('tr', {}, ...r.map((c, i) => h('td', { class: right.includes(i) ? 'r' : '', text: String(c) }))))));
  (parent ?? S?.root)?.append(t);
  return t;
}

/** a definition list drawn as the portal draws them: rows = [['Roll number', 'SG26000001'], ...] */
export function kv(rows, { x = 0, y = 0, w, parent, S } = {}) {
  const d = h('dl', { class: 'f-kv', style: `left:${x}px;top:${y}px;${w ? `width:${w}px` : ''}` });
  for (const [k, v] of rows) d.append(h('dt', { text: k }), h('dd', { text: v }));
  (parent ?? S?.root)?.append(d);
  return d;
}

/** the portal's timeline: items = [{ when, what, more, now, bad }] */
export function timeline(items, { x = 0, y = 0, w, parent, S } = {}) {
  const ul = h('ul', { class: 'f-tl', style: `left:${x}px;top:${y}px;${w ? `width:${w}px` : ''}` });
  for (const it of items) ul.append(h('li', { class: `${it.now ? 'now' : ''} ${it.bad ? 'bad' : ''}` }, h('div', { class: 'when', text: it.when }), h('div', { class: 'what', text: it.what }), it.more ? h('div', { class: 'when', text: it.more }) : null));
  (parent ?? S?.root)?.append(ul);
  return ul;
}

/* ------------------------------------------------------------------ numbers and type in motion */
/** A number that counts up (or down) between t0 and t1 and stays. `fmt` turns the value into text. */
export function counter(S, el, { from = 0, to, t0, t1, fmt = (n) => Math.round(n).toLocaleString('en-US'), ease = 'out' }) {
  let last = null;
  const e = EASE[ease] ?? EASE.out;
  S.fn((t) => {
    const v = fmt(lerp(from, to, e(clamp((t - t0) / Math.max(1e-6, t1 - t0)))));
    if (v !== last) {
      last = v;
      el.textContent = v;
    }
  });
}

/** Text that is typed, one character at a time, from t0 (cps characters a second), with an optional caret that stays while typing. */
export function typeIn(S, el, text, t0, cps = 28, { caret = false } = {}) {
  let last = null;
  S.fn((t) => {
    const n = clamp(Math.floor((t - t0) * cps), 0, text.length);
    const done = n >= text.length;
    const v = text.slice(0, n) + (caret && !done && t >= t0 ? '\u258d' : '');
    if (v !== last) {
      last = v;
      el.textContent = v;
    }
  });
}

/** A line of text whose words rise out of a mask one after another. `size` is the font size in px (it sets how far a word travels). Returns the word elements. */
export function revealWords(S, el, text, t0, { stagger = 0.045, dur = 0.42, size = 60 } = {}) {
  el.textContent = '';
  const parts = text.split(' ');
  const inner = parts.map((w, i) => {
    const wi = h('span', { class: 'wi', text: w });
    el.append(h('span', { class: 'wm' }, wi));
    if (i < parts.length - 1) el.append(' ');
    return wi;
  });
  inner.forEach((wi, i) => {
    const t = t0 + i * stagger;
    S.key(wi, 'y', t, size * 1.15, 'linear').key(wi, 'y', t + dur, 0, 'out');
  });
  return inner;
}

/**
 * A big figure with its caption; the number counts up to `value`. Returns { group, num }. Positions are in the scene's pixels.
 * `card: true` puts it in the portal's stat tile (white, hairline); without it the figure stands free on the scene.
 */
export function stat(S, { x, y, w = 420, value, label, size = 128, t0, t1 = t0 + 1.0, fmt, prefix = '', suffix = '', tone = '', card: boxed = false, dark = false }) {
  const first = `${prefix}${typeof value === 'number' ? '0' : value}${suffix}`;
  const num = h('div', boxed ? { class: 'v', style: `font-size:${size}px`, text: first } : { class: 'num', style: `font-size:${size}px;white-space:nowrap`, text: first });
  const cap = boxed ? h('div', { class: 'k', text: label }) : h('div', { class: 'lab', style: 'margin-top:14px;line-height:1.25', text: label });
  const group = h('div', { class: boxed ? `f-stat ${tone}${dark ? ' dark' : ''}` : `abs ${tone}`, style: `left:${x}px;top:${y}px;width:${w}px` }, num, cap);
  S.root.append(group);
  S.rise(group, t0, 0.42, 20);
  if (typeof value === 'number') counter(S, num, { to: value, t0, t1, fmt: (n) => `${prefix}${(fmt ?? ((v) => Math.round(v).toLocaleString('en-US')))(n)}${suffix}` });
  return { group, num };
}

/** pill: a rounded-rectangle chip in the film's style (e-mail addresses, roll numbers). cls: '' | 'mono' | 'saffron' | 'navy' */
export const pill = (text, cls = '') => h('span', { class: `pill ${cls}`, text });
