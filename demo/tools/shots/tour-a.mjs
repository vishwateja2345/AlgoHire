/* Shots for the product tour, part A: the front door and every sign-in page (see work/footage/TOUR-SHOTS-A.md).
   Every shot starts from a clean browser (nobody signed in), reads, points and types, and submits nothing but a sign-in. */
import { BASE, EXAM, tokenFor } from '../lib.mjs';
import { record as recordShot } from '../recorder.mjs';

/** The recorder finalises a shot in a `finally`, which hides the real error when the page never got ready: this one says what went wrong. */
async function record(studio, name, fn, opts = {}) {
  let first;
  const ready = opts.ready
    ? async (page) => {
        try {
          return await opts.ready(page);
        } catch (e) {
          first = e;
          throw e;
        }
      }
    : undefined;
  try {
    await recordShot(studio, name, fn, { ...opts, ready });
  } catch (e) {
    throw first ?? e;
  }
}

/** The screencast sends a frame only when something repaints, so a page held still would leave gaps in the footage. A 2 px, all but invisible, element that
 *  changes opacity every 66 ms keeps frames coming at about 15 a second while the page holds (the pixel it covers changes by one level at most). */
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

/** The recorder's pointer lives in the page, and a modal dialog (the top layer) is drawn above it, so the pointer would vanish behind the confirmation
 *  dialogs. This is the same pointer and click ring in a popover, which is lifted above any dialog the moment one opens; the original is hidden. */
const TOP_POINTER = `(() => {
  if (window.__phTop) return;
  window.__phTop = true;
  let host = null, cur = null, ring = null;
  const make = () => {
    if (host || !document.documentElement) return;
    const css = document.createElement('style');
    css.textContent = '#__ph_cursor,#__ph_ring{display:none!important}' +
      '#__ph_top{position:fixed;inset:auto;left:0;top:0;width:120px;height:120px;max-width:none;max-height:none;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none;transform:translate(-300px,-300px);will-change:transform}' +
      '#__ph_top .c{position:absolute;left:55px;top:57px;width:30px;height:30px;opacity:0;filter:drop-shadow(0 2px 3px rgba(8,19,38,.38))}' +
      '#__ph_top .r{position:absolute;left:60px;top:60px;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;border:2.5px solid #1a418a;opacity:0}' +
      '@keyframes __ph_ring2{0%{opacity:.85;transform:scale(.6)}100%{opacity:0;transform:scale(4.2)}}';
    host = document.createElement('div');
    host.id = '__ph_top';
    host.setAttribute('popover', 'manual');
    host.innerHTML = '<svg class="c" width="30" height="30" viewBox="0 0 30 30"><path d="M5 3l0 21 5.4-5 3.6 8 3.2-1.5-3.5-7.6 7.3-.2z" fill="#fff" stroke="#0d2144" stroke-width="1.8" stroke-linejoin="round"/></svg><div class="r"></div>';
    cur = host.querySelector('.c');
    ring = host.querySelector('.r');
    document.documentElement.append(css, host);
    host.showPopover();
  };
  const lift = () => {
    if (host && host.matches(':popover-open')) {
      host.hidePopover();
      host.showPopover();
    }
  };
  const move = (x, y) => {
    make();
    if (!host) return;
    cur.style.opacity = '1';
    host.style.transform = 'translate(' + (x - 60) + 'px,' + (y - 60) + 'px)';
  };
  addEventListener('mousemove', (e) => move(e.clientX, e.clientY), true);
  addEventListener('mousedown', (e) => {
    move(e.clientX, e.clientY);
    if (!ring) return;
    ring.style.animation = 'none';
    void ring.offsetWidth;
    ring.style.animation = '__ph_ring2 520ms cubic-bezier(.22,.8,.28,1) forwards';
  }, true);
  new MutationObserver(lift).observe(document, { subtree: true, attributes: true, attributeFilter: ['open'] });
})();`;

/** Page helpers to find things by their words, in plain DOM code (Playwright's own text and role queries are slow: see `grab`). */
const FIND = `window.__ph = {
  has: (css, text) => [...document.querySelectorAll(css)].find((e) => e.textContent.includes(text)) ?? null,
  exact: (css, text) => [...document.querySelectorAll(css)].find((e) => !e.childElementCount && e.textContent.trim() === text) ?? null,
  panel: (title) => [...document.querySelectorAll('section.panel h3')].find((h) => h.textContent.includes(title))?.closest('section.panel') ?? null,
};`;

/** a browser with nobody signed in, the heartbeat, and a pointer that stays visible above dialogs */
const clean = async (studio) => {
  const ctx = await studio.newContext();
  await ctx.addInitScript(BEAT);
  await ctx.addInitScript(TOP_POINTER);
  await ctx.addInitScript(FIND);
  return ctx;
};

const settle = async (page, ms = 700) => {
  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(ms);
};

/** Show the whole page to the browser once before the recording starts, so that scrolling it later does not wait for the parts that come into view to be drawn.
 *  The product's pages scroll smoothly by themselves (`scroll-behavior: smooth`), which would leave the way back to the top still under way when the recording
 *  starts: every scroll here is instant. */
const warm = async (page) => {
  await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const end = document.documentElement.scrollHeight;
    for (let y = 400; y < end; y += 400) {
      window.scrollTo({ top: y, left: 0, behavior: 'instant' });
      await wait(110);
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    await wait(350);
  });
};

/** An element of the page, found by a plain function that runs in the page. Playwright's own text and role queries are slow, and while one runs the page cannot draw,
 *  which shows in the footage as a stall: so every element is found before the recording starts, or by a plain DOM query. */
const grab = async (page, fn, arg) => {
  const el = (await page.evaluateHandle(fn, arg)).asElement();
  if (!el) throw new Error(`not found on the page: ${String(fn).replace(/\s+/g, ' ').slice(0, 140)}`);
  return el;
};
const until = (page, fn, arg, timeout = 12000) => page.waitForFunction(fn, arg, { polling: 150, timeout });
/** waits until the page has drawn its loading placeholders away (or `ms` has passed: a few desks keep one) */
const unskeleton = (page, ms = 2500) => page.waitForFunction(() => !document.querySelector('main .skel'), null, { polling: 80, timeout: ms }).catch(() => undefined);
/** waits until an element exists and has stopped moving (a page that scrolls itself into place, a layout that is still settling) */
const still = (page, selector, ms = 140) =>
  page.waitForFunction(
    ([sel, ms]) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const key = [r.top, r.left, r.width, r.height].map(Math.round).join();
      const seen = (window.__phStill ??= {});
      const now = performance.now();
      if (seen[sel]?.key !== key) {
        seen[sel] = { key, since: now };
        return false;
      }
      return now - seen[sel].since >= ms;
    },
    [selector, ms],
    { polling: 40, timeout: 6000 },
  );
/** The film must not say, or let anyone infer, how many candidates the platform is built for: no page that is recorded may carry such a figure
 *  (the About page does, so it is never shot). Money in lakhs is not that: it is stripped before the check. */
const SCALE_WORDS = /\blakhs?\b|\bcrores?\b|9,00,000|900,000|nine lakh|built for|designed for|planning numbers?|\bscale the platform\b/i;
const noScaleClaim = async (page) => {
  const text = (await page.evaluate(() => document.body.innerText)).replace(/₹\s?[\d.,]+\s?(lakh|crore)s?/gi, '');
  const hit = text.match(SCALE_WORDS);
  if (hit) throw new Error(`this page states a scale ("${hit[0]}"): it must not be filmed`);
};

/** Scroll by `dy` px in `ms` milliseconds, eased, one step per drawn frame inside the page (exact, and as long as it says however busy the machine is). */
const scrollBy = (page, dy, ms = 600) =>
  page.evaluate(
    ([dy, ms]) =>
      new Promise((resolve) => {
        const y0 = window.scrollY;
        const t0 = performance.now();
        const ease = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
        const step = (now) => {
          const p = Math.min(1, (now - t0) / ms);
          window.scrollTo({ top: y0 + dy * ease(p), left: 0, behavior: 'instant' });
          if (p < 1) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      }),
    [dy, ms],
  );

/** Scroll so that the top edge of `el` ends up `top` px below the top of the window, while the pointer travels to `to` (where it will be once the page has moved):
 *  one movement, not two. Either part may be left out. */
async function fly(shot, el, top, to, { ms = 600, fx = 0.5, fy = 0.5 } = {}) {
  const b = el ? await el.boundingBox() : null;
  const dy = b && Math.abs(b.y - top) > 24 ? b.y - top : 0;
  const t = to ? await to.boundingBox() : null;
  await Promise.all([dy ? scrollBy(shot.page, dy, ms) : null, t ? shot.glide(t.x + t.width * fx, t.y + t.height * fy - dy, { ms }) : null]);
}

/** the pointer's travel is a little quicker than a person's: 450 ms, 120 ms of rest before a click */
const go = (shot, el, o = {}) => shot.point(el, { ms: 450, scroll: false, ...o });
const press = (shot, el, o = {}) => shot.click(el, { ms: 450, rest: 120, ...o });

/* ------------------------------------------------------------------ the sign-in flows */

/** Each official role: the demonstration account; when its desk has drawn its figures (`ready`); the first figure a narrator can point at (`figure`, with the
 *  room to leave around it for its mark); and the entry of the role's own desk in the navigation, which the pointer ends on (`here`). These run inside the page,
 *  so they are plain DOM code. */
const CONSOLE_NAV = { here: () => document.querySelector('nav.cside a.active') };
const DESKS = {
  candidate: {
    tab: 'candidate',
    email: 'candidate@ssrb.demo',
    ready: () => !!document.querySelector('.pcard')?.textContent.includes('SG26000001'),
    figure: () => document.querySelector('.pcard'),
    mark: 'desk-roll',
    pad: 10,
    navSpec: { here: () => document.querySelector('aside.prail nav a.active') },
  },
  admin: {
    email: 'admin@ssrb.demo',
    ready: () => document.body.innerText.includes('Everything is working.') && !!document.querySelector('dl.ctl-fig'),
    figure: () => document.querySelector('dl.ctl-fig'),
    pad: 4,
  },
  controller: {
    email: 'controller@ssrb.demo',
    ready: () => !!document.querySelector('.kit-kpis')?.innerText.includes('1,514'),
    figure: () => document.querySelector('.kit-kpis'),
    pad: 8,
  },
  finance: {
    email: 'finance@ssrb.demo',
    ready: () => document.body.innerText.includes('payments received'),
    figure: () => [...document.querySelectorAll('section.panel')].find((s) => s.querySelector('h3')?.textContent.includes('Exactly one charge')),
    pad: 4,
  },
  scanning_ops: {
    email: 'scanning_ops@ssrb.demo',
    ready: () => /Sheets received\s+1,462/.test(document.body.innerText),
    figure: () => [...document.querySelectorAll('section.panel')].find((s) => s.querySelector('h3')?.textContent.includes('Where scanning stands')),
    pad: 4,
  },
  reviewer: {
    email: 'reviewer@ssrb.demo',
    ready: () => document.body.innerText.includes('Nothing to review'),
    figure: () => [...document.querySelectorAll('main *')].find((e) => !e.childElementCount && e.textContent.trim() === 'Nothing to review')?.parentElement,
    pad: 12,
  },
  key_expert: {
    email: 'key_expert@ssrb.demo',
    ready: () => document.body.innerText.includes('Version 1 is final.'),
    figure: () => [...document.querySelectorAll('main *')].find((e) => !e.childElementCount && e.textContent.trim() === 'Version 1 is final.')?.parentElement,
    pad: 12,
  },
  results_officer: {
    email: 'results_officer@ssrb.demo',
    ready: () => !!document.querySelector('section.rd-strip')?.textContent.includes('Revision 1'),
    figure: () => document.querySelector('section.rd-strip'),
    pad: 4,
  },
  helpdesk: {
    email: 'helpdesk@ssrb.demo',
    ready: () => !!document.querySelector('form.hd-form') && document.body.innerText.includes('Enter the caller'),
    figure: () => document.querySelector('form.hd-form')?.closest('section.panel'),
    pad: 30,
  },
  department: {
    email: 'dept01@ssrb.demo',
    ready: () => document.body.innerText.includes('Published revision'),
    figure: () => document.querySelector('dl'),
    pad: 8,
    navSpec: { here: () => document.querySelector('.pnav .end .who') },
  },
  centre: {
    email: 'centre001@ssrb.demo',
    ready: () => /Present\s*\d+/.test(document.querySelector('.ck-prog')?.textContent ?? ''),
    figure: () => document.querySelector('.ck-prog'),
    pad: 8,
  },
};

/** The code file of each role's first desk. It is loaded before the recording, so that the desk is not fetched and compiled in front of the camera (which shows as a stall). */
const CHUNKS = { candidate: ['Home'], admin: ['ControlRoom'], controller: ['Allocation'], finance: ['Finance'], scanning_ops: ['Scanning'], reviewer: ['Scanning'], key_expert: ['Keys'], results_officer: ['ResultsDesk'], helpdesk: ['Helpdesk'], department: ['Dept'], centre: ['Checkin'] };
const warmChunks = (page, names) =>
  page.evaluate(async (names) => {
    const main = (await (await fetch('/')).text()).match(/\/assets\/index-[\w-]+\.js/)?.[0];
    if (!main) return;
    const js = await (await fetch(main)).text();
    const urls = names.flatMap((n) => [...js.matchAll(new RegExp(`assets/${n}-[\\w-]+\\.js`, 'g'))].map((m) => `/${m[0]}`));
    await Promise.all([...new Set(urls)].map((u) => import(u).catch(() => undefined)));
  }, names);

/** the control room says "everything is working" only while every component answers quickly: wait for the platform to be in that state before filming it */
async function healthy(timeoutMs = 60000) {
  const token = await tokenFor('admin');
  const t0 = Date.now();
  let good = 0;
  while (Date.now() - t0 < timeoutMs) {
    const t = Date.now();
    try {
      const res = await fetch(`${BASE}/api/v1/ops/services`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
      const body = await res.json();
      const all = body.services ?? [];
      good = res.ok && all.length > 0 && all.every((s) => s.status === 'ok') && Date.now() - t < 350 ? good + 1 : 0;
    } catch {
      good = 0;
    }
    if (good >= 3) return;
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error('the platform did not settle into a healthy state');
}

/** from a clean browser: the sign-in page, the role's row, "Sign in as", the confirmation (on screen for about a second), confirm, and the desk's first figures */
function signIn(name, role) {
  const spec = DESKS[role];
  const navSpec = spec.navSpec ?? CONSOLE_NAV;
  return async (studio) => {
    if (role === 'admin') await healthy();
    const ctx = await clean(studio);
    let intro;
    let row;
    let button;
    await record(
      studio,
      name,
      async (shot, page) => {
        // the roster's own words, then the role's row, which goes where the dialog will not hide it
        const ib = await intro.boundingBox();
        if (ib.y > 40 && ib.y < 460) await go(shot, intro, { ms: 380, fx: 0.35 });
        const rb = await row.boundingBox();
        await fly(shot, row, 575 - rb.height / 2, button, { ms: 800 });
        await shot.mark('role-row', row, { pad: 2 });
        await shot.mark('role-button', button, { pad: 8 });
        await shot.click(button, { ms: 60, rest: 120 });
        await page.waitForSelector('dialog[open] button[data-autofocus]');
        const dialog = await page.$('dialog[open]');
        const confirm = await page.$('dialog[open] button[data-autofocus]');
        await shot.mark('dialog', dialog, { pad: 4 });
        await shot.hold(250);
        await press(shot, confirm);
        await until(page, spec.ready);
        await unskeleton(page);
        // a desk in the public layout opens with the page still scrolled where the sign-in page was, and the page (which scrolls smoothly) is on its way back up: wait for it
        await page.waitForFunction(() => window.scrollY < 1, null, { polling: 50, timeout: 2500 }).catch(() => undefined);
        await noScaleClaim(page);
        const title = await grab(page, () => document.querySelector('h1'));
        const figure = await grab(page, spec.figure);
        const here = await grab(page, navSpec.here);
        await shot.mark('desk-title', title, { pad: 10 });
        await shot.mark(spec.mark ?? 'desk-figure', figure, { pad: spec.pad });
        await go(shot, figure, { fx: 0.3 });
        await shot.hold(200);
        await go(shot, here, { ms: 420 });
        await shot.hold(900);
      },
      {
        ctx,
        url: `${studio.base}/login${spec.tab === 'candidate' ? '' : '?as=staff'}`,
        ready: async (page) => {
          await page.waitForSelector('table.demo-table tr button', { timeout: 20000 });
          await settle(page, 400);
          await noScaleClaim(page);
          await warm(page);
          intro = await grab(page, () => document.querySelector('aside.demo header'));
          row = await grab(page, (email) => [...document.querySelectorAll('table.demo-table tr')].find((tr) => [...tr.querySelectorAll('code')].some((c) => c.textContent === email)), spec.email);
          button = await row.$('button');
          await warmChunks(page, CHUNKS[role]);
          // the confirmation is opened once and cancelled, so that the first one in the footage is not the first one this browser has drawn
          await button.click();
          await page.waitForSelector('dialog[open] button[data-autofocus]');
          await page.keyboard.press('Escape');
          await page.waitForSelector('dialog[open]', { state: 'detached' });
          await page.evaluate(() => {
            document.activeElement?.blur();
            window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
          });
          await page.waitForTimeout(300);
          // a long scroll in front of the camera stalls the capture for a quarter of a second, so the page starts part of the way down: at most 300 px are left to scroll
          const rb = await row.boundingBox();
          const pre = Math.max(0, rb.y + rb.height / 2 - 575 - 300);
          if (pre > 0) {
            await page.evaluate((y) => window.scrollTo({ top: y, left: 0, behavior: 'instant' }), pre);
            await page.waitForTimeout(500);
          }
        },
      },
    );
    await ctx.close();
  };
}

/* ------------------------------------------------------------------ the public pages */

/** the part of a tall element that is on screen, as a box for a mark */
const visible = async (el, bottom = 712) => {
  const b = await el.boundingBox();
  return { x: b.x, y: Math.max(b.y, 0), width: b.width, height: Math.min(b.y + b.height, bottom) - Math.max(b.y, 0) };
};

/** the token the admit card's QR code carries: the card download names it in its ETag */
async function cardToken() {
  const res = await fetch(`${BASE}/api/v1/exams/${EXAM}/cards/me/download`, { headers: { authorization: `Bearer ${await tokenFor('candidate')}` } });
  await res.arrayBuffer();
  const token = (res.headers.get('etag') ?? '').replace(/^W\//, '').replace(/^"|"$/g, '');
  if (!res.ok || !token) throw new Error(`the admit card gave no verification code (${res.status})`);
  return token;
}

/** a public page, loaded and drawn all the way down before the first frame (and checked for a claim about scale) */
const loaded = (selector, find) => async (page) => {
  await page.waitForSelector(selector, { timeout: 20000 });
  await settle(page, 300);
  await noScaleClaim(page);
  await warm(page);
  return find(page);
};

export const shots = {
  /** the front door: the notice bar, the hero, the candidate corner, the notice board, the charter */
  async 't-home'(studio) {
    const ctx = await clean(studio);
    let h;
    await record(
      studio,
      't-home',
      async (shot) => {
        await shot.mark('notice-bar', h.bar);
        await shot.mark('hero', h.hero, { pad: 12 });
        await go(shot, h.cta);
        await shot.hold(150);
        await fly(shot, h.tiles, 150, h.tileFirst, { ms: 600 });
        await shot.mark('quick-links', h.tiles, { pad: 6 });
        await go(shot, h.tile, { ms: 500 });
        await shot.hold(250);
        await fly(shot, h.board, 100, h.notice, { ms: 600 });
        await shot.mark('notice-board', h.board, { pad: 4 });
        await go(shot, h.dates, { ms: 500 });
        await shot.hold(250);
        await fly(shot, h.charterSection, 30, h.how, { ms: 600 });
        await shot.mark('charter', h.charter, { pad: 6 });
        await go(shot, h.commitment, { ms: 450 });
        await shot.hold(700);
      },
      {
        ctx,
        url: `${studio.base}/`,
        ready: loaded('section.panel.board .notice', async (page) => {
          h = {
            bar: await grab(page, () => document.querySelector('aside.notice-bar')),
            hero: await grab(page, () => document.querySelector('.hero-grid > div')),
            cta: await grab(page, () => window.__ph.has('.hero-cta a', 'Check your result')),
            tiles: await grab(page, () => document.querySelector('section.corner .tiles')),
            tileFirst: await grab(page, () => window.__ph.has('a.tile', 'Apply online')),
            tile: await grab(page, () => window.__ph.has('a.tile', 'Verify admit card')),
            board: await grab(page, () => document.querySelector('section.panel.board')),
            notice: await grab(page, () => document.querySelector('section.panel.board .notice a.t')),
            dates: await grab(page, () => window.__ph.panel('Important dates')),
            charterSection: await grab(page, () => document.querySelector('section.charter')),
            charter: await grab(page, () => document.querySelector('section.charter .charter-grid')),
            how: await grab(page, () => window.__ph.has('section.charter a', 'How it works')),
            commitment: await grab(page, () => document.querySelectorAll('section.charter .charter-grid > div')[1]),
          };
        }),
      },
    );
    await ctx.close();
  },

  /** the notice register: two notices opened, the result notification and the exam schedule */
  async 't-notices'(studio) {
    const ctx = await clean(studio);
    let h;
    await record(
      studio,
      't-notices',
      async (shot, page) => {
        await shot.mark('register', h.reg, { pad: 4 });
        await press(shot, h.first);
        await page.waitForSelector('#body-res-1');
        const first = await page.$('#body-res-1');
        await fly(shot, first, 120, null, { ms: 550 });
        await shot.mark('notice', first, { pad: 8 });
        await go(shot, await grab(page, () => document.querySelector('#body-res-1 a')), { ms: 450 });
        await shot.hold(250);
        await press(shot, h.second);
        await page.waitForSelector('#body-exam-days');
        const second = await page.$('#body-exam-days');
        await fly(shot, second, 120, null, { ms: 550 });
        await shot.mark('schedule', second, { pad: 8 });
        await shot.hold(900);
      },
      {
        ctx,
        url: `${studio.base}/notices`,
        ready: loaded('table.reg button.nt-title', async (page) => {
          h = {
            reg: await grab(page, () => document.querySelector('table.reg')),
            first: await grab(page, () => document.querySelectorAll('button.nt-title')[0]),
            second: await grab(page, () => document.querySelectorAll('button.nt-title')[1]),
          };
        }),
      },
    );
    await ctx.close();
  },

  /** the help centre: the admit card tool, then two answers opened */
  async 't-help'(studio) {
    const ctx = await clean(studio);
    let h;
    await record(
      studio,
      't-help',
      async (shot, page) => {
        await shot.mark('lookup', h.lookup, { pad: 4 });
        await shot.click(h.roll, { ms: 380, rest: 100 });
        await shot.type('SG26000001', { base: 14 });
        await press(shot, h.dob, { ms: 300, rest: 100, fx: 0.07 });
        await shot.type('21071998', { base: 24 });
        if ((await h.dob.evaluate((e) => e.value)) !== '1999-07-21') await h.dob.fill('1999-07-21');
        await press(shot, h.check, { ms: 300, rest: 100 });
        await page.waitForSelector('.status-card');
        await still(page, '.status-card');
        const status = await grab(page, () => document.querySelector('.status-card'));
        await fly(shot, status, 110, null, { ms: 450 });
        await shot.mark('status', status, { pad: 6 });
        await shot.mark('checker', h.checker, { pad: 4 });
        await shot.hold(300);
        await fly(shot, h.fee, 96, h.charged, { ms: 550 });
        await shot.mark('faq', h.fee, { pad: 4 });
        await press(shot, h.charged, { ms: 300, rest: 100 });
        await page.waitForSelector('#faq-fee details[open]');
        await shot.mark('answer', h.chargedBox, { pad: 4 });
        await shot.hold(700);
      },
      {
        ctx,
        url: `${studio.base}/help`,
        ready: loaded('#faq-fee summary', async (page) => {
          h = {
            lookup: await grab(page, () => window.__ph.panel('Where is my admit card?')),
            roll: await grab(page, () => document.querySelector('main form input.mono')),
            dob: await grab(page, () => document.querySelector('main form input[type="date"]')),
            check: await grab(page, () => document.querySelector('main form button[type="submit"]')),
            checker: await grab(page, () => window.__ph.panel('Check an admit card')),
            fee: await grab(page, () => document.querySelector('#faq-fee')),
            charged: await grab(page, () => window.__ph.has('#faq-fee summary', 'I was charged twice')),
            chargedBox: await grab(page, () => window.__ph.has('#faq-fee summary', 'I was charged twice').parentElement),
          };
        }),
      },
    );
    await ctx.close();
  },

  /** the public result lookup: roll number and date of birth, then the score report */
  async 't-results-lookup'(studio) {
    const ctx = await clean(studio);
    let h;
    await record(
      studio,
      't-results-lookup',
      async (shot, page) => {
        await shot.mark('status', h.status, { pad: 8 });
        await fly(shot, h.status, 100, h.roll, { ms: 420 });
        await shot.click(h.roll, { ms: 80, rest: 100 });
        await shot.type('SG26000001', { base: 14 });
        for (const [el, text, value] of [[h.day, '21', '21'], [h.month, 'Jul', '7'], [h.year, '1998', '1998']]) {
          await go(shot, el, { ms: 280 });
          await el.focus();
          await shot.type(text, { base: 44 });
          // typing the first letters picks an option of a closed list; if this browser does not, set it directly
          if ((await el.evaluate((s) => s.value)) !== value) {
            await shot.page.keyboard.press('Escape');
            await el.selectOption(value);
          }
        }
        const dob = await page.evaluate(() => [...document.querySelectorAll('.lk-dob select')].map((s) => s.value).join('-'));
        if (dob !== '21-7-1998') throw new Error(`the date of birth reads ${dob}`);
        await press(shot, h.go, { ms: 300, rest: 100 });
        await page.waitForSelector('.sc-headline');
        // the report draws first, then the percentile and the cut-off line arrive from the public statistics: film it complete
        await until(page, () => /%/.test(document.querySelector('.sc-headline')?.innerText ?? '') && /Cut-off/.test(document.querySelector('.sc-verdict')?.innerText ?? ''), null, 6000);
        await still(page, '.sc-headline');
        await shot.mark('headline', await grab(page, () => document.querySelector('.sc-headline')), { pad: 8 });
        await shot.mark('verdict', await grab(page, () => document.querySelector('.sc-verdict')), { pad: 8 });
        await shot.hold(1000);
      },
      {
        ctx,
        url: `${studio.base}/results`,
        ready: loaded('form.lk', async (page) => {
          h = {
            status: await grab(page, () => document.querySelector('.desk-stat')),
            roll: await grab(page, () => document.querySelector('form.lk input')),
            day: await grab(page, () => document.querySelectorAll('.lk-dob select')[0]),
            month: await grab(page, () => document.querySelectorAll('.lk-dob select')[1]),
            year: await grab(page, () => document.querySelectorAll('.lk-dob select')[2]),
            go: await grab(page, () => document.querySelector('.lk-go button')),
          };
        }),
      },
    );
    await ctx.close();
  },

  /** anyone can check an admit card: paste the code, read VALID, see what it says about the card */
  async 't-verify-public'(studio) {
    const token = await cardToken();
    const ctx = await clean(studio);
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
    let h;
    await record(
      studio,
      't-verify-public',
      async (shot, page) => {
        await shot.mark('entry', h.card, { pad: 4 });
        await go(shot, h.scan, { ms: 380 });
        await go(shot, h.choose, { ms: 260 });
        if (h.pasteWorks) await press(shot, h.paste, { ms: 340, rest: 100 });
        else {
          await shot.click(h.field, { ms: 340, rest: 100 });
          await page.keyboard.insertText(token);
        }
        await page.waitForFunction(() => document.querySelector('.vfind input[placeholder="Paste link or code"]').value.length > 20);
        await shot.mark('code', h.field, { pad: 6 });
        await press(shot, h.check, { ms: 300, rest: 100 });
        await page.waitForSelector('.vstat[data-tone="ok"]');
        await still(page, '.vresult');
        await shot.mark('verdict', await grab(page, () => document.querySelector('.vstat')), { pad: 6 });
        const facts = await grab(page, () => document.querySelector('#v-facts').closest('section'));
        const how = await grab(page, () => document.querySelector('.vhow details summary'));
        await shot.hold(550);
        await fly(shot, facts, 96, how, { ms: 650 });
        await shot.mark('card-facts', facts, { pad: 6 });
        await shot.hold(300);
        await press(shot, how, { ms: 300, rest: 100 });
        await shot.hold(800);
      },
      {
        ctx,
        url: `${studio.base}/verify`,
        ready: loaded('.vfind input[placeholder="Paste link or code"]', async (page) => {
          h = {
            card: await grab(page, () => document.querySelector('section.vfind')),
            field: await grab(page, () => document.querySelector('.vfind input[placeholder="Paste link or code"]')),
            check: await grab(page, () => document.querySelector('.vfind button[type="submit"]')),
            scan: await grab(page, () => window.__ph.has('.vfind button', 'Scan with camera')),
            choose: await grab(page, () => window.__ph.has('.vfind button', 'Choose a QR image')),
            paste: await grab(page, () => window.__ph.has('.vfind button', 'Paste from clipboard')),
          };
          // the code is on the clipboard, as it is for someone who has just copied it from the admit card
          h.pasteWorks = await page
            .evaluate(async (t) => {
              await navigator.clipboard.writeText(t);
              return (await navigator.clipboard.readText()) === t;
            }, token)
            .catch(() => false);
        }),
      },
    );
    await ctx.close();
  },

  /** the registration form: the helper text and the live password hint; nothing is submitted */
  async 't-register'(studio) {
    const ctx = await clean(studio);
    let h;
    await record(
      studio,
      't-register',
      async (shot) => {
        await fly(shot, h.card, 120, h.name, { ms: 400 });
        await shot.mark('form', h.card, { pad: 4 });
        await shot.click(h.name, { ms: 60, rest: 100 });
        await shot.type('Ananya Rao', { base: 18 });
        await press(shot, h.email, { ms: 280, rest: 100 });
        await shot.type('ananya@example.com', { base: 14 });
        await press(shot, h.phone, { ms: 280, rest: 100 });
        await shot.type('9876543210', { base: 18 });
        await press(shot, h.password, { ms: 280, rest: 100 });
        await shot.type('Tirupati#2027', { base: 26 });
        await shot.mark('password-hint', h.hint, { pad: 8 });
        await go(shot, h.fee, { ms: 450 });
        await shot.mark('after-you-register', h.steps, { pad: 6 });
        await shot.hold(700);
      },
      {
        ctx,
        url: `${studio.base}/register`,
        ready: loaded('#reg-form', async (page) => {
          h = {
            card: await grab(page, () => document.querySelector('section.auth-card')),
            name: await grab(page, () => document.querySelector('#reg-form input[name="name"]')),
            email: await grab(page, () => document.querySelector('#reg-form input[name="email"]')),
            phone: await grab(page, () => document.querySelector('#reg-form input[name="phone"]')),
            password: await grab(page, () => document.querySelector('#reg-form input[name="password"]')),
            hint: await grab(page, () => document.querySelector('#pw-hint')),
            steps: await grab(page, () => document.querySelector('aside.auth-card.info')),
            fee: await grab(page, () => window.__ph.has('.auth-steps li', 'Pay the examination fee')),
          };
        }),
      },
    );
    await ctx.close();
  },

  /** the two doors of the sign-in page and the roster of demonstration accounts */
  async 't-login-tabs'(studio) {
    const ctx = await clean(studio);
    let h;
    await record(
      studio,
      't-login-tabs',
      async (shot, page) => {
        await shot.mark('tabs', h.tabs, { pad: 4 });
        await shot.mark('text-and-contrast', h.util, { pad: 4 });
        await go(shot, h.larger, { ms: 380 });
        await go(shot, h.contrast, { ms: 260 });
        await press(shot, h.officials, { ms: 420, rest: 100 });
        await page.waitForFunction(() => document.querySelector('#login-h')?.textContent.includes('Officials'), null, { polling: 50 });
        await shot.mark('officials-login', h.card, { pad: 4 });
        await shot.hold(300);
        await fly(shot, h.groupOfficials, 290, h.firstButton, { ms: 900 });
        await shot.mark('group-officials', h.groupOfficials, { pad: 2 });
        await shot.hold(300);
        await fly(shot, h.groupDepartments, 150, h.lastButton, { ms: 1000 });
        await shot.mark('group-departments', h.groupDepartments, { pad: 2 });
        await shot.hold(900);
      },
      {
        ctx,
        url: `${studio.base}/login`,
        ready: loaded('table.demo-table tr button', async (page) => {
          h = {
            tabs: await grab(page, () => document.querySelector('.tabs')),
            util: await grab(page, () => document.querySelector('.util .tools')),
            larger: await grab(page, () => document.querySelector('.util button[aria-label="Larger text"]')),
            contrast: await grab(page, () => document.querySelector('.util button.contrast-btn')),
            officials: await grab(page, () => window.__ph.has('.tabs button', 'Officials')),
            card: await grab(page, () => document.querySelector('section.auth-card')),
            groupOfficials: await grab(page, () => window.__ph.has('table.demo-table tr.grp', 'Officials')),
            groupDepartments: await grab(page, () => window.__ph.has('table.demo-table tr.grp', 'Recruiting')),
            firstButton: await grab(page, () => document.querySelectorAll('table.demo-table tbody:nth-of-type(2) tr:not(.grp) button')[0]),
            lastButton: await grab(page, () => document.querySelectorAll('table.demo-table tbody:nth-of-type(3) tr:not(.grp) button')[0]),
          };
        }),
      },
    );
    await ctx.close();
  },

  /** a wrong password, once: the product's own plain message. (The product adds a small "Reference <id>" line under it; the film never shows such ids,
   *  so that one line is hidden in this browser with a style rule: the message, its title and the red box are exactly the product's.) */
  async 't-login-error'(studio) {
    const ctx = await clean(studio);
    let h;
    await record(
      studio,
      't-login-error',
      async (shot, page) => {
        await fly(shot, h.card, 100, h.email, { ms: 400 });
        await shot.mark('form', h.card, { pad: 4 });
        await shot.click(h.email, { ms: 60, rest: 100 });
        await shot.type('controller@ssrb.demo', { base: 14 });
        await press(shot, h.password, { ms: 280, rest: 100 });
        await shot.type('not-the-password', { base: 16 });
        await press(shot, h.submit, { ms: 300, rest: 100 });
        await page.waitForSelector('.alert.bad');
        await still(page, '.alert.bad');
        await shot.mark('error', await grab(page, () => document.querySelector('.alert.bad')), { pad: 8 });
        await shot.hold(1000);
      },
      {
        ctx,
        url: `${studio.base}/login?as=staff`,
        ready: loaded('form.form input[type="email"]', async (page) => {
          await page.addStyleTag({ content: '.alert.bad .mono{display:none!important}' });
          h = {
            card: await grab(page, () => document.querySelector('section.auth-card')),
            email: await grab(page, () => document.querySelector('form.form input[type="email"]')),
            password: await grab(page, () => document.querySelector('form.form .pw input')),
            submit: await grab(page, () => document.querySelector('form.form button[type="submit"]')),
          };
        }),
      },
    );
    await ctx.close();
  },

  /** text size and high contrast, on and off again */
  async 't-a11y'(studio) {
    const ctx = await clean(studio);
    let h;
    await record(
      studio,
      't-a11y',
      async (shot) => {
        await shot.mark('controls', h.util, { pad: 4 });
        await press(shot, h.larger, { ms: 380, rest: 100 });
        await shot.hold(150);
        await press(shot, h.larger, { ms: 100, rest: 80 });
        await shot.hold(350);
        await shot.mark('larger-text', await visible(h.main), { pad: 0 });
        await press(shot, h.contrast, { ms: 300, rest: 100 });
        await shot.hold(450);
        await shot.mark('high-contrast', await visible(h.main), { pad: 0 });
        await press(shot, h.contrast, { ms: 120, rest: 80 });
        await press(shot, h.normal, { ms: 180, rest: 80 });
        await shot.hold(600);
      },
      {
        ctx,
        url: `${studio.base}/notices`,
        ready: loaded('table.reg button.nt-title', async (page) => {
          h = {
            util: await grab(page, () => document.querySelector('.util .tools')),
            larger: await grab(page, () => document.querySelector('.util button[aria-label="Larger text"]')),
            normal: await grab(page, () => document.querySelector('.util button[aria-label="Normal text"]')),
            contrast: await grab(page, () => document.querySelector('.util button.contrast-btn')),
            main: await grab(page, () => document.querySelector('main')),
          };
        }),
      },
    );
    await ctx.close();
  },

  't-login-candidate': signIn('t-login-candidate', 'candidate'),
  't-login-admin': signIn('t-login-admin', 'admin'),
  't-login-controller': signIn('t-login-controller', 'controller'),
  't-login-finance': signIn('t-login-finance', 'finance'),
  't-login-scanning_ops': signIn('t-login-scanning_ops', 'scanning_ops'),
  't-login-reviewer': signIn('t-login-reviewer', 'reviewer'),
  't-login-key_expert': signIn('t-login-key_expert', 'key_expert'),
  't-login-results_officer': signIn('t-login-results_officer', 'results_officer'),
  't-login-helpdesk': signIn('t-login-helpdesk', 'helpdesk'),
  't-login-dept': signIn('t-login-dept', 'department'),
  't-login-centre': signIn('t-login-centre', 'centre'),
};
