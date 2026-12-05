/* Scene 4: scenario 4, recorded in real time. The run (tools/scenario-live.mjs) is played from the moment its first line appeared: every line of the log is a
   plain-language rendering of a line the scenario printed (or of Docker seeing the worker's container die and start again), shown at the moment it happened;
   the chart is drawn from the card counts the platform reported every 250 ms; the window is the Admit card desk as recorded during that same run.
   The only thing sped up is 15 s of silence before the last check. */
import { h, loadShot, s } from '../engine.js';
import { S4, SCENES, capToVideo } from '../cues.js';
import { browser, chapter, rail } from './parts.js';

const TERM = { x: 70, y: 150, w: 880, h: 870 };
const RX = 990;
const RW = 860;
const CH = { x: RX, y: 272, w: RW, h: 276 };
const FR = { x: RX, y: 566, w: RW, h: 454 };
const PLOT = { l: 84, r: 26, t: 44, b: 46 };
const LINE = 28;
const SANS = "'Noto Sans Variable', sans-serif";

const videoToCap = (v) => {
  const a = capToVideo(S4.waitFrom), b = capToVideo(S4.waitTo);
  if (v <= a) return S4.c0 + (v - S4.v0);
  if (v <= b) return S4.waitFrom + (v - a) * S4.waitSpeed;
  return S4.waitTo + (v - b);
};
const fmt = (n) => Math.round(n).toLocaleString('en-US');

/* a line the scenario printed -> what the log says (null: not shown). Every line of the log comes from one of these or from a worker event. */
const SAYS = [
  [/^>\s*build the world/, 'Set up an exam: 6,000 candidates', 'step'],
  [/^\d+ centres in \d+ districts/, '8 centres in 3 districts', 'plain'],
  [/^allocation FULL APPLIED/, 'Every candidate seated in 0.7 s', 'plain'],
  [/^>\s*release the admit cards/, 'Release the admit cards for all 6,000', 'step'],
  [/^kills:/, 'The three kills landed at 0, 2,800 and 4,000 cards done', 'hot'],
  [/^PASS\s+kill #1/, 'Each time, a new worker took over mid-run', 'ok'],
  [/^PASS\s+kill #[23]/, null],
  [/^>\s*kill #/, null],
  [/^>\s*wait for the run/, 'Wait for the run to finish', 'step'],
  [/^cards issued 4400\//, '4,400 of 6,000 issued', 'plain'],
  [/^cards issued 5600\//, '5,600 of 6,000 issued', 'plain'],
  [/^run run-\S+: 6000\/6000 done in (\d+)s/, (m) => `6,000 of 6,000 issued in ${m[1]} s, including three restarts`, 'fin'],
  [/^PASS\s+the run planned a card for every candidate/, 'A card was planned for every candidate', 'ok'],
  [/^PASS\s+the run finished with every card done/, 'Every card was finished', 'ok'],
  [/^PASS\s+N cards ISSUED/, '6,000 cards issued, no duplicates', 'ok'],
  [/^PASS\s+nothing is parked/, 'Nothing left failed', 'ok'],
  [/^>\s*ledger history/, 'Check the audit trail', 'step'],
  [/^PASS\s+ledger: exactly N card.issued/, 'Exactly one “issued” record per card', 'ok'],
  [/^PASS\s+ledger: N distinct/, 'Each card issued once, all first versions', 'ok'],
  [/^PASS\s+ledger: card.queued ordinals/, 'Numbered 1 to 6,000: no gap, no repeat', 'ok'],
  [/^PASS\s+ledger: cards.run_completed/, 'Completion announced exactly once', 'ok'],
  [/^>\s*lookup read model/, null],
  [/^>\s*check 200 candidates/, 'Spot-check 200 candidates', 'step'],
  [/^PASS\s+every sampled candidate has exactly one card/, 'One live card each', 'ok'],
  [/^PASS\s+every sampled token is distinct/, 'Every QR code is different', 'ok'],
  [/^PASS\s+the public QR check says VALID/, 'The public check says VALID', 'ok'],
  [/^PASS\s+the QR check carries no personal data/, 'The public check shows no personal data', 'ok'],
  [/^PASS\s+every sampled PDF/, 'Every PDF downloads', 'ok'],
  [/^PASS\s+each download is the candidate/, 'Each download is the candidate’s own card', 'ok'],
  [/^PASS\s+a candidate cannot read another/, 'Nobody can read another candidate’s card', 'ok'],
  [/^PASS\s+the card worker process was replaced three times/, 'The worker was replaced three times', 'ok'],
  [/^>\s*verify every platform invariant/, 'Run all 80 platform checks', 'step'],
  [/^PASS\s+all 80 service invariants hold/, 'All 80 platform checks hold', 'finok'],
];
const KILL_WHERE = ['just after the run was planned', 'after a batch was saved', 'in the middle of a batch'];

export async function build(tl) {
  const { start: T0, end: T1 } = SCENES.s04;
  const S = tl.scene('s04', T0, T1);
  S.root.classList.add('dark');
  const [term, samplesRaw, events, cardsLive, integrity] = await Promise.all([
    fetch('/footage/scenario4/terminal.json').then((r) => r.json()),
    fetch('/footage/scenario4/samples.json').then((r) => r.json()),
    fetch('/footage/scenario4/events.json').then((r) => r.json()),
    loadShot('cards-live'),
    loadShot('control-integrity'),
  ]);
  const samples = samplesRaw.map((p) => ({ c: (p.t - term.startEpochMs) / 1000, issued: p.issued }));
  const releaseC = S4.release, finishC = S4.finish;
  const T_FINISH = capToVideo(finishC);
  const T_INVARIANT = capToVideo(S4.waitTo);
  const T_CHECKS = capToVideo(S4.waitFrom);

  const ch = chapter(S, '03', 'Break it, on purpose');
  S.fade(ch, T0 + 0.1, 0.5);

  /* ---------------------------------------------------------------- the run log */
  const termEl = h('div', { class: 'term', style: `left:${TERM.x}px;top:${TERM.y}px;width:${TERM.w}px;height:${TERM.h}px` });
  const bar = h('div', { class: 'term-bar' }, h('div', { class: 'frame-dots' }, h('i'), h('i'), h('i')), h('span', { text: 'Scenario 4 · run log' }), h('span', { class: 'term-tag', text: 'recorded in real time' }));
  const body = h('div', { class: 'term-body' });
  const inner = h('div', { class: 'term-in' });
  body.append(inner);
  termEl.append(bar, body);
  S.root.append(termEl);
  S.rise(termEl, T0 + 0.2, 0.8, 26);

  inner.append(h('div', { class: 'tl head', text: 'Admit cards for the whole exam, while a worker is killed halfway' }));
  inner.append(h('div', { class: 'tl dim', text: 'Seed 7 · the same run anyone can repeat' }));

  const rows = [];
  for (const l of term.lines.filter((x) => x.text.trim())) {
    const c = (l.t - term.startEpochMs) / 1000;
    const text = l.text.trim();
    for (const [re, say, kind] of SAYS) {
      const m = text.match(re);
      if (!m) continue;
      if (say !== null) rows.push({ v: capToVideo(c), text: typeof say === 'function' ? say(m) : say, kind });
      break;
    }
  }
  /* the worker, as Docker saw it */
  const worker = events.filter((e) => /cards-worker/.test(e.container ?? ''));
  const deaths = worker.filter((e) => e.action === 'die');
  deaths.forEach((d, i) => {
    const back = worker.find((e) => e.action === 'start' && e.t > d.t);
    const c = (d.t - term.startEpochMs) / 1000;
    rows.push({ v: capToVideo(c), text: `Worker killed (${i + 1} of 3), ${KILL_WHERE[i] ?? ''}`, kind: 'hot' });
    if (back) rows.push({ v: capToVideo((back.t - term.startEpochMs) / 1000), text: `A new worker took over after ${((back.t - d.t) / 1000).toFixed(1)} s`, kind: 'ok' });
  });
  rows.sort((a, b) => a.v - b.v);
  const lastRow = rows.at(-1);
  if (lastRow) rows.push({ v: lastRow.v + 0.05, text: 'Scenario 4 passed: 20 checks, all green', kind: 'finok' });

  const els = rows.map((r) => {
    const el = h('div', { class: `tl ${r.kind === 'ok' ? '' : r.kind === 'finok' ? 'fin' : r.kind}` });
    if (r.kind === 'ok' || r.kind === 'finok' || r.kind === 'fin') el.append(h('span', { class: 'ok', text: '✓ ' }), document.createTextNode(r.text));
    else el.textContent = r.text;
    inner.append(el);
    S.fade(el, r.v, 0.1, 'linear');
    return { el, v: r.v };
  });
  const CAP = Math.floor((TERM.h - 66 - 16) / LINE);
  S.fn((t) => {
    const shown = 2 + els.filter((r) => r.v <= t).length;
    inner.style.transform = `translateY(${-Math.max(0, shown - CAP) * LINE}px)`;
  });

  /* ---------------------------------------------------------------- the introduction, on the right */
  const intro = h('div', { class: 'abs', style: `left:${RX}px;top:150px;width:${RW}px;height:870px` });
  S.root.append(intro);
  intro.append(
    h('div', { style: `position:absolute;left:0;top:70px;font:700 24px/1 ${SANS};letter-spacing:0.18em;color:#f2a21a`, text: 'SCENARIO 4' }),
    h('div', { style: 'position:absolute;left:0;top:122px;width:840px;font:700 70px/1.08 var(--sans);color:#fff;letter-spacing:-0.02em', text: 'Issue the admit cards for the whole exam. Kill the worker, three times.' }),
    h('div', { style: 'position:absolute;left:0;top:402px;width:800px;font:400 29px/1.4 var(--sans);color:#9dbbee', text: '6,000 candidates are seated. A background worker makes every card, and we stop that worker mid-run.' }),
  );
  const kills = [
    ['1', 'Just after the run is planned'],
    ['2', 'After a batch is saved, before it is reported done'],
    ['3', 'In the middle of a batch'],
  ];
  kills.forEach(([n, text], i) => {
    const row = h('div', { class: 'kc', style: `left:0;top:${560 + i * 92}px;width:830px` }, h('b', { text: n }), h('span', { text }));
    intro.append(row);
    S.rise(row, T0 + 5.0 + i * 1.3, 0.6, 16);
  });
  S.fade(intro, T0 + 0.8, 0.6).out(intro, S4.v0 - 0.6, 0.5);

  /* ---------------------------------------------------------------- KPI strip */
  const kpiW = (RW - 3 * 14) / 4;
  const kpiDefs = [
    ['Cards issued', 'issued'],
    ['Worker kills', 'kills'],
    ['Elapsed', 'elapsed'],
    ['Platform checks', 'checks'],
  ];
  const kpi = kpiDefs.map(([label, id], i) => {
    const el = h('div', { class: 'kpi', style: `left:${RX + i * (kpiW + 14)}px;top:150px;width:${kpiW}px;height:100px` }, h('div', { class: 'k', text: label }), h('div', { class: 'v', 'data-id': id, text: '—' }));
    S.root.append(el);
    return { el, v: el.querySelector('.v'), id };
  });
  const sampleAt = (c) => {
    let v = 0;
    for (const p of samples) {
      if (p.c <= c) v = p.issued;
      else break;
    }
    return v;
  };
  const setHtml = (el, html, cls) => {
    const key = html + '|' + cls;
    if (el.dataset.h !== key) {
      el.dataset.h = key;
      el.innerHTML = html;
      el.className = `v ${cls}`;
    }
  };
  S.fn((t) => {
    const c = videoToCap(t);
    const issued = sampleAt(Math.min(c, finishC + 0.3));
    const nk = S4.kills.filter((k) => c >= k).length;
    const el = Math.max(0, Math.min(c, finishC) - releaseC);
    setHtml(kpi[0].v, `${fmt(issued)} <small>/ 6,000</small>`, issued >= 6000 ? 'good' : '');
    setHtml(kpi[1].v, `${nk} <small>/ 3</small>`, nk > 0 ? 'bad' : '');
    setHtml(kpi[2].v, `${Math.floor(el)} <small>s</small>`, '');
    const checks = t >= T_INVARIANT ? `80 <small>/ 80 hold</small>` : t >= T_CHECKS ? '<small>running…</small>' : '—';
    setHtml(kpi[3].v, checks, t >= T_INVARIANT ? 'good' : '');
  });
  kpi.forEach((k) => S.fade(k.el, S4.v0 - 0.6, 0.6));

  /* ---------------------------------------------------------------- the chart: cards issued, against time, with the kills */
  const chart = h('div', { class: 'chartbox', style: `left:${CH.x}px;top:${CH.y}px;width:${CH.w}px;height:${CH.h}px` });
  S.root.append(chart);
  S.fade(chart, S4.v0 - 0.6, 0.6);
  const pw = CH.w - PLOT.l - PLOT.r, ph = CH.h - PLOT.t - PLOT.b;
  const c0 = releaseC - 0.4, c1 = finishC + 1.4;
  const X = (c) => PLOT.l + ((c - c0) / (c1 - c0)) * pw;
  const Y = (v) => PLOT.t + ph * (1 - v / 6000);
  const svg = s('svg', { width: CH.w, height: CH.h, style: 'position:absolute;left:0;top:0' });
  chart.append(svg);
  const ink = '#6f8ec4';
  svg.append(s('text', { x: PLOT.l, y: 26, fill: '#9dbbee', 'font-size': 14, 'font-family': SANS, 'font-weight': 700, 'letter-spacing': '0.14em', text: 'CARDS ISSUED, FROM THE RELEASE' }));
  [0, 2000, 4000, 6000].forEach((v) => {
    svg.append(s('line', { x1: PLOT.l, x2: PLOT.l + pw, y1: Y(v), y2: Y(v), stroke: '#1d3566', 'stroke-width': 1 }));
    svg.append(s('text', { x: PLOT.l - 12, y: Y(v) + 5, 'text-anchor': 'end', fill: ink, 'font-size': 15, 'font-family': SANS, text: fmt(v) }));
  });
  [0, 10, 20, 30].forEach((sec) => {
    const x = X(releaseC + sec);
    if (x > PLOT.l + pw + 1) return;
    svg.append(s('text', { x, y: CH.h - 16, 'text-anchor': 'middle', fill: ink, 'font-size': 15, 'font-family': SANS, text: `${sec} s` }));
  });
  const line = s('path', { d: '', fill: 'none', stroke: '#9dbbee', 'stroke-width': 3, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
  const head = s('circle', { r: 6, fill: '#ffffff', cx: -20, cy: -20 });
  const markers = S4.kills.map((kc, i) => {
    const x = X(kc);
    const g = s('g', { opacity: 0 }, s('line', { x1: x, x2: x, y1: PLOT.t - 6, y2: PLOT.t + ph, stroke: '#ff7a82', 'stroke-width': 2, 'stroke-dasharray': '6 6' }), s('text', { x: x + 8, y: PLOT.t + 8, fill: '#ff7a82', 'font-size': 15, 'font-weight': 700, 'font-family': SANS, 'letter-spacing': '0.06em', text: `KILL ${i + 1}` }));
    svg.append(g);
    return { g, c: kc };
  });
  svg.append(line, head);
  S.fn((t) => {
    const c = videoToCap(t);
    const pts = samples.filter((p) => p.c >= c0 && p.c <= c);
    line.setAttribute('d', pts.length ? 'M' + pts.map((p) => `${X(p.c).toFixed(1)} ${Y(p.issued).toFixed(1)}`).join('L') : '');
    const lastPt = pts.at(-1);
    head.setAttribute('cx', lastPt ? X(lastPt.c).toFixed(1) : -20);
    head.setAttribute('cy', lastPt ? Y(lastPt.issued).toFixed(1) : -20);
    head.setAttribute('fill', lastPt && lastPt.issued >= 6000 ? '#6fd3a0' : '#ffffff');
    for (const m of markers) m.g.setAttribute('opacity', String(Math.max(0, Math.min(1, (c - m.c) / 0.25))));
  });
  const verdict = h('div', { class: 'abs', style: 'right:26px;top:14px;font:700 17px/1 var(--sans);color:#6fd3a0;letter-spacing:0.02em', text: '✓ 6,000 of 6,000 · no gaps · no duplicates' });
  chart.append(verdict);
  S.fade(verdict, T_FINISH + 0.8, 0.5);

  /* ---------------------------------------------------------------- the window: the Admit card desk, then the integrity page */
  const { frame, pane } = browser(S, { ...FR, url: 'Controller · Admit card desk', dark: true });
  S.fade(frame, S4.v0 - 0.6, 0.6);
  const urlEl = frame.querySelector('.frame-url');
  pane.play(cardsLive, { at: capToVideo((cardsLive.epoch - term.startEpochMs) / 1000), until: T_INVARIANT + 0.2, from: 0, speed: 1 });
  pane.play(integrity, { at: T_INVARIANT + 0.2, from: 3.9, speed: 1 });
  pane.camera(T0, { cx: 1500, cy: 800, z: 1.5 });
  pane.camera(T_INVARIANT + 0.1, { cx: 1500, cy: 800, z: 1.5 }, 'linear');
  pane.camera(T_INVARIANT + 0.2, { cx: 1540, cy: 880, z: 1.3 }, 'linear');
  S.fn((t) => {
    const u = t >= T_INVARIANT + 0.2 ? 'Controller · Integrity checks' : 'Controller · Admit card desk';
    if (urlEl.textContent !== u) urlEl.textContent = u;
  });

  S.out(S.root, T1 - 0.4, 0.4, 'in');
  rail(S, { chapters: [{ start: 9, end: 39 }, { start: 39, end: 111 }, { start: 111, end: 167 }, { start: 167, end: 176 }] });
}
