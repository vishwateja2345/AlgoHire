/* Writes the script files from the cue data (render/cues.js for the short film, render/tour/cues.js for the product tour), so the words, the timings and the picture can never drift apart:
     voiceover/script.txt              THE script: the whole narration of both films, one paragraph per screen, to paste into ElevenLabs in one go (from render/narration.js)
     <dir>/SCRIPT.md                   the script for people: voice direction, every line with its time, its slot, what is on screen
     <dir>/clips/<id>.txt              one line per file, to generate each clip on its own
     <dir>/<name>.srt                  subtitles (estimated lengths; mux.mjs rebuilds them from the real audio)
   Run:  node tools/make-script-files.mjs [--film short|tour]      (short: voiceover/ ; tour: voiceover-tour/)                                  */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const film = process.argv.includes('--film') ? process.argv[process.argv.indexOf('--film') + 1] : 'short';
if (!['short', 'tour'].includes(film)) throw new Error('--film short|tour');
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '..', film === 'tour' ? 'voiceover-tour' : 'voiceover');
const { CUES, DURATION, spoken } = await import(film === 'tour' ? '../render/tour/cues.js' : '../render/cues.js');
const short = film === 'short' ? await import('../render/cues.js') : null;
const tour = film === 'tour' ? await import('../render/tour/cues.js') : null;
for (const old of ['voiceover.txt', 'cue-sheet.md']) rmSync(path.join(out, old), { force: true });
rmSync(path.join(out, 'clips'), { recursive: true, force: true });
mkdirSync(path.join(out, 'clips'), { recursive: true });

/* what is on screen at each cue (for whoever directs the voice) */
const SHOWS = {
  S01: 'Title: ParikshaHub, the Board, an answer sheet filling in, and the three parts to come',
  'S02.1': 'One front door over thirteen service cards, each with its own database',
  'S02.2': 'The walls between databases; announcements travel on one shared bus',
  'S02.3': 'One service: the record and its announcement saved together',
  'S02.4': 'The same message arrives twice and is acted on once',
  'S02.5': 'Retries 1 s, 5 s, 20 s, 60 s, 5 min, then set aside after 8 tries; urgent cards overtake',
  'S04.1': 'Scenario four introduced: 6,000 candidates, 6,000 admit cards, three kills',
  'S04.k1': 'Real run: the first kill; the worker stops, the chart marks it',
  'S04.k2': 'Real run: the second kill, after a batch is saved',
  'S04.k3': 'Real run: the third kill, in the middle of a batch',
  'S04.run': 'Real run: each time a new worker takes over and the count climbs again',
  'S04.done': 'Real run: 6,000 of 6,000 issued, no gaps and no duplicates',
  'S04.inv': 'Real run: all 80 platform checks hold',
  'S03.01': 'Step 1, Apply: the real application page with the roll number marked; the record and its announcement saved at the same instant',
  'S03.02': 'Step 2, Pay: the real fee page; the bank confirms twice, one ledger line (Rs 500)',
  'S03.03': 'Step 3, Seat: the real allocation desk; two runs with matching fingerprints; 1,514 seated',
  'S03.04': 'Step 4, Card: a replacement overtakes the bulk cards; the old card reads INVALID, the new one VALID',
  'S03.05': 'Step 5, Check-in: the real tablet scan, ADMIT; present 12 to 13 of 18 (camera feed is a clip of the real card)',
  'S03.06': 'Step 6, Sheet: 30 hubs light up; 1,462 sheets received and read',
  'S03.07': 'Step 7, Seal: three shifts normalised, a padlock, the countdown to 10:00',
  'S03.08': 'Step 8, Result: the countdown reaches zero, the seal opens; 125.59, rank 27 of 1,462, SELECTED',
  'S03.09': 'Step 9, Department: the signed notification delivered once and acknowledged; revision 1; 7 of 7 posts',
  'S03.10': 'Step 10, Trace: the candidate\u2019s one timeline beside a single request followed step by step',
  S05: 'Closing: ten rules, 22 scenarios, one command, the numbers',
};
const show = (c) => {
  if (tour) {
    const seg = tour.SEGMENTS.find((s) => s.sceneId === c.scene);
    return seg ? [seg.kind === 'card' ? 'Chapter card' : seg.kind === 'signin' ? 'Real sign-in flow' : seg.kind === 'desk' ? 'Real screen' : seg.kind, seg.kicker ?? seg.title ?? seg.role?.name].filter(Boolean).join(': ') : '';
  }
  return SHOWS[c.id] ?? (c.id.startsWith('S03.') ? `Step ${Number(c.id.slice(4))} · ${short.BEAT_NAMES[Number(c.id.slice(4)) - 1]}: the real screen, one idea, the real numbers` : '');
};

const words = (c) => spoken(c).split(/\s+/).length;
/* the recording is measured (render/voice-data.js): a line's real length wins over any estimate */
const { VOICE } = await import('../render/voice-data.js');
const est = (c) => (VOICE[c.id] ? VOICE[c.id].len : Math.min(c.slot, Math.max(1.4, words(c) / 2.5)));
const clock = (sec) => {
  const ms = Math.round(sec * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}.${Math.round((sec % 1) * 10)}`;

/* how long a line takes: as recorded when there is a recording of it; else for a calm voice, 2.5 words a second, and a pause after every sentence (0.4 s), colon or semicolon (0.25 s) and comma (0.12 s) */
const budget = (c) => {
  if (VOICE[c.id]) return VOICE[c.id].len;
  const x = spoken(c);
  const inner = x.slice(0, -1);
  return words(c) / 2.5 + 0.4 * (inner.match(/[.!?](\s|$)/g) ?? []).length + 0.25 * (inner.match(/[:;]/g) ?? []).length + 0.12 * (inner.match(/,/g) ?? []).length;
};

/* ---- the narration for pasting: nothing but the lines, one paragraph each */
const title = film === 'tour' ? 'product tour' : 'short film';
const totalWords = CUES.reduce((n, c) => n + words(c), 0);
const partOf = (c) => (tour ? tour.CHAPTER_LIST.find((p) => c.at >= p.start && c.at < p.end)?.part ?? '' : Object.values(short.SCENES).find((v) => c.at >= v.start && c.at < v.end)?.title ?? '');
const { SCRIPT_TEXT, LINES } = await import('../render/narration.js');
mkdirSync(path.resolve(here, '..', 'voiceover'), { recursive: true });
writeFileSync(path.resolve(here, '..', 'voiceover', 'script.txt'), SCRIPT_TEXT);

/* ---- one line per file */
for (const c of CUES) writeFileSync(path.join(out, 'clips', `${c.id}.txt`), `${spoken(c)}\n`);

/* ---- the script for people */
let lastPart = '';
const rows = CUES.map((c) => {
  const part = partOf(c);
  const head = part !== lastPart ? `| | | | | **${part}** | |\n` : '';
  lastPart = part;
  return `${head}| ${c.id} | ${mmss(c.at)} | ${c.slot.toFixed(1)} s | ${budget(c).toFixed(1)} s | ${spoken(c).replace(/\|/g, '/')} | ${show(c)} |`;
});
const over = CUES.filter((c) => budget(c) > c.slot);
writeFileSync(
  path.join(out, 'SCRIPT.md'),
  `# ParikshaHub ${title}: the voice-over script

${CUES.length} lines, ${totalWords} words, ${mmss(DURATION)} of picture. **${film === 'tour' ? 'The tour is fast: every page is a few seconds.' : 'The film is fast and goes point to point.'}** Each line starts where its picture starts and ends before the picture moves on.

## The voice

The narration is **recorded** (ElevenLabs, a brisk male voice, about 2.9 words a second); \`tools/voice-fit.mjs\` cut the recording into these lines (\`audio/<id>.wav\`, one folder for both films) and measured every word (\`render/voice-data.js\`), and the pictures land on the spoken words. This file is the script as it was given to the voice and the table of where each line sits.

- **The script:** \`voiceover/script.txt\` is the whole narration of both films (${LINES.length} paragraphs: the short film first, then the tour), one paragraph per screen, nothing in it but words to be read. To get one file per line instead, use \`clips/\`. The words live in \`render/narration.js\`; hand an edited script back with \`node tools/apply-script.mjs script.txt\`.
- **Voice direction used:** calm, plain, quick and sure: a colleague explaining to a colleague, not an announcer. "ParikshaHub" is said "Pareeksha Hub" (the text already spells it that way); there are no spoken counts: the numbers are on the screen.
- **To record it again:** generate the script, then \`node tools/voice-fit.mjs --in narration.mp3 --align words.json\` (README.md, "Fitting a recording") cuts it into lines and checks each against its slot; \`node mux.mjs${film === 'tour' ? ' --film tour' : ''}\` lays them on the picture. A line a little too long is sped up (at most 8 %); one that is still too long is reported, and the fix is to record that line again a little faster.

## The lines

Start is where the line begins in the picture (minutes:seconds). Slot is the longest it may run before the picture moves on. Length is how long the recorded line is (or, for a line not recorded yet, how long a calm voice takes: 2.5 words a second plus a pause after each sentence): ${over.length ? `**over the slot: ${over.map((c) => c.id).join(', ')}**` : 'every line fits its slot'}.

| Line | Start | Slot | Length | The words | On screen |
|---|---|---|---|---|---|
${rows.join('\n')}
`,
);

/* ---- subtitles */
const srt = CUES.map((c, i) => `${i + 1}\n${clock(c.at)} --> ${clock(c.at + est(c))}\n${spoken(c).replaceAll('Pareeksha Hub', 'ParikshaHub')}\n`).join('\n');
writeFileSync(path.join(out, film === 'tour' ? 'ParikshaHub-tour.srt' : 'ParikshaHub-demo.srt'), srt);

console.log(`${film}: ${CUES.length} lines, ${totalWords} words, picture ${DURATION} s`);
console.log(over.length ? `lines longer than their slot: ${over.map((c) => c.id).join(', ')}` : 'every line fits its slot');
