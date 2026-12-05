/* Scene 3: one candidate, from application to published result. Ten beats. Left: the real UI, recorded. Right: what the platform did, from the real catalogue
   (docs/events.md): the service that acted, the event it announced, the queues that carried it. Bottom: the guarantee, in a sentence. */
import { h, loadShot, s } from '../engine.js';
import { BEAT_DUR, BEAT_NAMES, BEAT_START, SCENES } from '../cues.js';
import { browser, chapter, rail } from './parts.js';

const FRAME = { x: 96, y: 190, w: 1100, h: 673 };
const FLOW = { x: 1250, y: 190, w: 574, h: 673 };
const TAB = { x: 355, y: 150, w: 617, h: 880, bezel: 20 };
const FULL = { cx: 1280, cy: 720, z: 1 };
const TFULL = { cx: 820, cy: 1180, z: 1 };

const BEATS = [
  {
    sub: 'The application and its announcement are saved together.',
    urls: [[0, 'Candidate portal · Application']],
    flow: { producer: 'Applications', event: 'Application submitted', receivers: ['Payment requests and exam set-up', 'Candidate history for lookup', 'Audit trail (every event)'], note: '<b>Saved together.</b> The record and its announcement are written in one step, so they cannot disagree.' },
    plays: [{ shot: 'cand-application', from: 0.5, speed: 1 }],
    cams: [[0, FULL], [0.9, { cx: 1580, cy: 870, z: 1.32 }]],
  },
  {
    sub: 'One payment reference, one receipt, one entry in the books.',
    urls: [[0, 'Candidate portal · Fee and receipts']],
    flow: { producer: 'Payments', event: 'Payment received', receivers: ['Fee payments reaching applications', 'Seats and payments for objections', 'Candidate history for lookup', 'Audit trail (every event)'], note: '<b>Safe to repeat.</b> If the bank calls back twice, the second call finds the first payment and changes nothing.' },
    plays: [{ shot: 'cand-fee', from: 0.5, speed: 1 }],
    cams: [[0, FULL], [0.9, { cx: 1580, cy: 900, z: 1.32 }], [4.6, { cx: 1580, cy: 960, z: 1.25 }]],
  },
  {
    sub: 'Same applicants, same seed, same seats. The results match.',
    urls: [[0, 'Controller · Allocation desk']],
    flow: { producer: 'Seat allocation', event: 'Seat assigned', receivers: ['Seat and photo changes for admit cards', 'Exam and seat updates for scanning', 'Candidate history for lookup', 'Events that trigger messages'], note: '<b>Repeatable.</b> Recomputing a finished allocation from its saved input gives exactly the saved result.' },
    plays: [{ shot: 'alloc-determinism', from: 0.7, speed: 1.15 }],
    cams: [[0, { cx: 1540, cy: 560, z: 1.3 }], [2.4, { cx: 1540, cy: 960, z: 1.3 }], [4.6, { cx: 1540, cy: 1090, z: 1.3 }]],
  },
  {
    sub: 'A current card says VALID. A replaced card never does again.',
    urls: [[0, 'Candidate portal · Admit card'], [3.4, 'Public · Verify an admit card']],
    flow: { producer: 'Admit cards', event: 'Admit card issued', receivers: ['Admit-card updates for lookup', 'Candidate history for lookup', 'Events that trigger messages', 'Audit trail (every event)'], note: '<b>Urgent first.</b> A replacement card is made ahead of the bulk release.' },
    plays: [{ shot: 'cand-card', from: 1.9, len: 3.4, speed: 1 }, { shot: 'verify-card', from: 5.4, speed: 1 }],
    cams: [[0, FULL], [0.9, { cx: 1280, cy: 720, z: 1.45 }], [3.2, FULL], [3.7, { cx: 1280, cy: 560, z: 1.2 }]],
  },
  {
    tablet: true,
    sub: 'The gate scans a QR code on a tablet and gets an answer on the spot.',
    urls: [[0, 'Exam centre · Check-in']],
    flow: { producer: 'Answer-sheet scanning', event: 'Attendance recorded', receivers: ['Candidate history for lookup', 'Audit trail (every event)'], note: '<b>Works on its own.</b> The answer does not depend on any other service, and a check-in that cannot be sent is kept, with its time, and sent later.' },
    plays: [{ shot: 'checkin-desk', from: 0.5, speed: 1.15 }],
    cams: [[0, TFULL], [0.8, { cx: 680, cy: 1090, z: 1.32 }], [2.6, { cx: 680, cy: 960, z: 1.32 }], [4.5, { cx: 680, cy: 1700, z: 1.32 }], [6.6, { cx: 680, cy: 1090, z: 1.32 }]],
  },
  {
    sub: 'Every sheet from every hub is stored once and read once.',
    urls: [[0, 'Scanning supervisor · Scanning and review']],
    flow: { producer: 'Answer-sheet scanning', event: 'Answer sheet read', receivers: ['Scanned sheets for scoring', 'Candidate history for lookup', 'Audit trail (every event)'], note: '<b>Resumable, no duplicates.</b> A broken upload carries on where it stopped; a second copy is ignored.' },
    plays: [{ shot: 'scanning-desk', from: 0.8, speed: 1.1 }],
    cams: [[0, { cx: 1540, cy: 560, z: 1.3 }], [3.2, { cx: 1540, cy: 1000, z: 1.3 }]],
  },
  {
    sub: 'Normalised across shifts, prepared, and sealed until its minute.',
    urls: [[0, 'Results officer · Results desk']],
    flow: { producer: 'Result publication', event: 'Result revision prepared', receivers: ['Result rows for lookup', 'Result notices for scoring', 'Audit trail (every event)'], note: '<b>Sealed.</b> The prepared results exist, but nobody can read them before the announced minute.' },
    plays: [{ shot: 'results-desk-sealed', from: 0.8, speed: 1 }],
    cams: [[0, { cx: 1540, cy: 480, z: 1.3 }], [3.4, { cx: 1540, cy: 930, z: 1.3 }]],
  },
  {
    sub: 'The seal opens for everyone at the same moment.',
    urls: [[0, 'Candidate portal · My result']],
    flow: { producer: 'Result publication', event: 'Result published', receivers: ['Result rows for lookup', 'Result messages', 'Candidate history for lookup', 'Audit trail (every event)'], note: '<b>Not early, not partial.</b> Publishing needs a final answer key, every sheet scored, and the normalisation up to date.' },
    plays: [{ shot: 'cand-result-live', from: 9.2, speed: 1.6 }],
    cams: [[0, { cx: 1580, cy: 1000, z: 1.32 }], [4.3, { cx: 1580, cy: 1000, z: 1.32 }], [5.0, { cx: 1500, cy: 660, z: 1.4 }], [7.3, { cx: 1500, cy: 560, z: 1.32 }]],
  },
  {
    sub: 'A signed notification, delivered once, acknowledged by the department.',
    urls: [[0, 'Department portal · Revenue']],
    flow: { producer: 'Result publication', event: 'Selection list changed', receivers: ['Selection changes for departments', 'Audit trail (every event)'], note: '<b>Corrections are revisions.</b> A change becomes a new numbered list with a reason, delivered with retries.' },
    plays: [{ shot: 'dept-selection', from: 0.9, len: 4.3, speed: 1.7 }, { shot: 'dept-selection', from: 9.3, speed: 1.45 }],
    cams: [[0, { cx: 1280, cy: 960, z: 1.1 }], [1.9, { cx: 640, cy: 880, z: 1.9 }], [4.2, { cx: 1280, cy: 960, z: 1.1 }], [5.4, { cx: 900, cy: 1100, z: 1.6 }]],
  },
  {
    sub: 'One timeline for the candidate. Every request can be followed.',
    urls: [[0, 'Helpdesk · Candidate timeline'], [4.0, 'Control room · Diagnostics']],
    flow: { trace: true, note: '<b>Followed by reference.</b> The same reference is on the request, the announcement and every receiver, so any step can be found.' },
    plays: [{ shot: 'helpdesk-timeline', from: 5.0, len: 4.0, speed: 1 }, { shot: 'control-trace', from: 4.3, speed: 1 }],
    cams: [[0, { cx: 1540, cy: 880, z: 1.3 }], [3.8, { cx: 1540, cy: 880, z: 1.3 }], [4.1, { cx: 1540, cy: 900, z: 1.3 }]],
  },
];

/* what a step of the real trace is called on screen (the product's own words, lib/labels.ts) */
const RECEIVER = { 'q.ledger.all': 'Audit trail (every event)', 'q.lookup.timeline': 'Candidate history for lookup', 'q.payments.inputs': 'Payment requests and exam set-up' };
const AREA = { applications: 'Applications', ledger: 'Audit trail', lookup: 'Lookup', payments: 'Payments' };
const stepLabel = (r) => (r.kind === 'http' ? 'Candidate submits the application' : r.name.includes('->') ? (RECEIVER[r.name.split('-> ')[1]] ?? r.name) : 'Application submitted (announced)');

/* ------------------------------------------------------------------ the flow card */
function flowGroup(S, card, f, t0, d, trace) {
  const g = h('div', { class: 'abs', style: 'left:0;top:0;width:574px;height:673px' });
  card.append(g);
  S.fade(g, t0 + 0.2, 0.3).out(g, t0 + d - 0.3, 0.25);
  g.append(h('div', { class: 'fc-cap', text: f.trace ? 'One request, followed' : 'What the platform does' }));

  if (f.trace) {
    const total = trace.steps.at(-1).ms + trace.steps.at(-1).dur;
    g.append(h('div', { class: 'abs', style: 'left:34px;top:70px;font:700 64px/1 var(--sans);color:#ffb83d;letter-spacing:-0.02em', text: `${total} ms` }));
    g.append(h('div', { class: 'abs', style: 'left:34px;top:146px;width:500px;font:400 20px/1.3 var(--sans);color:#9dbbee', text: `${trace.steps.length} steps across ${trace.services.length} services, from the request to the last receiver` }));
    trace.steps.forEach((r, i) => {
      const y = 214 + i * 70;
      const name = h('div', { class: 'abs nowrap', style: `left:34px;top:${y}px;font:600 20px/1 var(--sans);color:${r.kind === 'http' ? '#ffffff' : r.name.includes('->') ? '#c3d6f3' : '#ffb83d'}`, text: stepLabel(r) });
      const area = h('div', { class: 'abs', style: `right:34px;top:${y + 3}px;font:700 14px/1 var(--sans);color:#6f8ec4;letter-spacing:0.12em;text-transform:uppercase`, text: AREA[r.service] ?? r.service });
      const barW = 506;
      const track = h('div', { class: 'abs', style: `left:34px;top:${y + 32}px;width:${barW}px;height:8px;background:#13306a;border-radius:4px` });
      const bar = h('div', { class: 'abs', style: `left:${34 + (r.ms / total) * barW}px;top:${y + 32}px;width:${Math.max(8, (Math.max(r.dur, 0.8) / total) * barW)}px;height:8px;background:${r.kind === 'event' && !r.name.includes('->') ? '#ffb83d' : '#6fa3f0'};border-radius:4px;transform-origin:0 50%` });
      g.append(track, bar, name, area);
      const at = t0 + 0.9 + i * 0.45;
      S.rise(name, at, 0.5, 14);
      S.fade(area, at + 0.05, 0.4);
      S.fade(track, at, 0.4);
      S.key(bar, 'sx', at, 0.0, 'linear').key(bar, 'sx', at + 0.5, 1, 'out');
    });
    const note = h('div', { class: 'fc-note', html: f.note });
    g.append(note);
    S.fade(note, t0 + 3.6, 0.5);
    return;
  }

  const prod = h('div', { class: 'fchip svc', style: 'left:34px;top:84px', text: f.producer });
  const ev = h('div', { class: 'fchip ev', style: 'left:34px;top:188px', text: f.event });
  const l1 = h('div', { class: 'fc-side', style: 'top:100px', text: 'does the work' });
  const l2 = h('div', { class: 'fc-side', style: 'top:204px', text: 'announces' });
  const l3 = h('div', { class: 'fc-step', style: 'left:98px;top:268px', text: 'Received by' });
  g.append(prod, ev, l1, l2, l3);
  const rowTop = (i) => 298 + i * 56;
  const last = rowTop(f.receivers.length - 1) + 22;
  const svg = s('svg', { width: 574, height: 673, style: 'position:absolute;left:0;top:0;overflow:visible' });
  const stroke = { fill: 'none', 'stroke-width': 2, 'stroke-linecap': 'round' };
  const link1 = s('path', { d: 'M58 130V188', stroke: '#6fa3f0', ...stroke });
  const trunk = s('path', { d: `M58 234V${last}`, stroke: '#2a4c93', ...stroke });
  svg.append(link1, trunk);
  g.append(svg);
  S.pop(prod, t0 + 0.5, 0.45, 0.94);
  S.fade(l1, t0 + 0.7, 0.4);
  S.draw(link1, t0 + 0.95, 0.4);
  S.pop(ev, t0 + 1.2, 0.45, 0.94);
  S.fade(l2, t0 + 1.4, 0.4);
  S.fade(l3, t0 + 1.8, 0.4);
  S.draw(trunk, t0 + 1.65, 0.7);
  f.receivers.forEach((name, i) => {
    const y = rowTop(i);
    const at = t0 + 1.9 + i * 0.26;
    const br = s('path', { d: `M58 ${y + 22}H92`, stroke: '#2a4c93', ...stroke });
    svg.append(br);
    S.draw(br, at, 0.3);
    const chip = h('div', { class: 'fchip q', style: `left:96px;top:${y}px`, text: name });
    g.append(chip);
    S.rise(chip, at + 0.12, 0.45, 12);
  });
  const note = h('div', { class: 'fc-note', html: f.note });
  g.append(note);
  S.fade(note, t0 + 3.3, 0.5);
}

/* ------------------------------------------------------------------ the scene */
export async function build(tl) {
  const S = tl.scene('s03', SCENES.s03.start, SCENES.s03.end);
  S.root.classList.add('dark');
  const trace = await (await fetch('/footage/trace.json')).json();
  const names = [...new Set(BEATS.flatMap((b) => b.plays.map((p) => p.shot)))];
  const shots = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await loadShot(n)])));
  const T0 = SCENES.s03.start;

  const ch = chapter(S, '02', 'One candidate');
  const who = h('div', { class: 'abs', style: 'left:96px;top:104px;font:500 21px/1 var(--sans);letter-spacing:0.06em;color:#c3d6f3', text: 'Asha Rao · roll SG26000001' });
  S.root.append(who);
  S.fade(ch, T0 + 0.1, 0.5).fade(who, T0 + 0.3, 0.5);

  /* the rail of ten beats */
  const RX0 = 790, RX1 = 1824, RY = 92;
  const xs = BEAT_NAMES.map((_, i) => RX0 + ((RX1 - RX0) * i) / 9);
  S.root.append(h('div', { class: 'jr-line', style: `left:${RX0}px;top:${RY - 1}px;width:${RX1 - RX0}px` }));
  const prog = h('div', { class: 'jr-line', style: `left:${RX0}px;top:${RY - 1}px;width:0px;background:#f2a21a` });
  S.root.append(prog);
  const nodes = xs.map((x, i) => {
    const n = h('div', { class: 'jr-node', style: `left:${x}px;top:${RY}px`, text: String(i + 1) });
    const l = h('div', { class: 'jr-label', style: `left:${x}px;top:${RY + 28}px`, text: BEAT_NAMES[i] });
    S.root.append(n, l);
    return { n, l };
  });
  BEAT_START.forEach((t, i) => S.key(prog, 'w', t - 0.01, i === 0 ? 0 : xs[i - 1] - RX0, 'linear').key(prog, 'w', t + 0.6, xs[i] - RX0, 'out'));
  S.fn((t) => {
    nodes.forEach(({ n, l }, i) => {
      const start = BEAT_START[i], end = start + BEAT_DUR[i];
      const state = t >= end - 1e-6 ? 'done' : t >= start - 1e-6 ? 'on' : '';
      n.className = `jr-node ${state}`;
      l.className = `jr-label ${state === 'on' ? 'on' : ''}`;
    });
  });

  /* the real UI: one browser window, one tablet */
  const { frame, pane, bar } = browser(S, { ...FRAME, url: BEATS[0].urls[0][1], dark: true });
  const urlEl = frame.querySelector('.frame-url');
  const tab = h('div', { class: 'tablet', style: `left:${TAB.x}px;top:${TAB.y}px;width:${TAB.w}px;height:${TAB.h}px` }, h('i'));
  S.root.append(tab);
  const tpane = S.pane({ parent: tab, w: TAB.w - 2 * TAB.bezel, h: TAB.h - 2 * TAB.bezel - 6, x: TAB.bezel, y: TAB.bezel + 6, radius: 18 });
  S.fade(frame, T0, 0.5);
  S.key(tab, 'o', T0, 0, 'linear');

  const card = h('div', { class: 'flowcard', style: `left:${FLOW.x}px;top:${FLOW.y}px;width:${FLOW.w}px;height:${FLOW.h}px` });
  S.root.append(card);
  S.rise(card, T0 + 0.1, 0.7, 24);

  const urlTimes = [];
  BEATS.forEach((B, i) => {
    const t0 = BEAT_START[i], d = BEAT_DUR[i];
    const P = B.tablet ? tpane : pane;
    /* footage */
    let at = t0;
    B.plays.forEach((p, k) => {
      const shot = shots[p.shot];
      const len = p.len !== undefined ? p.len : t0 + d - at;
      P.play(shot, { at, until: Math.min(t0 + d, at + len), from: p.from, speed: p.speed ?? 1 });
      at += len;
    });
    B.cams.forEach(([dt, v]) => P.camera(t0 + dt, v, 'inOut'));
    // the camera holds its last view to the end of the beat, so a cut is a cut and not a move
    P.camera(t0 + d - 0.01, B.cams.at(-1)[1], 'linear');
    B.urls.forEach(([dt, u]) => urlTimes.push([t0 + dt, u]));
    /* window or tablet on stage */
    if (B.tablet) {
      S.key(frame, 'o', t0 - 0.01, 1, 'linear').key(frame, 'o', t0 + 0.35, 0, 'out').key(frame, 'o', t0 + d - 0.35, 0, 'linear').key(frame, 'o', t0 + d, 1, 'out');
      S.key(tab, 'o', t0 - 0.01, 0, 'linear').key(tab, 'o', t0 + 0.4, 1, 'out').key(tab, 'o', t0 + d - 0.4, 1, 'linear').key(tab, 'o', t0 + d, 0, 'in');
      S.key(tab, 'y', t0 - 0.01, 22, 'linear').key(tab, 'y', t0 + 0.5, 0, 'out');
    }
    flowGroup(S, card, B.flow, t0, d, trace);
    /* headline */
    const hx = B.tablet ? FLOW.x : 96;
    const g = h('div', { class: 'abs', style: 'left:0;top:0;width:1920px;height:1080px;pointer-events:none' });
    S.root.append(g);
    const hy = B.tablet ? 892 : 902;
    g.append(
      h('div', { class: 'hl-n', style: `left:${hx}px;top:${hy}px`, text: String(i + 1).padStart(2, '0') }),
      h('div', { class: 'hl-t', style: `left:${hx + 58}px;top:${hy - 16}px`, text: BEAT_NAMES[i] }),
      h('div', { class: 'hl-s', style: `left:${hx}px;top:${hy + 62}px;width:${B.tablet ? 574 : 1100}px`, text: B.sub }),
    );
    S.fade(g, t0 + 0.15, 0.4).out(g, t0 + d - 0.28, 0.25);
    S.key(g, 'y', t0 + 0.15, 14, 'linear').key(g, 'y', t0 + 0.65, 0, 'out');
  });
  S.fn((t) => {
    let u = urlTimes[0][1];
    for (const [ut, url] of urlTimes) if (t >= ut) u = url;
    if (urlEl.textContent !== u) urlEl.textContent = u;
  });

  /* a dip between two beats, over the footage only */
  const masks = [
    h('div', { class: 'cutmask', style: `left:${FRAME.x}px;top:${FRAME.y + bar}px;width:${FRAME.w}px;height:${FRAME.h - bar}px` }),
  ];
  S.root.append(masks[0]);
  BEAT_START.slice(1).forEach((t) => {
    S.key(masks[0], 'o', t - 0.14, 0, 'linear').key(masks[0], 'o', t, 0.85, 'linear').key(masks[0], 'o', t + 0.22, 0, 'out');
  });

  S.out(S.root, SCENES.s03.end - 0.4, 0.4, 'in');
  rail(S, { chapters: [{ start: 9, end: 39 }, { start: 39, end: 111 }, { start: 111, end: 167 }, { start: 167, end: 176 }] });
}
