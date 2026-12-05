/* Shots for the product tour: the candidate's portal and the desks in the field (department, helpdesk), after the result was published.
   One shot per narrated line (demo/render/narration.js); documented in work/footage/TOUR-SHOTS-B.md.
   Run:  node tools/shoot.mjs t-cand-dashboard ...   (no names: list every shot)
   Tight by design (5 to 8 s, point to point): the page is settled before the first frame, the pointer goes straight to the next thing,
   marks are taken the moment an element is on screen and still. Read-only: looking, scrolling, opening panels and dialogs; nothing is
   submitted, paid, filed or changed. The exam centre's desk is not shot here: the existing checkin-desk serves its lines.
   The machine is shared, so a take that stutters is recorded again (up to five times); an earlier take that passed the gates is kept
   if no new one does. */
import { readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { asRole } from '../lib.mjs';
import { FOOTAGE, record } from '../recorder.mjs';

/** Chrome's screencast sends a frame only when something on the page changes, so a hold would leave a gap in the footage.
    This 2 px dot in the corner of the page alternates between 2 % and 4 % opacity every 50 ms (white: nothing on a light page, a few
    levels of 255 on the dark footer) and keeps the frames coming. */
const BEAT = `
(() => {
  if (window.__phBeat) return;
  window.__phBeat = true;
  const css = document.createElement('style');
  css.textContent = '#__ph_beat{position:fixed;right:0;bottom:0;width:2px;height:2px;background:#fff;opacity:.02;pointer-events:none;z-index:2147483645;will-change:opacity;animation:__ph_beat 100ms step-end infinite}@keyframes __ph_beat{0%{opacity:.02}50%{opacity:.04}}';
  const dot = document.createElement('div');
  dot.id = '__ph_beat';
  const put = () => document.documentElement.append(css, dot);
  if (document.documentElement) put();
  else document.addEventListener('DOMContentLoaded', put);
})();`;

/** a browser context already signed in as `role` (token injection), with the frame heartbeat */
async function desk(studio, role) {
  const ctx = await asRole(studio, role);
  await ctx.addInitScript(BEAT);
  return ctx;
}

const settle = async (page, ms = 700) => {
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(ms);
};

/** ready for the first frame: `probe` is on screen, the network is quiet, and `before` (if any) has put the page where the shot starts */
const ready = (probe, before) => async (page) => {
  await probe(page).first().waitFor({ timeout: 25000 });
  await settle(page);
  if (before) {
    await before(page);
    await page.waitForTimeout(400);
  }
};

/** the result page scrolls itself to the report when it appears: wait for that to end */
const resultReady = async (page, before) => {
  await page.locator('.sc-headline').waitFor({ timeout: 25000 });
  await settle(page, 1800);
  if (before) {
    await before(page);
    await page.waitForTimeout(500);
  }
};

/** scroll at once (no animation) so that `locator` sits `top` px below the top of the window: where a shot begins */
const jump = (page, locator, top) =>
  locator.evaluate((el, t) => window.scrollTo({ top: Math.max(0, window.scrollY + el.getBoundingClientRect().top - t), behavior: 'instant' }), top);

/* ------------------------------------------------------------------ the pointer and the scroll: quick and purposeful */
const GLIDE = 450;
const REST = 120;

/** what the pointer or the page was doing, with times and what it was aimed at: a stall in the footage can be traced to an action,
    and the index of the shots (work/footage/TOUR-SHOTS-B.md) is written from it */
let TRACE = [];
async function traced(shot, what, run, aim) {
  const t0 = Math.round(shot.now());
  let out;
  try {
    out = await run();
  } finally {
    const t1 = Math.round(shot.now());
    // read what the pointer is on after it has arrived, so that the reading never slows the movement
    const label = aim ? await aim.first().innerText({ timeout: 300 }).then((s) => s.replace(/\s+/g, ' ').trim().slice(0, 44), () => '') : '';
    TRACE.push({ what, t0, t1, label });
  }
  return out;
}

/** the pointer goes to an element (no scrolling on the way) */
const to = (shot, locator, o = {}) => traced(shot, 'point', () => shot.point(locator, { ms: GLIDE, scroll: false, ...o }), locator);

/** the pointer goes to an element and presses it */
const press = (shot, locator, o = {}) => traced(shot, 'click', () => shot.click(locator, { ms: GLIDE, rest: REST, ...o }), locator);

/** An eased scroll that runs inside the page: one call, an exact duration. (A wheel scroll leaves a quarter-second stall in the footage at its end.) */
const SLIDE = ({ node, dy, ms }) =>
  new Promise((resolve) => {
    const read = () => (node ? node.scrollTop : window.scrollY);
    const write = (v) => (node ? void (node.scrollTop = v) : window.scrollTo({ top: v, behavior: 'instant' }));
    const y0 = read();
    const t0 = performance.now();
    const ease = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
    const step = (now) => {
      const p = Math.min(1, (now - t0) / ms);
      write(y0 + dy * ease(p));
      if (p < 1) requestAnimationFrame(step);
      else resolve(null);
    };
    requestAnimationFrame(step);
  });

/** scroll the page (or the scrolling element `el`) by `dy` */
async function flick(shot, dy, { ms = 380, el = null } = {}) {
  await traced(shot, 'scroll', async () => shot.page.evaluate(SLIDE, { node: el ? await el.elementHandle() : null, dy, ms }));
}

/** scroll so that `locator` sits `top` px below the top of the window */
async function bring(shot, locator, { top = 90, ms = 380 } = {}) {
  const box = await locator.boundingBox();
  const dy = Math.round(box.y - top);
  if (Math.abs(dy) > 4) await flick(shot, dy, { ms });
}

/** the value beside a label in one of the portal's printed documents */
const value = (doc, label) => doc.locator('dt').filter({ hasText: new RegExp(`^${label}$`, 'i') }).locator('xpath=following-sibling::dd[1]');

/** a mark cut to what is on screen: an element taller than the window is marked as far as the window shows it (`pad` is added before the cut) */
async function markSeen(shot, name, locator, pad = 0) {
  const b = await locator.boundingBox();
  const { width, height } = shot.viewport;
  const x0 = Math.max(0, b.x - pad);
  const y0 = Math.max(0, b.y - pad);
  const x1 = Math.min(width, b.x + b.width + pad);
  const y1 = Math.min(height, b.y + b.height + pad);
  return shot.mark(name, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
}

/* ------------------------------------------------------------------ the gates: at least 12 frames a second and no gap above 150 ms */
const MIN_FPS = 12;
const MAX_GAP = 150;

function measure(name) {
  const s = JSON.parse(readFileSync(path.join(FOOTAGE, name, 'shot.json'), 'utf8'));
  const t = s.frames.map((f) => f[0]);
  let maxGap = 0;
  let at = 0;
  let over = 0;
  const gaps = [];
  for (let i = 1; i < t.length; i++) {
    const g = t[i] - t[i - 1];
    if (g > MAX_GAP) {
      over++;
      gaps.push({ ms: g, at: t[i - 1] });
    }
    if (g > maxGap) {
      maxGap = g;
      at = t[i - 1];
    }
  }
  const fps = t.length / (s.durationMs / 1000);
  // the time from the last frame to the end of the shot is held on that frame: a long one means the machine stalled while the recording was closed
  const tail = s.durationMs - t.at(-1);
  const ok = fps >= MIN_FPS && maxGap <= MAX_GAP;
  return { fps, maxGap, at, over, gaps, tail, seconds: s.durationMs / 1000, ok, good: ok && tail <= MAX_GAP };
}

/** what was going on when a frame was missing */
const explain = (gaps) =>
  gaps
    .map((g) => {
      const during = TRACE.filter((a) => a.t0 - 80 <= g.at && g.at <= a.t1 + 120).map((a) => a.what);
      return `${g.ms} ms at ${(g.at / 1000).toFixed(1)} s (${during.join('+') || 'resting'})`;
    })
    .join('; ');

/** the take that stays, as a list: when the pointer arrived where, in seconds from the first frame */
const pointerPath = () => TRACE.map((a) => `${(a.t1 / 1000).toFixed(1)} ${a.what}${a.label ? ` "${a.label}"` : ''}`).join(' | ');

/** Records the shot again while the footage stutters (the machine is shared and a stall costs frames); the best take is the one that stays.
    A footage folder that already passes the gates is put aside first, and comes back if no new take passes. */
function take(name, build, tries = 5) {
  return async (studio) => {
    const dir = path.join(FOOTAGE, name);
    const keep = `${dir}.best`;
    const prev = `${dir}.prev`;
    rmSync(keep, { recursive: true, force: true });
    rmSync(prev, { recursive: true, force: true });
    let before = null;
    try {
      before = measure(name);
    } catch {
      /* nothing recorded yet */
    }
    if (before?.ok) renameSync(dir, prev);
    let best = null;
    let lastError = '';
    for (let n = 1; n <= tries; n++) {
      TRACE = [];
      try {
        await build(studio);
      } catch (e) {
        const message = String(e.message).split('\n')[0];
        console.log(`  take ${n}: failed (${message})`);
        // the same failure twice is the script's fault, not the machine's
        if (message === lastError) break;
        lastError = message;
        continue;
      }
      const g = measure(name);
      console.log(`  take ${n}: ${g.seconds.toFixed(1)} s, ${g.fps.toFixed(1)} fps, longest gap ${g.maxGap} ms at ${(g.at / 1000).toFixed(1)} s, ${g.over} over ${MAX_GAP} ms, tail ${g.tail} ms: ${g.good ? 'ok' : g.ok ? 'long tail' : 'stuttered'}`);
      if (!g.ok) console.log(`    ${explain(g.gaps)}`);
      else console.log(`    path: ${pointerPath()}`);
      const score = (x) => (x.good ? 0 : x.ok ? 1 : 2) * 1e6 + x.over * 1e3 + x.maxGap;
      if (!best || score(g) < score(best)) {
        rmSync(keep, { recursive: true, force: true });
        renameSync(dir, keep);
        best = g;
      }
      if (g.good) break;
    }
    rmSync(dir, { recursive: true, force: true });
    if (best?.ok || (best && !before?.ok)) renameSync(keep, dir);
    else if (before?.ok) {
      console.log('  no new take passed the gates: the earlier recording stays');
      renameSync(prev, dir);
    }
    rmSync(keep, { recursive: true, force: true });
    rmSync(prev, { recursive: true, force: true });
    if (!best && !before?.ok) throw new Error(`${name}: no take could be recorded`);
  };
}

/** one shot: its recording, in a signed-in context that is closed afterwards */
function shotOf(name, role, run, options) {
  return take(name, async (studio) => {
    const ctx = await desk(studio, role);
    try {
      await record(studio, name, run, { ctx, ...options(studio) });
    } finally {
      await ctx.close();
    }
  });
}

const deptReady = ready((p) => p.getByText('Published revision', { exact: true }));

export const shots = {
  /** candidate.dashboard: where the candidate stands: the result is the next step; five of six steps are done; the dates; what happens next */
  't-cand-dashboard': shotOf(
    't-cand-dashboard',
    'candidate',
    async (shot, page) => {
      const steps = page.locator('section.hm-steps');
      await shot.mark('next', page.locator('section.hm-next'), { pad: 6 });
      await to(shot, page.getByRole('link', { name: 'View your result' }));
      await bring(shot, steps, { top: 72 });
      await shot.mark('steps', steps, { pad: 4 });
      await to(shot, page.locator('.hm-steps li').nth(4).locator('.name'));
      await to(shot, page.locator('.hm-steps li.here .name'));
      await bring(shot, page.locator('.hm-more'), { top: 230 });
      await shot.mark('dates', page.locator('.hm-more'), { pad: 4 });
      await to(shot, page.locator('.hm-dates li').nth(3), { fx: 0.8 });
      await to(shot, page.locator('.hm-dates li').last(), { fx: 0.8 });
      await press(shot, page.getByRole('tab', { name: 'What happens next' }));
      await page.locator('.hm-stages').waitFor();
      await shot.mark('what-next', page.locator('.hm-stages li').first(), { pad: 10 });
      await shot.hold(1000);
    },
    (studio) => ({ url: `${studio.base}/portal`, ready: ready((p) => p.getByText('Your steps', { exact: true })) }),
  ),

  /** candidate.application: submitted, with a roll number issued: the confirmation and the roll number, then the frozen application summary */
  't-cand-application': shotOf(
    't-cand-application',
    'candidate',
    async (shot, page) => {
      const confirm = page.locator('section.pp-confirm');
      const sheet = page.locator('article.ap-doc');
      await shot.mark('confirmation', confirm, { pad: 6 });
      await shot.mark('roll', confirm.locator('p.roll'), { pad: 14 });
      await to(shot, confirm.locator('p.roll'), { fx: 0.2 });
      await bring(shot, sheet, { top: 64 });
      await shot.mark('sheet', sheet, { pad: 0 });
      await shot.mark('person', sheet.locator('.odoc-split'), { pad: 0 });
      await to(shot, value(sheet, 'Application status'), { fx: 0.2 });
      await to(shot, value(sheet, 'Candidate.s full name'), { fx: 0.3 });
      await to(shot, value(sheet, 'Date of birth'), { fx: 0.3 });
      await to(shot, sheet.locator('.odoc-split figure.side .pp-portrait'));
      await to(shot, value(sheet, 'Mobile number'), { fx: 0.3 });
      await shot.mark('preferences', sheet.locator('dl.odoc-grid').last(), { pad: 0 });
      await to(shot, sheet.locator('dt', { hasText: 'District preferences' }).locator('xpath=..'), { fx: 0.25, fy: 0.6 });
      await to(shot, sheet.locator('dt', { hasText: 'Post preferences' }).locator('xpath=..'), { fx: 0.25, fy: 0.6 });
      await shot.hold(1000);
    },
    (studio) => ({ url: `${studio.base}/portal/application`, ready: ready((p) => p.locator('section.pp-confirm')) }),
  ),

  /** candidate.fee: five hundred rupees, paid through the bank, with a receipt: the receipt, the payment that produced it, the ledger line */
  't-cand-fee': shotOf(
    't-cand-fee',
    'candidate',
    async (shot, page) => {
      const receipt = page.locator('article.rc');
      const sections = page.locator('section.fee-sec');
      await shot.mark('receipt', receipt, { pad: 0 });
      await to(shot, value(receipt, 'Receipt number'), { fx: 0.3 });
      const amount = value(receipt, 'Amount paid');
      await shot.mark('amount', amount, { pad: 10 });
      await to(shot, amount, { fx: 0.3 });
      await to(shot, value(receipt, 'Mode'), { fx: 0.3 });
      await to(shot, value(receipt, 'Payment reference'), { fx: 0.3 });
      await to(shot, value(receipt, 'Bank order'), { fx: 0.3 });
      await bring(shot, page.getByRole('heading', { name: 'Payment history' }), { top: 74 });
      await shot.mark('history', sections.first(), { pad: 4 });
      await shot.mark('ledger', sections.nth(1), { pad: 4 });
      await to(shot, sections.first().getByText('Paid', { exact: true }).first());
      await to(shot, page.getByText('Net paid by you', { exact: false }), { fx: 0.4 });
      await shot.hold(1000);
    },
    (studio) => ({
      url: `${studio.base}/portal/fee`,
      ready: ready((p) => p.locator('article.rc'), (p) => jump(p, p.locator('article.rc'), 64)),
    }),
  ),

  /** candidate.admit: the admit card carries a QR code that anyone can verify: the QR code on its own (the portal's dialog), the card, and the public check that says it is valid */
  't-cand-admit': shotOf(
    't-cand-admit',
    'candidate',
    async (shot, page) => {
      const dialog = page.getByRole('dialog');
      const verify = page.locator('.ac-verify').first();
      const check = page.locator('section.ad-sec').first();
      await press(shot, page.getByRole('button', { name: 'Show QR code' }));
      const qr = dialog.getByRole('img', { name: 'QR code for this admit card' });
      await qr.waitFor();
      await shot.mark('qr', qr, { pad: 6 });
      await shot.mark('qr-dialog', dialog, { pad: 4 });
      await to(shot, qr);
      await press(shot, dialog.getByRole('button', { name: 'Close' }));
      await dialog.waitFor({ state: 'hidden' });
      await bring(shot, verify, { top: 240 });
      await shot.mark('card-qr', verify, { pad: 6 });
      await to(shot, verify.locator('.ac-qr'));
      await to(shot, verify.locator('.ac-code'), { fx: 0.4 });
      await bring(shot, check, { top: 150 });
      await shot.mark('check', check.locator('p').first(), { pad: 6 });
      await to(shot, check.locator('strong.ptag').first());
      await to(shot, check.getByRole('link', { name: 'Open the check' }));
      await shot.hold(1000);
    },
    (studio) => ({ url: `${studio.base}/portal/admit-card`, ready: ready((p) => p.locator('.ac-title').first()) }),
  ),

  /** candidate.key: the answer key is published, with a window for objections: final, so the window is closed; the grid; the rules for objections */
  't-cand-key': shotOf(
    't-cand-key',
    'candidate',
    async (shot, page) => {
      const grid = page.locator('ol.ak-grid');
      const fees = page.locator('details.ak-fees');
      await shot.mark('status', page.locator('section.ak-status'), { pad: 6 });
      await shot.mark('paper', page.locator('p.ak-paper'), { pad: 6 });
      await to(shot, page.locator('section.ak-status p'), { fx: 0.3 });
      await to(shot, page.locator('p.ak-paper b'));
      await bring(shot, page.locator('section.ak-keysec'), { top: 66 });
      await markSeen(shot, 'grid', grid, 6);
      await to(shot, page.locator('.ak-keyhead'), { fx: 0.95 });
      await to(shot, grid.locator('li').nth(0));
      await to(shot, grid.locator('li').nth(51));
      await bring(shot, fees, { top: 120 });
      await press(shot, fees.locator('summary'));
      await shot.mark('fees', fees, { pad: 4 });
      await shot.hold(1000);
    },
    (studio) => ({ url: `${studio.base}/portal/answer-key`, ready: ready((p) => p.locator('ol.ak-grid')) }),
  ),

  /** candidate.result: rank twenty-seven of 1,462, selected: the published score report's first screen and the ways to keep it */
  't-cand-result': shotOf(
    't-cand-result',
    'candidate',
    async (shot, page) => {
      const figs = page.locator('.sc-headline .fig');
      await shot.mark('headline', page.locator('.sc-headline'), { pad: 6 });
      await shot.mark('verdict', page.locator('.sc-verdict'), { pad: 6 });
      await shot.mark('toolbar', page.locator('.sc-toolbar'), { pad: 8 });
      await to(shot, figs.nth(0).locator('.big'));
      await to(shot, figs.nth(0).locator('.sub'), { fx: 0.35 });
      await to(shot, figs.nth(1).locator('.big'), { fx: 0.3 });
      await to(shot, figs.nth(2).locator('.big'), { fx: 0.4 });
      await to(shot, page.locator('.sc-verdict .vd-post'), { fx: 0.2 });
      await to(shot, page.locator('.sc-verdict .vd-main p').nth(1), { fx: 0.55 });
      await to(shot, page.getByRole('button', { name: 'Print or save as PDF' }));
      await to(shot, page.getByRole('button', { name: 'View my answer sheet' }));
      await shot.hold(800);
    },
    (studio) => ({ url: `${studio.base}/portal/result`, ready: resultReady }),
  ),

  /** candidate.messages: every message sent to the candidate is kept here: the inbox, the one message, how it travelled, the check that a message is genuine */
  't-cand-messages': shotOf(
    't-cand-messages',
    'candidate',
    async (shot, page) => {
      const item = page.locator('li.msg-item').first();
      await shot.mark('intro', page.locator('p.msg-intro'), { pad: 6 });
      await markSeen(shot, 'message', item, 8);
      await to(shot, page.locator('p.msg-intro'), { fx: 0.3 });
      await to(shot, item.locator('h3'), { fx: 0.2 });
      await to(shot, item.locator('p.text'), { fx: 0.6 });
      await shot.mark('delivery', item.locator('ul.ch'), { pad: 10 });
      await to(shot, item.locator('p.reached'), { fx: 0.3 });
      await to(shot, item.locator('ul.ch'), { fx: 0.45 });
      await to(shot, item.getByRole('link', { name: 'View your result' }));
      await bring(shot, page.locator('section.msg-genuine'), { top: 300 });
      await shot.mark('genuine', page.locator('section.msg-genuine'), { pad: 6 });
      await to(shot, page.locator('section.msg-genuine h2'), { fx: 0.2 });
      await to(shot, page.locator('section.msg-genuine p').first(), { fx: 0.5, fy: 0.7 });
      await shot.hold(1000);
    },
    (studio) => ({ url: `${studio.base}/portal/notifications`, ready: ready((p) => p.locator('li.msg-item')) }),
  ),

  /** dept.selection: Revenue has seven selected, filling all seven vacancies across two posts: the department's portal, its posts and the selected candidates in merit order */
  't-dept-home': shotOf(
    't-dept-home',
    'department',
    async (shot, page) => {
      const summary = page.locator('dl.dept-summary');
      const posts = page.getByRole('tablist', { name: 'Posts' });
      await shot.mark('summary', summary, { pad: 6 });
      await to(shot, summary.locator(':scope > div').nth(1).locator('b'));
      await to(shot, summary.locator(':scope > div').nth(1).locator('span'), { fx: 0.4 });
      await bring(shot, posts, { top: 150 });
      await shot.mark('posts', posts, { pad: 6 });
      await shot.mark('list', page.locator('table.sel-table'), { pad: 4 });
      await to(shot, page.locator('p.sel-line').first(), { fx: 0.1 });
      await to(shot, page.locator('table.sel-table tbody tr').first(), { fx: 0.5 });
      await to(shot, page.locator('table.sel-table tbody tr').last(), { fx: 0.5 });
      await press(shot, page.getByRole('tab', { name: /Revenue: Senior Clerk/ }));
      await shot.mark('second-post', page.locator('table.sel-table'), { pad: 4 });
      await to(shot, page.locator('table.sel-table tbody tr').first(), { fx: 0.5 });
      await shot.hold(1000);
    },
    (studio) => ({ url: `${studio.base}/dept`, ready: deptReady }),
  ),

  /** dept.notice: the list arrives as a signed notification, delivered once and acknowledged: the notification, then the signature check (the portal's worked example) */
  't-dept-verify': shotOf(
    't-dept-verify',
    'department',
    async (shot, page) => {
      await press(shot, page.getByRole('tab', { name: 'Notifications' }));
      const detail = page.locator('article.feed-detail');
      await detail.waitFor();
      await shot.mark('notification', detail, { pad: 6 });
      await shot.mark('delivery', detail.locator('dl.facts dd').first(), { pad: 8 });
      await shot.mark('lists', detail.locator('dl.facts dd').nth(1), { pad: 8 });
      await to(shot, detail.locator('dl.facts dd').first(), { fx: 0.4 });
      await to(shot, detail.locator('dl.facts dd').nth(1), { fx: 0.4 });
      await press(shot, detail.getByRole('button', { name: 'Verify this notification' }));
      await page.getByText('Notification 1 (revision 1) from your notifications').waitFor();
      await markSeen(shot, 'fields', page.locator('.vfy-inputs'), 4);
      await to(shot, page.getByLabel('Signature'), { fx: 0.4 });
      await press(shot, page.getByRole('button', { name: 'Worked example' }));
      await page.locator('.verdict.ok').waitFor({ timeout: 10000 });
      await shot.mark('verdict', page.locator('.verdict.ok'), { pad: 6 });
      await shot.mark('checks', page.locator('ul.checks'), { pad: 6 });
      await to(shot, page.locator('ul.checks li').first(), { fx: 0.5 });
      await shot.hold(900);
    },
    (studio) => ({
      url: `${studio.base}/dept`,
      ready: ready((p) => p.getByText('Published revision', { exact: true }), (p) => jump(p, p.getByRole('tablist', { name: 'Department portal sections' }), 80)),
    }),
  ),

  /** helpdesk.search: search by roll number, and the candidate's timeline opens */
  't-help-search': shotOf(
    't-help-search',
    'helpdesk',
    async (shot, page) => {
      await shot.mark('form', page.locator('form.hd-form'), { pad: 8 });
      await press(shot, page.getByLabel('Roll number'));
      await shot.type('SG26000001', { base: 38 });
      await press(shot, page.getByRole('button', { name: 'Look up' }));
      const timeline = page.locator('.hd-tl');
      await timeline.waitFor({ timeout: 20000 });
      await flick(shot, 300);
      await shot.mark('timeline', timeline, { pad: 8 });
      await shot.mark('who', page.locator('.hd-who'), { pad: 8 });
      await to(shot, timeline.getByText('Application submitted').first(), { fx: 0.3 });
      await to(shot, page.locator('.hd-who').getByText('V*** G***'));
      await to(shot, page.locator('.hd-who b.mono'));
      await shot.hold(900);
    },
    (studio) => ({ url: `${studio.base}/console/helpdesk`, ready: ready((p) => p.getByLabel('Roll number')) }),
  ),
};
