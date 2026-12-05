/* Records shots of the real UI as timestamped frame sequences (2560x1440 from a 1280x720 page rendered at 2x), with a visible cursor and
   named markers (the on-screen rectangle of an element at a moment), so the video can aim its camera and callouts at what matters.
   A shot ends up as  work/footage/<name>/shot.json  +  frames/NNNNNN.jpg  and is played by the renderer's Pane. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell, loadPlaywright } from './pw.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FOOTAGE = path.resolve(here, '..', 'work', 'footage');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Injected into every page of a shot: a pointer that follows the real mouse events, and a ring where a click lands. Time-based, recorded as part of the page. */
const CURSOR = `
(() => {
  if (window.__phCursor) return;
  window.__phCursor = true;
  const css = document.createElement('style');
  css.textContent = '#__ph_cursor{position:fixed;left:0;top:0;width:30px;height:30px;z-index:2147483647;pointer-events:none;opacity:0;transform:translate(-100px,-100px);will-change:transform;filter:drop-shadow(0 2px 3px rgba(8,19,38,.38))}' +
    '#__ph_ring{position:fixed;left:0;top:0;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;border:2.5px solid #1a418a;z-index:2147483646;pointer-events:none;opacity:0}' +
    '@keyframes __ph_ring{0%{opacity:.85;transform:scale(.6)}100%{opacity:0;transform:scale(4.2)}}';
  const place = () => {
    if (document.getElementById('__ph_cursor')) return;
    const c = document.createElement('div');
    c.id = '__ph_cursor';
    c.innerHTML = '<svg width="30" height="30" viewBox="0 0 30 30"><path d="M5 3l0 21 5.4-5 3.6 8 3.2-1.5-3.5-7.6 7.3-.2z" fill="#fff" stroke="#0d2144" stroke-width="1.8" stroke-linejoin="round"/></svg>';
    const r = document.createElement('div');
    r.id = '__ph_ring';
    document.documentElement.append(css, c, r);
  };
  const move = (x, y) => {
    place();
    const c = document.getElementById('__ph_cursor');
    c.style.opacity = '1';
    c.style.transform = 'translate(' + (x - 5) + 'px,' + (y - 3) + 'px)';
  };
  addEventListener('mousemove', (e) => move(e.clientX, e.clientY), true);
  addEventListener('mousedown', (e) => {
    move(e.clientX, e.clientY);
    const r = document.getElementById('__ph_ring');
    r.style.left = e.clientX + 'px';
    r.style.top = e.clientY + 'px';
    r.style.animation = 'none';
    void r.offsetWidth;
    r.style.animation = '__ph_ring 520ms cubic-bezier(.22,.8,.28,1) forwards';
  }, true);
})();`;

/** a browser with a context that renders at 2x, so that frames are 2560x1440 */
export async function openStudio({ viewport = { width: 1280, height: 720 }, dsf = 2, storageState, args = [] } = {}) {
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ executablePath: headlessShell(), args: [`--force-device-scale-factor=${dsf}`, '--hide-scrollbars', '--disable-lcd-text', '--force-color-profile=srgb', ...args] });
  const newContext = async (opts = {}) => {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: dsf, storageState, reducedMotion: 'no-preference', ...opts });
    await ctx.addInitScript(CURSOR);
    return ctx;
  };
  return { browser, newContext, viewport, dsf, close: () => browser.close() };
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const easeInOut = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);

export class Shot {
  /** @param page a Playwright page created by openStudio().newContext() */
  constructor(page, name, { viewport = { width: 1280, height: 720 }, dsf = 2, quality = 90 } = {}) {
    this.page = page;
    this.name = name;
    this.viewport = viewport;
    this.dsf = dsf;
    this.quality = quality;
    this.dir = path.join(FOOTAGE, name);
    this.frames = [];
    this.marks = [];
    this.clicks = [];
    this.typing = [];
    this.pending = new Set();
    this.t0 = null;
    this.offset = 0;
    this.pos = { x: viewport.width * 0.72, y: viewport.height * 0.62 };
    this.n = 0;
    this.stopped = false;
  }

  async start() {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(path.join(this.dir, 'frames'), { recursive: true });
    const first = new Promise((resolve) => {
      this.onFirst = resolve;
    });
    await this.page.screencast.start({
      size: { width: this.viewport.width * this.dsf, height: this.viewport.height * this.dsf },
      quality: this.quality,
      fps: 30,
      onFrame: ({ data, timestamp }) => {
        if (this.stopped) return;
        if (this.t0 === null) {
          this.t0 = timestamp;
          this.offset = timestamp - Date.now();
          this.onFirst();
        }
        const file = `${String(++this.n).padStart(6, '0')}.jpg`;
        this.frames.push([Math.round(timestamp - this.t0), file]);
        const p = writeFile(path.join(this.dir, 'frames', file), data).finally(() => this.pending.delete(p));
        this.pending.add(p);
      },
    });
    // a repaint is what produces the first frame
    await this.page.evaluate(() => void (document.documentElement.style.outline = '0'));
    await Promise.race([first, sleep(3000)]);
    return this;
  }

  /** milliseconds since the shot's first frame */
  now() {
    return Date.now() + this.offset - (this.t0 ?? Date.now() + this.offset);
  }

  /** Remember where an element is on screen right now (CSS pixels of the 1280x720 page; the renderer scales them to frame pixels). */
  async mark(name, target, { pad = 0 } = {}) {
    const box = typeof target.boundingBox === 'function' ? await target.boundingBox() : target;
    if (!box) throw new Error(`mark "${name}": the element is not on screen`);
    const k = this.dsf;
    this.marks.push({ name, t: Math.round(this.now()), rect: { x: (box.x - pad) * k, y: (box.y - pad) * k, w: (box.width ?? box.w) * k + 2 * pad * k, h: (box.height ?? box.h) * k + 2 * pad * k } });
    return this;
  }

  /** hold still: the footage keeps its last frame, the cursor stays */
  async hold(ms) {
    await sleep(ms);
    return this;
  }

  /** glide the pointer to a point in a human way: a gentle arc, slow at both ends */
  async glide(x, y, { ms = 650, arc = 0.08 } = {}) {
    const from = { ...this.pos };
    const dx = x - from.x, dy = y - from.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = -dy / dist, ny = dx / dist;
    const bend = dist * arc * (Math.sign(dx) || 1);
    const start = Date.now();
    for (;;) {
      const p = clamp01((Date.now() - start) / ms);
      const e = easeInOut(p);
      const px = from.x + dx * e + nx * bend * Math.sin(Math.PI * e);
      const py = from.y + dy * e + ny * bend * Math.sin(Math.PI * e);
      await this.page.mouse.move(px, py);
      this.pos = { x: px, y: py };
      if (p >= 1) break;
      await sleep(8);
    }
    await this.page.mouse.move(x, y);
    this.pos = { x, y };
    return this;
  }

  /** point at an element (its centre, or a fraction of it) */
  async point(locator, { fx = 0.5, fy = 0.5, ms = 650, scroll = true } = {}) {
    if (scroll) await locator.scrollIntoViewIfNeeded({ timeout: 8000 }).catch(() => undefined);
    const box = await locator.boundingBox();
    if (!box) throw new Error('point: the element is not on screen');
    await this.glide(box.x + box.width * fx, box.y + box.height * fy, { ms });
    return box;
  }

  /** glide to an element, rest a moment, press and release (the press time is kept in shot.json `clicks`, so the film can sound it) */
  async click(locator, { fx = 0.5, fy = 0.5, ms = 650, rest = 220 } = {}) {
    await this.point(locator, { fx, fy, ms });
    await sleep(rest);
    await this.page.mouse.down();
    this.clicks.push({ t: Math.round(this.now()), x: Math.round(this.pos.x * this.dsf), y: Math.round(this.pos.y * this.dsf) });
    await sleep(70);
    await this.page.mouse.up();
    return this;
  }

  /** type into the focused field like a person (a little uneven); the span is kept in shot.json `typing` */
  async type(text, { base = 52 } = {}) {
    const t0 = Math.round(this.now());
    for (const ch of text) {
      await this.page.keyboard.type(ch);
      await sleep(base + Math.round(Math.sin(ch.charCodeAt(0) * 12.9898) * 18 + 10));
    }
    this.typing.push({ t0, t1: Math.round(this.now()), n: text.length });
    return this;
  }

  /** scroll the page by `dy` CSS pixels, smoothly */
  async scroll(dy, { ms = 900 } = {}) {
    const steps = Math.max(8, Math.round(ms / 16));
    let sent = 0;
    for (let i = 1; i <= steps; i++) {
      const target = dy * easeInOut(i / steps);
      await this.page.mouse.wheel(0, target - sent);
      sent = target;
      await sleep(ms / steps);
    }
    return this;
  }

  async stop() {
    await this.page.screencast.stop().catch(() => undefined);
    this.stopped = true;
    await Promise.all([...this.pending]);
    const durationMs = this.frames.length ? Math.max(this.frames.at(-1)[0] + 40, Math.round(this.now())) : 0;
    writeFileSync(
      path.join(this.dir, 'shot.json'),
      JSON.stringify({ name: this.name, width: this.viewport.width * this.dsf, height: this.viewport.height * this.dsf, durationMs, startEpochMs: Math.round(this.t0 ?? 0), frames: this.frames, marks: this.marks, clicks: this.clicks, typing: this.typing }),
    );
    return { name: this.name, frames: this.frames.length, seconds: +(durationMs / 1000).toFixed(2) };
  }
}

/** open a page, run `fn(shot)` while recording, always finalise */
export async function record(studio, name, fn, { ctx, url, quality, ready, touch } = {}) {
  const context = ctx ?? (await studio.newContext());
  // a touch screen has no pointer arrow: taps show as an expanding ring
  if (touch) await context.addInitScript(() => document.addEventListener('DOMContentLoaded', () => document.documentElement.append(Object.assign(document.createElement('style'), { textContent: '#__ph_cursor{display:none!important}' }))));
  const page = await context.newPage();
  const shot = new Shot(page, name, { viewport: studio.viewport, dsf: studio.dsf, quality });
  try {
    if (url) await page.goto(url, { waitUntil: 'domcontentloaded' });
    if (ready) await ready(page);
    // the pointer is on screen from the first frame
    await page.mouse.move(shot.pos.x, shot.pos.y);
    await shot.start();
    await fn(shot, page);
  } finally {
    const info = await shot.stop();
    await page.close().catch(() => undefined);
    console.log(`  recorded ${info.name}: ${info.seconds}s, ${info.frames} frames`);
  }
}
