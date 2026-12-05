/* Scene 5: the close. The proof: the ten integrity rules marked one by one on an answer sheet as "rules" is said, the 22 scenarios that one command runs (each a bubble that fills),
   a green VERIFIED, and then the end card with the numbers that hold it up. The end card arrives on "Nothing" and is signed off, last of all, by its name a beat after the voice has finished.
   The schedule (AT) is in ../sfx/s05.js with the sound: every time is on the word of the recorded voice that names it (render/voice.js), so the picture follows the voice.
   It is a fast film (DESIGN.md section 7): the first frame is already moving, entrances are 0.3 to 0.4 s, each figure lands on its word, and the picture is still arriving when the voice ends. */
import { h, s } from '../engine.js';
import { C, counter, emblem, revealWords, stamp } from '../kit.js';
import { SCENES } from '../cues.js';
import { AT } from '../sfx/s05.js';

/** the ten rules of the integrity checks, in the product's own words (web/src/pages/console/control/invariants-map.ts) */
const RULES = [
  'One fee, one refund',
  'No centre overfilled',
  'One seat, repeatable',
  'No sheet lost or scored twice',
  'Every mark is traceable',
  'Published only when complete, and not early',
  'Corrections are numbered revisions',
  'Replaced means invalid, everywhere',
  'Notified once per channel',
  'Nobody sees another candidate\u2019s data',
];

/** what the numbers on the end card are: all from the demo exam and its checks (DESIGN.md, section 13). The four counts that were run are small; the two zeros, "nothing lost, nothing counted twice", are the point. */
const RECAP = [
  { to: 1514, label: 'Applicants' },
  { to: 30, label: 'Centres' },
  { to: 22, label: 'Scenarios' },
  { to: 80, label: 'Checks hold' },
  { to: 0, label: 'gaps', big: true },
  { to: 0, label: 'duplicates', big: true },
];

/** the width a piece of text will have, measured off-screen with the film's own type */
function textWidth(tl, text, css) {
  const m = h('div', { style: `position:absolute;left:-9999px;top:0;white-space:nowrap;${css}`, text });
  tl.stage.append(m);
  const w = m.getBoundingClientRect().width;
  m.remove();
  return w;
}

/** an answer bubble in the film's dark style: a ring, a saffron mark, and a green one that covers it when the rule is verified */
function mark(parent, { x, y, d, ring = 3 }) {
  const el = h('div', { class: 'bub', style: `left:${x}px;top:${y}px;width:${d}px;height:${d}px;border:${ring}px solid rgba(255,255,255,0.5)` });
  const saffron = h('i', { style: `inset:0;background:${C.sun500}` });
  const green = h('i', { style: `inset:-${ring}px;background:${C.greenOnNavy}` });
  el.append(saffron, green);
  parent.append(el);
  return { el, saffron, green };
}

export async function build(tl) {
  const { start: T0, end: T1 } = SCENES.s05;
  const S = tl.scene('s05', T0, T1, { tone: 'ink', chrome: false });
  const layer = () => h('div', { class: 'abs', style: 'left:0;top:0;width:1920px;height:1080px' });
  const proof = layer();
  const card = layer();
  S.root.append(proof, card);

  /* ================================================================== the proof */
  const kicker = h('div', { class: 'kicker abs', style: 'left:96px;top:96px', text: 'Integrity checks' });
  const title = h('div', { class: 'h1 abs nowrap', style: 'left:96px;top:138px;font-size:96px', text: 'All ten rules hold.' });
  const lede = h('div', { class: 'body abs', style: `left:96px;top:260px;width:1040px;font-size:34px;color:${C.onNavy2}`, text: '80 checks across 13 services, run on the live system.' });
  proof.append(kicker, title, lede);
  S.slide(kicker, AT.head, 0.4, -24);
  revealWords(S, title, 'All ten rules hold.', AT.head + 0.25, { size: 96 });
  S.rise(lede, AT.head + 0.4, 0.4, 16);

  /* ---- the sheet: ten questions, one per rule, each answered by a bubble */
  const ROW = 64;
  const SHEET = { x: 96, y: 332, w: 1040 };
  const frame = h('div', { class: 'abs', style: `left:${SHEET.x}px;top:${SHEET.y}px;width:${SHEET.w}px;height:${ROW * RULES.length + 4}px;background:${C.navy950};border:2px solid rgba(255,255,255,0.16);border-radius:8px;overflow:hidden` });
  proof.append(frame);
  S.key(frame, 'h', AT.head + 0.1, 0, 'linear').key(frame, 'h', AT.head + 0.65, ROW * RULES.length + 4, 'soft');
  const bar = h('div', { class: 'abs', style: `left:0;top:0;width:6px;height:${ROW}px;background:${C.sun500};opacity:0` });
  const marks = [];
  RULES.forEach((name, i) => {
    const t = AT.marks + i * AT.markEvery;
    const row = h('div', { class: 'abs', style: `left:0;top:${i * ROW}px;width:100%;height:${ROW}px;${i ? 'border-top:2px solid rgba(255,255,255,0.08)' : ''}` });
    const no = h('div', { class: 'abs', style: `left:34px;top:0;line-height:${ROW}px;font:600 26px/${ROW}px var(--sans);color:${C.onNavy3}`, text: String(i + 1).padStart(2, '0') });
    const label = h('div', { class: 'abs nowrap', style: `left:112px;top:0;font:600 30px/${ROW}px var(--sans);color:#fff`, text: name });
    const bub = mark(row, { x: SHEET.w - 4 - 34 - 40, y: (ROW - 40) / 2, d: 40 });
    row.append(no, label);
    frame.append(row);
    /* the sheet's rows write themselves in, top to bottom, just before they are marked */
    const tr = AT.head + 0.1 + i * 0.04;
    S.key(row, 'o', tr, 0, 'linear').key(row, 'o', tr + 0.3, 1, 'out');
    S.key(row, 'y', tr, 10, 'linear').key(row, 'y', tr + 0.3, 0, 'out');
    S.key(no, 'o', t, 0.55, 'linear').key(no, 'o', t + 0.2, 1, 'out');
    S.key(label, 'o', t, 0.5, 'linear').key(label, 'o', t + 0.2, 1, 'out');
    S.key(bub.saffron, 's', t, 0, 'linear').key(bub.saffron, 's', t + 0.2, 1, 'out');
    const v = AT.verdict + i * 0.03;
    S.key(bub.green, 'o', v, 0, 'linear').key(bub.green, 'o', v + 0.15, 1, 'out');
    S.key(bub.green, 's', v, 0.6, 'linear').key(bub.green, 's', v + 0.22, 1, 'out');
    S.key(bar, 'y', t, i * ROW, 'out');
    marks.push(t);
  });
  frame.append(bar);
  S.key(bar, 'o', marks[0] - 0.05, 0, 'linear').key(bar, 'o', marks[0], 1, 'out').key(bar, 'o', marks.at(-1) + 0.15, 1, 'linear').key(bar, 'o', marks.at(-1) + 0.4, 0, 'out');
  /* the sheet's timing marks, down its right edge as on the home page's answer sheet */
  RULES.forEach((_, i) => {
    const tm = h('div', { class: 'abs', style: `left:${SHEET.x + SHEET.w + 18}px;top:${SHEET.y + 2 + i * ROW + ROW / 2 - 4}px;width:26px;height:8px;background:rgba(255,255,255,0.16)` });
    proof.append(tm);
  });

  /* ---- the figures: 22 scenarios, one command */
  const RX = 1290;
  const NUM = 220;
  const LAB = 44;
  const figLabel = (text, left, top) => h('div', { class: 'abs nowrap', style: `left:${left}px;top:${top}px;font:600 ${LAB}px/1 var(--sans);color:${C.onNavy2}`, text });
  const base = (top) => top + NUM * 0.888 - LAB * 0.888;
  const Y22 = 100;
  const Y1 = 476;
  const w22 = Math.ceil(textWidth(tl, '22', `font:800 ${NUM}px/1 var(--sans);letter-spacing:-0.025em`)) + 8;
  const n22 = h('div', { class: 'abs nowrap', style: `left:${RX - 4}px;top:${Y22}px;width:${w22}px;font:800 ${NUM}px/1 var(--sans);letter-spacing:-0.025em;color:#fff`, text: '0' });
  const l22 = figLabel('scenarios', RX + w22 + 20, base(Y22));
  proof.append(n22, l22);
  S.rise(n22, AT.figure, 0.4, 20);
  S.rise(l22, AT.scenariosWord, 0.4, 14);
  counter(S, n22, { from: 0, to: 22, t0: AT.scenarios[0], t1: AT.scenarios[1], ease: 'linear' });

  /* the 22 scenarios as two rows of bubbles under their number: each rings in as the count reaches it, and fills, green, while the one command runs them */
  const D = 44;
  const PITCH = 48;
  for (let i = 0; i < 22; i++) {
    const col = i % 11;
    const rowIdx = Math.floor(i / 11);
    const b = mark(proof, { x: RX + col * PITCH, y: 338 + rowIdx * PITCH, d: D, ring: 3 });
    b.saffron.remove();
    b.el.style.borderColor = 'rgba(255,255,255,0.32)';
    const tc = AT.scenarios[0] + ((i + 0.5) / 22) * (AT.scenarios[1] - AT.scenarios[0]);
    S.fade(b.el, tc - 0.04, 0.22);
    S.key(b.el, 's', tc - 0.04, 0.6, 'linear').key(b.el, 's', tc + 0.2, 1, 'out');
    const t = AT.runs[0] + (i / 21) * (AT.runs[1] - AT.runs[0]);
    b.green.style.inset = '0';
    S.key(b.green, 's', t, 0, 'linear').key(b.green, 's', t + 0.18, 1, 'out');
    S.key(b.green, 'o', t, 0, 'linear').key(b.green, 'o', t + 0.1, 1, 'out');
  }
  const cut = h('div', { class: 'abs', style: `left:${RX}px;top:456px;width:${PITCH * 11 - 4}px;height:2px;background:rgba(255,255,255,0.18)` });
  proof.append(cut);
  S.key(cut, 'w', AT.one - 0.25, 0, 'linear').key(cut, 'w', AT.one + 0.2, PITCH * 11 - 4, 'out');

  const n1 = h('div', { class: 'abs nowrap', style: `left:${RX - 4}px;top:${Y1}px;font:800 ${NUM}px/1 var(--sans);letter-spacing:-0.025em;color:#fff`, text: '1' });
  const w1 = Math.ceil(textWidth(tl, '1', `font:800 ${NUM}px/1 var(--sans);letter-spacing:-0.025em`)) + 8;
  const l1 = figLabel('command', RX + w1 - 8, base(Y1));
  proof.append(n1, l1);
  S.rise(n1, AT.one, 0.35, 18);
  S.rise(l1, AT.command, 0.35, 14);

  stamp(S, { text: 'Verified', sub: '80 of 80 checks hold', x: RX, y: 742, tone: 'green', size: 80, t: AT.verdict, parent: proof });

  S.key(proof, 'x', AT.push[0], 0, 'inOut').key(proof, 'x', AT.push[1], -140, 'inOut');
  S.key(proof, 'o', AT.push[0], 1, 'linear').key(proof, 'o', AT.push[0] + 0.2, 0, 'in');

  /* ================================================================== the end card: it arrives on "Nothing", drifts in slowly, and its name lands last */
  S.key(card, 'x', AT.push[0], 140, 'inOut').key(card, 'x', AT.push[1], 0, 'inOut');
  S.key(card, 'o', AT.push[0] + 0.12, 0, 'linear').key(card, 'o', AT.push[1], 1, 'out');
  S.key(card, 's', AT.push[1], 1, 'soft').key(card, 's', T1, 1.03, 'soft');

  const SEAL = 216;
  const EMBLEM_DROP = 100;
  const seal = h('div', { class: 'abs', style: `left:${960 - SEAL / 2}px;top:80px;width:${SEAL}px;height:${SEAL}px` }, emblem(SEAL, { ink: '#ffffff', accent: C.sun500, paper: 'none' }));
  const word = h('div', { class: 'h1 abs nowrap', style: 'left:0;top:312px;width:1920px;text-align:center;font-size:128px' });
  const rule = h('div', { class: 'head-rule abs', style: 'left:900px;top:460px;width:0' });
  const board = h('div', { class: 'abs nowrap', style: `left:0;top:490px;width:1920px;text-align:center;font:700 28px/1 var(--sans);letter-spacing:0.14em;text-transform:uppercase;color:${C.onNavy2}`, text: 'Saptagiri State Recruitment Board' });
  /* the closing words, in two beats on the two key words; the second half is laid out from the start so the line does not shift */
  const tag = h('div', { class: 'abs nowrap', style: 'left:0;top:590px;width:1920px;text-align:center;font:700 64px/1.1 var(--sans);letter-spacing:-0.01em;color:#fff' });
  const tag1 = h('span', { style: 'display:inline-block', text: 'Nothing lost.' });
  const tag2 = h('span', { style: 'display:inline-block;margin-left:0.32em', text: 'Nothing counted twice.' });
  tag.append(tag1, tag2);
  card.append(seal, word, rule, board, tag);
  S.pop(seal, AT.seal, 0.34, 0.9);
  S.key(seal, 'y', AT.sign, EMBLEM_DROP, 'linear').key(seal, 'y', AT.sign + 0.4, 0, 'inOut');
  [...seal.querySelectorAll('circle')]
    .filter((c) => c.getAttribute('fill') === C.sun500)
    .forEach((c, i) => {
      c.setAttribute('fill', 'none');
      const on = s('circle', { cx: c.getAttribute('cx'), cy: c.getAttribute('cy'), r: c.getAttribute('r'), fill: C.sun500, style: 'transform-box:fill-box;transform-origin:center' });
      c.after(on);
      const t = AT.seal + 0.25 + i * 0.05;
      S.key(on, 'o', t - 0.001, 0, 'linear').key(on, 'o', t + 0.1, 1, 'out');
      S.key(on, 's', t - 0.001, 0.2, 'linear').key(on, 's', t + 0.2, 1, 'out');
    });
  revealWords(S, word, 'ParikshaHub', AT.name, { size: 128 });
  S.key(rule, 'w', AT.seal + 0.15, 0, 'linear').key(rule, 'w', AT.seal + 0.55, 120, 'out');
  S.rise(board, AT.seal + 0.15, 0.4, 12);
  S.rise(tag1, AT.tag[0], 0.32, 16);
  S.rise(tag2, AT.tag[1], 0.32, 16);

  /* the numbers that hold it up, left to right: four small cells (212 px, 24 px gutters), then two large ones that end exactly on the right margin */
  const STRIP = 800;
  RECAP.forEach((r, i) => {
    const t = AT.recap[i];
    const w = r.big ? 372 : 212;
    const x = r.big ? 1056 + (i - 4) * 396 : 96 + i * 236;
    const cell = h('div', { class: 'abs', style: `left:${x}px;top:${STRIP}px;width:${w}px;height:190px` });
    const line = h('div', { class: 'abs', style: `left:0;top:0;width:${w}px;height:4px;background:rgba(255,255,255,0.2)` });
    cell.append(line);
    card.append(cell);
    S.key(line, 'w', t - 0.1, 0, 'linear').key(line, 'w', t + 0.3, w, 'out');
    if (r.big) {
      const num = h('div', { class: 'abs nowrap', style: `left:-6px;top:12px;font:800 150px/1 var(--sans);letter-spacing:-0.02em;color:${C.greenOnNavy}`, text: '0' });
      const cap = h('div', { class: 'abs nowrap', style: `left:104px;top:${12 + 150 * 0.888 - 40 * 0.888}px;font:600 40px/1 var(--sans);color:${C.onNavy2}`, text: r.label });
      cell.append(num, cap);
      S.pop(num, t, 0.26, 0.8);
      S.rise(cap, t + 0.06, 0.3, 10);
    } else {
      const num = h('div', { class: 'abs nowrap', style: `left:-3px;top:36px;font:800 72px/1 var(--sans);letter-spacing:-0.02em;color:#fff`, text: '0' });
      const cap = h('div', { class: 'lab abs nowrap', style: 'left:0;top:122px', text: r.label });
      cell.append(num, cap);
      S.rise(num, t, 0.35, 14);
      S.rise(cap, t + 0.08, 0.3, 10);
      counter(S, num, { from: 0, to: r.to, t0: t, t1: t + AT.recapCount });
    }
  });
}
