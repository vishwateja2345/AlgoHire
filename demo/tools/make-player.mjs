/* Builds the player for the two demo films.

     node demo/tools/make-player.mjs [--out <dir>] [--no-minify] [--cues <file>] [--tour-cues <file>]

   Reads the cue data (render/cues.js: the 3-minute walkthrough; render/tour/cues.js: the full product tour; both take their words from
   render/narration.js, and `cue.text` is what is shown; "Pareeksha Hub", the voice's spelling, is written ParikshaHub) and the sources in demo/player/
   (template.html, player.css, player.js), and writes, by default into demo/out/player/:
     index.html         the page, one self-contained file: inline CSS and JS and the data made from the two cue files (it fetches nothing but the films)
     walkthrough.vtt    captions made from the narration lines: each line is shown from its `at` to the end of its last recorded word (render/voice-data.js),
     tour.vtt           never past the next line; a long line is shown as consecutive pages of at most two lines, each from the time of its first word
     chapters.json      both films' chapters
     fonts/             Noto Sans, copied from render/fonts when it is there (the page falls back to system fonts)
   The page expects walkthrough.mp4 and tour.mp4 beside it; until they are there it says so, and the chapters, the transcript and the notes keep working.
   Run it again whenever the cues change (the tour's script is still growing). --cues and --tour-cues read other cue modules (for trying the page with a longer tour);
   --no-minify keeps the page's CSS and JS as written. */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VOICE } from '../render/voice-data.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const demo = path.resolve(here, '..');
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const out = path.resolve(option('--out') ?? path.join(demo, 'out', 'player'));
const minify = !args.includes('--no-minify');
const warnings = [];
const warn = (message) => warnings.push(message);

/* ------------------------------------------------------------------ the two films: what the page says about each */
const WORDS_PER_SECOND = 2.5; // the pace the narration is written for (render/cues.js)
const SHORTEST = 1.4; // a caption is shown for at least this long (s)
const PAGE = 84; // at most two lines of 42 characters per caption page

const META = {
  walkthrough: {
    tab: '3-minute walkthrough',
    title: '3-minute walkthrough',
    file: 'walkthrough.mp4',
    vtt: 'walkthrough.vtt',
    lede: 'How it is built, one candidate\u2019s journey and a live failure: the film the assessment brief asks for.',
  },
  tour: {
    tab: 'Full product tour',
    title: 'Full product tour',
    file: 'tour.mp4',
    vtt: 'tour.vtt',
    lede: 'Every sign-in page and every role\u2019s desk, with the real numbers on screen.',
  },
};

/** imports a cue file (an absolute path); a script that is mid-edit must not stop the other film from being built */
async function load(file, { required }) {
  try {
    return await import(pathToFileURL(file).href);
  } catch (error) {
    if (required) throw error;
    warn(`${path.relative(process.cwd(), file)} could not be read (${String(error.message).split('\n')[0]}): its film is built empty`);
    return null;
  }
}

/* ------------------------------------------------------------------ captions */
const wordsOf = (text) => text.trim().split(/\s+/).filter(Boolean).length;
const round = (n) => Math.round(n * 1000) / 1000;
/** the voice is told "Pareeksha Hub"; everything written on the screen (captions, transcript, chapters) says ParikshaHub, as the subtitles do */
const written = (text) => String(text).replace(/Pareeksha\s+Hub/g, 'ParikshaHub');

/** a sentence longer than one page is cut at the clause break nearest its middle (a colon, semicolon or comma first), then each half again */
function splitClause(text) {
  if (text.length <= PAGE) return [text];
  const middle = text.length / 2;
  let at = -1;
  let best = Infinity;
  for (let i = 8; i < text.length - 8; i++) {
    if (text[i] !== ' ') continue;
    const cost = Math.abs(i - middle) + (/[:;,\u2014]$/.test(text.slice(0, i)) ? 0 : 18);
    if (cost < best) {
      best = cost;
      at = i;
    }
  }
  return at < 0 ? [text] : [...splitClause(text.slice(0, at)), ...splitClause(text.slice(at + 1))];
}
/** a narration line as caption pages: whole sentences packed up to two lines each */
function pagesOf(text) {
  const pages = [];
  for (const part of text.split(/(?<=[.!?])\s+/).flatMap(splitClause)) {
    const last = pages.at(-1);
    if (last !== undefined && `${last} ${part}`.length <= PAGE) pages[pages.length - 1] = `${last} ${part}`;
    else pages.push(part);
  }
  return pages;
}

/** a line longer than its slot is sped up by the muxer, never by more than this (mux.mjs --max-speedup) */
const MAX_SPEEDUP = 1.08;
const TAIL = 0.1; // the silence the recorded clips carry after their last word (tools/voice-fit.mjs)

/** each line: shown from `at` until its last recorded word ends (a line without a recording: for what its words need at the narration's pace),
    never past the next line's start; a long line is paged at the real time of the first word of each page */
function timeCues(source, duration, id) {
  const cues = source
    .filter((c) => c && typeof c.text === 'string' && c.text.trim() && Number.isFinite(c.at))
    .map((c) => ({ id: String(c.id), at: round(c.at), slot: Number(c.slot) > 0 ? Number(c.slot) : Infinity, text: written(c.text).replace(/\s+/g, ' ').trim() }))
    .sort((a, b) => a.at - b.at);
  cues.forEach((c, i) => {
    const next = cues[i + 1]?.at ?? Infinity;
    const voice = VOICE[c.id];
    const speed = voice && voice.len > c.slot ? Math.min(MAX_SPEEDUP, voice.len / c.slot) : 1;
    const wanted = voice ? Math.max(SHORTEST, (voice.len - TAIL) / speed) : Math.max(SHORTEST, wordsOf(c.text) / WORDS_PER_SECOND);
    c.end = round(Math.min(c.at + wanted, voice ? Infinity : c.at + c.slot, next, duration > 0 ? duration : Infinity));
    if (!voice && wanted > c.slot + 0.05) warn(`${id}: ${c.id} needs ${wanted.toFixed(1)} s at ${WORDS_PER_SECOND} words a second but its slot is ${c.slot.toFixed(1)} s (its captions are cut to the slot)`);
    if (c.end <= c.at) {
      warn(`${id}: ${c.id} starts at ${c.at} s, where the next line starts or the film ends: it gets no caption`);
      c.end = c.at;
    }
    const parts = pagesOf(c.text);
    const weight = parts.map(wordsOf);
    const sum = weight.reduce((a, b) => a + b, 0) || 1;
    const words = voice && voice.words.length === wordsOf(c.text) ? voice.words : null;
    let before = 0;
    let t = c.at;
    c.pages = parts.map((text, k) => {
      const from = k === 0 || !words ? t : c.at + words[before][1] / speed - 0.04;
      before += weight[k];
      t = words ? c.at + (words[Math.min(before, words.length - 1)][1] / speed) - 0.04 : t + ((c.end - c.at) * weight[k]) / sum;
      return { at: round(Math.min(from, c.end)), end: round(k === parts.length - 1 ? c.end : Math.min(t, c.end)), text };
    });
    if (c.end === c.at) c.pages = [];
  });
  return cues;
}

const stamp = (seconds) => {
  const ms = Math.round(seconds * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}`;
};
const escapeVtt = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function vtt(film) {
  const blocks = ['WEBVTT', '', `NOTE ${film.title}. Captions made from the narration script and the timing of the recorded voice-over by demo/tools/make-player.mjs.`, ''];
  for (const c of film.cues) {
    c.pages.forEach((p, k) => {
      blocks.push(c.pages.length > 1 ? `${c.id}.${k + 1}` : c.id, `${stamp(p.at)} --> ${stamp(p.end)}`, escapeVtt(p.text), '');
    });
  }
  return blocks.join('\n');
}

/* ------------------------------------------------------------------ chapters and the outline */
const STEP = /^(\d+)\.\s+(.+)$/;

/** the film's chapters as the scrub bar shows them: each with its end, the line that names its part, and (for a step of the journey) its group */
function chaptersOf(list, duration, title) {
  const chapters = (list ?? [])
    .filter((c) => c && Number.isFinite(c.t) && c.title != null && (duration <= 0 || c.t < duration))
    .map((c) => ({ t: round(c.t), title: written(c.title) }))
    .sort((a, b) => a.t - b.t);
  if (!chapters.length) chapters.push({ t: 0, title });
  else if (chapters[0].t > 0) chapters.unshift({ t: 0, title: 'Start' });
  chapters.forEach((c, i) => (c.end = round(chapters[i + 1]?.t ?? Math.max(duration, c.t))));
  return chapters;
}

/** the list in the chapters panel. The walkthrough's numbered chapters ("1. Apply" ...) are the ten steps of one candidate's journey and go under one heading;
    the tour's chapters list the pages of a desk as steps when a chapter has more than one. */
function outlineOf(id, chapters, mod) {
  const rows = [];
  if (id === 'walkthrough') {
    const group = mod?.SCENES?.s03?.title ?? 'One candidate';
    let open = null;
    chapters.forEach((c, i) => {
      const m = STEP.exec(c.title);
      if (!m) {
        open = null;
        rows.push({ t: c.t, end: c.end, title: c.title, chapter: i });
        return;
      }
      if (!open) {
        open = { t: c.t, end: c.end, title: group, note: 'Ten steps, from application to the department\u2019s notification', chapter: i, steps: [] };
        rows.push(open);
      }
      open.steps.push({ t: c.t, end: c.end, n: Number(m[1]), title: m[2] });
      open.end = c.end;
      c.group = group;
    });
    if (open && open.steps.length < 2) open.steps = [];
  } else {
    const segments = Array.isArray(mod?.SEGMENTS) ? mod.SEGMENTS : [];
    const roles = Array.isArray(mod?.CHAPTER_LIST) ? mod.CHAPTER_LIST : [];
    chapters.forEach((c, i) => {
      const label = (s) => [s.title, s.window, s.kicker].find((v) => typeof v === 'string' && v.trim());
      const steps = segments
        .filter((s) => s.kind !== 'card' && s.start >= c.t - 1e-6 && s.start < c.end - 1e-6 && label(s))
        .map((s, k) => ({ t: round(s.start), end: round(s.end), n: k + 1, title: written(label(s)) }));
      const job = roles.find((r) => Math.abs(r.start - c.t) < 1e-6)?.role?.job;
      rows.push({ t: c.t, end: c.end, title: c.title, note: typeof job === 'string' ? written(job) : undefined, chapter: i, steps: steps.length >= 2 ? steps : [] });
    });
  }
  return rows;
}

function buildFilm(id, mod) {
  const meta = META[id];
  const duration = Number(mod?.DURATION) > 0 ? Number(mod.DURATION) : 0;
  const chapters = chaptersOf(mod?.CHAPTERS, duration, meta.title);
  const outline = outlineOf(id, chapters, mod);
  // what the corner of the film says above a chapter's name: its group, or its place among the parts
  chapters.forEach((c, i) => {
    c.kicker = c.group ?? `Chapter ${outline.findLastIndex((row) => row.chapter <= i) + 1} of ${outline.length}`;
  });
  const cues = timeCues(Array.isArray(mod?.CUES) ? mod.CUES : [], duration, id);
  for (const c of cues) {
    c.ch = Math.max(0, chapters.findLastIndex((ch) => ch.t <= c.at + 1e-6));
    delete c.slot;
  }
  const last = Math.max(duration, cues.at(-1)?.end ?? 0, chapters.at(-1)?.end ?? 0);
  return { id, ...meta, duration: round(last), chapters, outline, cues };
}

/* ------------------------------------------------------------------ artwork (the portal's emblem, as in web/src/ui/graphics.tsx) */
function emblem() {
  const ink = '#0d2144';
  const accent = '#f2a21a';
  const filled = [[1, 0], [3, 1], [0, 2], [2, 3]];
  let bubbles = '';
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const on = filled.some(([c, r]) => c === col && r === row);
      bubbles += `<circle cx="${86 + col * 14}" cy="${72 + row * 17}" r="5"${on ? ` fill="${accent}"` : ''}/>`;
    }
  }
  const ticks = [0, 1, 2, 3, 4].map((i) => `<rect x="64" y="${60 + i * 17}" width="6" height="7"/>`).join('');
  const text = (id, size, weight, spacing, label) => `<text font-size="${size}" font-weight="${weight}" letter-spacing="${spacing}"><textPath href="#${id}" startOffset="50%" text-anchor="middle">${label}</textPath></text>`;
  return `<svg class="emblem" viewBox="0 0 200 200" role="img" aria-label="ParikshaHub"><defs><path id="emt" d="M28 100a72 72 0 0 1 144 0"/><path id="emb" d="M20 100a80 80 0 0 0 160 0"/></defs>`
    + `<g fill="none" stroke="${ink}"><circle cx="100" cy="100" r="97" fill="#fff" stroke-width="4"/><circle cx="100" cy="100" r="90"/><circle cx="100" cy="100" r="64" stroke-width="1.6"/>`
    + `<rect x="64" y="52" width="72" height="96" rx="4" fill="#fff" stroke-width="2.6"/><g stroke-width="1.6">${bubbles}</g><path d="M82 134l8 7 16-16" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/></g>`
    + `<g fill="${ink}" font-family="'Noto Sans Variable','Noto Sans',sans-serif">${ticks}${text('emt', 12, 800, 4.2, 'PARIKSHAHUB')}${text('emb', 9.6, 700, 2.6, 'SECURE \u00b7 SEALED \u00b7 VERIFIED')}</g>`
    + `<path d="M22 100l4-4 4 4-4 4zM170 100l4-4 4 4-4 4z" fill="${accent}"/></svg>`;
}

/* ------------------------------------------------------------------ the page */
/** comments go, white space is collapsed; nothing else is touched (the stylesheet has no strings with spaces in them) */
const squeezeCss = (css) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};,])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/;}/g, '}')
    .replace(/(?<![\w.])0\.(\d)/g, '.$1')
    .trim();
/** Strips comments and the white space the parser does not need. Strings, template literals (with their ${} expressions) and regular expressions are copied as they are,
    a line break is kept only where one is needed to separate two statements. player.js ends every statement with a semicolon, so nothing relies on automatic insertion. */
function squeezeJs(source) {
  const ID = /[\w$]/;
  const REGEX_AFTER = '(,=:[!&|?{};+-*%<>~^';
  let i = 0;
  let out = '';
  const copyString = (quote) => {
    let end = i + 1;
    while (source[end] !== quote) end += source[end] === '\\' ? 2 : 1;
    out += source.slice(i, end + 1);
    i = end + 1;
  };
  const copyTemplate = () => {
    out += '`';
    i++;
    while (source[i] !== '`') {
      if (source[i] === '\\') {
        out += source.slice(i, i + 2);
        i += 2;
      } else if (source[i] === '$' && source[i + 1] === '{') {
        out += '${';
        i += 2;
        code(true);
      } else out += source[i++];
    }
    out += '`';
    i++;
  };
  const copyRegex = () => {
    let end = i + 1;
    let inClass = false;
    while (source[end] !== '/' || inClass) {
      if (source[end] === '\\') end++;
      else if (source[end] === '[') inClass = true;
      else if (source[end] === ']') inClass = false;
      end++;
    }
    end++;
    while (end < source.length && ID.test(source[end])) end++; // flags
    out += source.slice(i, end);
    i = end;
  };
  /** the code up to the end of the file, or (inside a template expression) up to its closing brace */
  function code(inTemplate) {
    let depth = 0;
    let gap = false; // white space seen since the last token
    let newline = false;
    while (i < source.length) {
      const c = source[i];
      const d = source[i + 1];
      if (c === '/' && d === '/') {
        while (i < source.length && source[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && d === '*') {
        i = source.indexOf('*/', i + 2) + 2;
        gap = true;
        continue;
      }
      if (/\s/.test(c)) {
        gap = true;
        if (c === '\n') newline = true;
        i++;
        continue;
      }
      const last = out.at(-1) ?? '';
      if (newline && last && !';{([,\n'.includes(last) && !'})]'.includes(c)) out += '\n';
      else if (gap && ((ID.test(last) && ID.test(c)) || ((last === '+' || last === '-') && c === last) || (last === '/' && (c === '/' || c === '*')))) out += ' ';
      gap = false;
      newline = false;
      if (c === "'" || c === '"') copyString(c);
      else if (c === '`') copyTemplate();
      else if (c === '/' && (!last || REGEX_AFTER.includes(last) || /\b(return|typeof)$/.test(out))) copyRegex();
      else {
        if (inTemplate && c === '}' && depth === 0) {
          out += c;
          i++;
          return;
        }
        if (inTemplate && c === '{') depth++;
        if (inTemplate && c === '}') depth--;
        out += c;
        i++;
      }
    }
  }
  code(false);
  return out;
}
const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

async function main() {
  const cuesFile = (name, fallback) => (option(name) ? path.resolve(option(name)) : path.join(demo, ...fallback));
  const walkthrough = await load(cuesFile('--cues', ['render', 'cues.js']), { required: true });
  const tour = await load(cuesFile('--tour-cues', ['render', 'tour', 'cues.js']), { required: false });
  const films = { walkthrough: buildFilm('walkthrough', walkthrough), tour: buildFilm('tour', tour) };
  for (const f of Object.values(films)) {
    if (!f.duration) warn(`${f.id}: no duration: the page shows its chapters and transcript once the film is there`);
    if (!f.cues.length) warn(`${f.id}: no narration lines yet`);
  }

  mkdirSync(out, { recursive: true });
  let fontFace = '';
  const font = path.join(demo, 'render', 'fonts', 'NotoSans-var.woff2');
  if (existsSync(font)) {
    mkdirSync(path.join(out, 'fonts'), { recursive: true });
    copyFileSync(font, path.join(out, 'fonts', 'NotoSans-var.woff2'));
    fontFace = "@font-face{font-family:'Noto Sans Variable';src:url('fonts/NotoSans-var.woff2') format('woff2');font-weight:100 900;font-display:swap}";
  } else {
    warn('render/fonts/NotoSans-var.woff2 is not there: the page uses the system fonts');
  }

  const read = (name) => readFileSync(path.join(demo, 'player', name), 'utf8');
  const css = minify ? squeezeCss(read('player.css')) : read('player.css');
  const js = minify ? squeezeJs(read('player.js')) : read('player.js');
  if (js.includes('</script')) throw new Error('player.js must not contain "</script"');
  // `<` is escaped so that no text of the narration can end the script element; U+2028 and U+2029 so that the data is valid script text everywhere
  const data = JSON.stringify({ order: ['walkthrough', 'tour'], films }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const parts = { FONT: fontFace, CSS: css, JS: js, DATA: data, EMBLEM: emblem() };
  // the template's indentation is only for reading: white space between two tags that has a line break in it is dropped (inline content is on one line)
  const template = minify ? read('template.html').replace(/>\s*\n\s*</g, '><') : read('template.html');
  const html = template.replace(/\{\{(\w+)\}\}/g, (match, key) => parts[key] ?? match);
  if (/\{\{\w+\}\}/.test(html)) throw new Error('template.html has a placeholder that make-player.mjs does not fill');
  writeFileSync(path.join(out, 'index.html'), html);

  for (const f of Object.values(films)) writeFileSync(path.join(out, f.vtt), vtt(f));
  const chaptersJson = Object.fromEntries(Object.values(films).map((f) => [f.id, { title: f.title, file: f.file, captions: f.vtt, duration: f.duration, chapters: f.chapters.map(({ t, end, title, group }) => ({ t, end, title, ...(group ? { group } : {}) })) }]));
  writeFileSync(path.join(out, 'chapters.json'), `${JSON.stringify(chaptersJson, null, 2)}\n`);

  const pageBytes = Buffer.byteLength(html) - Buffer.byteLength(data);
  console.log(`player written to ${path.relative(process.cwd(), out) || '.'}`);
  console.log(`  index.html        ${kb(Buffer.byteLength(html))} (the page ${kb(pageBytes)}, the data ${kb(Buffer.byteLength(data))})`);
  for (const f of Object.values(films)) {
    const pages = f.cues.reduce((n, c) => n + c.pages.length, 0);
    console.log(`  ${f.vtt.padEnd(17)} ${f.cues.length} lines, ${pages} caption pages · ${f.chapters.length} chapters · ${f.duration} s`);
  }
  console.log('  chapters.json');
  console.log(`  fonts/            ${fontFace ? 'NotoSans-var.woff2' : 'none (system fonts)'}`);
  for (const f of Object.values(films)) {
    const file = path.join(out, f.file);
    console.log(`  ${f.file.padEnd(17)} ${existsSync(file) ? `found (${kb(statSync(file).size)})` : 'not here yet: the page says so until the rendered film is put next to it'}`);
  }
  if (pageBytes > 60 * 1024) warn(`the page without its data is ${kb(pageBytes)}: over the 60 KB it should stay under`);
  for (const w of warnings) console.warn(`warning: ${w}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
