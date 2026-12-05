#!/usr/bin/env node
/* Lists the recorded footage so a scene can be planned against it:  node tools/shot-catalog.mjs [prefix]   (e.g. t-login, t-cand, cards)
   For every shot in work/footage: its length, size, the marks (name, second, and where on the 2560 x 1440 page), the clicks and the typing. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'work', 'footage');
const prefix = process.argv[2] ?? '';
const s = (ms) => (ms / 1000).toFixed(1);

for (const name of readdirSync(root).filter((n) => n.startsWith(prefix)).sort()) {
  const file = path.join(root, name, 'shot.json');
  if (!existsSync(file)) continue;
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const marks = (j.marks ?? []).map((m) => `${m.name}@${s(m.t)}s`).join(' ');
  const clicks = (j.clicks ?? []).map((c) => `${s(c.t)}s`).join(' ');
  const typing = (j.typing ?? []).map((t) => `${s(t.t0)}-${s(t.t1)}s`).join(' ');
  console.log(`${name}  ${s(j.durationMs)} s  ${j.width}x${j.height}  frames ${j.frames?.length ?? 0}`);
  if (marks) console.log(`    marks:  ${marks}`);
  if (clicks) console.log(`    clicks: ${clicks}`);
  if (typing) console.log(`    typing: ${typing}`);
}
