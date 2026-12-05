/* The tour's scene templates. A chapter of the tour is a list of segments (render/tour/script/<chapter>.js); each segment is built by one of these:
     card    the chapter's title card: the role, what it does, how it signs in (navy, like the portal's hero)
     signin  the real sign-in flow of one role: choose the role, confirm, the desk opens (steps light as the footage does them)
     desk    one page of a desk: the real footage large, the camera pushing to what matters, callouts on the exact elements, the real numbers beside it
   Everything is timed from the footage itself: a callout appears when its mark was recorded, a step lights when its mark was recorded, a click is sounded when it was recorded.
   See ../../DESIGN.md for the look; this file only arranges the kit. */
import { EASE, clamp, h, loadShot } from '../engine.js';
import { AT } from './cues.js';
import { footageFrom, rel } from './sync.js';
import { artTile, bubble, callout, counter, frameWindow, omrField, pill, revealWords, tabletFrame } from '../kit.js';

/** the height a block of text takes at a width, measured off-screen (fonts are loaded before any scene is built) */
function measure(style, text, w) {
  const d = document.createElement('div');
  d.style.cssText = `position:absolute;left:-9999px;top:0;width:${w}px;${style}`;
  d.textContent = text;
  document.body.append(d);
  const height = d.offsetHeight;
  d.remove();
  return height;
}

const LAYOUTS = {
  split: { win: { x: 96, y: 124, w: 1236, h: 900 }, panel: { x: 1396, y: 124, w: 428 } },
  flip: { win: { x: 588, y: 124, w: 1236, h: 900 }, panel: { x: 96, y: 124, w: 428 } },
  wide: { win: { x: 96, y: 124, w: 1728, h: 690 }, strip: { y: 846, h: 178 } },
  tablet: { dev: { x: 120, y: 112, w: 600, h: 912 }, panel: { x: 840, y: 124, w: 984 } },
};

const TITLE_STYLE = 'font:800 52px/1.12 var(--sans);letter-spacing:-0.015em';

/* ------------------------------------------------------------------ the right-hand panel: kicker, title, rule, then facts / steps / bullets */
function panel(S, seg, box, { cols = 1 } = {}) {
  const { x, y, w } = box;
  const t0 = seg.start + 0.05;
  const kicker = h('div', { class: 'kicker abs', style: `left:${x}px;top:${y}px;width:${w - 6}px;font-size:24px`, text: seg.kicker ?? '' });
  const kh = measure('font:700 24px/1.15 var(--sans);letter-spacing:0.12em;text-transform:uppercase;padding:3px 0 3px 24px', seg.kicker ?? 'X', w - 6);
  const ty = y + kh + 18;
  const th = measure(TITLE_STYLE, seg.title ?? '', w);
  const title = h('div', { class: 'abs', style: `left:${x}px;top:${ty}px;width:${w}px;${TITLE_STYLE};color:var(--navy-900)` });
  const ry = ty + th + 20;
  const rule = h('div', { class: 'head-rule abs', style: `left:${x}px;top:${ry}px;width:0` });
  S.root.append(kicker, title, rule);
  S.fade(kicker, t0, 0.3);
  S.key(kicker, 'x', t0, 16, 'linear').key(kicker, 'x', t0 + 0.35, 0, 'out');
  revealWords(S, title, seg.title ?? '', t0 + 0.05, { size: 52, stagger: 0.04 });
  S.key(rule, 'w', t0 + 0.25, 0, 'linear').key(rule, 'w', t0 + 0.65, 120, 'out');
  return { bottom: ry + 8 + 40, t0 };
}

/** stat tiles in a column (or a grid) under the title: the real numbers of this page, counting up when the narrator reaches them */
function facts(S, seg, box, top, { cols = 1, gap = 18, size = 76 } = {}) {
  const list = seg.facts ?? [];
  if (!list.length) return;
  const wrap = h('div', { class: 'abs', style: `left:${box.x}px;top:${top}px;width:${box.w}px;display:grid;grid-template-columns:repeat(${cols},1fr);gap:${gap}px` });
  S.root.append(wrap);
  list.forEach((f, i) => {
    const num = h('div', { class: 'v', style: `font-size:${f.size ?? size}px`, text: typeof f.value === 'number' ? `${f.prefix ?? ''}0${f.suffix ?? ''}` : `${f.prefix ?? ''}${f.value}${f.suffix ?? ''}` });
    const tile = h('div', { class: `f-stat ${f.tone ?? ''}`, style: 'position:relative' }, num, h('div', { class: 'k', text: f.label }));
    wrap.append(tile);
    const at = seg.start + rel(seg, f.at, AT.fact(i));
    S.rise(tile, at, 0.4, 20);
    if (typeof f.value === 'number') {
      const fmt = f.fmt ?? ((v) => (f.decimals ? v.toFixed(f.decimals) : Math.round(v).toLocaleString('en-US')));
      counter(S, num, { to: f.value, t0: at + 0.05, t1: at + 0.95, fmt: (v) => `${f.prefix ?? ''}${fmt(v)}${f.suffix ?? ''}` });
    }
  });
}

/** numbered steps (the sign-in flow): a bubble fills and the label darkens at the moment the footage does that step */
function steps(S, seg, box, top, vt, shot) {
  const list = seg.steps ?? [];
  const wrap = h('div', { class: 'abs', style: `left:${box.x}px;top:${top}px;width:${box.w}px` });
  S.root.append(wrap);
  list.forEach((st, i) => {
    const at = st.at !== undefined ? seg.start + rel(seg, st.at) : st.mark ? vt(shot.mark(st.mark).t / 1000) - 0.1 : seg.start + AT.step(i);
    const row = h('div', { style: `position:absolute;left:0;top:${i * 96}px;width:${box.w}px;display:flex;align-items:center;gap:20px` });
    const lab = h('div', { style: 'font:700 34px/1.15 var(--sans);color:var(--navy-900)', text: st.label });
    const num = h('div', { style: 'width:44px;height:44px;flex:none;position:relative' });
    row.append(num, lab);
    wrap.append(row);
    bubble(S, num, { x: 0, y: 0, d: 44, t: at, color: 'var(--navy-800)', fill: 'var(--sun-500)', ring: 4 });
    S.key(row, 'o', seg.start + 0.05, 0, 'linear').key(row, 'o', seg.start + 0.35 + i * 0.1, 0.45, 'out').key(row, 'o', at, 0.45, 'linear').key(row, 'o', at + 0.2, 1, 'out');
  });
}

function bullets(S, seg, box, top) {
  const list = seg.bullets ?? [];
  const wrap = h('div', { class: 'abs', style: `left:${box.x}px;top:${top}px;width:${box.w}px` });
  S.root.append(wrap);
  let y = 0;
  list.forEach((b, i) => {
    const text = typeof b === 'string' ? b : b.text;
    const th = measure('font:500 32px/1.3 var(--sans)', text, box.w - 60);
    const row = h('div', { style: `position:absolute;left:0;top:${y}px;width:${box.w}px;height:${th}px` });
    const dot = h('div', { style: 'position:absolute;left:0;top:8px;width:30px;height:30px' });
    const txt = h('div', { style: `position:absolute;left:54px;top:0;width:${box.w - 54}px;font:500 32px/1.3 var(--sans);color:var(--ink)`, text });
    row.append(dot, txt);
    wrap.append(row);
    const at = seg.start + (typeof b === 'object' && b.at !== undefined ? rel(seg, b.at) : AT.bullet(i));
    bubble(S, dot, { x: 0, y: 0, d: 30, t: at, color: 'var(--navy-800)', fill: 'var(--sun-500)', ring: 3 });
    S.rise(txt, at - 0.1, 0.35, 12);
    y += th + 22;
  });
}

/* ------------------------------------------------------------------ the footage: play it, move the camera, mark what matters */
function resolveView(pane, shot, spec, defAir = 1.5) {
  if (!spec || spec === 'cover') return pane.cover();
  if (spec === 'all') return pane.view({ x: 0, y: 0, w: shot.width, h: shot.height }, 1);
  if (typeof spec === 'string' && spec.startsWith('mark:')) return pane.view(shot.mark(spec.slice(5)).rect, defAir);
  if (spec.cx !== undefined) return spec;
  return pane.view(spec, defAir);
}

function footage(S, seg, pane, shot, vt) {
  pane.play(shot, { at: seg.start, from: seg.from ?? 0, speed: seg.speed ?? 1 });
  const need = (seg.from ?? 0) + (seg.dur + 0.4) * (seg.speed ?? 1);
  if (need > shot.duration + 1.5) console.warn(`tour ${seg.sceneId}: needs ${need.toFixed(1)} s of "${seg.shot}" but it has ${shot.duration.toFixed(1)} s (the last frame will hold)`);
  const cams = seg.camera ?? [];
  // the camera never stops: a slow push-in runs through the whole page, and the deliberate moves ride on it
  const drift = (v, t) => ({ ...v, z: v.z * (1 + 0.05 * clamp((t - seg.start) / seg.dur)) });
  let view = resolveView(pane, shot, cams[0] && (cams[0].t === 0 || cams[0].t === undefined) ? cams[0].view : 'cover', cams[0]?.air);
  pane.camera(seg.start, drift(view, seg.start), 'linear');
  for (const c of cams) {
    if (c.t === 0 || c.t === undefined) continue;
    const ts = typeof c.t === 'string' && c.t.startsWith('mark:') ? vt(shot.mark(c.t.slice(5)).t / 1000) - (c.lead ?? 0.4) : seg.start + rel(seg, c.t);
    const next = resolveView(pane, shot, c.view, c.air);
    const dur = c.dur ?? 0.8;
    pane.camera(ts, drift(view, ts), 'linear');
    pane.camera(ts + dur, drift(next, ts + dur), c.ease ?? 'inOut');
    view = next;
  }
  pane.camera(seg.end, drift(view, seg.end), 'linear');
  for (const c of seg.callouts ?? []) {
    const m = shot.mark(c.mark);
    const lead = c.lead ?? 0.3;
    const t0 = c.at !== undefined ? seg.start + rel(seg, c.at) : vt(m.t / 1000) - lead;
    callout(S, pane, { mark: m, t0, t1: t0 + lead + (c.hold ?? 2.6), label: c.label, tone: c.tone ?? 'saffron', side: c.side ?? 'top', align: c.align ?? 'left', dim: c.dim ?? false, pad: c.pad ?? 14, size: c.size ?? 30 });
  }
}

/* ------------------------------------------------------------------ desk and sign-in */
export async function buildFootage(tl, seg) {
  const shot = await loadShot(seg.shot);
  // the footage starts where the page says, or where `sync` puts a recorded moment on a spoken word (render/tour/sync.js)
  const from = footageFrom(seg, (name) => {
    const m = shot.marks.find((x) => x.name === name);
    return m ? m.t / 1000 : undefined;
  });
  if (from < -1) console.warn(`tour ${seg.sceneId}: the sync holds the first frame for ${(-from / (seg.speed ?? 1)).toFixed(1)} s`);
  seg = { ...seg, from };
  const S = tl.scene(seg.sceneId, seg.start, seg.end, { tone: 'paper' });
  const vt = (sec) => seg.start + (sec - (seg.from ?? 0)) / (seg.speed ?? 1);
  const layout = seg.layout ?? (shot.height > shot.width ? 'tablet' : 'split');
  const L = LAYOUTS[layout];
  const who = seg.role?.name ? `${seg.role.name} \u00b7 ` : '';
  const tag = seg.tag ?? ((seg.speed ?? 1) !== 1 ? `Real screen \u00b7 x${seg.speed}` : 'Real screen');

  if (layout === 'tablet') {
    const { frame, pane } = tabletFrame(S, L.dev);
    S.rise(frame, seg.start, 0.4, 28);
    footage(S, seg, pane, shot, vt);
    const note = h('div', { class: 'f-tag now abs', style: `left:${L.dev.x}px;top:${L.dev.y + L.dev.h + 8}px;font-size:22px`, text: seg.tag ?? 'Real screen' });
    S.root.append(note);
    const p = panel(S, seg, L.panel);
    if (seg.steps) steps(S, seg, L.panel, p.bottom, vt, shot);
    else if (seg.bullets) bullets(S, seg, L.panel, p.bottom);
    else facts(S, seg, L.panel, p.bottom, { cols: 2, size: 84 });
    if (seg.bullets && seg.facts) facts(S, seg, L.panel, p.bottom + 300, { cols: 2, size: 84 });
    return S;
  }

  const win = frameWindow(S, { ...L.win, title: `${who}${seg.window ?? seg.kicker ?? ''}`, tag });
  S.rise(win.frame, seg.start, 0.4, 28);
  footage(S, seg, win.pane, shot, vt);

  if (layout === 'wide') {
    const strip = L.strip;
    const w = 520;
    const kicker = h('div', { class: 'kicker abs', style: `left:96px;top:${strip.y + 4}px;width:${w}px;font-size:24px`, text: seg.kicker ?? '' });
    const title = h('div', { class: 'abs', style: `left:96px;top:${strip.y + 50}px;width:${w}px;font:800 44px/1.12 var(--sans);letter-spacing:-0.015em;color:var(--navy-900)` });
    S.root.append(kicker, title);
    S.fade(kicker, seg.start + 0.1, 0.3);
    revealWords(S, title, seg.title ?? '', seg.start + 0.15, { size: 44, stagger: 0.04 });
    const list = seg.facts ?? [];
    const gap = 20;
    const x0 = 96 + w + 60;
    const tw = (1824 - x0 - gap * (list.length - 1)) / Math.max(1, list.length);
    list.forEach((f, i) => {
      const num = h('div', { class: 'v', style: `font-size:${f.size ?? 68}px`, text: typeof f.value === 'number' ? `${f.prefix ?? ''}0${f.suffix ?? ''}` : `${f.prefix ?? ''}${f.value}${f.suffix ?? ''}` });
      const tile = h('div', { class: `f-stat ${f.tone ?? ''}`, style: `left:${x0 + i * (tw + gap)}px;top:${strip.y}px;width:${tw}px;height:${strip.h}px;justify-content:center` }, num, h('div', { class: 'k', text: f.label }));
      S.root.append(tile);
      const at = seg.start + rel(seg, f.at, AT.fact(i));
      S.rise(tile, at, 0.4, 20);
      if (typeof f.value === 'number') {
        const fmt = f.fmt ?? ((v) => (f.decimals ? v.toFixed(f.decimals) : Math.round(v).toLocaleString('en-US')));
        counter(S, num, { to: f.value, t0: at + 0.05, t1: at + 0.95, fmt: (v) => `${f.prefix ?? ''}${fmt(v)}${f.suffix ?? ''}` });
      }
    });
    return S;
  }

  const p = panel(S, seg, L.panel);
  if (seg.steps) steps(S, seg, L.panel, p.bottom, vt, shot);
  else if (seg.bullets) bullets(S, seg, L.panel, p.bottom);
  if (seg.facts) facts(S, seg, L.panel, seg.steps ? p.bottom + (seg.steps.length * 96 + 30) : seg.bullets ? p.bottom + 330 : p.bottom, { size: 76 });
  return S;
}

/* ------------------------------------------------------------------ the chapter card */
export async function buildCard(tl, seg) {
  const S = tl.scene(seg.sceneId, seg.start, seg.end, { tone: 'ink' });
  const r = seg.role ?? {};
  // the whole card drifts in slowly, so that no frame of it is still
  const g = h('div', { class: 'abs', style: 'left:0;top:0;width:1920px;height:1080px' });
  S.root.append(g);
  S.key(g, 's', seg.start, 1, 'linear').key(g, 's', seg.end, 1.035, 'linear');
  omrField(S, g, { x: 840, y: 96, w: 1100, h: 900, t0: seg.start + 0.2, every: 0.03 });
  const kicker = h('div', { class: 'kicker abs', style: 'left:96px;top:236px', text: seg.desk ? `Desk ${seg.desk} of ${seg.desks}` : (seg.kicker ?? '') });
  const title = h('div', { class: 'h1 abs', style: 'left:96px;top:300px;width:1000px;font-size:128px' });
  const rule = h('div', { class: 'head-rule abs', style: 'left:96px;top:446px;width:0' });
  const lede = h('div', { class: 'body abs', style: 'left:96px;top:490px;width:900px;font-size:40px', text: r.job ?? '' });
  const mail = h('div', { class: 'abs', style: 'left:96px;top:700px;display:flex;align-items:center;gap:20px' }, h('div', { class: 'lab', text: 'Demo sign-in' }), pill(r.email ?? '', 'mono'));
  g.append(kicker, title, rule, lede, mail);
  S.fade(kicker, seg.start + 0.05, 0.3);
  revealWords(S, title, r.name ?? seg.title ?? '', seg.start + 0.1, { size: 128, stagger: 0.07 });
  S.key(rule, 'w', seg.start + 0.45, 0, 'linear').key(rule, 'w', seg.start + 0.9, 120, 'out');
  S.rise(lede, seg.start + 0.5, 0.4, 18);
  S.rise(mail, seg.start + 0.7, 0.4, 18);
  if (r.art) {
    const tile = h('div', { class: 'abs', style: 'left:1280px;top:320px' }, artTile(r.art, 360, r.tone ?? 'blue'));
    g.append(tile);
    S.pop(tile, seg.start + 0.15, 0.4, 0.94);
  }
  return S;
}
