/* Deterministic timeline engine for the demo video (1920x1080, 30 fps).
   Everything on screen is a pure function of the video time t. seek(t) can be called in any order, by any number of workers, and gives the same
   pixels: no CSS transitions, no requestAnimationFrame, no Date. Footage is a sequence of recorded frames looked up by time. */

export const W = 1920;
export const H = 1080;
export const FPS = 30;

export const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, p) => a + (b - a) * p;

/* ------------------------------------------------------------------ easing */
function bezier(x1, y1, x2, y2) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (t) => ((ax * t + bx) * t + cx) * t;
  const sy = (t) => ((ay * t + by) * t + cy) * t;
  const dx = (t) => (3 * ax * t + 2 * bx) * t + cx;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 8; i++) {
      const e = sx(t) - x;
      if (Math.abs(e) < 1e-6) return sy(t);
      const d = dx(t);
      if (Math.abs(d) < 1e-6) break;
      t -= e / d;
    }
    let lo = 0, hi = 1;
    t = x;
    for (let i = 0; i < 40; i++) {
      const e = sx(t);
      if (Math.abs(e - x) < 1e-6) break;
      if (x > e) lo = t; else hi = t;
      t = (hi - lo) / 2 + lo;
    }
    return sy(t);
  };
}
/* the app's own curve is `out`; nothing bounces or overshoots */
export const EASE = {
  linear: (p) => p,
  out: bezier(0.22, 0.8, 0.28, 1),
  in: bezier(0.55, 0, 0.9, 0.5),
  inOut: bezier(0.65, 0, 0.35, 1),
  soft: bezier(0.4, 0, 0.2, 1),
  step: (p) => (p >= 1 ? 1 : 0),
  /** a short overshoot, for a stamp landing: the only easing in the film that goes past its target */
  pop: bezier(0.2, 1.45, 0.4, 1),
  /** accelerates, then stops hard (a wipe, a slam) */
  snap: bezier(0.7, 0, 0.2, 1),
};

/* ------------------------------------------------------------------ seeded random: a scene may scatter things, but the same way on every frame and every worker */
export function rand(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------ DOM helpers */
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid !== undefined && kid !== null && kid !== false) el.append(kid);
  return el;
}
const SVG_NS = 'http://www.w3.org/2000/svg';
export function s(tag, props = {}, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid !== undefined && kid !== null && kid !== false) el.append(kid);
  return el;
}

/* ------------------------------------------------------------------ element state, written once per frame */
const STATE = new WeakMap();
const BASE = { x: 0, y: 0, s: 1, sx: 1, sy: 1, r: 0, o: 1, blur: 0, reveal: 1, revealY: 1, dash: 0, w: null, h: null };
function stateOf(el) {
  let st = STATE.get(el);
  if (!st) {
    st = { ...BASE, last: '' };
    STATE.set(el, st);
  }
  return st;
}
const PATH_LENGTH = new WeakMap();
function flush(el, st) {
  const t = `translate(${st.x.toFixed(2)}px,${st.y.toFixed(2)}px) rotate(${st.r.toFixed(3)}deg) scale(${(st.s * st.sx).toFixed(4)},${(st.s * st.sy).toFixed(4)})`;
  const clip = st.reveal < 1 || st.revealY < 1 ? `inset(0 ${((1 - st.reveal) * 100).toFixed(2)}% ${((1 - st.revealY) * 100).toFixed(2)}% 0)` : 'none';
  const sig = `${t}|${st.o.toFixed(4)}|${st.blur.toFixed(2)}|${clip}|${st.dash.toFixed(4)}|${st.w}|${st.h}`;
  if (sig === st.last) return;
  st.last = sig;
  el.style.transform = t;
  el.style.opacity = st.o.toFixed(4);
  el.style.filter = st.blur > 0.01 ? `blur(${st.blur.toFixed(2)}px)` : 'none';
  el.style.clipPath = clip;
  if (st.w !== null) el.style.width = `${st.w.toFixed(2)}px`;
  if (st.h !== null) el.style.height = `${st.h.toFixed(2)}px`;
  if (el instanceof SVGGeometryElement) {
    let len = PATH_LENGTH.get(el);
    if (len === undefined) {
      len = el.getTotalLength();
      PATH_LENGTH.set(el, len);
      el.style.strokeDasharray = `${len} ${len}`;
    }
    el.style.strokeDashoffset = `${(len * st.dash).toFixed(2)}`;
  }
}

/* ------------------------------------------------------------------ tracks: keyframes per element property */
class Track {
  constructor(target, prop) {
    this.target = target;
    this.prop = prop;
    this.keys = [];
    this.sorted = true;
  }
  add(t, v, e) {
    this.keys.push({ t, v, e: EASE[e] ?? EASE.out });
    this.sorted = false;
  }
  value(t) {
    if (!this.sorted) {
      this.keys.sort((a, b) => a.t - b.t);
      this.sorted = true;
    }
    const k = this.keys;
    const n = k.length;
    if (t <= k[0].t) return k[0].v;
    if (t >= k[n - 1].t) return k[n - 1].v;
    let i = 0;
    for (let lo = 0, hi = n - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (k[mid].t <= t) {
        i = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const a = k[i], b = k[i + 1];
    return a.v + (b.v - a.v) * b.e((t - a.t) / (b.t - a.t));
  }
}

/* ------------------------------------------------------------------ footage: recorded frame sequences */
const SHOTS = new Map();
export async function loadShot(name) {
  if (SHOTS.has(name)) return SHOTS.get(name);
  const res = await fetch(`/footage/${name}/shot.json`);
  if (!res.ok) throw new Error(`no footage "${name}" (${res.status})`);
  const m = await res.json();
  const shot = {
    name,
    width: m.width,
    height: m.height,
    duration: m.durationMs / 1000,
    times: m.frames.map((f) => f[0]),
    files: m.frames.map((f) => f[1]),
    marks: m.marks ?? [],
    epoch: m.startEpochMs,
    mark(label, which = 0) {
      const all = this.marks.filter((x) => x.name === label);
      if (!all.length) throw new Error(`footage ${name} has no mark "${label}"`);
      return all[Math.min(which, all.length - 1)];
    },
    /** index of the last frame at or before `sec` */
    at(sec) {
      const ms = sec * 1000;
      const ts = this.times;
      if (ms <= ts[0]) return 0;
      let lo = 0, hi = ts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (ts[mid] <= ms) lo = mid; else hi = mid - 1;
      }
      return lo;
    },
    url(i) {
      return `/footage/${name}/frames/${this.files[i]}`;
    },
  };
  SHOTS.set(name, shot);
  return shot;
}

/** A window onto footage with an animated camera. Source pixels are the recorded frame's own pixels (2560x1440 for a 1280x720 page). */
export class Pane {
  constructor(parent, { w, h: height, radius = 0, bg = '#eef2f8', x = 0, y = 0 }) {
    this.w = w;
    this.h = height;
    this.img = makeImg();
    this.el = h('div', { class: 'pane', style: `width:${w}px;height:${height}px;left:${x}px;top:${y}px;border-radius:${radius}px;background:${bg}` }, this.img);
    parent.append(this.el);
    this.plays = [];
    this.cams = [];
    this.current = -1;
    this.currentShot = null;
    this.lastFrame = { shot: null, i: -1 };
  }
  /** from video time `at` until `until`, show `shot` starting at its second `from`, at `speed` */
  play(shot, { at, until = Infinity, from = 0, speed = 1 }) {
    this.plays.push({ shot, at, until, from, speed });
    this.plays.sort((a, b) => a.at - b.at);
    return this;
  }
  /** camera keyframes: [t, { cx, cy, z }, ease] in source pixels; z = 1 fits the whole frame in the pane, 2 is twice as close */
  camera(t, view, ease = 'inOut') {
    this.cams.push({ t, view, ease: EASE[ease] ?? EASE.inOut });
    this.cams.sort((a, b) => a.t - b.t);
    return this;
  }
  /** a view that frames a rectangle of the source (pixels), with some air around it */
  view(rect, air = 1.12) {
    const first = this.plays[0]?.shot;
    const sw = first?.width ?? 2560, sh = first?.height ?? 1440;
    const fit = Math.min(this.w / sw, this.h / sh);
    const need = Math.min(this.w / (rect.w * air), this.h / (rect.h * air));
    return { cx: rect.x + rect.w / 2, cy: rect.y + rect.h / 2, z: need / fit };
  }
  /** a view that fills the pane with the frame (no bars), centred on a point of the source (default: the middle); the camera never shows beyond the recorded frame */
  cover(fx = null, fy = null) {
    const first = this.plays[0]?.shot;
    const sw = first?.width ?? 2560, sh = first?.height ?? 1440;
    const fit = Math.min(this.w / sw, this.h / sh);
    const need = Math.max(this.w / sw, this.h / sh);
    return { cx: fx ?? sw / 2, cy: fy ?? sh / 2, z: need / fit };
  }
  camAt(t) {
    const c = this.cams;
    if (!c.length) return { cx: null, cy: null, z: 1 };
    if (t <= c[0].t) return c[0].view;
    if (t >= c[c.length - 1].t) return c[c.length - 1].view;
    let i = 0;
    while (i < c.length - 2 && c[i + 1].t <= t) i++;
    const a = c[i], b = c[i + 1];
    const p = b.ease((t - a.t) / (b.t - a.t));
    const za = Math.log(a.view.z), zb = Math.log(b.view.z);
    return { cx: lerp(a.view.cx, b.view.cx, p), cy: lerp(a.view.cy, b.view.cy, p), z: Math.exp(lerp(za, zb, p)) };
  }
  playAt(t) {
    let hit = null;
    for (const p of this.plays) if (p.at <= t && t < p.until) hit = p;
    return hit;
  }
  /** where the source sits in the pane at time t: scale and offset, with the camera kept inside the recorded frame */
  place(t, shot) {
    const sw = shot.width, sh = shot.height;
    const cam = this.camAt(t);
    const fit = Math.min(this.w / sw, this.h / sh);
    const sc = fit * cam.z;
    let cx = cam.cx ?? sw / 2, cy = cam.cy ?? sh / 2;
    const halfW = this.w / 2 / sc, halfH = this.h / 2 / sc;
    cx = halfW * 2 >= sw ? sw / 2 : Math.min(sw - halfW, Math.max(halfW, cx));
    cy = halfH * 2 >= sh ? sh / 2 : Math.min(sh - halfH, Math.max(halfH, cy));
    return { sc, cx, cy, tx: this.w / 2 - cx * sc, ty: this.h / 2 - cy * sc };
  }
  /** source rectangle -> pane pixels at time t (to anchor callouts to the footage as the camera moves) */
  project(t, rect) {
    const play = this.playAt(t) ?? this.plays[0];
    const p = this.place(t, play.shot);
    return { x: p.tx + rect.x * p.sc, y: p.ty + rect.y * p.sc, w: rect.w * p.sc, h: rect.h * p.sc, scale: p.sc };
  }
  async update(t) {
    const play = this.playAt(t);
    if (!play) {
      this.el.style.visibility = 'hidden';
      return;
    }
    this.el.style.visibility = 'visible';
    const shot = play.shot;
    const src = Math.max(0, play.from + (t - play.at) * play.speed);
    const i = shot.at(src);
    if (this.lastFrame.shot !== shot || this.lastFrame.i !== i) {
      this.img.src = shot.url(i);
      this.lastFrame = { shot, i };
      await this.img.decode().catch(() => undefined);
    }
    const sw = shot.width, sh = shot.height;
    const p = this.place(t, shot);
    this.img.style.width = `${sw}px`;
    this.img.style.height = `${sh}px`;
    this.img.style.transform = `translate(${p.tx.toFixed(2)}px,${p.ty.toFixed(2)}px) scale(${p.sc.toFixed(5)})`;
  }
}
const makeImg = () => {
  const img = document.createElement('img');
  img.className = 'cam';
  img.decoding = 'sync';
  return img;
};

/* ------------------------------------------------------------------ scenes and the timeline
   A scene is  wrap > bg + root.  `bg` is the paper or ink with the film's recurring marks (the Timeline's `decorate` hook fills it); `root` is where a scene puts
   its content. The engine animates `wrap` (wipes, fades) and `root` (pushes) at the boundaries between scenes: a scene must never key them itself. */
export class Scene {
  constructor(tl, id, start, end, opts = {}) {
    this.tl = tl;
    this.id = id;
    this.start = start;
    this.end = end;
    this.opts = opts;
    this.tone = opts.tone === undefined ? 'paper' : opts.tone;
    this.wrap = h('div', { class: `swrap${this.tone ? ` tone-${this.tone}` : ''}`, 'data-scene': id });
    this.bg = h('div', { class: 'sbg' });
    this.root = h('section', { class: `scene scene-${id}`, 'data-scene': id });
    this.wrap.append(this.bg, this.root);
    tl.stage.insertBefore(this.wrap, tl.overlay);
    this.tracks = new Map();
    this.fns = [];
    this.panes = [];
    this.enter = null;
    this.pre = 0;
    this.post = 0;
    tl.decorate?.(this);
  }
  /** time relative to the start of the scene */
  t(rel) {
    return this.start + rel;
  }
  /** add one keyframe. `prop` is x, y, s, sx, sy, r, o (opacity), blur, reveal, revealY, dash, w, h */
  key(el, prop, t, v, ease = 'out') {
    if (el === this.root || el === this.wrap) throw new Error(`scene ${this.id}: the scene's own layers belong to the engine (transitions); animate an element inside it`);
    const id = prop;
    let perEl = this.tracks.get(el);
    if (!perEl) this.tracks.set(el, (perEl = new Map()));
    let tr = perEl.get(id);
    if (!tr) perEl.set(id, (tr = new Track(el, prop)));
    tr.add(t, v, ease);
    return this;
  }
  /** called every frame the scene is on screen with the video time (held inside the scene's own range) */
  fn(f) {
    this.fns.push(f);
    return this;
  }
  pane(opts) {
    const p = new Pane(opts.parent ?? this.root, opts);
    this.panes.push(p);
    return p;
  }
  /* ---- common motions, all in video time. The film is fast: entrances are 0.3 to 0.45 s, never slower (DESIGN.md section 7) ---- */
  fade(el, t, dur = 0.3, ease = 'out') {
    return this.key(el, 'o', t, 0, 'linear').key(el, 'o', t + dur, 1, ease);
  }
  rise(el, t, dur = 0.42, dy = 22, ease = 'out') {
    return this.fade(el, t, dur * 0.7).key(el, 'y', t, dy, 'linear').key(el, 'y', t + dur, 0, ease);
  }
  slide(el, t, dur = 0.42, dx = -36, ease = 'out') {
    return this.fade(el, t, dur * 0.7).key(el, 'x', t, dx, 'linear').key(el, 'x', t + dur, 0, ease);
  }
  pop(el, t, dur = 0.34, from = 0.92, ease = 'out') {
    return this.fade(el, t, dur * 0.7).key(el, 's', t, from, 'linear').key(el, 's', t + dur, 1, ease);
  }
  /** fade out; `hold` it at full opacity until then */
  out(el, t, dur = 0.25, ease = 'in') {
    return this.key(el, 'o', t, 1, 'linear').key(el, 'o', t + dur, 0, ease);
  }
  /** draw a stroked path/line on */
  draw(el, t, dur = 0.8, ease = 'inOut') {
    return this.key(el, 'dash', t, 1, 'linear').key(el, 'dash', t + dur, 0, ease).key(el, 'o', t, 0, 'linear').key(el, 'o', t + 0.01, 1, 'linear');
  }
  evaluate(t) {
    for (const [el, props] of this.tracks) {
      const st = stateOf(el);
      for (const [prop, tr] of props) st[prop] = tr.value(t);
    }
    const held = Math.min(this.end, Math.max(this.start, t));
    for (const f of this.fns) f(held, t);
  }
  flushAll() {
    for (const el of this.tracks.keys()) flush(el, stateOf(el));
  }
  async settle(t) {
    await Promise.all(this.panes.map((p) => p.update(t)));
  }
}

export class Timeline {
  constructor(stage) {
    this.stage = stage;
    this.overlay = h('div', { class: 'toverlay' });
    stage.append(this.overlay);
    this.bar = h('div', { class: 'wipebar' });
    this.barH = h('div', { class: 'wipebar h' });
    this.overlay.append(this.bar, this.barH);
    this.scenes = [];
    this.byId = new Map();
    this.duration = 0;
    this.decorate = null;
  }
  scene(id, start, end, opts) {
    const sc = new Scene(this, id, start, end, opts);
    this.scenes.push(sc);
    this.byId.set(id, sc);
    this.duration = Math.max(this.duration, end);
    return sc;
  }
  has(id) {
    return this.byId.has(id);
  }
  /** How scene `id` arrives. The change is centred on `at` (the scene's start) and lasts `dur` (keep it to 0.3 to 0.45 s: the film is fast); the previous scene stays under it until it is over.
   *    wipe / wipeUp / wipeDown   a saffron scan line reveals the new scene (left to right, bottom to top, top to bottom)
   *    push   the new scene slides in from the right as the old one slides away: the next step of the same story
   *    rise   the new scene rises from below as the old one lifts away: the next part
   *    zoom   the old scene swells and dissolves, the new one settles into place: going deeper
   *    fade, cut                                                                                                    */
  transition(id, { kind = 'wipe', at, dur = 0.45 }) {
    const sc = this.byId.get(id);
    if (!sc) return;
    sc.enter = { kind, at, dur, t0: at - dur / 2, t1: at + dur / 2 };
    sc.pre = dur / 2;
    const prev = this.scenes.find((x) => x !== sc && Math.abs(x.end - at) < 1e-6);
    if (prev) {
      prev.post = Math.max(prev.post, dur / 2);
      prev.leaves = sc;
    }
  }
  async seek(t) {
    const active = [];
    let bar = null;
    for (const sc of this.scenes) {
      const on = t >= sc.start - sc.pre - 1e-6 && t < sc.end + sc.post + 1e-6;
      sc.wrap.style.display = on ? 'block' : 'none';
      if (!on) continue;
      active.push(sc);
      let clip = 'none', wo = 1, bgo = 1, rx = 0, ry = 0, rs = 1, ro = 1;
      const e = sc.enter;
      if (e && t < e.t1) {
        const q = clamp((t - e.t0) / e.dur);
        if (e.kind === 'wipe') {
          const p = EASE.inOut(q);
          clip = `inset(0 ${((1 - p) * 100).toFixed(3)}% 0 0)`;
          bar = { x: p * 1920 };
        } else if (e.kind === 'wipeUp') {
          const p = EASE.inOut(q);
          clip = `inset(${((1 - p) * 100).toFixed(3)}% 0 0 0)`;
          bar = { y: (1 - p) * 1080 };
        } else if (e.kind === 'wipeDown') {
          const p = EASE.inOut(q);
          clip = `inset(0 0 ${((1 - p) * 100).toFixed(3)}% 0)`;
          bar = { y: p * 1080 };
        } else if (e.kind === 'fade') {
          wo = EASE.inOut(q);
        } else if (e.kind === 'push') {
          const p = EASE.out(q);
          rx = (1 - p) * 200;
          ro = p;
          bgo = p;
        } else if (e.kind === 'rise') {
          const p = EASE.out(q);
          ry = (1 - p) * 130;
          ro = p;
          bgo = p;
        } else if (e.kind === 'zoom') {
          const p = EASE.out(q);
          rs = 0.93 + 0.07 * p;
          ro = p;
          bgo = p;
        }
      }
      const out = sc.leaves?.enter;
      if (out && t >= out.t0 && t < out.t1) {
        const q = clamp((t - out.t0) / out.dur);
        if (out.kind === 'push') {
          const p = EASE.inOut(q);
          rx = -p * 200;
          ro = 1 - p;
        } else if (out.kind === 'rise') {
          const p = EASE.inOut(q);
          ry = -p * 70;
          ro = 1 - p;
        } else if (out.kind === 'zoom') {
          const p = EASE.in(q);
          rs = 1 + 0.08 * p;
          ro = 1 - p;
        }
      }
      sc.wrap.style.clipPath = clip;
      sc.wrap.style.opacity = wo === 1 ? '' : wo.toFixed(4);
      sc.bg.style.opacity = bgo === 1 ? '' : bgo.toFixed(4);
      sc.root.style.transform = rx || ry || rs !== 1 ? `translate(${rx.toFixed(2)}px,${ry.toFixed(2)}px) scale(${rs.toFixed(4)})` : '';
      sc.root.style.opacity = ro === 1 ? '' : ro.toFixed(4);
      sc.evaluate(t);
      sc.flushAll();
    }
    this.bar.style.display = bar && bar.x !== undefined ? 'block' : 'none';
    this.barH.style.display = bar && bar.y !== undefined ? 'block' : 'none';
    if (bar?.x !== undefined) this.bar.style.transform = `translateX(${(bar.x - 5).toFixed(1)}px)`;
    if (bar?.y !== undefined) this.barH.style.transform = `translateY(${(bar.y - 5).toFixed(1)}px)`;
    await Promise.all(active.map((sc) => sc.settle(t)));
  }
}

/* ------------------------------------------------------------------ small things scenes share */
/** "1,234" */
export const num = (n) => Math.round(n).toLocaleString('en-US');
/** split a string into per-word spans for staggered reveals */
export function words(el, text) {
  el.textContent = '';
  const out = [];
  text.split(' ').forEach((w, i, all) => {
    const span = h('span', { class: 'w', text: w });
    el.append(span);
    if (i < all.length - 1) el.append(document.createTextNode(' '));
    out.push(span);
  });
  return out;
}
export const bezierEase = bezier;
