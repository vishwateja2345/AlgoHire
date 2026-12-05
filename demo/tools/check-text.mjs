/* Scans every piece of text the film renders (visible or not) for backend names: queue and event names, services, technologies, routes, ports, ids.
 *   node demo/tools/check-text.mjs [--film short|tour] [--only s02,b03]       prints what it finds and exits 1 if anything is found
 * The product's own plain words are fine ("Admit card issued"); the engineering names are not (DESIGN.md, section 2). */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell, loadPlaywright } from './pw.mjs';
import { serve } from '../render/serve.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []));
const render = path.resolve(here, '..', 'render');
const { port, close } = await serve({ root: render, mounts: { '/footage': path.resolve(here, '..', 'work', 'footage') } });
const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: headlessShell() });
const page = await (await browser.newContext({ viewport: { width: 1920, height: 1080 } })).newPage();
page.on('pageerror', (e) => console.error('page error:', e.message));
await page.goto(`http://127.0.0.1:${port}/?film=${args.film ?? 'short'}${args.only ? `&only=${encodeURIComponent(args.only)}` : ''}`);
await page.evaluate(() => window.__ready);
const texts = await page.evaluate(() => {
  const out = new Set();
  const walker = document.createTreeWalker(document.getElementById('stage'), NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.textContent.trim();
    if (t) out.add(t);
  }
  for (const el of document.querySelectorAll('[aria-label],[title]')) out.add(el.getAttribute('aria-label') ?? el.getAttribute('title'));
  return [...out];
});
const BAD = /\bq\.[a-z]|\.v\d\b|rabbit|postgres|redis|docker|localhost|127\.0\.0\.1|:\d{4}\b|\bSIGKILL\b|kill -9|npm run|outbox|inbox|dead-letter|\bDLQ\b|\bhandler\b|idempot|\bgateway\b|\bAPI\b|\b[a-z]+\.[a-z_]+\.[a-z_]+\b|[a-z]+_[a-z]+|\bs0\d-|\/api\/|\bPOST |\bGET |ledger|worker_|admitcards|scoring-worker|trace id|\btraceId\b|[0-9a-f]{16}/i;
// a demo account's own sign-in address (scanning_ops@ssrb.demo) is the product's text, not a backend name
const clean = (t) => t.replace(/\b[a-z0-9_.]+@ssrb\.demo\b/gi, '');
const hits = texts.filter((t) => BAD.test(clean(t)));
console.log(`${texts.length} distinct pieces of text; ${hits.length} look technical`);
for (const t of hits) console.log('  >', t);
await browser.close();
await close();
process.exit(hits.length ? 1 : 0);
