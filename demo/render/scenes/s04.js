/* Scene 4, 'Break it, on purpose': the film's proof. A real run (tools/scenario-live.mjs) is played back in real time on its own clock: six thousand admit cards issued while the card
   worker is killed three times, then every platform check run against the live system.
   What is real: the log lines (the scenario's own output, said in plain words, at the moment each was printed), the worker's three deaths and returns (the moments its container died and
   started again), the card counts (what the platform reported, every 250 ms), the Admit card desk (recorded during the same run). The only thing sped up is the 15 s of silence before the
   last check (cues.js: S4.waitSpeed), labelled on screen. The picture of the 80 checks is the portal's own grouping of them (ten rules and the supporting checks); the checks themselves ran
   as one step, so how fast the bubbles fill is the film's, not the run's.
   Nothing here names a service, a queue or a technology: the log is translated. Every time comes from cues.js (and the sfx file this scene shares its key moments with). */
import { EASE, clamp, h, lerp, loadShot, s } from '../engine.js';
import { S4, SCENES, capToVideo as V } from '../cues.js';
import { C, bubble, counter, frameWindow, head, omrField, stamp, tag } from '../kit.js';
import { BOARD, CHECKS, LOGHL, OPEN, RING, VERDICT } from '../sfx/s04.js';

const T0 = SCENES.s04.start;
const T1 = SCENES.s04.end;

/* the left panel is the work (the count, the chart, the worker), the right panel the evidence (the log, the real screen, then the checks) */
const LX = 96;
const LW = 944;
const RX = 1088;
const RW = 736;
const Y = { lab: 108, num: 134, st: 322, chart: 426, pulse: 706, kpi: 868 };
const CH = { h: 266 };
const PU = { h: 140 };
const CON = { y: 108, h: 516, tall: 916 };
const WIN = { y: 652, h: 372 };
const LINE = 40;

const fmt = (n) => Math.round(n).toLocaleString('en-US');
const videoToCap = (v) => {
  const a = V(S4.waitFrom);
  const b = V(S4.waitTo);
  if (v <= a) return S4.c0 + (v - S4.v0);
  if (v <= b) return S4.waitFrom + (v - a) * S4.waitSpeed;
  return S4.waitTo + (v - b);
};

const CSS = `
.s4w { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; pointer-events: none; }
.s4a { position: absolute; }
.s4-hair { position: absolute; background: rgba(255, 255, 255, 0.14); }
.s4-big { position: absolute; font: 800 256px/1 var(--sans); letter-spacing: -0.02em; color: #fff; white-space: nowrap; }
.s4-big.red { color: var(--red-on-navy); }
.s4-cap { position: absolute; font: 600 36px/1.25 var(--sans); color: var(--on-navy-2); white-space: nowrap; }
.s4-kl { position: absolute; display: flex; align-items: center; gap: 18px; font: 500 32px/1.2 var(--sans); color: var(--on-navy-2); white-space: nowrap; }
.s4-kn { flex: none; width: 46px; height: 46px; border-radius: 50%; border: 3px solid var(--red-on-navy); display: grid; place-items: center; font: 700 26px/1 var(--sans); color: var(--red-on-navy); }
.s4-num { position: absolute; font: 800 176px/1 var(--sans); letter-spacing: -0.02em; color: #fff; white-space: nowrap; transform-origin: 0 60%; }
.s4-num.done { color: var(--green-on-navy); }
.s4-of { position: absolute; font: 700 46px/1 var(--sans); color: var(--on-navy-3); white-space: nowrap; }
.s4-wn { position: absolute; font: 800 96px/1 var(--sans); letter-spacing: -0.02em; color: var(--on-navy-3); white-space: nowrap; }
.s4-wn.on { color: #fff; }
.s4-wl { position: absolute; font: 600 28px/1.2 var(--sans); color: var(--on-navy-2); white-space: nowrap; }
.s4-st { font: 600 32px/1.2 var(--sans); color: var(--on-navy-2); white-space: nowrap; }
.s4-st b { color: #fff; font-weight: 700; }
.s4-kpi { position: absolute; top: ${Y.kpi}px; height: 134px; }
.s4-kpi.sep { border-left: 2px solid rgba(255, 255, 255, 0.14); padding-left: 28px; }
.s4-kpi .k { height: 58px; display: flex; align-items: flex-end; font: 700 24px/1.2 var(--sans); letter-spacing: 0.08em; text-transform: uppercase; color: var(--on-navy-3); }
.s4-kpi .v { margin-top: 8px; font: 800 64px/1 var(--sans); letter-spacing: -0.02em; color: #fff; white-space: nowrap; }
.s4-kpi .v small { font: 700 30px/1 var(--sans); letter-spacing: 0; color: var(--on-navy-3); margin-left: 8px; }
.s4-kpi .v.bad { color: var(--red-on-navy); }
.s4-kpi .v.good { color: var(--green-on-navy); }
.s4-ax { font: 600 24px/1 var(--sans); fill: var(--on-navy-3); }
.s4-kt { font: 700 24px/1 var(--sans); fill: var(--red-on-navy); letter-spacing: 0.06em; }
.s4-conbar { position: absolute; left: 0; right: 0; top: 0; height: 58px; display: flex; align-items: center; justify-content: space-between; padding: 0 20px; border-bottom: 2px solid rgba(255, 255, 255, 0.12); }
.s4-conbody { position: absolute; left: 0; right: 0; top: 58px; overflow: hidden; }
.s4-ln { position: absolute; left: 0; right: 0; height: ${LINE}px; display: flex; align-items: center; padding: 0 16px 0 20px; font: 500 25px/1 var(--mono); color: var(--on-navy-2); white-space: nowrap; }
.s4-ln .tm { width: 112px; flex: none; font-size: 24px; color: var(--on-navy-3); }
.s4-ln .dot { flex: none; width: 14px; height: 14px; margin-right: 14px; border-radius: 50%; }
.s4-ln.ok .dot, .s4-ln.fin .dot { background: var(--green-on-navy); }
.s4-ln.hot .dot { background: var(--red-on-navy); }
.s4-ln.dim { color: var(--on-navy-3); }
.s4-ln.hot { color: var(--red-on-navy); font-weight: 600; }
.s4-ln.ok { color: var(--green-on-navy); }
.s4-ln.step, .s4-ln.fin { color: #fff; font-weight: 600; }
.s4-ln.sub { color: var(--on-navy-3); font-weight: 400; }
.s4-ln.lit { color: #fff; }
.s4-glow { position: absolute; left: 0; right: 0; height: ${LINE}px; background: rgba(242, 162, 26, 0.14); box-shadow: inset 6px 0 0 var(--sun-500); opacity: 0; pointer-events: none; }
.s4-bt { position: absolute; font: 600 25px/1.2 var(--sans); color: var(--on-navy-2); white-space: nowrap; }
.s4-bc { position: absolute; right: 0; font: 600 24px/1 var(--sans); color: var(--on-navy-3); white-space: nowrap; }
`;

function addStyle() {
  if (document.getElementById('s04-style')) return;
  document.head.append(h('style', { id: 's04-style', text: CSS }));
}

/* a line the scenario printed -> what the log says (null: not shown). [pattern, text, kind, second line] */
const KILL_WHERE = ['after the run is planned', 'after a batch is saved', 'in the middle of a batch'];
const SAYS = [
  [/^>\s*build the world/, () => 'Setting up an exam of 6,000', 'plain'],
  [/^exam \S+: (\d+) shifts/, (m) => `Exam planned: ${m[1]} shifts`, 'plain'],
  [/^seeded (\d+) applicants/, (m) => `${fmt(+m[1])} applicants added`, 'plain'],
  [/^(\d+) centres in (\d+) districts/, (m) => `${m[1]} centres in ${m[2]} districts`, 'plain'],
  [/^allocation FULL APPLIED: \d+ seated in (\d+) ms/, (m) => `Everyone seated in ${(m[1] / 1000).toFixed(1)} s`, 'ok'],
  [/^>\s*release the admit cards/, () => 'Releasing all 6,000 admit cards', 'step'],
  [/^>\s*kill #(\d)/, (m) => `Kill ${m[1]} set: ${KILL_WHERE[m[1] - 1]}`, 'dim'],
  [/^kills: kill #1 landed at (\d+)\/\d+ done; kill #2 landed at (\d+)\/\d+ done; kill #3 landed at (\d+)\/\d+/, (m) => `Kills landed at ${fmt(+m[1])}, ${fmt(+m[2])}, ${fmt(+m[3])} cards`, 'plain'],
  [/^PASS\s+kill #1/, () => 'A new worker took over each time', 'ok'],
  [/^PASS\s+kill #[23]/, null],
  [/^>\s*wait for the run/, () => 'Waiting for the run to finish', 'dim'],
  [/^cards issued (\d+)\/(\d+)/, (m) => `Cards issued: ${fmt(+m[1])} of ${fmt(+m[2])}`, 'plain'],
  [/^run run-\S+: (\d+)\/(\d+) done in (\d+)s/, (m) => `Run finished: ${fmt(+m[1])} of ${fmt(+m[2])} in ${m[3]} s`, 'fin', () => 'including three restarts'],
  [/^PASS\s+the run planned a card for every candidate/, () => 'Every candidate has exactly one card', 'ok'],
  [/^PASS\s+the run finished with every card done/, null],
  [/^PASS\s+N cards ISSUED/, null],
  [/^PASS\s+nothing is parked/, null],
  [/^>\s*ledger history/, null],
  [/^PASS\s+ledger: exactly N card/, () => 'A repeated batch made no extra cards', 'ok'],
  [/^PASS\s+ledger: N distinct/, null],
  [/^PASS\s+ledger: card.queued ordinals/, () => 'Numbered 1 to 6,000: no gaps', 'ok'],
  [/^PASS\s+ledger: cards.run_completed/, null],
  [/^>\s*lookup read model/, null],
  [/^>\s*check (\d+) candidates/, (m) => `Spot-check of ${m[1]} candidates`, 'step'],
  [/^PASS\s+every sampled candidate has exactly one card/, () => 'All 200 pass: card, QR code and PDF', 'ok'],
  [/^PASS\s+every sampled/, null],
  [/^PASS\s+the (public )?QR check/, null],
  [/^PASS\s+each download/, null],
  [/^PASS\s+a candidate cannot/, null],
  [/^PASS\s+the card worker process/, null],
  [/^card process now/, null],
  [/^>\s*verify every platform invariant/, () => 'Running all 80 checks', 'step'],
  [/^PASS\s+all 80 service invariants hold/, () => 'All 80 platform checks hold', 'fin'],
  [/^PASS\s+#04.*?(\d+) checks/, (m) => `Scenario 4 passed: ${m[1]} checks`, 'fin'],
];

export async function build(tl) {
  addStyle();
  const [term, samplesRaw, events, desk] = await Promise.all([
    fetch('/footage/scenario4/terminal.json').then((r) => r.json()),
    fetch('/footage/scenario4/samples.json').then((r) => r.json()),
    fetch('/footage/scenario4/events.json').then((r) => r.json()),
    loadShot('cards-live'),
  ]);
  const S = tl.scene('s04', T0, T1, { tone: 'deep' });
  const cam = h('div', { class: 's4w' });
  S.root.append(cam);

  /* ---------------------------------------------------------------- the recorded run, on its own clock (seconds since the command started) */
  const capOf = (ms) => (ms - term.startEpochMs) / 1000;
  const samples = samplesRaw.map((p) => ({ c: capOf(p.t), v: p.issued }));
  const lines = term.lines.map((l) => ({ c: capOf(l.t), text: l.text.trim() })).filter((l) => l.text);
  const lineOf = (re) => lines.find((l) => re.test(l.text));
  const RELEASE = lineOf(/^>\s*release the admit cards/).c;
  const FINISH = lineOf(/^run run-\S+: 6000\/6000 done/).c;
  const VERIFY = lineOf(/^>\s*verify every platform invariant/).c;
  const VERIFIED = lineOf(/^PASS\s+all 80 service invariants hold/).c;
  const worker = events.filter((e) => /cards-worker/.test(e.container ?? ''));
  const deaths = worker.filter((e) => e.action === 'die').map((e) => capOf(e.t));
  const restarts = deaths.map((d) => capOf(worker.find((e) => e.action === 'start' && capOf(e.t) > d).t));
  const KV = deaths.map(V);
  const RV = restarts.map(V);
  const SV = lines.filter((l) => /^>\s*kill #\d/.test(l.text)).map((l) => V(l.c));
  const T_RELEASE = V(RELEASE);
  const T_WAIT0 = V(S4.waitFrom);
  const T_WAIT1 = V(S4.waitTo);
  const FIN_S = Math.round(FINISH - RELEASE);
  const FAST = `x${S4.waitSpeed}`;

  const issuedAt = (c) => {
    let lo = 0;
    let hi = samples.length - 1;
    if (c <= samples[0].c) return samples[0].v;
    if (c >= samples[hi].c) return samples[hi].v;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].c <= c) lo = mid;
      else hi = mid;
    }
    return lerp(samples[lo].v, samples[hi].v, (c - samples[lo].c) / (samples[hi].c - samples[lo].c));
  };
  const T_DONE = V(FINISH);

  /* ================================================================ 1. the set-up, on the first line: "6,000" counts up and lands on "cards", "3" lands on "kill", the three stages on "different stages" */
  const act1 = h('div', { class: 's4w' });
  cam.append(act1);
  omrField(S, act1, { x: 1060, y: 92, w: 800, h: 430, t0: T0 - 0.1, every: 0.09 });
  head(S, { kicker: 'Scenario four \u00b7 a real run, recorded live', title: 'Break it, on purpose.', x: 96, y: 128, w: 1500, size: 120, lines: 1, t0: T0 - 0.15, parent: act1 });

  const RY = 580;
  const hair = h('div', { class: 's4-hair', style: `left:96px;top:${RY - 44}px;width:0;height:2px` });
  act1.append(hair);
  S.key(hair, 'w', OPEN.count0 - 0.35, 0, 'linear').key(hair, 'w', OPEN.count0 + 0.2, 1728, 'out');
  const statement = (x, value, label, { t0, t1, capAt, red = false, ease = 'out' }) => {
    const n = h('div', { class: `s4-big${red ? ' red' : ''}`, style: `left:${x}px;top:${RY}px`, text: '0' });
    const l = h('div', { class: 's4-cap', style: `left:${x + 4}px;top:${RY + 262}px`, text: label });
    act1.append(n, l);
    counter(S, n, { from: 0, to: value, t0, t1, ease });
    S.rise(n, t0 - 0.05, 0.4, 30);
    S.rise(l, capAt, 0.35, 16);
    return n;
  };
  statement(96, 6000, 'admit cards to issue', { t0: OPEN.count0, t1: OPEN.six, capAt: OPEN.six - 0.1, ease: 'soft' });
  const three = statement(900, 3, 'kills of the card worker', { t0: OPEN.kill - 0.5, t1: OPEN.kill + 0.1, capAt: OPEN.kill - 0.1, red: true, ease: 'linear' });
  S.key(three, 's', OPEN.kill, 1.08, 'linear').key(three, 's', OPEN.kill + 0.33, 1, 'out');
  three.style.transformOrigin = '0 60%';
  ['Right after the run is planned', 'After a batch is saved', 'In the middle of a batch'].forEach((text, i) => {
    const row = h('div', { class: 's4-kl', style: `left:1110px;top:${622 + i * 72}px` }, h('span', { class: 's4-kn', text: String(i + 1) }), text);
    act1.append(row);
    S.rise(row, OPEN.stages + i * 0.15, 0.3, 14);
  });
  S.out(act1, OPEN.hand, 0.2, 'in');
  S.key(act1, 'x', OPEN.hand, 0, 'linear').key(act1, 'x', OPEN.hand + 0.22, -90, 'in');
  S.key(act1, 's', T0, 1, 'linear').key(act1, 's', OPEN.hand + 0.22, 1.03, 'linear');

  /* ================================================================ 2. the left panel: the count, the chart, the worker, the numbers */
  const left = h('div', { class: 's4w' });
  cam.append(left);
  const IN = OPEN.hand + 0.08;

  const lab = h('div', { class: 'kicker abs', style: `left:${LX}px;top:${Y.lab}px;font-size:24px`, text: 'Setting up the exam' });
  left.append(lab);
  S.rise(lab, IN, 0.35, 12);

  /* before the release: the three numbers the set-up printed, as empty cells that fill at the moment each line was printed */
  const world = h('div', { class: 's4w' });
  left.append(world);
  const seatedMs = +lineOf(/^allocation FULL APPLIED/).text.match(/seated in (\d+) ms/)[1];
  const cells = [
    { c: lineOf(/^seeded \d+ applicants/).c, to: +lineOf(/^seeded (\d+) applicants/).text.match(/^seeded (\d+)/)[1], label: 'applicants added' },
    { c: lineOf(/^\d+ centres in \d+ districts/).c, to: +lineOf(/^\d+ centres/).text.match(/^(\d+) centres/)[1], label: `centres in ${lineOf(/^\d+ centres/).text.match(/in (\d+) districts/)[1]} districts` },
    { c: lineOf(/^allocation FULL APPLIED/).c, to: 6000, label: `seated in ${(seatedMs / 1000).toFixed(1)} s` },
  ].map((d, i) => {
    const x = LX + i * (LW / 3);
    const val = h('div', { class: 's4-wn', style: `left:${x - 2}px;top:${Y.num + 22}px`, text: '\u2014' });
    const cap = h('div', { class: 's4-wl', style: `left:${x}px;top:${Y.num + 130}px`, text: d.label });
    world.append(val, cap);
    S.rise(val, IN + 0.1 + i * 0.05, 0.35, 16);
    S.rise(cap, IN + 0.15 + i * 0.05, 0.35, 12);
    return { ...d, v: V(d.c), el: val };
  });

  /* the count */
  const num = h('div', { class: 's4-num', style: `left:${LX - 6}px;top:${Y.num}px`, text: '0' });
  const of = h('div', { class: 's4-of', style: `left:${LX + 560}px;top:${Y.num + 106}px`, text: 'of 6,000' });
  left.append(num, of);
  S.out(world, T_RELEASE - 0.4, 0.2, 'in');
  S.rise(num, T_RELEASE - 0.12, 0.4, 20);
  S.rise(of, T_RELEASE - 0.05, 0.35, 14);
  S.key(num, 's', T_DONE, 1.05, 'linear').key(num, 's', T_DONE + 0.25, 1, 'out');

  /* the phase of the run, in the portal's own tags; at the end it is where the two verdicts land */
  const stRow = h('div', { class: 's4a', style: `left:${LX}px;top:${Y.st}px;width:${LW}px;height:84px;display:flex;align-items:center;gap:22px` });
  const stTag = tag('Setting up', '');
  const stTxt = h('div', { class: 's4-st', text: 'Exam of 6,000 candidates' });
  stRow.append(stTag, stTxt);
  const verdicts = h('div', { class: 's4a', style: `left:${LX}px;top:${Y.st}px;width:${LW}px;height:84px;display:flex;align-items:center;gap:24px` });
  left.append(stRow, verdicts);
  S.rise(stRow, IN + 0.2, 0.35, 12);
  S.out(stRow, VERDICT.gaps - 0.3, 0.2, 'in');
  for (const [text, t] of [['No gaps', VERDICT.gaps], ['No duplicates', VERDICT.duplicates]]) {
    const el = stamp(S, { text, tone: 'green', size: 46, t, parent: verdicts });
    el.style.position = 'relative';
    el.style.left = '0';
    el.style.top = '0';
  }
  const sep = h('div', { class: 's4-hair', style: `left:${RX - 24}px;top:${CON.y}px;width:2px;height:0` });
  left.append(sep);
  S.key(sep, 'h', IN, 0, 'linear').key(sep, 'h', IN + 0.5, 916, 'out');

  /* ---- the chart: cards issued against seconds since the release, with the kills marked where they struck */
  const chart = h('div', { class: 's4a', style: `left:${LX}px;top:${Y.chart}px;width:${LW}px;height:${CH.h}px` });
  left.append(chart);
  chart.append(h('div', { class: 'lab abs', style: 'left:0;top:0', text: 'Cards issued, second by second' }));
  const PL = 90;
  const PT = 74;
  const PW = LW - PL - 10;
  const PH = 150;
  const c0 = RELEASE;
  const c1 = RELEASE + 25.5;
  const X = (c) => PL + ((c - c0) / (c1 - c0)) * PW;
  const Yv = (v) => PT + PH * (1 - v / 6000);
  const svg = s('svg', { width: LW, height: CH.h, viewBox: `0 0 ${LW} ${CH.h}`, style: 'position:absolute;left:0;top:0;overflow:visible' });
  chart.append(svg);
  for (const v of [0, 3000, 6000]) {
    svg.append(s('line', { x1: PL, x2: PL + PW, y1: Yv(v), y2: Yv(v), stroke: 'rgba(255,255,255,0.16)', 'stroke-width': 2 }));
    svg.append(s('text', { class: 's4-ax', x: PL - 16, y: Yv(v) + 8, 'text-anchor': 'end', text: fmt(v) }));
  }
  for (const sec of [0, 10, 20]) svg.append(s('text', { class: 's4-ax', x: X(c0 + sec), y: PT + PH + 36, 'text-anchor': sec === 0 ? 'start' : 'middle', text: `${sec} s` }));
  const killEls = KV.map((_, i) => {
    const x = X(deaths[i]);
    const line = s('line', { x1: x, x2: x, y1: PT - 26, y2: PT - 26, stroke: 'var(--red-on-navy)', 'stroke-width': 3 });
    const label = s('text', { class: 's4-kt', x: x + 10, y: PT - 4, opacity: 0, text: `KILL ${i + 1}` });
    const dot = s('circle', { cx: x, cy: Yv(issuedAt(deaths[i])), r: 7, fill: 'var(--red-on-navy)', opacity: 0 });
    return { line, label, dot };
  });
  const area = s('path', { d: '', fill: 'rgba(255,255,255,0.06)', stroke: 'none' });
  const series = s('path', { d: '', fill: 'none', stroke: '#ffffff', 'stroke-width': 4, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
  const headDot = s('circle', { r: 9, cx: 0, cy: 0, fill: 'var(--sun-500)', opacity: 0 });
  svg.append(area, ...killEls.map((k) => k.line), series, ...killEls.map((k) => k.dot), ...killEls.map((k) => k.label), headDot);
  S.rise(chart, IN + 0.25, 0.4, 14);

  /* ---- the card worker's pulse: a heartbeat that goes flat when the worker is killed and starts again when it comes back */
  const pulse = h('div', { class: 's4a', style: `left:${LX}px;top:${Y.pulse}px;width:${LW}px;height:${PU.h}px` });
  left.append(pulse);
  const pulseTag = tag('Running', 'ok');
  pulse.append(h('div', { class: 'lab abs', style: 'left:0;top:0', text: 'Card worker' }), h('div', { class: 's4a', style: 'right:0;top:-6px' }, pulseTag));
  const TRH = 100;
  const TRY = PU.h - TRH;
  const flash = h('div', { class: 's4a', style: `left:0;top:${TRY}px;width:${LW}px;height:${TRH}px;border:2px solid var(--red-on-navy);border-radius:6px;opacity:0` });
  const psvg = s('svg', { width: LW, height: TRH, viewBox: `0 0 ${LW} ${TRH}`, style: `position:absolute;left:0;top:${TRY}px` });
  pulse.append(flash, psvg);
  const YB = TRH / 2;
  const AMP = 34;
  const XR = LW - 22;
  const PXS = 132;
  const PERIOD = 0.62;
  const BEAT = [[-0.2, 0], [-0.16, 0.05], [-0.12, 0.12], [-0.08, 0.05], [-0.055, 0], [-0.03, -0.14], [0, 1], [0.035, -0.28], [0.06, 0], [0.13, 0], [0.2, 0.2], [0.27, 0], [0.42, 0]];
  const shape = (u) => {
    if (u <= BEAT[0][0] || u >= BEAT[BEAT.length - 1][0]) return 0;
    for (let i = 1; i < BEAT.length; i++) {
      if (u <= BEAT[i][0]) {
        const [ua, va] = BEAT[i - 1];
        const [ub, vb] = BEAT[i];
        return lerp(va, vb, (u - ua) / (ub - ua));
      }
    }
    return 0;
  };
  /* where the worker is alive: [from, to, the moment of a beat]; the beat starts over each time the worker comes back */
  const ALIVE = [[-Infinity, KV[0], T0], ...KV.map((_, i) => [RV[i], KV[i + 1] ?? Infinity, RV[i] + 0.3])];
  const wave = (tau, anchor) => shape(((((tau - anchor + PERIOD / 2) % PERIOD) + PERIOD) % PERIOD) - PERIOD / 2);
  const alivePath = s('path', { d: '', fill: 'none', stroke: 'var(--green-on-navy)', 'stroke-width': 3.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
  const deadPath = s('path', { d: '', fill: 'none', stroke: 'var(--red-on-navy)', 'stroke-width': 4, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
  const pen = s('circle', { r: 8, cx: XR, cy: YB, fill: 'var(--sun-500)' });
  const cutPath = s('path', { d: '', fill: 'none', stroke: 'var(--red-on-navy)', 'stroke-width': 3, 'stroke-linecap': 'round', opacity: 0.85 });
  psvg.append(s('line', { x1: 0, x2: LW, y1: YB, y2: YB, stroke: 'rgba(255,255,255,0.14)', 'stroke-width': 2 }), cutPath, alivePath, deadPath, pen);
  S.rise(pulse, IN + 0.3, 0.4, 14);

  /* ---- the numbers: kills so far, restarts, and the whole run's seconds and average (counted from when the run was planned; the desk's own figures count from its first card) */
  const KPI = [['Worker kills', 226], ['Worker restarts', 196], ['Whole run', 236], ['Whole-run average', 286]];
  let kx = LX;
  const kpi = KPI.map(([label, w], i) => {
    const m = h('span', { text: '0' });
    const sm = h('small', { text: '' });
    const v = h('div', { class: 'v' }, m, sm);
    const el = h('div', { class: `s4-kpi${i ? ' sep' : ''}`, style: `left:${kx}px;width:${w}px` }, h('div', { class: 'k', text: label }), v);
    kx += w;
    left.append(el);
    S.rise(el, IN + 0.35 + i * 0.05, 0.35, 12);
    return { m, sm, v, last: '' };
  });
  const setKpi = (k, main, small, cls) => {
    const key = `${main}|${small}|${cls}`;
    if (key === k.last) return;
    k.last = key;
    k.m.textContent = main;
    k.sm.textContent = small;
    k.v.className = `v ${cls}`;
  };

  /* ---- a saffron ring follows the voice through "Each time, the worker restarts and the work carries on": the kills, the restarts, the work going on */
  const ring = h('div', { class: 's4a', style: 'left:82px;top:860px;width:224px;height:150px;border:3px solid var(--sun-500);border-radius:8px;opacity:0;pointer-events:none' });
  left.append(ring);
  const ON = { kills: [0, 0, 224, 150], restarts: [262, 0, 152, 150], work: [0, -530, 410, 70] };
  const place = (t, [x, y, w, hh], ease = 'linear') => {
    S.key(ring, 'x', t, x, ease).key(ring, 'y', t, y, ease).key(ring, 'w', t, w, ease).key(ring, 'h', t, hh, ease);
  };
  place(RING.kills, ON.kills);
  place(RING.restarts - 0.12, ON.kills);
  place(RING.restarts + 0.1, ON.restarts, 'inOut');
  place(RING.work - 0.2, ON.restarts);
  place(RING.work + 0.08, ON.work, 'inOut');
  place(RING.end, ON.work);
  S.key(ring, 'o', RING.kills - 0.001, 0, 'linear').key(ring, 'o', RING.kills + 0.15, 1, 'out').key(ring, 'o', RING.end, 1, 'linear').key(ring, 'o', RING.end + 0.25, 0, 'in');

  S.fn((t) => {
    const c = videoToCap(t);
    const issued = issuedAt(c);

    /* the label and the count */
    const released = t >= T_RELEASE - 0.05;
    const want = released ? 'Cards issued' : 'Setting up the exam';
    if (lab.textContent !== want) lab.textContent = want;
    for (const cell of cells) {
      const p = clamp((t - cell.v) / 0.7);
      const txt = t < cell.v ? '\u2014' : fmt(cell.to * EASE.out(p));
      if (cell.el.textContent !== txt) cell.el.textContent = txt;
      cell.el.classList.toggle('on', t >= cell.v);
    }
    const done = t >= T_DONE;
    const txt = fmt(issued);
    if (num.textContent !== txt) num.textContent = txt;
    if (num.classList.contains('done') !== done) num.classList.toggle('done', done);

    /* the phase */
    let phase;
    if (t < V(cells[2].c)) phase = ['Setting up', '', 'Exam of 6,000 candidates'];
    else if (t < T_RELEASE) phase = ['Ready', '', '6,000 candidates seated'];
    else if (!done) phase = ['In progress', 'now', `<b>${Math.floor((issued / 6000) * 100)}%</b> done`];
    else phase = ['Finished', 'ok', `<b>6,000 of 6,000</b> in ${FIN_S} s, start to finish`];
    const key = phase.join('|');
    if (stRow.dataset.k !== key) {
      stRow.dataset.k = key;
      stTag.textContent = phase[0];
      stTag.className = `f-tag ${phase[1]}`;
      stTxt.innerHTML = phase[2];
    }

    /* the chart */
    const cEnd = Math.min(c, FINISH);
    const pts = [[c0, 0]];
    if (cEnd > c0) {
      for (const p of samples) if (p.c > c0 && p.c < cEnd) pts.push([p.c, p.v]);
      pts.push([cEnd, issuedAt(cEnd)]);
    }
    const d = pts.map(([pc, pv], i) => `${i ? 'L' : 'M'}${X(pc).toFixed(1)} ${Yv(pv).toFixed(1)}`).join('');
    series.setAttribute('d', pts.length > 1 ? d : '');
    area.setAttribute('d', pts.length > 1 ? `${d}L${X(cEnd).toFixed(1)} ${Yv(0).toFixed(1)}L${X(c0).toFixed(1)} ${Yv(0).toFixed(1)}Z` : '');
    if (cEnd > c0) {
      headDot.setAttribute('cx', X(cEnd).toFixed(1));
      headDot.setAttribute('cy', Yv(issuedAt(cEnd)).toFixed(1));
      headDot.setAttribute('fill', done ? 'var(--green-on-navy)' : 'var(--sun-500)');
      headDot.setAttribute('opacity', 1);
    } else headDot.setAttribute('opacity', 0);
    killEls.forEach((k, i) => {
      const p = clamp((t - KV[i]) / 0.25);
      k.line.setAttribute('y2', (PT - 26 + p * (PH + 26)).toFixed(1));
      k.label.setAttribute('opacity', p.toFixed(2));
      k.dot.setAttribute('opacity', p >= 1 ? 1 : 0);
    });

    /* the worker: where it is alive, the heartbeat; where it is dead, a flat red line */
    const lo = t - XR / PXS - 0.3;
    const xo = (tau) => XR - (t - tau) * PXS;
    let alive = '';
    let dead = '';
    let cut = '';
    for (const [a, b, anchor] of ALIVE) {
      const from = Math.max(a, lo);
      const to = Math.min(b, t);
      if (from >= to) continue;
      const ts = [from, to];
      for (let m = Math.floor((from - anchor) / PERIOD) - 1; anchor + m * PERIOD - 0.2 <= to; m++) {
        for (const [u] of BEAT) {
          const tau = anchor + m * PERIOD + u;
          if (tau > from && tau < to) ts.push(tau);
        }
      }
      ts.sort((p, q) => p - q);
      alive += ts.map((tau, i) => `${i ? 'L' : 'M'}${xo(tau).toFixed(1)} ${(YB - AMP * wave(tau, anchor)).toFixed(1)}`).join('');
    }
    for (let i = 0; i < KV.length; i++) {
      if (t >= KV[i] && KV[i] >= lo) cut += `M${xo(KV[i]).toFixed(1)} 6L${xo(KV[i]).toFixed(1)} ${TRH - 6}`;
      const from = Math.max(KV[i], lo);
      const to = Math.min(RV[i], t);
      if (from >= to) continue;
      const ya = YB - AMP * wave(KV[i], ALIVE[i][2]);
      dead += `${KV[i] >= lo ? `M${xo(KV[i]).toFixed(1)} ${ya.toFixed(1)}L` : 'M'}${xo(from).toFixed(1)} ${YB}L${xo(to).toFixed(1)} ${YB}`;
    }
    cutPath.setAttribute('d', cut);
    alivePath.setAttribute('d', alive);
    deadPath.setAttribute('d', dead);
    const live = ALIVE.find(([a, b]) => t >= a && t < b);
    pen.setAttribute('cy', live ? (YB - AMP * wave(t, live[2])).toFixed(1) : YB);
    let state = 'run';
    for (let i = 0; i < KV.length; i++) {
      if (t >= SV[i] && t < KV[i]) state = `set${i + 1}`;
    }
    for (let i = 0; i < KV.length; i++) {
      if (t >= KV[i] && t < RV[i]) state = 'stop';
      else if (t >= RV[i] && t < RV[i] + 1.4) state = 'again';
    }
    if (pulseTag.dataset.k !== state) {
      pulseTag.dataset.k = state;
      const armed = state.startsWith('set');
      pulseTag.textContent = armed ? `Kill ${state.slice(3)} set` : { run: 'Running', stop: 'Stopped', again: 'Started again' }[state];
      pulseTag.className = `f-tag ${state === 'stop' ? 'bad' : armed ? '' : 'ok'}`;
      pulseTag.style.cssText = armed ? 'background:rgba(242,162,26,0.16);color:var(--sun-400)' : '';
    }
    let fl = 0;
    for (const k of KV) if (t >= k) fl = Math.max(fl, 1 - (t - k) / 0.8);
    flash.style.opacity = clamp(fl).toFixed(3);

    /* the numbers */
    const kills = KV.filter((k) => t >= k).length;
    const back = RV.filter((k) => t >= k).length;
    const el = done ? FIN_S : Math.max(0, Math.min(FIN_S - 1, Math.round(c - RELEASE)));
    setKpi(kpi[0], String(kills), ' of 3', kills ? 'bad' : '');
    setKpi(kpi[1], String(back), '', back ? 'good' : '');
    setKpi(kpi[2], t < T_RELEASE ? '0' : String(el), ' s', '');
    const spent = done ? FIN_S : Math.max(0.5, c - RELEASE);
    setKpi(kpi[3], t < T_RELEASE || issued < 1 ? '\u2014' : fmt(Math.min(issued, 6000) / spent), t < T_RELEASE || issued < 1 ? '' : ' cards/s', done ? 'good' : '');
  });

  /* ================================================================ 3. the right panel: the log, then the real screen */
  const right = h('div', { class: 's4w' });
  cam.append(right);
  const fast = tag(FAST, 'now');
  fast.style.textTransform = 'none';
  fast.style.visibility = 'hidden';
  const con = h('div', { class: 'f-term', style: `left:${RX}px;top:${CON.y}px;width:${RW}px;height:${CON.tall}px` });
  const conBody = h('div', { class: 's4-conbody' });
  const conIn = h('div', { class: 'abs', style: 'left:0;top:4px;right:0;height:0' });
  conBody.append(conIn);
  con.append(h('div', { class: 's4-conbar' }, h('span', { class: 'lab', text: 'Run log \u00b7 recorded live' }), fast), conBody);
  right.append(con);
  S.rise(con, IN + 0.05, 0.4, 16);

  const rows = [];
  for (const l of lines) {
    for (const [re, say, kind, sub] of SAYS) {
      const m = l.text.match(re);
      if (!m) continue;
      if (say) rows.push({ c: l.c, text: say(m), kind, sub: sub?.(m) });
      break;
    }
  }
  deaths.forEach((d, i) => {
    rows.push({ c: d, text: `Worker stopped \u00b7 kill ${i + 1} of 3`, kind: 'hot' });
    rows.push({ c: restarts[i], text: 'Worker started again', kind: 'ok' });
  });
  rows.sort((a, b) => a.c - b.c);
  const entries = [];
  let prev = -Infinity;
  for (const r of rows) {
    const v = Math.max(V(r.c), prev + 0.1);
    prev = v;
    const rel = r.c - RELEASE;
    const clock = Math.abs(rel) < 0.05 ? '0.0 s' : `${rel < 0 ? '\u2212' : '+'}${Math.abs(rel).toFixed(1)} s`;
    entries.push({ v, kind: r.kind, clock, text: r.text });
    if (r.sub) {
      prev = v + 0.1;
      entries.push({ v: prev, kind: 'sub', clock: '', text: r.sub });
    }
  }
  const lns = entries.map((e, i) => {
    const el = h('div', { class: `s4-ln ${e.kind}`, style: `top:${i * LINE}px` }, h('span', { class: 'tm', text: e.clock }), h('i', { class: 'dot' }), h('span', { class: 'tx', text: e.text }));
    conIn.append(el);
    S.slide(el, e.v, 0.3, -14);
    return { ...e, el, tx: el.querySelector('.tx') };
  });
  const verifyLn = lns.find((e) => /^Running all 80/.test(e.text));
  /* the voice says where in the run each kill struck: the log line that says the same lights up while it does */
  const lit = LOGHL.map((l, i) => {
    const row = lns.findIndex((e) => e.text.startsWith(`Kill ${i + 1} set`));
    const glow = h('div', { class: 's4-glow', style: `top:${row * LINE}px` });
    conIn.append(glow);
    return { ...l, row: lns[row], glow };
  });
  S.fn((t) => {
    /* the log has the whole right column until the release; then it gives the lower part to the real screen */
    const hgt = lerp(CON.tall, CON.h, EASE.inOut(clamp((t - (T_RELEASE - 0.35)) / 0.4)));
    const bodyH = hgt - 58 - 8;
    con.style.height = `${hgt.toFixed(1)}px`;
    conBody.style.height = `${bodyH.toFixed(1)}px`;
    let used = 0;
    for (const e of lns) used += LINE * EASE.out(clamp((t - e.v) / 0.25));
    conIn.style.transform = `translateY(${(-Math.max(0, used - Math.floor(bodyH / LINE) * LINE)).toFixed(1)}px)`;
    for (const l of lit) {
      const p = clamp((t - l.from) / 0.15) * (1 - clamp((t - l.to) / 0.25));
      l.glow.style.opacity = p.toFixed(3);
      l.row.el.classList.toggle('lit', p > 0.4);
    }
    const secs = Math.floor(clamp(videoToCap(t) - VERIFY, 0, VERIFIED - VERIFY));
    const want = t >= verifyLn.v ? `Running all 80 checks \u00b7 ${secs} s` : verifyLn.text;
    if (verifyLn.tx.textContent !== want) verifyLn.tx.textContent = want;
    fast.style.visibility = t >= T_WAIT0 && t < T_WAIT1 ? 'visible' : 'hidden';
  });

  /* ---- the real screen: the Admit card desk, as recorded during this same run */
  const T_WIN = T_RELEASE - 0.2;
  const win = frameWindow(S, { x: RX, y: WIN.y, w: RW, h: WIN.h, title: 'Controller \u00b7 Admit card desk', tag: 'Real screen', parent: right });
  const pane = win.pane;
  const deskC0 = capOf(desk.epoch);
  /* the first 0.37 s of the recording is the page still loading: the window opens on the first real frame and holds it until the recording catches up (the page does not change for the first two seconds) */
  const T_PAGE = V(deskC0) + 0.4;
  pane.play(desk, { at: T_WIN, until: T_PAGE, from: 0.4, speed: 0 });
  pane.play(desk, { at: T_PAGE, until: T_WAIT0, from: 0.4, speed: 1 });
  pane.play(desk, { at: T_WAIT0, until: T_WAIT1, from: S4.waitFrom - deskC0, speed: S4.waitSpeed });
  pane.play(desk, { at: T_WAIT1, from: S4.waitTo - deskC0, speed: 1 });
  const fit = Math.min(RW / 2560, (WIN.h - 52) / 1440);
  const look = (cx, cy, sc) => ({ cx, cy, z: sc / fit });
  pane.camera(T_WIN, look(1045, 925, 0.775));
  pane.camera(T_WAIT0 - 0.5, look(1045, 925, 0.775), 'inOut');
  pane.camera(T_WAIT0 - 0.05, look(1045, 1230, 0.775), 'inOut');
  S.rise(win.frame, T_WIN - 0.05, 0.4, 30);
  const fastTag = h('span', { style: 'text-transform:none;margin-left:6px', text: `\u00b7 ${FAST}` });
  fastTag.style.display = 'none';
  win.tagEl.append(fastTag);
  S.fn((t) => {
    const want = t >= T_WAIT0 && t < T_WAIT1 ? 'inline' : 'none';
    if (fastTag.style.display !== want) fastTag.style.display = want;
  });
  S.out(right, BOARD.exit, 0.22, 'in');
  S.key(right, 'x', BOARD.exit, 0, 'linear').key(right, 'x', BOARD.exit + 0.22, 60, 'in');

  /* ================================================================ 4. the 80 checks: ten rules, filling one after another, ending on a calm green verdict */
  const board = h('div', { class: 's4w' });
  cam.append(board);
  const bHead = h('div', { class: 's4a', style: `left:${RX}px;top:${Y.lab}px;width:${RW}px;height:36px` }, h('div', { class: 'kicker', style: 'font-size:24px', text: 'Platform integrity checks' }));
  const bCount = h('div', { class: 's4-bc', style: 'right:0;top:6px', text: '0 of 80' });
  bHead.append(bCount);
  board.append(bHead);
  S.rise(bHead, BOARD.enter, 0.35, 12);

  const RYS = 166;
  const RP = 62;
  const BX = 190;
  const WAVE = BOARD.verdict + 0.45;
  const fills = [];
  const cnts = [];
  CHECKS.forEach((n, i) => {
    const y = RYS + i * RP + (i === CHECKS.length - 1 ? 12 : 0);
    const row = h('div', { class: 's4a', style: `left:${RX}px;top:${y}px;width:${RW}px;height:${RP}px` });
    row.append(h('div', { class: 's4-hair', style: 'left:0;top:0;width:100%;height:2px;background:rgba(255,255,255,0.08)' }));
    const name = h('div', { class: 's4-bt', style: 'left:0;top:19px', text: i < 10 ? `Rule ${i + 1}` : 'Other checks' });
    const cnt = h('div', { class: 's4-bc', style: 'top:19px', text: String(n) });
    row.append(name, cnt);
    BOARD.rows[i].fills.forEach((t, j) => {
      const b = bubble(S, row, { x: BX + j * 39, y: 16, d: 30, t, color: 'rgba(214,225,248,0.5)', fill: C.greenOnNavy, ring: 3 });
      fills.push(t);
      /* after the verdict, one soft wave runs through every filled bubble, top right to bottom left, and ends on the verdict */
      const w = WAVE + i * 0.05 + (12 - j) * 0.028;
      S.key(b.firstElementChild, 's', w, 1, 'linear').key(b.firstElementChild, 's', w + 0.12, 1.45, 'out').key(b.firstElementChild, 's', w + 0.34, 1, 'inOut');
    });
    cnts.push({ cnt, name, end: BOARD.rows[i].end + 0.18, ok: false });
    board.append(row);
    S.rise(row, BOARD.enter + 0.05 + i * 0.05, 0.35, 14);
  });
  fills.sort((a, b) => a - b);
  S.fn((t) => {
    const n = fills.filter((f) => t >= f + 0.09).length;
    const txt = `${n} of 80`;
    if (bCount.textContent !== txt) {
      bCount.textContent = txt;
      bCount.style.color = n === 80 ? 'var(--green-on-navy)' : '';
    }
    for (const r of cnts) {
      const ok = t >= r.end;
      if (r.ok === ok) continue;
      r.ok = ok;
      r.cnt.style.color = ok ? 'var(--green-on-navy)' : '';
      r.name.style.color = ok ? '#fff' : '';
    }
  });
  const verdict = stamp(S, { text: 'All 80 hold', x: RX, y: 898, tone: 'green', size: 54, t: BOARD.verdict, parent: board });
  const WEND = WAVE + 10 * 0.05 + 12 * 0.028 + 0.05;
  S.key(verdict, 's', WEND, 1, 'linear').key(verdict, 's', WEND + 0.14, 1.06, 'out').key(verdict, 's', WEND + 0.4, 1, 'inOut');

  /* what has left, or has not arrived, is not drawn at all (the frame stays cheap); the screen is a pure function of the time either way */
  const shown = (el, on) => {
    const want = on ? '' : 'none';
    if (el.style.display !== want) el.style.display = want;
  };
  S.fn((t) => {
    shown(act1, t < OPEN.hand + 0.5);
    shown(world, t < T_RELEASE);
    shown(right, t < BOARD.exit + 0.4);
    shown(board, t >= BOARD.enter - 0.1);
  });

  /* the camera: a slow push-in all the way through, and a little more on the proof */
  S.key(cam, 's', T0, 1, 'inOut').key(cam, 's', BOARD.enter, 1.008, 'inOut').key(cam, 's', BOARD.verdict, 1.012, 'inOut').key(cam, 's', T1 + 0.2, 1.04, 'out');
}
