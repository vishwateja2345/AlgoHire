#!/usr/bin/env node
/* Fits a recorded voice-over to the picture.

     node tools/voice-fit.mjs --in narration.mp3 --align words.json   ONE long recording of the whole script (voiceover/script.txt), found line by line by its words
     node tools/voice-fit.mjs --in narration.mp3                      the same, found by the pauses alone (when speech recognition is not available)
     node tools/voice-fit.mjs --dir clips/                            ONE FILE PER LINE (named by line id, S03.04.mp3 ..., or simply in script order)

   Every line is cut out, trimmed of silence, faded at the edges and written as audio/<line id>.wav; `mux.mjs` then places each where its picture starts.
   With --align (word timestamps from `tools/asr-words.py`, which runs a small speech-recognition model locally) the tool also writes render/voice-data.js: the length of every
   line and the time of every word in it, so the picture can land on the word that is being said (render/voice.js). The tool says, line by line, whether it fits its slot: a line a little
   too long is sped up by the mux (at most 8 %); a line that is still too long is reported with what to do.

   options   --out <dir>        where the lines go (default audio)
             --max-speedup 1.08 how much a long line may be sped up
             --film short|tour|all   which lines of the script (default all)
             --gap 0.16         dips in the voice shorter than this are not pauses
             --dry              report only, write nothing                                                                                                  */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []));
const film = args.film ?? 'all';
if (!['short', 'tour', 'all'].includes(film)) throw new Error('--film short|tour|all');
const shortMod = await import('../render/cues.js');
const tourMod = await import('../render/tour/cues.js');
const { LINES } = await import('../render/narration.js');
const spoken = (c) => c.text.replaceAll('ParikshaHub', 'Pareeksha Hub');
const cueOf = (id) => shortMod.CUES.find((c) => c.id === id) ?? tourMod.CUES.find((c) => c.id === id);
const isShort = (id) => /^S\d/.test(id);
/** every line of the script, in order, with the place it has in a film when it has one */
const CUES = LINES.filter(([id]) => (film === 'all' ? true : film === 'short' ? isShort(id) : !isShort(id))).map(([id, text]) => {
  const cue = cueOf(id);
  return { id, text, at: cue?.at ?? null, slot: cue?.slot ?? Infinity, scene: cue?.scene };
});
const outDir = path.resolve(here, '..', args.out ?? 'audio');
const MAX_UP = Number(args['max-speedup'] ?? 1.08);
const BRIDGE = Math.round(Number(args.gap ?? 0.16) * 100);
const SR = 48000;
const LEAD = 0.03;
const TAIL = 0.1;
const dry = args.dry === 'true';
const EXT = /\.(mp3|wav|m4a|aac|flac|ogg|aif|aiff|opus|webm)$/i;
const wordsOf = (c) => spoken(c).trim().split(/\s+/).length;
const sentencesOf = (c) => spoken(c).split(/(?<=[.!?:;])\s+/).filter(Boolean).length;

/* ---------------------------------------------------------------- audio in */
function decode(file) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`ffmpeg could not read ${file}: ${r.stderr?.toString().trim()}`);
  const pcm = new Float32Array(r.stdout.length >> 2);
  Buffer.from(pcm.buffer).set(r.stdout.subarray(0, pcm.length * 4));
  return pcm;
}

/** speech chunks: [{ s, e, peak }] in seconds. A chunk starts when the level passes the onset threshold and ends after the voice has been below the offset threshold for `BRIDGE` frames. */
function chunksOf(pcm) {
  const hop = SR / 100;
  const n = Math.floor(pcm.length / hop);
  const db = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) sum += pcm[j] * pcm[j];
    db[i] = 20 * Math.log10(Math.sqrt(sum / hop) + 1e-9);
  }
  const sorted = Float32Array.from(db).sort();
  const p95 = sorted[Math.floor(n * 0.95)];
  const p5 = sorted[Math.floor(n * 0.05)];
  const on = Math.max(p95 - 32, p5 + 12, -58);
  const off = Math.max(p95 - 42, p5 + 8, -64);
  const out = [];
  let cur = null;
  let quiet = 0;
  for (let i = 0; i < n; i++) {
    if (!cur) {
      if (db[i] >= on) {
        cur = { a: i, b: i, peak: db[i] };
        quiet = 0;
      }
    } else if (db[i] >= off) {
      cur.b = i;
      cur.peak = Math.max(cur.peak, db[i]);
      quiet = 0;
    } else if (++quiet >= BRIDGE) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) out.push(cur);
  return {
    p95,
    chunks: out.filter((c) => c.peak >= p95 - 22 && c.b - c.a >= 8).map((c) => ({ s: Math.max(0, c.a * 0.01 - 0.01), e: (c.b + 1) * 0.01, peak: c.peak })),
  };
}

/* ---------------------------------------------------------------- by the pauses alone (a partition of the speech into one group per line, scored by length and by pause) */
function splitByPauses(chunks, rate) {
  const M = chunks.length;
  const N = CUES.length;
  if (M < N) throw new Error(`found only ${M} stretches of speech for ${N} lines: the pauses between lines are too short to cut at. Use --align with word timestamps (tools/asr-words.py).`);
  const gaps = chunks.slice(0, -1).map((c, i) => chunks[i + 1].s - c.e);
  const cut = gaps.map((g) => 0.5 * Math.max(0, 1 - g / 0.9) ** 2);
  const keep = gaps.map((g) => 0.5 * 0.35 * (Math.min(g, 2) / 0.9) ** 2);
  const keepSum = [0];
  keep.forEach((k, i) => keepSum.push(keepSum[i] + k));
  const INF = 1e18;
  let groups = null;
  for (let pass = 0; pass < 3; pass++) {
    const exp = CUES.map((c) => wordsOf(c) / rate + 0.25 * (sentencesOf(c) - 1));
    const f = Array.from({ length: N }, () => new Float64Array(M).fill(INF));
    const from = Array.from({ length: N }, () => new Int32Array(M).fill(-1));
    const lenCost = (k, a, b) => Math.log((chunks[b].e - chunks[a].s) / exp[k]) ** 2;
    for (let b = 0; b < Math.min(M, 16); b++) f[0][b] = lenCost(0, 0, b) + keepSum[b];
    for (let k = 1; k < N; k++) {
      for (let b = k; b < M; b++) {
        for (let a = Math.max(k, b - 15); a <= b; a++) {
          const prev = f[k - 1][a - 1];
          if (prev >= INF) continue;
          const c = prev + cut[a - 1] + lenCost(k, a, b) + (keepSum[b] - keepSum[a]);
          if (c < f[k][b]) {
            f[k][b] = c;
            from[k][b] = a;
          }
        }
      }
    }
    if (f[N - 1][M - 1] >= INF) throw new Error('the recording could not be divided into the lines of the script');
    groups = new Array(N);
    for (let k = N - 1, b = M - 1; k >= 0; k--) {
      const a = k === 0 ? 0 : from[k][b];
      groups[k] = { a, b };
      b = a - 1;
    }
    const talk = groups.reduce((sum, g, k) => sum + (chunks[g.b].e - chunks[g.a].s - 0.25 * (sentencesOf(CUES[k]) - 1)), 0);
    const measured = CUES.reduce((sum, c) => sum + wordsOf(c), 0) / talk;
    if (Math.abs(measured - rate) < 0.02) break;
    rate = measured;
  }
  return groups.map((g) => ({ s: chunks[g.a].s, e: chunks[g.b].e, words: null }));
}

/* ---------------------------------------------------------------- by the words (speech recognition: [{ w, s, e }]) */
const ONES = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const NUMBER_WORDS = new Set([...ONES, ...TENS.filter(Boolean), 'hundred', 'thousand', 'and']);
function inWords(n) {
  if (n < 20) return [ONES[n]];
  if (n < 100) return [TENS[Math.floor(n / 10)], ...(n % 10 ? [ONES[n % 10]] : [])];
  if (n < 1000) return [ONES[Math.floor(n / 100)], 'hundred', ...(n % 100 ? ['and', ...inWords(n % 100)] : [])];
  return [...inWords(Math.floor(n / 1000)), 'thousand', ...(n % 1000 ? [...(n % 1000 < 100 ? ['and'] : []), ...inWords(n % 1000)] : [])];
}
const clean = (w) => w.toLowerCase().replace(/[^a-z0-9]/g, '');
const tokensOf = (text) =>
  text
    .split(/[\s-]+/)
    .map(clean)
    .filter(Boolean)
    .flatMap((w) => (/^\d+$/.test(w) && Number(w) < 100000 ? inWords(Number(w)) : [w]));
function similarity(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return 0;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = [i];
    for (let j = 1; j <= m; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[m] / Math.max(n, m);
}
const matchScore = (a, b) => {
  if (a === b) return 3;
  if (NUMBER_WORDS.has(a) && NUMBER_WORDS.has(b)) return 1;
  if (Math.min(a.length, b.length) >= 4 && similarity(a, b) >= 0.6) return 1.5;
  return -1;
};
/** a monotonic alignment of the recognised words with the script's words; every script word gets a time (found, or interpolated between its found neighbours) */
function alignWords(heard) {
  const a = [];
  for (const h of heard) {
    const parts = tokensOf(h.w);
    parts.forEach((w, i) => a.push({ w, s: h.s + ((h.e - h.s) * i) / parts.length, e: h.s + ((h.e - h.s) * (i + 1)) / parts.length }));
  }
  const b = [];
  CUES.forEach((c, line) => spoken(c).split(/\s+/).forEach((raw, k) => tokensOf(raw).forEach((w) => b.push({ w, line, k, raw }))));
  const n = a.length;
  const m = b.length;
  const GAP = -1;
  const f = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
  const way = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
  for (let i = 1; i <= n; i++) {
    f[i][0] = i * GAP;
    way[i][0] = 1;
  }
  for (let j = 1; j <= m; j++) {
    f[0][j] = j * GAP;
    way[0][j] = 2;
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const d = f[i - 1][j - 1] + matchScore(a[i - 1].w, b[j - 1].w);
      const u = f[i - 1][j] + GAP;
      const l = f[i][j - 1] + GAP;
      if (d >= u && d >= l) {
        f[i][j] = d;
        way[i][j] = 0;
      } else if (u >= l) {
        f[i][j] = u;
        way[i][j] = 1;
      } else {
        f[i][j] = l;
        way[i][j] = 2;
      }
    }
  }
  const hit = new Array(m).fill(null);
  for (let i = n, j = m; i > 0 || j > 0; ) {
    const w = way[i][j];
    if (i > 0 && j > 0 && w === 0) {
      if (matchScore(a[i - 1].w, b[j - 1].w) > 0) hit[j - 1] = a[i - 1];
      i--;
      j--;
    } else if (i > 0 && (w === 1 || j === 0)) i--;
    else j--;
  }
  // a time for every script word: found words keep theirs, the others are spread evenly between the found words around them
  const t = b.map((_, j) => (hit[j] ? { s: hit[j].s, e: hit[j].e, found: true } : null));
  for (let j = 0; j < m; j++) {
    if (t[j]) continue;
    let p = j - 1;
    while (p >= 0 && !t[p]) p--;
    let q = j + 1;
    while (q < m && !t[q]) q++;
    const left = p >= 0 ? t[p].e : t[q] ? Math.max(0, t[q].s - 0.35 * (q - j)) : 0;
    const right = q < m ? t[q].s : left + 0.35 * (j - p);
    const span = q < m && p >= 0 ? q - p - 1 : null;
    const slot = span ? (right - left) / span : 0.35;
    const idx = p >= 0 ? j - p - 1 : j;
    t[j] = { s: left + idx * slot, e: left + (idx + 1) * slot, found: false };
  }
  return CUES.map((_, line) => {
    const idx = b.map((x, j) => (x.line === line ? j : -1)).filter((j) => j >= 0);
    const found = idx.filter((j) => t[j].found).length;
    const words = [];
    let last = null;
    for (const j of idx) {
      if (last === b[j].k) {
        words.at(-1)[2] = t[j].e; // a number the script spells out in several words is one word on screen
        continue;
      }
      words.push([b[j].raw.replace(/[^A-Za-z0-9'’]/g, ''), t[j].s, t[j].e]);
      last = b[j].k;
    }
    return { s: t[idx[0]].s, e: t[idx.at(-1)].e, words, hit: found / idx.length };
  });
}

/* ---------------------------------------------------------------- write a cut-out line as a wav */
function wav24(pcm) {
  const bytes = Buffer.alloc(44 + pcm.length * 3);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(36 + pcm.length * 3, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(SR, 24);
  bytes.writeUInt32LE(SR * 3, 28);
  bytes.writeUInt16LE(3, 32);
  bytes.writeUInt16LE(24, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(pcm.length * 3, 40);
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.max(-1, Math.min(1, pcm[i])) * 8388607;
    bytes.writeIntLE(Math.round(v), 44 + i * 3, 3);
  }
  return bytes;
}
function cutOut(pcm, s, e, tail = TAIL) {
  const a = Math.max(0, Math.round((s - LEAD) * SR));
  const b = Math.min(pcm.length, Math.round((e + tail) * SR));
  const out = pcm.slice(a, b);
  const fade = Math.round(0.012 * SR);
  for (let i = 0; i < fade && i < out.length; i++) {
    out[i] *= i / fade;
    out[out.length - 1 - i] *= i / fade;
  }
  return out;
}

/* ---------------------------------------------------------------- gather one clip per line */
const lines = []; // { cue, pcm, s, e, words?, hit? }
let rate = 2.6;
if (args.in) {
  const file = path.resolve(args.in);
  if (!existsSync(file)) throw new Error(`no recording at ${file}`);
  const pcm = decode(file);
  const { chunks, p95 } = chunksOf(pcm);
  console.log(`recording: ${(pcm.length / SR).toFixed(1)} s, ${chunks.length} stretches of speech, speech level ${p95.toFixed(1)} dBFS (95th percentile); script: ${CUES.length} lines`);
  if (args.align) {
    const spans = alignWords(JSON.parse(readFileSync(path.resolve(args.align), 'utf8')));
    // each line's edges are snapped to the real onset and release of the voice (within a third of a second), so the cuts are clean
    const nearest = (t, key) => chunks.map((c) => c[key]).reduce((best, x) => (Math.abs(x - t) < Math.abs(best - t) ? x : best), Infinity);
    spans.forEach((sp, k) => {
      const s0 = nearest(sp.s, 's');
      const e0 = nearest(sp.e, 'e');
      lines.push({ cue: CUES[k], pcm, s: Math.abs(s0 - sp.s) < 0.35 ? Math.min(s0, sp.s + 0.05) : sp.s, e: Math.abs(e0 - sp.e) < 0.35 ? Math.max(e0, sp.e - 0.05) : sp.e + 0.06, words: sp.words, hit: sp.hit });
    });
    for (let k = 1; k < lines.length; k++) if (lines[k].s < lines[k - 1].e + 0.04) lines[k - 1].e = Math.max(lines[k - 1].s + 0.2, lines[k].s - 0.04);
    const mean = lines.reduce((n, l) => n + l.hit, 0) / lines.length;
    console.log(`words: ${(100 * mean).toFixed(0)} % of the script's words were found in the recording (the rest are placed between the words around them)`);
  } else {
    const groups = splitByPauses(chunks, rate);
    groups.forEach((g, k) => lines.push({ cue: CUES[k], pcm, s: g.s, e: g.e }));
  }
  rate = CUES.reduce((sum, c) => sum + wordsOf(c), 0) / lines.reduce((sum, l) => sum + (l.e - l.s), 0);
} else if (args.dir) {
  const dir = path.resolve(args.dir);
  const files = readdirSync(dir).filter((f) => EXT.test(f));
  let mapped = CUES.map((c) => files.find((f) => f.replace(EXT, '') === c.id));
  if (mapped.some((f) => !f)) {
    if (files.length !== CUES.length) throw new Error(`${files.length} files for ${CUES.length} lines: name them by line id (S03.04.mp3 ...) or send exactly ${CUES.length}, in script order`);
    mapped = [...files].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    console.log('files are not named by line id: taking them in script order');
  }
  CUES.forEach((cue, k) => {
    const pcm = decode(path.join(dir, mapped[k]));
    const { chunks } = chunksOf(pcm);
    if (!chunks.length) throw new Error(`${mapped[k]} has no speech in it`);
    lines.push({ cue, pcm, s: chunks[0].s, e: chunks.at(-1).e });
  });
  rate = CUES.reduce((sum, c) => sum + wordsOf(c), 0) / lines.reduce((sum, l) => sum + (l.e - l.s), 0);
} else {
  console.error('usage: node tools/voice-fit.mjs (--in narration.mp3 [--align words.json] | --dir clips/)   (see the top of this file)');
  process.exit(1);
}

/* ---------------------------------------------------------------- fit and report */
const rows = [];
let flagged = 0;
const f1 = (n) => (n === null || !Number.isFinite(n) ? '-' : n.toFixed(1));
// each clip ends up to TAIL after its last word, less where the next line begins sooner: the length below is the clip's real length
lines.forEach((l, k) => {
  const next = lines[k + 1];
  l.tail = next ? Math.max(0.02, Math.min(TAIL, (next.s - l.e) / 2)) : Math.max(0.02, Math.min(TAIL, l.pcm.length / SR - l.e));
});
for (const l of lines) {
  const { cue } = l;
  const dur = l.e - l.s + LEAD + l.tail;
  const placed = cue.at !== null;
  const tempo = dur > cue.slot ? Math.min(MAX_UP, dur / cue.slot) : 1;
  const len = dur / tempo;
  const over = len - cue.slot;
  let note = placed ? 'fits' : 'cut and measured (its screen is not built yet)';
  if (placed && over > 0.05) {
    note = `TOO LONG by ${over.toFixed(1)} s even at ${tempo.toFixed(2)}x: regenerate this line faster, or shorten it`;
    flagged++;
  } else if (placed && tempo > 1) note = `sped up ${tempo.toFixed(2)}x by the mux`;
  else if (placed && cue.slot - len < 0.25) note = 'fits, just';
  const ratio = (l.e - l.s) / (wordsOf(cue) / rate);
  if (ratio < 0.55 || ratio > 1.8) note += `  ?? ${ratio < 1 ? 'much shorter' : 'much longer'} than ${wordsOf(cue)} words should be: check the cut`;
  if (placed && cue.at + len > shortMod.DURATION + 1e-6 && isShort(cue.id)) note += '  !! runs past the end of the film';
  if (l.hit !== undefined && l.hit < 0.6) note += `  ?? only ${(100 * l.hit).toFixed(0)} % of its words were recognised: listen to it`;
  rows.push({ id: cue.id, at: cue.at, slot: cue.slot, len, words: wordsOf(cue), note });
}
console.log(`\nthe voice speaks at about ${rate.toFixed(2)} words a second (the script was written for 2.4 to 2.8)\n`);
console.log('line                    starts length  slot    note');
for (const r of rows) console.log(`${r.id.padEnd(22)} ${f1(r.at).padStart(6)}s ${r.len.toFixed(1).padStart(6)}s ${f1(r.slot).padStart(5)}s   ${r.note}`);
const placedRows = rows.filter((r) => Number.isFinite(r.slot));
const worst = Math.max(0, ...placedRows.map((r) => r.len / r.slot));
console.log(flagged ? `\n${flagged} line(s) do not fit. The longest needs ${(worst * 100).toFixed(0)}% of its slot.` : '\nevery placed line fits its slot.');

if (!dry) {
  mkdirSync(outDir, { recursive: true });
  lines.forEach((l) => {
    writeFileSync(path.join(outDir, `${l.cue.id}.wav`), wav24(cutOut(l.pcm, l.s, l.e, l.tail)));
  });
  writeFileSync(
    path.join(outDir, 'fit-report.md'),
    `# Voice fit

The voice speaks at about ${rate.toFixed(2)} words a second. ${flagged ? `${flagged} line(s) do not fit their slot.` : 'Every placed line fits its slot.'}

| Line | Starts | Length | Slot | Words | Note |
|---|---|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${f1(r.at)} s | ${r.len.toFixed(1)} s | ${f1(r.slot)} s | ${r.words} | ${r.note} |`).join('\n')}
`,
  );
  if (lines.every((l) => l.words)) {
    // the length of every line and the time of each word, from the start of the line's clip (which begins LEAD before the first word)
    const data = Object.fromEntries(
      lines.map((l) => [l.cue.id, { len: +(l.e - l.s + LEAD + l.tail).toFixed(2), words: l.words.map(([w, s, e]) => [w, +(Math.max(0, s - l.s) + LEAD).toFixed(2), +(Math.max(0, e - l.s) + LEAD).toFixed(2)]) }]),
    );
    const body = Object.entries(data)
      .map(([id, v]) => `  ${JSON.stringify(id)}: { len: ${v.len}, words: ${JSON.stringify(v.words)} },`)
      .join('\n');
    writeFileSync(
      path.resolve(here, '..', 'render', 'voice-data.js'),
      `/* The recorded voice-over, measured (written by tools/voice-fit.mjs from the recording; do not edit by hand): for every line of render/narration.js, its length in seconds
   and the time each word starts and ends, from the start of the line's clip. render/voice.js turns these into video times. */
export const VOICE = {
${body}
};
`,
    );
    console.log('wrote render/voice-data.js (the length and word times of every line)');
  }
  console.log(`\nwrote ${lines.length} lines to ${path.relative(process.cwd(), outDir) || outDir}/ and fit-report.md`);
}
