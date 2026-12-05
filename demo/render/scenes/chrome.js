/* The journey's header (scenes b01 to b10 sit under it): a page-head band in the portal's style, with the candidate on the left and a ten-step tracker on the right
   (done = navy, now = saffron, to come = pale). It paints only its own band; the beats paint the rest. */
import { h } from '../engine.js';
import { BEAT_DUR, BEAT_NAMES, BEAT_START, SCENES } from '../cues.js';

export async function build(tl) {
  const T0 = SCENES.s03.start;
  const T1 = SCENES.s03.end;
  const S = tl.scene('chrome', T0, T1 + 0.4, { tone: null });

  const band = h('div', { class: 'abs', style: 'left:0;top:78px;width:1920px;height:100px;background:var(--blue-50);border-bottom:2px solid var(--line)' });
  const who = h(
    'div',
    { class: 'abs', style: 'left:96px;top:100px;height:56px;display:flex;align-items:center;gap:22px' },
    h('div', { style: 'font:700 38px/1 var(--sans);letter-spacing:-0.01em;color:var(--navy-900);white-space:nowrap', text: 'Asha Rao' }),
    h('div', { class: 'f-tag', style: 'font-family:var(--mono);font-weight:500;letter-spacing:0.02em;text-transform:none;padding:8px 14px 7px', text: 'SG26000001' }),
  );
  S.root.append(band, who);
  S.fade(band, T0 + 0.2, 0.5);
  S.fade(who, T0 + 0.3, 0.6);
  S.out(band, T1 - 0.3, 0.3);
  S.out(who, T1 - 0.3, 0.3);

  const X0 = 1010;
  const X1 = 1824;
  const xs = BEAT_NAMES.map((_, i) => X0 + ((X1 - X0) * i) / 9);
  const strip = h('div', { class: 'abs', style: 'left:0;top:0;width:1920px;height:180px' });
  S.root.append(strip);
  const marks = xs.map(() => {
    const m = h('div', { class: 'jm', style: 'top:108px' });
    strip.append(m);
    return m;
  });
  const state = marks.map(() => '');
  marks.forEach((m, i) => {
    m.style.width = '62px';
    m.style.left = `${xs[i] - 31}px`;
  });
  S.fn((t) => {
    marks.forEach((m, i) => {
      const a = BEAT_START[i];
      const b = a + BEAT_DUR[i];
      const st = t >= b - 1e-6 ? 'done' : t >= a - 1e-6 ? 'on' : '';
      if (state[i] === st) return;
      state[i] = st;
      m.className = `jm ${st}`;
      const w = st === 'on' ? 108 : 62;
      m.style.width = `${w}px`;
      m.style.left = `${xs[i] - w / 2}px`;
    });
  });
  S.fade(strip, T0 + 0.35, 0.6);
  S.out(strip, T1 - 0.3, 0.3);

  BEAT_NAMES.forEach((name, i) => {
    const cx = Math.min(1824 - 110, Math.max(1010 - 62 + 110, xs[i]));
    const l = h('div', { class: 'jl', style: `left:${cx}px;top:136px;width:300px;margin-left:-150px`, text: `${String(i + 1).padStart(2, '0')} \u00b7 ${name}` });
    strip.append(l);
    const a = BEAT_START[i];
    const b = a + BEAT_DUR[i];
    S.key(l, 'o', a - 0.02, 0, 'linear').key(l, 'o', a + 0.2, 1, 'out').key(l, 'o', b - 0.25, 1, 'linear').key(l, 'o', b + 0.05, 0, 'in');
    S.key(l, 'y', a - 0.02, 8, 'linear').key(l, 'y', a + 0.3, 0, 'out');
  });
}
