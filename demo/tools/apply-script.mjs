#!/usr/bin/env node
/* Takes an edited script back in.

     node tools/apply-script.mjs script.txt

   The script is one paragraph per screen (blank line between paragraphs), in film order: the short film first, then the tour. That is the same file as voiceover/script.txt, edited.
   Every paragraph is matched to its screen by position, so keep the paragraphs in order. The words in render/narration.js are replaced, the script files are rebuilt
   (voiceover/, voiceover-tour/), and every line that has become too long for its screen is listed. If you added or removed a paragraph, say which screen it is for:
   this tool refuses a script with a different number of paragraphs and shows where it differs.                                                                         */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LINES } from '../render/narration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/apply-script.mjs script.txt');
  process.exit(1);
}
const paragraphs = readFileSync(path.resolve(file), 'utf8')
  .replace(/\r\n/g, '\n')
  .split(/\n\s*\n/)
  .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
  .filter(Boolean);

if (paragraphs.length !== LINES.length) {
  const old = new Set(LINES.map(([, text]) => text));
  const now = new Set(paragraphs);
  console.error(`the script has ${paragraphs.length} paragraphs; the film has ${LINES.length} screens.`);
  const added = paragraphs.filter((p) => !old.has(p));
  const removed = LINES.filter(([, text]) => !now.has(text));
  if (paragraphs.length > LINES.length) console.error('\nparagraphs that are new or changed (which screen is each for?):');
  else console.error('\nlines that are missing or changed (was a screen dropped?):');
  for (const p of added.slice(0, 12)) console.error(`  + ${p}`);
  for (const [id, text] of removed.slice(0, 12)) console.error(`  - ${id}: ${text}`);
  process.exit(1);
}

const target = path.resolve(here, '..', 'render', 'narration.js');
let source = readFileSync(target, 'utf8');
const changed = [];
LINES.forEach(([id, text], i) => {
  if (paragraphs[i] === text) return;
  const at = source.indexOf(`['${id}', `);
  if (at < 0) throw new Error(`narration.js has no line ${id}`);
  const end = source.indexOf('],\n', at);
  source = `${source.slice(0, at)}['${id}', ${JSON.stringify(paragraphs[i])}${source.slice(end)}`;
  changed.push([id, text, paragraphs[i]]);
});
writeFileSync(target, source);

console.log(changed.length ? `${changed.length} line(s) changed:` : 'no line changed.');
for (const [id, was, now] of changed) console.log(`  ${id}\n    was: ${was}\n    now: ${now}`);
for (const film of ['short', 'tour']) spawnSync('node', [path.resolve(here, 'make-script-files.mjs'), '--film', film], { stdio: 'inherit' });
