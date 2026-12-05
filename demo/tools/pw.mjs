/* Finds Playwright and its headless Chromium. Order: this folder's node_modules, the repository's, then PLAYWRIGHT_DIR. Run `npm install` in demo/ once
   (it installs playwright) and `npx playwright install chromium` if no browser is present. */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function loadPlaywright() {
  const tries = [() => import('playwright')];
  if (process.env.PLAYWRIGHT_DIR) tries.push(() => import(pathToFileURL(path.join(process.env.PLAYWRIGHT_DIR, 'index.mjs')).href));
  // the copy `npx playwright` cached on the machine that produced the video
  const cache = path.join(homedir(), '.npm', '_npx');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache)) {
      const f = path.join(cache, d, 'node_modules', 'playwright', 'index.mjs');
      if (existsSync(f)) tries.push(() => import(pathToFileURL(f).href));
    }
  }
  for (const t of tries) {
    try {
      const m = await t();
      return m.chromium ? m : m.default;
    } catch {
      /* next */
    }
  }
  throw new Error('Playwright was not found. Run `npm install` in demo/ and then `npx playwright install chromium`.');
}

/** the headless shell Playwright downloaded (smaller and faster than full Chrome), or undefined to let Playwright choose */
export function headlessShell() {
  const root = path.join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!existsSync(root)) return undefined;
  const dirs = readdirSync(root).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse();
  for (const d of dirs) {
    for (const arch of ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64']) {
      const f = path.join(root, d, arch, 'chrome-headless-shell');
      if (existsSync(f)) return f;
    }
  }
  return undefined;
}
