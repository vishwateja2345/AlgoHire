/* b09 · Department. "The department gets a signed notification, delivered once, acknowledged, with numbered revisions."
   Left, the real department desk, played as recorded: the page rises to its head, the cursor goes to Deliveries and the page of deliveries answers on "delivered";
   then one cut back to the list, where the revision is. Right, the notification itself as a signed document (7 of 7 vacancies filled in 2 posts) and, under it, a line
   it travels along: a saffron packet reaches three bubbles in turn, and each one fills in on its word. K comes from the recorded voice (voice.js). */
import { h, loadShot, s } from '../../engine.js';
import { BEAT_DUR, BEAT_START } from '../../cues.js';
import { C, art, bubble, callout, counter, emblem, frameWindow, stamp } from '../../kit.js';
import { K, REC, SPEED_C } from '../../sfx/b09.js';

const T0 = BEAT_START[8]; // 81.5
const T1 = T0 + BEAT_DUR[8]; // 88
const A = T0 - 0.12; // the scene is on screen from 0.15 s before its start
const FROM_B = REC.flip - (K.t1 - T0); // the recording's second shown at T0: its page of deliveries answers on "delivered"

const WIN = { x: 96, y: 196, w: 1104, h: 828 };
const DOC = { x: 1244, y: 196, w: 580, h: 470 };
const LINE = { x: DOC.x + 26, y0: DOC.y + DOC.h, nodes: [746, 851, 956] };
const ROWS = [
  { title: 'Delivered once', sub: '1 attempt', t: K.t1, ts: K.once },
  { title: 'Acknowledged', sub: 'by the department\u2019s server', t: K.t2, ts: K.t2 + 0.12 },
  { title: 'Revision 1', sub: 'a correction gets a new number', t: K.t3, ts: K.rev },
];

const el = (cls, style, text) => h('div', { class: cls, style, text });
const rightOf = (co) => Object.assign(co.querySelector('.co-tag').style, { left: 'calc(100% + 18px)', bottom: 'auto', top: '50%', transform: 'translateY(-50%)' }); // the label sits in the page's blank, beside the ring

export async function build(tl) {
  const shot = await loadShot('dept-selection');
  const S = tl.scene('b09', T0, T1, { tone: 'paper' });

  /* ---------------------------------------------------------------- the real screen: as recorded, then one cut back to the list */
  const { frame, pane, tagEl } = frameWindow(S, { ...WIN, title: 'Department portal \u00b7 Revenue', tag: 'Real screen' });
  S.rise(frame, A, 0.34, 30);
  pane.play(shot, { at: T0 - 0.6, until: T0, from: FROM_B, speed: 0 });
  pane.play(shot, { at: T0, until: K.cutC, from: FROM_B }); // the page rises to its head, the cursor goes to Deliveries, the page answers
  pane.play(shot, { at: K.cutC, from: REC.type, speed: SPEED_C }); // the list: the revision, and the filter finding the candidate
  let lastTag = '';
  S.fn((t) => {
    const txt = t < K.cutC ? 'Real screen' : 'Real screen \u00b7 edited \u00b7 x1.5';
    if (txt !== lastTag) {
      lastTag = txt;
      tagEl.textContent = txt;
    }
  });

  const V1 = pane.view({ x: 15, y: 380, w: 1500, h: 1060 }, 1); // the page's left margin stays visible even at the end of the slow push
  const V2 = pane.view({ x: 15, y: 690, w: 1000, h: 750 }, 1); // the page of deliveries, larger
  const V3 = pane.view({ x: 15, y: 110, w: 1500, h: 1010 }, 1);
  pane.camera(T0, V1, 'inOut');
  pane.camera(K.click, { ...V1, z: V1.z * 1.04 }, 'inOut');
  pane.camera(K.t1 + 0.3, V2, 'inOut');
  pane.camera(K.cutC - 0.01, { ...V2, z: V2.z * 1.04 }, 'inOut');
  pane.camera(K.cutC, V3, 'linear');
  pane.camera(T1, { ...V3, z: V3.z * 1.04 }, 'inOut');

  rightOf(callout(S, pane, { rect: { x: 96, y: 392, w: 800, h: 50 }, t0: K.note - 0.06, t1: K.t1 - 0.4, label: 'Notification received' }));
  rightOf(callout(S, pane, { rect: { x: 96, y: 1218, w: 365, h: 46 }, t0: K.t1 - 0.06, t1: K.t2 - 0.1, label: 'Delivered' }));
  rightOf(callout(S, pane, { rect: { x: 96, y: 1278, w: 665, h: 44 }, t0: K.t2 - 0.06, t1: K.cutC - 0.05, label: 'Acknowledged' }));
  rightOf(callout(S, pane, { rect: { x: 96, y: 378, w: 240, h: 88 }, t0: K.t3 - 0.06, t1: K.typed, label: 'Revision 1' }));
  callout(S, pane, { rect: { x: 96, y: 852, w: 1250, h: 66 }, t0: K.typed + 0.05, t1: T1 + 1 }); // the filter has found the candidate: rank 27, the same result

  /* ---------------------------------------------------------------- the notification */
  const doc = el('abs', `left:${DOC.x}px;top:${DOC.y}px;width:${DOC.w}px;height:${DOC.h}px;background:#fff;border:2px solid var(--line);border-radius:8px;box-shadow:0 2px 4px rgba(13,33,68,0.08)`);
  const head = h('div', { class: 'abs', style: 'left:26px;top:22px' }, emblem(56, { ink: C.navy900, accent: C.sun500, paper: '#ffffff' }));
  const title = el('abs', 'left:96px;top:20px;font:800 32px/1.1 var(--sans);letter-spacing:-0.01em;color:var(--navy-900);white-space:nowrap', 'Result notification');
  const dept = h('span', { text: 'Revenue' });
  const to = h('div', { class: 'abs', style: 'left:96px;top:60px;font:600 26px/1.2 var(--sans);color:var(--ink-3);white-space:nowrap' }, dept, ' \u00b7 Revision 1');
  const underline = el('abs', 'left:96px;top:92px;width:104px;height:4px;background:var(--sun-500)');
  const rule1 = el('abs', 'left:26px;top:98px;width:524px;height:2px;background:var(--line-2)');
  const big = el('num', 'font-size:176px;letter-spacing:-0.03em', '0');
  const of7 = el('', 'font:800 64px/1 var(--sans);color:var(--ink-3);white-space:nowrap', 'of 7');
  const row = h('div', { class: 'abs', style: 'left:26px;top:104px;display:flex;align-items:baseline;gap:14px' }, big, of7);
  const cap = el('abs', 'left:306px;top:160px;width:250px;font:600 30px/1.25 var(--sans);color:var(--ink-2)', 'vacancies filled in 2 posts');
  const posts = el('abs', 'left:26px;top:316px;font:600 28px/1.25 var(--sans);color:var(--ink-2);white-space:nowrap', 'Field Inspector 6 \u00b7 Senior Clerk 1');
  const rule2 = el('abs', 'left:26px;top:370px;width:524px;height:2px;background:var(--line-2)');
  const seal = h('div', { class: 'abs', style: 'left:26px;top:388px' }, art('verify', 66));
  const sig = el('abs', 'left:326px;top:412px;font:600 26px/1.2 var(--sans);color:var(--ink-3);white-space:nowrap', 'by the Board');
  doc.append(head, title, to, underline, rule1, row, cap, posts, rule2, seal, sig);
  /* the folded corner */
  const fold = s('svg', { class: 'abs', width: 52, height: 52, viewBox: '0 0 52 52', style: 'right:-2px;top:-2px' }, s('path', { d: 'M0 0h52v52z', fill: 'var(--bg)' }), s('path', { d: 'M0 0l52 52H0z', fill: C.blue100, stroke: C.line, 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  doc.append(fold);
  S.root.append(doc);
  S.slide(doc, A, 0.36, 260);
  S.key(underline, 'reveal', K.dept - 0.001, 0, 'linear').key(underline, 'reveal', K.dept + 0.25, 1, 'out'); // "department": the recipient is underlined
  S.fn((t) => {
    dept.style.color = t >= K.dept ? 'var(--navy-900)' : '';
  });
  stamp(S, { text: 'Signed', x: 100, y: 396, tone: 'navy', size: 36, t: K.signed, parent: doc });
  counter(S, big, { to: 7, t0: K.count, t1: K.count + 0.8 });

  /* ---------------------------------------------------------------- the line it travels along: three bubbles, one packet */
  const base = el('abs', `left:${LINE.x - 1.5}px;top:${LINE.y0}px;width:3px;height:${LINE.nodes[2] - LINE.y0}px;background:var(--line)`);
  const done = el('abs', `left:${LINE.x - 1.5}px;top:${LINE.y0}px;width:3px;height:0;background:var(--navy-800)`);
  S.root.append(base, done);
  S.fade(base, A + 0.1, 0.3);
  const packet = el('abs', `left:${LINE.x - 11}px;top:${LINE.y0 - 11}px;width:22px;height:22px;border-radius:50%;background:var(--sun-500);opacity:0`);
  const rows = ROWS.map((r, i) => {
    const y = LINE.nodes[i];
    const b = bubble(S, S.root, { x: DOC.x, y: y - 26, d: 52, t: r.t, color: C.line, fill: C.green600, ring: 4 });
    const t = el('abs', `left:${DOC.x + 78}px;top:${y - 31}px;font:800 38px/1.1 var(--sans);letter-spacing:-0.01em;white-space:nowrap`, r.title);
    const sub = el('abs', `left:${DOC.x + 78}px;top:${y + 12}px;font:500 26px/1.2 var(--sans);white-space:nowrap`, r.sub);
    S.root.append(t, sub);
    S.rise(b, A + 0.14 + i * 0.05, 0.3, 14);
    S.rise(t, A + 0.14 + i * 0.05, 0.3, 14);
    S.rise(sub, A + 0.14 + i * 0.05, 0.3, 14);
    S.key(t, 's', r.t - 0.002, 1, 'linear').key(t, 's', r.t, 1.06, 'linear').key(t, 's', r.t + 0.24, 1, 'out');
    t.style.transformOrigin = '0 50%';
    return { b, t, sub, at: r.t, ats: r.ts };
  });
  S.root.append(packet);
  const P0 = K.note + 0.7; // the packet leaves the document as the notification has been named, and reaches the first bubble on "delivered"
  const way = [[P0, LINE.y0], [K.t1, LINE.nodes[0]], [K.t2, LINE.nodes[1]], [K.t3, LINE.nodes[2]]];
  S.fn((t) => {
    let y = LINE.y0;
    if (t >= way[3][0]) y = way[3][1];
    else for (let i = 0; i < 3; i++) if (t >= way[i][0] && t < way[i + 1][0]) y = way[i][1] + ((way[i + 1][1] - way[i][1]) * (t - way[i][0])) / (way[i + 1][0] - way[i][0]);
    const on = t >= P0 - 0.001;
    packet.style.opacity = on ? (t < K.t3 + 0.12 ? '1' : '0') : '0';
    packet.style.top = `${(y - 11).toFixed(2)}px`;
    done.style.height = `${on ? Math.max(0, y - LINE.y0).toFixed(2) : 0}px`;
    rows.forEach((r) => {
      const hit = t >= r.at;
      r.b.style.borderColor = hit ? C.green700 : C.line;
      r.t.style.color = hit ? C.navy900 : C.ink4;
      r.sub.style.color = t >= r.ats ? C.ink3 : '#adb6c8';
    });
  });
}
