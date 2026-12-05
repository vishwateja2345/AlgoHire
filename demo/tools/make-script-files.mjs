/* Writes the script files from render/cues.js, so the words, the timings and the picture can never drift apart:
     voiceover/voiceover.txt          the narration in order, to paste into ElevenLabs in one go
     voiceover/clips/<id>.txt         one cue per file, to generate each clip on its own (lands exactly on its picture)
     voiceover/cue-sheet.md           id, start, longest allowed length, what is on screen
     voiceover/ParikshaHub-demo.srt   subtitles (estimated lengths; mux.mjs rebuilds them from the real audio)
   Run:  node tools/make-script-files.mjs                                                                                                 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BEAT_NAMES, CUES, DURATION, SCENES, spoken } from '../render/cues.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '..', 'voiceover');
rmSync(path.join(out, 'clips'), { recursive: true, force: true });
mkdirSync(path.join(out, 'clips'), { recursive: true });

const SHOWS = {
  S01: 'Title card: ParikshaHub, the Board, the three parts to come',
  'S02.1': 'Thirteen service cards behind one front door; a database drum appears on each',
  'S02.2': 'The message bus draws in; one real event, Application submitted, travels to its three receivers',
  'S02.3': 'Card: saved together (the record and its announcement)',
  'S02.4': 'Card: seen it already? (arrives twice, acted on once)',
  'S02.5': 'Card: retry, then set aside after 8 tries; urgent cards first',
  'S04.1': 'Scenario 4 introduced; the run log starts',
  'S04.k1': 'Real run: first kill. The worker dies; the chart marks it',
  'S04.k2': 'Real run: second kill, after a batch is saved',
  'S04.k3': 'Real run: third kill, in the middle of a batch',
  'S04.run': 'Real run: a new worker took over each time; the count climbs again',
  'S04.done': 'Real run: 6,000 of 6,000 issued; the audit-trail checks pass',
  'S04.inv': 'Real run: all 80 platform checks hold; the integrity page of the demo exam',
  S05: 'Closing card: 10 invariants, 22 scenarios, one command',
};
const show = (c) => SHOWS[c.id] ?? (c.id.startsWith('S03.') ? `Beat ${Number(c.id.slice(4))} · ${BEAT_NAMES[Number(c.id.slice(4)) - 1]}: real UI on the left, the event flow on the right` : '');

const words = (c) => spoken(c).split(/\s+/).length;
const est = (c) => Math.min(c.slot, Math.max(1.4, words(c) / 2.5));
const clock = (sec) => {
  const ms = Math.round(sec * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}.${Math.round((sec % 1) * 10)}`;

/* ---- the narration, in one piece */
const scene = (t) => Object.entries(SCENES).find(([, v]) => t >= v.start && t < v.end)?.[1].title ?? '';
let lastScene = '';
const body = CUES.map((c) => {
  const s = scene(c.at);
  const head = s !== lastScene ? `\n— ${s.toUpperCase()} —\n` : '';
  lastScene = s;
  return `${head}${spoken(c)}`;
}).join('\n');
writeFileSync(
  path.join(out, 'voiceover.txt'),
  `PARIKSHAHUB · 3-MINUTE WALKTHROUGH · VOICE-OVER
${CUES.length} clips · ${CUES.reduce((n, c) => n + words(c), 0)} words · about ${Math.round(CUES.reduce((n, c) => n + words(c), 0) / 2.5)} s of speech inside a ${DURATION} s picture

Voice: calm, plain, a colleague explaining to a colleague. Not an announcer. No emphasis on adjectives.
ElevenLabs: stability 55 to 65, similarity 70 to 80, style 0 to 15, speed 1.0. Generate each clip separately from voiceover/clips/ and name the files
by clip id (S01.mp3, S02.1.mp3 ...); node mux.mjs places every clip on its picture. If a clip runs past its slot, regenerate it at speed 1.05 to 1.1.
"ParikshaHub" is said "Pareeksha Hub" (the text already spells it that way). Plain words throughout: no service, queue or function names are spoken or shown.
${body}
`,
);

/* ---- one cue per file */
for (const c of CUES) writeFileSync(path.join(out, 'clips', `${c.id}.txt`), `${spoken(c)}\n`);

/* ---- the cue sheet */
const rows = CUES.map((c) => `| ${c.id} | ${mmss(c.at)} | ${c.slot.toFixed(1)} s | ${words(c)} | ${spoken(c).replace(/\|/g, '/')} | ${show(c)} |`);
writeFileSync(
  path.join(out, 'cue-sheet.md'),
  `# Cue sheet

Start is where the clip begins in the picture (minutes:seconds). Slot is the longest the clip may run before it meets the next picture. Words / 2.5 is the usual length.

| Clip | Start | Slot | Words | Words spoken | On screen |
|---|---|---|---|---|---|
${rows.join('\n')}
`,
);

/* ---- subtitles */
const srt = CUES.map((c, i) => `${i + 1}\n${clock(c.at)} --> ${clock(c.at + est(c))}\n${spoken(c).replace('Pareeksha Hub', 'ParikshaHub')}\n`).join('\n');
writeFileSync(path.join(out, 'ParikshaHub-demo.srt'), srt);

const long = CUES.filter((c) => words(c) / 2.5 > c.slot);
console.log(`${CUES.length} clips, ${CUES.reduce((n, c) => n + words(c), 0)} words, picture ${DURATION} s`);
console.log(long.length ? `clips longer than their slot at 2.5 words a second: ${long.map((c) => c.id).join(', ')}` : 'every clip fits its slot at 2.5 words a second');
