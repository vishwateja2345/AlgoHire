/* Shots for the product tour, part C: the operations desks of the staff console, one role at a time, after publication
   (see ../../DESIGN.md and work/footage/TOUR-SHOTS-C.md). Everything here only looks: no desk is changed, nothing is submitted.
   Pace: the page is loaded and settled before the first frame, the pointer goes point to point, a shot is 5 to 8 s. */
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { EXAM, api, asRole } from '../lib.mjs';
import { FOOTAGE, record, sleep } from '../recorder.mjs';

const G = 450; // a glide: a little quicker than a hand
const R = 120; // rest before a click
const D = 500; // a mark is held this long, so that the thing it points at can be read
const END = Symbol('end'); // shot.hold(END): the last hold; the shot ends 0.9 s after the pointer or the page last moved (a mark's own hold counts in that)
const TAIL = 900;

/** Chrome's screencast sends a frame only when something on the page repaints, so a held page would leave gaps in the footage.
 *  A 2 px, all but invisible, element that changes opacity every 66 ms keeps frames coming while the page rests. */
const BEAT = `(() => {
  if (window.__phBeat) return;
  window.__phBeat = true;
  const add = () => {
    if (!document.documentElement) return requestAnimationFrame(add);
    const css = document.createElement('style');
    css.textContent = '#__ph_beat{position:fixed;right:0;bottom:0;width:2px;height:2px;background:#000;opacity:.002;pointer-events:none;z-index:2147483645;animation:__ph_beat 133ms steps(1,end) infinite}@keyframes __ph_beat{0%{opacity:.002}50%{opacity:.006}}';
    const b = document.createElement('div');
    b.id = '__ph_beat';
    document.documentElement.append(css, b);
  };
  add();
})();`;

/** the staff console, signed in as `role` by token (the sign-in flows are shot elsewhere) */
const desk = async (studio, role) => {
  const ctx = await asRole(studio, role);
  await ctx.addInitScript(BEAT);
  ctx.setDefaultTimeout(10000);
  ctx.setDefaultNavigationTimeout(40000);
  return ctx;
};

/** loaded and still: the network quiet, no skeleton or spinner left in the page */
const settle = async (page, ms = 400) => {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => undefined);
  await page.waitForFunction(() => !document.querySelector('main .skel, main .spinner'), null, { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(ms);
};

/** a take that is not fit to keep (an error in frame, a slow reading): record it again */
class Retake extends Error {}

/** nothing in frame that would not be there on a quiet day: no toast, no "not available" panel, no component marked slow */
const clean = async (page, { slow = false } = {}) => {
  const bad = await page.evaluate((checkSlow) => {
    if (document.querySelector('.toast-host .toast')) return 'a toast is showing';
    const text = document.querySelector('main')?.innerText ?? '';
    if (/not available right now|We could not load this|Something went wrong/i.test(text)) return 'an error panel is showing';
    if (checkSlow && /\bSlow\b/.test(text)) return 'a component reads slow';
    if (checkSlow && !/Everything is working/.test(text)) return 'the control room asks for attention';
    return null;
  }, slow);
  if (bad) throw new Retake(bad);
};

/** the control room reads live probes; on a busy machine they can all read "slow", which an idle platform never does: look again until the reading is clean */
const calm = async (page) => {
  for (let i = 0; i < 10; i++) {
    await settle(page, 300);
    const text = await page.locator('main').innerText();
    if (/Everything is working/.test(text) && !/\bSlow\b/.test(text)) return;
    await page.waitForTimeout(1200);
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  throw new Retake('the control room never read clean');
};

/** The checks run against every service's own database. On a busy machine one service can time out, and the checks then come back incomplete, which is not what
 *  the platform does when idle: run them once before the take, until they come back whole and quick. */
const checksWholeAndQuick = async () => {
  for (let i = 0; i < 12; i++) {
    const t0 = Date.now();
    const r = await api('admin', 'GET', `/api/v1/ops/invariants?examId=${EXAM}`).catch(() => ({ status: 0 }));
    if (r.status === 200 && r.body?.ok && Date.now() - t0 < 900) return;
    await sleep(3000);
  }
  throw new Retake('the integrity checks never came back whole');
};

/** the footage's own gates: 12 frames a second at least and no gap above 150 ms between frames */
const gates = (name) => {
  const s = JSON.parse(readFileSync(path.join(FOOTAGE, name, 'shot.json'), 'utf8'));
  let gap = 0;
  for (let i = 1; i < s.frames.length; i++) gap = Math.max(gap, s.frames[i][0] - s.frames[i - 1][0]);
  const fps = s.frames.length / (s.durationMs / 1000);
  return { seconds: s.durationMs / 1000, fps, gap, ok: fps >= 12 && gap <= 150 };
};

/** Record one shot as `role`, then check it against the gates; a shot that stutters (the machine was busy) or that caught a slow reading is taken again.
 *  Every mark is followed by a short hold (`dwell: 0` skips it), so that what it points at stays still long enough to be read.
 *  An earlier take that passed the gates is put aside first and comes back if no new take does. */
async function take(studio, name, { role, url, ready }, fn, { tries = 4 } = {}) {
  const shoot = async (shot, page) => {
    const mark = shot.mark.bind(shot);
    const hold = shot.hold.bind(shot);
    shot.moved = 0;
    // the time the pointer or the page last moved (point and click go through glide; the page scrolls through scrollBy and scrollIn below)
    for (const move of ['glide', 'scroll', 'type']) {
      const original = shot[move].bind(shot);
      shot[move] = async (...args) => {
        const out = await original(...args);
        shot.moved = shot.now();
        return out;
      };
    }
    shot.hold = (ms) => (ms === END ? hold(Math.max(150, TAIL - (shot.now() - shot.moved))) : hold(ms));
    // a mark stays inside the picture (a long table is marked as far as it can be seen)
    shot.mark = async (what, target, opts = {}) => {
      const box = typeof target.boundingBox === 'function' ? await target.boundingBox() : target;
      if (!box) throw new Error(`mark "${what}": the element is not on screen`);
      const p = opts.pad ?? 0;
      const x0 = Math.max(box.x, p);
      const y0 = Math.max(box.y, p);
      const x1 = Math.min(box.x + (box.width ?? box.w), shot.viewport.width - p);
      const y1 = Math.min(box.y + (box.height ?? box.h), shot.viewport.height - p);
      if (x1 - x0 < 8 || y1 - y0 < 8) throw new Error(`mark "${what}": the element is not on screen`);
      await mark(what, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, opts);
      await shot.hold(opts.dwell ?? D);
      return shot;
    };
    await fn(shot, page);
  };
  const dir = path.join(FOOTAGE, name);
  const prev = `${dir}.prev`;
  const hadGood = existsSync(path.join(dir, 'shot.json')) && gates(name).ok;
  if (hadGood) {
    rmSync(prev, { recursive: true, force: true });
    renameSync(dir, prev);
  }
  let ok = false;
  try {
    for (let attempt = 1; attempt <= tries && !ok; attempt++) {
      const ctx = await desk(studio, role);
      try {
        await record(studio, name, shoot, { ctx, url: `${studio.base}${url}`, ready });
      } catch (e) {
        if (!(e instanceof Retake)) throw e;
        console.log(`  ${name}: take ${attempt} rejected (${e.message})`);
        continue;
      } finally {
        await ctx.close().catch(() => undefined);
      }
      const g = gates(name);
      console.log(`  ${name}: ${g.seconds.toFixed(1)} s, ${g.fps.toFixed(1)} fps, longest gap ${g.gap} ms${g.ok ? '' : '  <- below the gates'}`);
      ok = g.ok;
    }
    if (!ok) console.log(`  ${name}: the last take is below the gates`);
  } finally {
    if (hadGood && !ok) {
      rmSync(dir, { recursive: true, force: true });
      renameSync(prev, dir);
      console.log(`  ${name}: the earlier take, which passed the gates, is kept`);
    } else {
      rmSync(prev, { recursive: true, force: true });
    }
  }
}

/** the section (panel) an element sits in */
const sectionOf = (locator) => locator.locator('xpath=ancestor::*[self::section or contains(concat(" ", normalize-space(@class), " "), " panel ")][1]');
/** the note box a line of text is in, if it is in one */
const noteOf = (locator) => locator.locator('xpath=ancestor-or-self::*[contains(concat(" ", normalize-space(@class), " "), " cm-note ")][1]');
/** the table that follows a heading */
const tableAfter = (locator) => locator.locator('xpath=following::table[1]');

/** an element's box, cut to what is on screen under the console's top bar */
const shown = async (locator, { top = 56, bottom = 720 } = {}) => {
  const b = await locator.boundingBox();
  const y0 = Math.max(b.y, top);
  const y1 = Math.min(b.y + b.height, bottom);
  return { x: b.x, y: y0, width: b.width, height: y1 - y0 };
};
/** the box that holds several elements */
const union = async (...locators) => {
  const boxes = await Promise.all(locators.map((l) => l.boundingBox()));
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.width));
  const y1 = Math.max(...boxes.map((b) => b.y + b.height));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};

/** put the page at a scroll position (or at its end) before the first frame */
const jump = async (page, y) => {
  await page.evaluate((to) => window.scrollTo({ top: to === 'end' ? document.documentElement.scrollHeight : to, behavior: 'instant' }), y);
  await page.waitForTimeout(300);
};

/** scroll the page by the compositor's own smooth scroll (no wheel round trips: it keeps the frames coming), and return once it has stopped */
async function scrollBy(shot, dy) {
  const target = await shot.page.evaluate((d) => {
    const to = Math.max(0, Math.min(document.documentElement.scrollHeight - innerHeight, scrollY + d));
    window.scrollTo({ top: to, behavior: 'smooth' });
    return to;
  }, dy);
  const t0 = Date.now();
  while (Date.now() - t0 < 1600) {
    await sleep(35);
    if (Math.abs((await shot.page.evaluate(() => scrollY)) - target) < 1) break;
  }
  shot.moved = shot.now();
}

/** the same for a table that scrolls inside the page */
async function scrollIn(shot, locator, dy) {
  const target = await locator.evaluate((el, d) => {
    const to = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + d));
    el.scrollTo({ top: to, behavior: 'smooth' });
    return to;
  }, dy);
  const t0 = Date.now();
  while (Date.now() - t0 < 1600) {
    await sleep(35);
    if (Math.abs((await locator.evaluate((el) => el.scrollTop)) - target) < 1) break;
  }
  shot.moved = shot.now();
}

export const shots = {
  /* ------------------------------------------------------------------ results officer */

  /** results officer: revision 1 is live, the gate it passed, and how a correction would be staged */
  async 't-results_officer-live'(studio) {
    await take(
      studio,
      't-results_officer-live',
      {
        role: 'results_officer',
        url: '/console/results',
        ready: async (page) => {
          await page.getByText('Key version 1 is final and is the latest').waitFor({ timeout: 20000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const live = page.locator('.rd-cell').filter({ hasText: /Live now/i });
        const passed = page.getByText('Passed', { exact: true });
        await shot.hold(150);
        await shot.point(live.getByRole('button', { name: 'Revision 1' }), { ms: G, fx: 1.25 });
        await shot.mark('live-now', live, { pad: 4 });
        await shot.point(passed.first(), { ms: G, fx: 0.3 });
        await shot.mark('gate', sectionOf(page.getByText('Publication gate', { exact: true })), { pad: 4 });
        await shot.point(passed.last(), { ms: 600, fx: 0.3 });
        await scrollBy(shot, 400);
        await shot.point(page.getByText(/a correction is a new numbered revision with a reason/), { ms: G, fx: 0.3 });
        await shot.mark('correction', await shown(sectionOf(page.getByText('Stage revision 2 (a correction)', { exact: true }))), { pad: 4 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /** results officer: every sheet scored against the final key, then the marks moved onto one scale across the three shifts */
  async 't-results_officer-scoring'(studio) {
    await take(
      studio,
      't-results_officer-scoring',
      {
        role: 'results_officer',
        url: '/console/results?tab=scoring',
        ready: async (page) => {
          await page.getByText('Run 1: numbers per shift').waitFor({ timeout: 25000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const scored = page.getByText('1,462 of 1,462').first();
        const scoredRow = scored.locator('xpath=ancestor::tr[1]');
        await shot.hold(150);
        await shot.point(scoredRow.locator('td').first(), { ms: G, fx: 0.4 });
        await shot.mark('scored', scoredRow, { pad: 4 });
        await scrollBy(shot, 330);
        const formula = page.getByText(/Normalised mark = \(raw mark/);
        await shot.point(formula, { ms: G, fx: 0.9 });
        await shot.mark('formula', noteOf(formula), { pad: 4 });
        await scrollBy(shot, 570);
        const table = tableAfter(page.getByText('Run 1: numbers per shift'));
        await shot.point(table.getByRole('row', { name: /All shifts/ }), { ms: G, fx: 0.85 });
        await shot.mark('shifts', table, { pad: 6 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /** results officer: the merit list of revision 1, in order, and one candidate found in it */
  async 't-results_officer-merit'(studio) {
    await take(
      studio,
      't-results_officer-merit',
      {
        role: 'results_officer',
        url: '/console/results?tab=merit',
        ready: async (page) => {
          await page.getByRole('row', { name: /SG26000347/ }).waitFor({ timeout: 25000 });
          await settle(page);
          await jump(page, 230);
        },
      },
      async (shot, page) => {
        const region = page.getByRole('region', { name: 'Merit list of revision 1' });
        const rule = page.getByText(/Ranked by normalised marks; ties are broken/);
        await shot.hold(150);
        await shot.point(rule, { ms: G, fx: 0.92 });
        await shot.mark('rule', noteOf(rule), { pad: 4 });
        await shot.point(region.getByRole('row', { name: /SG26000347/ }).locator('td').nth(3), { ms: G, fx: 0.3 });
        await shot.mark('top', await shown(region), { pad: 2 });
        await shot.click(page.getByPlaceholder(/Search the rows loaded/), { ms: G, rest: R });
        await shot.type('SG26000001', { base: 38 });
        const row = region.getByRole('row', { name: /SG26000001/ });
        await row.waitFor({ timeout: 8000 });
        await shot.point(row.locator('td').last(), { ms: G, fx: 0.5 });
        await shot.mark('candidate', row, { pad: 4 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /** results officer: who was selected for each post; Revenue's Field Inspector, down to the cut-off */
  async 't-results_officer-selections'(studio) {
    await take(
      studio,
      't-results_officer-selections',
      {
        role: 'results_officer',
        url: '/console/results?tab=merit',
        ready: async (page) => {
          await page.getByRole('row', { name: /SG26000347/ }).waitFor({ timeout: 25000 });
          await page.getByRole('tab', { name: 'Selections by post' }).click();
          await page.getByRole('row', { name: /Revenue: Senior Clerk/ }).waitFor({ timeout: 15000 });
          await settle(page, 300);
          await jump(page, 230);
        },
      },
      async (shot, page) => {
        const posts = page.getByRole('region', { name: 'Posts and selections of revision 1' });
        const chosen = page.getByRole('region', { name: 'Candidates selected for Revenue: Field Inspector' });
        await shot.hold(150);
        await shot.mark('posts', await shown(posts), { pad: 2 });
        await shot.click(page.getByPlaceholder('Find a department or post…'), { ms: G, rest: R });
        await shot.type('Revenue', { base: 38 });
        await page.getByText('2 of 80 rows').waitFor({ timeout: 8000 });
        const field = posts.getByRole('row', { name: /Revenue: Field Inspector/ });
        await shot.click(field.locator('td').nth(1), { ms: G, rest: R, fx: 0.3 });
        await chosen.getByRole('row', { name: /SG26000604/ }).waitFor({ timeout: 8000 });
        await shot.mark('cutoff', field.locator('td').last(), { pad: 6 });
        await scrollBy(shot, 260);
        await shot.point(chosen.getByRole('row', { name: /SG26000001/ }).locator('td').nth(3), { ms: G, fx: 0.3 });
        await shot.mark('selected', chosen, { pad: 6 });
        await shot.point(chosen.getByRole('row', { name: /SG26000604/ }).locator('td').nth(3), { ms: G, fx: 0.3 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /** results officer: the revision ledger and the manifest sealed with revision 1 */
  async 't-results_officer-revisions'(studio) {
    await take(
      studio,
      't-results_officer-revisions',
      {
        role: 'results_officer',
        url: '/console/results?tab=revisions',
        ready: async (page) => {
          await page.getByText('Recorded as published').waitFor({ timeout: 25000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const ledger = page.getByRole('region', { name: 'Result revisions' });
        const digest = page.locator('dt').filter({ hasText: /^Digest$/ });
        const replacedBy = page.locator('dt').filter({ hasText: /^Replaced by$/ });
        await shot.hold(150);
        await shot.point(ledger.getByRole('row', { name: /Revision 1/ }), { ms: G, fx: 0.45 });
        await shot.mark('ledger', ledger, { pad: 4 });
        await scrollBy(shot, 330);
        await shot.point(digest, { ms: G, fx: 0.5 });
        await shot.mark('manifest', sectionOf(page.getByText('Recorded as published')), { pad: 4, dwell: 0 });
        await shot.mark('digest', await union(digest, page.getByText('Yes: it holds the whole list')), { pad: 8 });
        await shot.point(replacedBy, { ms: G, fx: 0.5 });
        await shot.mark('lineage', await union(page.locator('dt').filter({ hasText: /^Replaces$/ }), replacedBy, page.locator('dt').filter({ hasText: /^Candidates changed$/ }), page.getByText('Nothing: the first publication')), { pad: 8 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /** results officer: the notification campaign for revision 1: everyone reached, how, and what it cost */
  async 't-results_officer-campaign'(studio) {
    await take(
      studio,
      't-results_officer-campaign',
      {
        role: 'results_officer',
        url: '/console/notifications',
        ready: async (page) => {
          await page.getByText('Candidates reached', { exact: true }).waitFor({ timeout: 25000 });
          await page.getByText(/billed in total/).waitFor({ timeout: 25000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const reached = page.getByText('Candidates reached', { exact: true });
        const billed = page.getByText(/billed in total/);
        await shot.hold(150);
        await shot.point(reached, { ms: G, fx: 0.85 });
        await shot.mark('reached', await union(reached, page.getByText(/0 not reached yet/)), { pad: 10 });
        await shot.point(page.getByText('Estimated cost of the plan'), { ms: G, fx: 0.85 });
        await shot.mark('billed', await union(page.getByText('Estimated cost of the plan'), billed), { pad: 10 });
        await scrollBy(shot, 640);
        const channels = page.getByRole('table', { name: 'Messages per channel and delivery state' });
        await shot.point(channels.getByRole('row', { name: /^SMS/ }).locator('td').first(), { ms: G, fx: 0.2 });
        await shot.mark('channels', channels, { pad: 6 });
        await scrollBy(shot, 330);
        await shot.point(page.getByText('Every candidate reached'), { ms: G, fx: 0.5 });
        await shot.mark('clock', sectionOf(page.getByText('Every candidate reached')), { pad: 4 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /* ------------------------------------------------------------------ finance */

  /** finance: thirteen fees paid, two waived, Rs 6,500 collected: the cross-checks, then the ledger line by line to its waivers and totals */
  async 't-finance-ledger'(studio) {
    await take(
      studio,
      't-finance-ledger',
      {
        role: 'finance',
        url: '/console/finance',
        ready: async (page) => {
          await page.getByText('Money in, money out').waitFor({ timeout: 25000 });
          await page.getByRole('region', { name: 'Money ledger, oldest first' }).getByRole('row', { name: /Waiver/ }).last().waitFor({ timeout: 25000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const row = (text) => page.locator('.fin-integ .row3').filter({ hasText: text });
        const ledger = page.getByRole('region', { name: 'Money ledger, oldest first' });
        const waivers = ledger.getByRole('row', { name: /Waiver/ });
        const totals = page.getByText(/15 of 15 loaded lines shown/);
        await shot.hold(150);
        await shot.point(row('One charge per paying candidate').locator('.what'), { ms: G, fx: 0.5 });
        await shot.mark('payments', row('One charge per paying candidate'), { pad: 4 });
        await shot.point(row('Waivers match their payments').locator('.what'), { ms: G, fx: 0.5 });
        await shot.mark('waivers', row('Waivers match their payments'), { pad: 4 });
        await shot.point(row('Money in, money out').locator('.what'), { ms: G, fx: 0.5 });
        await shot.mark('net', row('Money in, money out'), { pad: 4 });
        await scrollBy(shot, 640);
        await scrollIn(shot, ledger, 460);
        await shot.point(waivers.last().locator('td').last(), { ms: G, fx: 0.6 });
        await shot.mark('ledger', await shown(ledger), { pad: 2, dwell: 0 });
        await shot.mark('ledger-waivers', await union(waivers.first(), waivers.last()), { pad: 4 });
        await shot.point(totals, { ms: G, fx: 1.03 });
        await shot.mark('totals', totals, { pad: 8 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /** finance: nothing is in dispute and no refund was made: the two lists say so, and why */
  async 't-finance-disputes'(studio) {
    await take(
      studio,
      't-finance-disputes',
      {
        role: 'finance',
        url: '/console/finance',
        ready: async (page) => {
          await page.getByRole('tab', { name: 'Disputes' }).click();
          await page.getByText('No payment is in dispute').waitFor({ timeout: 25000 });
          await settle(page, 300);
          await jump(page, 420);
        },
      },
      async (shot, page) => {
        const none = page.getByText('No payment is in dispute');
        const empty = none.locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " empty ")][1]');
        await shot.hold(150);
        await shot.point(none, { ms: G });
        await shot.mark('disputes', await shown(sectionOf(none)), { pad: 4, dwell: 0 });
        await shot.mark('none', empty, { pad: 6 });
        await shot.point(page.getByText(/nothing moves automatically/), { ms: G, fx: 0.3 });
        await shot.click(page.getByRole('tab', { name: 'Refunds' }), { ms: G, rest: R });
        await page.getByText('No refund yet').waitFor({ timeout: 10000 });
        await shot.mark('refunds', await shown(sectionOf(page.getByText('No refund yet'))), { pad: 4 });
        await shot.point(page.getByText(/Refunds appear when an objection is upheld/), { ms: G, fx: 0.3 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /* ------------------------------------------------------------------ controller */

  /** controller: thirty centres, 1,605 seats in three shifts: the seats and the fill of each shift, centre by centre */
  async 't-controller-centres'(studio) {
    await take(
      studio,
      't-controller-centres',
      {
        role: 'controller',
        url: '/console/allocation',
        ready: async (page) => {
          await page.getByRole('row', { name: /C-001/ }).waitFor({ timeout: 25000 });
          await settle(page);
          await jump(page, 165);
        },
      },
      async (shot, page) => {
        const region = page.getByRole('region', { name: 'Centres with seats filled per shift' });
        const seats = page.getByText('Seats in all three shifts', { exact: true });
        await shot.hold(150);
        await shot.point(seats, { ms: G, fx: 0.3 });
        await shot.mark('seats', await union(page.getByText('Candidates seated', { exact: true }), page.getByText(/everyone holds exactly one seat/), seats, page.getByText(/free in 30 centres/)), { pad: 8 });
        await shot.point(region.getByRole('columnheader', { name: 'S2' }), { ms: G, fx: 0.5 });
        await shot.mark('shifts', region.locator('thead'), { pad: 2 });
        await shot.point(page.getByText('30 rows', { exact: true }), { ms: G, fx: 1.2 });
        await shot.mark('count', page.getByText('30 rows', { exact: true }), { pad: 10 });
        await scrollIn(shot, region, 240);
        await shot.point(region.getByRole('row').nth(4).locator('td').nth(1), { ms: G, fx: 0.3 });
        await shot.mark('table', await shown(region), { pad: 2, dwell: 0 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /* ------------------------------------------------------------------ scanning operations */

  /** scanning operations: attendance: 1,462 present and 52 absent, matching the 1,462 sheets received, and nothing held back */
  async 't-scanning-attendance'(studio) {
    await take(
      studio,
      't-scanning-attendance',
      {
        role: 'scanning_ops',
        url: '/console/scanning?tab=attendance',
        ready: async (page) => {
          await page.getByText('Late and out-of-order arrivals end up the same.').waitFor({ timeout: 25000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const present = page.getByText('Present', { exact: true });
        const note = page.getByText('Late and out-of-order arrivals end up the same.');
        await shot.hold(150);
        await shot.point(present, { ms: G, fx: 0.6 });
        await shot.mark('attendance', page.locator('dl.cm-sum[aria-label="Attendance"]'), { pad: 10 });
        await shot.point(page.getByText('Sheets received', { exact: true }), { ms: G, fx: 0.3 });
        await shot.mark('sheets', sectionOf(page.getByText('Where scanning stands', { exact: true })), { pad: 4 });
        await shot.point(page.getByText(/held back, not scored/), { ms: G, fx: 0.4 });
        await shot.mark('checks', page.locator('ul.dk-textlist'), { pad: 6 });
        await shot.point(note, { ms: G, fx: 0.4 });
        await shot.mark('late', noteOf(note), { pad: 4 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /* ------------------------------------------------------------------ reviewer */

  /** reviewer: the review queue after scanning: nothing waiting, nothing decided yet */
  async 't-reviewer-queue'(studio) {
    await take(
      studio,
      't-reviewer-queue',
      {
        role: 'reviewer',
        url: '/console/scanning',
        ready: async (page) => {
          await page.getByText('Nothing to review').waitFor({ timeout: 25000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const queue = page.locator('section.wb-queue');
        const note = page.getByText('Scoring does not wait for these sheets');
        await shot.hold(150);
        await shot.point(page.getByRole('button', { name: /^Could not be read/ }), { ms: G, fx: 0.3 });
        await shot.mark('queue', queue, { pad: 4 });
        await shot.point(page.getByText('Nothing to review'), { ms: G });
        await shot.mark('clean', page.locator('section.wb-work'), { pad: 4 });
        await shot.point(note, { ms: G, fx: 0.5 });
        await shot.mark('rule', noteOf(note), { pad: 4 });
        await shot.point(page.getByText(/Dealt with this session/), { ms: G, fx: 0.5 });
        await shot.mark('session', page.getByText(/Dealt with this session/), { pad: 10 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /* ------------------------------------------------------------------ subject expert (answer keys) */

  /** keys: version 1 of the answer key is final, and the key itself: 150 questions in a shift, three shifts, two accepted answers outlined */
  async 't-keys-versions'(studio) {
    await take(
      studio,
      't-keys-versions',
      {
        role: 'key_expert',
        url: '/console/keys',
        ready: async (page) => {
          await page.locator('.kg-wrap').waitFor({ timeout: 25000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const grid = page.locator('.kg-wrap');
        const status = page.locator('p.ky-status');
        await shot.hold(150);
        await shot.point(status, { ms: G, fx: 0.25 });
        await shot.mark('status', status, { pad: 10 });
        await scrollBy(shot, 700);
        await shot.point(grid.locator('.k-multi').first(), { ms: G, fx: 1, fy: 1 });
        await shot.mark('grid', grid, { pad: 4, dwell: 0 });
        await shot.mark('two-answers', grid.locator('.k-multi').first(), { pad: 6 });
        await shot.click(page.getByRole('tab', { name: 'Shift 1' }), { ms: G, rest: R });
        await shot.hold(250);
        await shot.click(page.getByRole('tab', { name: 'Shift 3' }), { ms: G, rest: R });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /** keys: objections: the rule that decides every one, and where they stand: none filed, none upheld, no refund */
  async 't-keys-objections'(studio) {
    await take(
      studio,
      't-keys-objections',
      {
        role: 'key_expert',
        url: '/console/keys?tab=objections',
        ready: async (page) => {
          await page.getByText('Where objections stand').waitFor({ timeout: 25000 });
          await settle(page);
        },
      },
      async (shot, page) => {
        const rule = page.getByText('The decision rule.');
        await shot.hold(150);
        await shot.point(rule, { ms: G, fx: 0.3 });
        await shot.mark('rule', noteOf(rule), { pad: 4 });
        await shot.point(page.getByText('Filed, waiting for a decision'), { ms: G, fx: 0.4 });
        await shot.mark('standing', sectionOf(page.getByText('Where objections stand', { exact: true })), { pad: 4 });
        await shot.point(page.locator('p.ky-refunds'), { ms: G, fx: 0.03 });
        await shot.mark('refunds', page.locator('p.ky-refunds'), { pad: 8 });
        await shot.point(page.locator('.ky-decide'), { ms: G, fx: 0.3 });
        await shot.mark('decide', page.locator('.ky-decide'), { pad: 6 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },

  /* ------------------------------------------------------------------ admin */

  /** admin: the control room: the whole exam stage by stage, then the health of the platform (26 of 26 components) and every desk the administrator reaches */
  async 't-admin-control'(studio) {
    await take(
      studio,
      't-admin-control',
      {
        role: 'admin',
        url: '/console',
        ready: async (page) => {
          await calm(page);
          await jump(page, 'end');
        },
      },
      async (shot, page) => {
        const nav = page.locator('nav.cside');
        const stages = tableAfter(page.getByText('The process, stage by stage'));
        const rows = stages.getByRole('row');
        await shot.hold(150);
        await shot.point(rows.nth(1).locator('td').first(), { ms: G, fx: 0.3 });
        await shot.mark('stages', stages, { pad: 4 });
        await shot.point(rows.last().locator('td').nth(1), { ms: G, fx: 0.3 });
        await scrollBy(shot, -1000);
        await shot.point(page.getByText('Components running', { exact: true }), { ms: G, fx: 0.85 });
        await shot.mark('health', page.locator('dl.ctl-fig'), { pad: 4 });
        await shot.point(nav.getByRole('link', { name: 'Notifications' }), { ms: 550, fx: 0.4 });
        await shot.mark('desks', await union(nav.getByRole('link', { name: 'Control room' }), nav.getByRole('link', { name: 'Notifications' })), { pad: 6 });
        await shot.hold(END);
        await clean(page, { slow: true });
      },
    );
  },

  /** admin: the integrity checks, run now: all ten rules hold, 80 checks across 13 services */
  async 't-admin-integrity'(studio) {
    await take(
      studio,
      't-admin-integrity',
      {
        role: 'admin',
        url: '/console?tab=checks',
        ready: async (page) => {
          await page.getByRole('button', { name: 'Run checks' }).waitFor({ timeout: 25000 });
          await checksWholeAndQuick();
          await calm(page);
        },
      },
      async (shot, page) => {
        const rules = page.locator('main table.dt tbody tr');
        await shot.hold(150);
        await shot.click(page.getByRole('button', { name: 'Run checks' }), { ms: G, rest: R });
        const verdict = page.getByText(/All 10 rules hold/);
        const clicked = Date.now();
        await verdict.waitFor({ timeout: 8000 }).catch(() => {
          throw new Retake('the checks did not come back whole in time');
        });
        if (Date.now() - clicked > 1600) throw new Retake('the checks were slow to come back');
        await shot.mark('verdict', verdict, { pad: 12 });
        await shot.point(rules.first().locator('td').first(), { ms: G, fx: 0.5 });
        await shot.mark('rules', await shown(page.locator('main table.dt')), { pad: 2 });
        await scrollBy(shot, 420);
        await shot.point(rules.last().locator('td').first(), { ms: G, fx: 0.5 });
        await shot.mark('last-rule', rules.last(), { pad: 4 });
        await shot.hold(END);
        await clean(page, { slow: true });
      },
    );
  },

  /** admin: for rehearsals: the exam clock, which the administrator can move, and the switches that break an outside party on purpose (looked at, never pressed).
   *  The SMS vendor is the one shown: its page is in plain words and its numbers are the ones of the notification campaign. */
  async 't-admin-clock'(studio) {
    await take(
      studio,
      't-admin-clock',
      {
        role: 'admin',
        url: '/console',
        ready: async (page) => {
          await page.locator('section.ctl-timerow').waitFor({ timeout: 25000 });
          await calm(page);
        },
      },
      async (shot, page) => {
        const time = page.locator('section.ctl-timerow');
        const party = page.getByLabel('Outside party');
        const group = page.locator('fieldset.ctl-group').filter({ has: page.locator('legend', { hasText: 'Accepting messages' }) });
        await shot.hold(150);
        await shot.point(time.getByRole('button', { name: 'Change the exam time' }), { ms: G });
        await shot.mark('clock', time, { pad: 8 });
        await shot.click(page.getByRole('tab', { name: 'Diagnostics' }), { ms: G, rest: R });
        await shot.click(page.getByRole('button', { name: 'Integration tests' }), { ms: G, rest: R });
        await party.waitFor({ timeout: 10000 });
        await shot.point(party, { ms: G, fx: 0.5 });
        await shot.hold(R);
        await party.selectOption('sms-vendor');
        await page.getByText(/1,462 messages accepted/).waitFor({ timeout: 10000 });
        await group.waitFor({ timeout: 10000 });
        await shot.mark('party', await union(page.locator('.ctl-actions').filter({ hasText: 'Outside party' }), page.getByText(/Cost so far/)), { pad: 8 });
        await scrollBy(shot, 400);
        const outage = group.getByText('Vendor outage', { exact: true });
        await shot.point(outage, { ms: G, fx: 0.5 });
        await shot.mark('switches', group, { pad: 8 });
        await shot.hold(END);
        await clean(page);
      },
    );
  },
};
