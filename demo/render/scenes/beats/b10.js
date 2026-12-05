/* b10 · Trace. "One timeline for the candidate. Every request can be followed across all services."
   Two real screens, one after the other, each at a readable size: the helpdesk's timeline (all eight events, application to result; the page scrolls, played x2),
   then the control room's trace of one request. On the trace a saffron line follows the request from its first step to its last along the real chart's time axis,
   and the three figures count with it: 13 ms, 5 steps, 4 services (all from the real trace). Every landing is on its word: K comes from the recorded voice (voice.js). */
import { EASE, clamp, h, loadShot } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { callout, counter, frameWindow } from '../../kit.js';
import { FROM, K, SPEED, TRACE, at } from '../../sfx/b10.js';

const T0 = BEAT_START[9]; // 88
const T1 = T0 + BEAT_DUR[9]; // 94.5
const A = T0 - 0.12; // the scene is on screen from 0.15 s before its start

/* the real chart's time axis, in the recording's own pixels (control-trace at 5.6 s): 0 ms at x0, 13 ms at x0 + 13 * ppm */
const AXIS = { x0: 1043, ppm: 110, y: 1056, h: 303 };

const el = (cls, style, text) => h('div', { class: cls, style, text });
const rightOf = (co) => Object.assign(co.querySelector('.co-tag').style, { left: 'calc(100% + 18px)', bottom: 'auto', top: '50%', transform: 'translateY(-50%)' }); // the label sits in the page's blank, beside the ring
const layer = () => h('div', { class: 'abs', style: 'left:0;top:0;width:1920px;height:1080px;pointer-events:none' });

export async function build(tl) {
  const timeline = await loadShot('helpdesk-timeline');
  const trace = await loadShot('control-trace');
  const S = tl.scene('b10', T0, T1, { tone: 'paper' });
  const act1 = layer();
  const act2 = layer();
  S.root.append(act1, act2);
  /* the timeline leaves to the left as the request arrives from the right */
  S.key(act1, 'o', K.swap - 0.04, 1, 'linear').key(act1, 'o', K.swap + 0.12, 0, 'linear').key(act1, 'x', K.swap - 0.04, 0, 'linear').key(act1, 'x', K.swap + 0.3, -150, 'in');
  S.key(act2, 'o', K.swap + 0.1, 0, 'linear').key(act2, 'o', K.swap + 0.32, 1, 'out').key(act2, 'x', K.swap + 0.1, 170, 'linear').key(act2, 'x', K.swap + 0.4, 0, 'out');

  /* ================================================================ 1: one timeline */
  const wt = frameWindow(S, { x: 96, y: 196, w: 970, h: 828, title: 'Helpdesk \u00b7 Candidate timeline', tag: 'Real screen \u00b7 x2', parent: act1 });
  S.rise(wt.frame, A, 0.34, 28);
  const frozen = FROM.timeline + (K.swap - 0.45 - T0) * SPEED; // the recording stands still from here (its page has stopped moving)
  wt.pane.play(timeline, { at: T0 - 0.6, until: T0, from: FROM.timeline, speed: 0 });
  wt.pane.play(timeline, { at: T0, until: K.swap - 0.45, from: FROM.timeline, speed: SPEED });
  wt.pane.play(timeline, { at: K.swap - 0.45, from: frozen, speed: 0 });
  const fitT = Math.min(wt.pane.w / 2560, wt.pane.h / 1440);
  const VT = { cx: 1160, cy: 872, z: 970 / 1325 / fitT }; // the timeline card and none of the page beside it (x 497 to 1822): eight events at 28 px; the page's footnote below the last event stays out of the window
  wt.pane.camera(T0, VT, 'inOut');
  wt.pane.camera(K.swap, { ...VT, z: VT.z * 1.03 }, 'inOut');
  rightOf(callout(S, wt.pane, { rect: { x: 575, y: 1283, w: 830, h: 78 }, pad: 8, t0: K.mark, t1: K.swap - 0.05, label: 'Latest event' }));

  const eight = el('num', 'font-size:300px;letter-spacing:-0.04em;white-space:nowrap', '0');
  const what = el('abs', 'left:206px;top:84px;font:800 44px/1.12 var(--sans);letter-spacing:-0.01em;color:var(--navy-900);white-space:nowrap', 'events,');
  const what2 = el('abs', 'left:206px;top:136px;font:800 44px/1.12 var(--sans);letter-spacing:-0.01em;color:var(--navy-900);white-space:nowrap', 'one timeline');
  const col1 = h('div', { class: 'abs', style: 'left:1106px;top:316px;width:718px;height:320px' }, eight, what, what2);
  act1.append(col1);
  S.rise(col1, A + 0.06, 0.32, 20);
  counter(S, eight, { to: 8, t0: K.count8, t1: K.count8 + 0.8 });

  /* the candidate's line, the portal's timeline turned on its side: a dot for each event, filled in as the count passes it; the last one is the saffron "now" */
  const LX0 = 1126;
  const LX1 = 1790;
  const LY = 770;
  const D = 30;
  const rule = el('abs', `left:${LX0}px;top:${LY - 1.5}px;width:${LX1 - LX0}px;height:3px;background:var(--line)`);
  const filled = el('abs', `left:${LX0}px;top:${LY - 1.5}px;width:0;height:3px;background:var(--navy-800)`);
  act1.append(rule, filled);
  S.fade(rule, A + 0.12, 0.3);
  const dots = Array.from({ length: 8 }, (_, i) => {
    const last = i === 7;
    const x = LX0 + ((LX1 - LX0) * i) / 7;
    const d = last ? D + 12 : D;
    const ring = el('abs', `left:${x - d / 2}px;top:${LY - d / 2}px;width:${d}px;height:${d}px;border-radius:50%;background:var(--bg);border:4px solid ${last ? 'var(--sun-600)' : 'var(--navy-800)'}`);
    const core = el('', `position:absolute;inset:${last ? 5 : 4}px;border-radius:50%;background:${last ? 'var(--sun-500)' : 'var(--navy-800)'};transform:scale(0)`);
    ring.append(core);
    act1.append(ring);
    S.fade(ring, A + 0.12 + i * 0.03, 0.3);
    if (last) S.key(ring, 's', K.mark - 0.002, 1, 'linear').key(ring, 's', K.mark + 0.12, 1.4, 'out').key(ring, 's', K.mark + 0.5, 1, 'inOut'); // "candidate": the latest event, the saffron "now", pulses
    return { core, x, at: i + 1 };
  });
  const dated = (x, align, text) => el('abs', `left:${align === 'l' ? x : x - 340}px;top:${LY + 40}px;width:340px;text-align:${align === 'l' ? 'left' : 'right'};font:500 30px/1.3 var(--sans);color:var(--ink-2);white-space:nowrap`, text);
  const d0 = dated(LX0 - 15, 'l', 'Applied \u00b7 5 Dec 2026');
  const d1 = dated(LX1 + 21, 'r', 'Result \u00b7 10 Feb 2027');
  act1.append(d0, d1);
  S.rise(d0, A + 0.2, 0.3, 12);
  S.rise(d1, A + 0.25, 0.3, 12);
  S.fn((t) => {
    const v = 8 * EASE.out(clamp((t - K.count8) / 0.8));
    dots.forEach((dt) => {
      const p = EASE.out(clamp((v - (dt.at - 1)) / 1));
      dt.core.style.transform = `scale(${p.toFixed(3)})`;
    });
    filled.style.width = `${(Math.max(0, Math.min(7, v - 1)) / 7 * (LX1 - LX0)).toFixed(1)}px`;
  });

  /* ================================================================ 2: every request */
  const wr = frameWindow(S, { x: 96, y: 196, w: 1728, h: 464, title: 'Control room \u00b7 Request trace', tag: 'Real screen \u00b7 13 ms replayed slowly', parent: act2 });
  const open = K.note - (5.645 - FROM.trace); // the recording's chart is complete at 5.645 s: that is on "request"; the window arrives while it is still building
  wr.pane.play(trace, { at: open, until: open + 3, from: FROM.trace });
  wr.pane.play(trace, { at: open + 3, from: FROM.trace + 3, speed: 0 }); // the recording's page stands still until 7.7 s: hold it there
  const fitR = Math.min(wr.pane.w / 2560, wr.pane.h / 1440);
  const VR = { cx: 1527, cy: 1182, z: 0.84 / fitR }; // the chart, its sentence and its axis; the page's own menu and the trace reference above them stay out of the window
  wr.pane.camera(T0, VR, 'inOut');
  wr.pane.camera(T1, { ...VR, z: VR.z * 1.03 }, 'inOut');
  rightOf(callout(S, wr.pane, { rect: { x: 552, y: 950, w: 754, h: 52 }, pad: 5, t0: K.note - 0.05, t1: K.sweep0 - 0.1, label: 'One request, end to end' }));

  /* the line that follows the request along the chart's own time axis; behind it, the time that has gone by is tinted */
  const band = h('div', { style: 'position:absolute;left:0;top:0;background:var(--sun-100);mix-blend-mode:multiply;display:none' });
  const line = h('div', { style: 'position:absolute;left:0;top:0;width:6px;background:var(--sun-500);display:none' });
  const knob = h('div', { style: 'position:absolute;left:0;top:0;width:28px;height:28px;border-radius:50%;background:var(--sun-500);display:none' });
  wr.pane.el.append(band, line, knob);
  S.fn((t) => {
    if (t < K.sweep0 - 0.03) {
      band.style.display = line.style.display = knob.style.display = 'none';
      return;
    }
    const ms = TRACE.total * clamp((t - K.sweep0) / (K.sweep1 - K.sweep0));
    const r = wr.pane.project(t, { x: AXIS.x0 + AXIS.ppm * ms, y: AXIS.y, w: 0, h: AXIS.h });
    const o = wr.pane.project(t, { x: AXIS.x0, y: AXIS.y + 13, w: 0, h: AXIS.h - 13 }); // the tint covers the chart's card only (it starts at y = 1069)
    band.style.display = line.style.display = knob.style.display = 'block';
    band.style.left = `${o.x.toFixed(1)}px`;
    band.style.width = `${Math.max(0, r.x - o.x).toFixed(1)}px`;
    band.style.top = `${o.y.toFixed(1)}px`;
    band.style.height = `${o.h.toFixed(1)}px`;
    line.style.left = `${(r.x - 3).toFixed(1)}px`;
    line.style.top = `${r.y.toFixed(1)}px`;
    line.style.height = `${r.h.toFixed(1)}px`;
    knob.style.left = `${(r.x - 14).toFixed(1)}px`;
    knob.style.top = `${(r.y - 14).toFixed(1)}px`;
  });

  /* the figures, counting with it */
  const NUM = (size) => `font:800 ${size}px/1 var(--sans);letter-spacing:-0.04em;color:var(--navy-900);white-space:nowrap`;
  const UNIT = (size) => `font:800 ${size}px/1 var(--sans);letter-spacing:-0.01em;color:var(--ink-3);white-space:nowrap`;
  const ms = el('', NUM(250), '0');
  const steps = el('', NUM(170), '0');
  const svcs = el('', NUM(170), '0');
  const stepsUnit = el('', UNIT(56), 'steps');
  const svcsUnit = el('', UNIT(56), 'services');
  const mk = (x, top, numEl, unitEl, cap, w) => h('div', { class: 'abs', style: `left:${x}px;top:${top}px;width:${w}px` }, h('div', { style: 'display:flex;align-items:baseline;gap:16px' }, numEl, unitEl), el('lab', 'margin-top:18px', cap));
  const g1 = mk(96, 700, ms, el('', UNIT(80), 'ms'), 'from the first step to the last', 640);
  const g2 = mk(800, 776, steps, stepsUnit, 'one request, followed', 400);
  const g3 = mk(1260, 776, svcs, svcsUnit, 'crossed by that request', 560);
  const r1 = el('abs', 'left:748px;top:716px;width:2px;height:290px;background:var(--line-2)');
  const r2 = el('abs', 'left:1208px;top:716px;width:2px;height:290px;background:var(--line-2)');
  act2.append(g1, g2, g3, r1, r2);
  [g1, g2, g3, r1, r2].forEach((g, i) => S.rise(g, K.swap + 0.12 + i * 0.05, 0.32, 18));
  const pop = (g, t) => S.key(g, 's', t - 0.2, 1, 'linear').key(g, 's', t - 0.001, 1.05, 'linear').key(g, 's', t + 0.24, 1, 'out');
  [g1, g2, g3].forEach((g) => pop(g, K.sweep1)); // the totals land together
  [g2, g3].forEach((g) => pop(g, at(TRACE.services[3]))); // the fourth service is reached: 5 steps, 4 services, on "services"
  let last = '';
  S.fn((t) => {
    const now = TRACE.total * clamp((t - K.sweep0) / (K.sweep1 - K.sweep0));
    const on = t >= K.sweep0 - 0.001;
    const m = on ? Math.round(now) : 0;
    const st = on ? TRACE.steps.filter((x) => x <= now + 1e-6).length : 0;
    const sv = on ? TRACE.services.filter((x) => x <= now + 1e-6).length : 0;
    const key = `${m}|${st}|${sv}`;
    if (key !== last) {
      last = key;
      ms.textContent = String(m);
      steps.textContent = String(st);
      svcs.textContent = String(sv);
      stepsUnit.textContent = st === 1 ? 'step' : 'steps';
      svcsUnit.textContent = sv === 1 ? 'service' : 'services';
    }
  });
}
