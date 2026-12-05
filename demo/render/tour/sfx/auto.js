/* The tour's own sound cues, worked out from the script and from what the footage really did: a click is sounded where the recording clicked, typing where it typed,
   a callout pops where its mark was recorded, a fact ticks (or counts) when it appears, a card lands with a hit. A segment may add its own cues in `sfx: [{ t, kind, ... }]`
   (t in seconds from the start of the segment). Node only: it reads work/footage/<shot>/shot.json. */
import { existsSync, readFileSync } from 'node:fs';
import { AT, DURATION, SEGMENTS } from '../cues.js';
import { footageFrom, rel } from '../sync.js';

const FOOTAGE = new URL('../../../work/footage/', import.meta.url);
const cache = new Map();
const meta = (name) => {
  if (!cache.has(name)) {
    const url = new URL(`${name}/shot.json`, FOOTAGE);
    cache.set(name, existsSync(url) ? JSON.parse(readFileSync(url, 'utf8')) : null);
  }
  return cache.get(name);
};

const out = [];
const add = (cue) => {
  if (cue.t >= 0 && cue.t <= DURATION) out.push({ ...cue, t: +cue.t.toFixed(3) });
};

for (const raw of SEGMENTS) {
  const t0 = raw.start;
  const m = raw.kind === 'desk' || raw.kind === 'signin' ? meta(raw.shot) : null;
  // the same footage start the picture works out (kinds.js)
  const markSec = (name) => {
    const k = m.marks?.find((x) => x.name === name);
    return k ? k.t / 1000 : undefined;
  };
  const seg = m ? { ...raw, from: footageFrom(raw, markSec) } : raw;
  if (seg.kind === 'card') {
    add({ t: t0 + 0.15, kind: 'hit', gain: 0.45 });
    add({ t: t0 + 0.55, kind: 'pop', gain: 0.4 });
  } else if (seg.kind === 'desk' || seg.kind === 'signin') {
    const vt = (sec) => t0 + (sec - (seg.from ?? 0)) / (seg.speed ?? 1);
    for (const c of m?.clicks ?? []) {
      const t = vt(c.t / 1000);
      if (t >= t0 && t < seg.end) add({ t, kind: 'click', gain: 0.65 });
    }
    for (const ty of m?.typing ?? []) {
      const a = vt(ty.t0 / 1000);
      const b = vt(ty.t1 / 1000);
      for (let t = a; t < b && t < seg.end; t += 0.28) if (t >= t0) add({ t, kind: 'key', gain: 0.35 });
    }
    for (const c of seg.callouts ?? []) {
      const mark = m?.marks?.find((x) => x.name === c.mark);
      const t = c.at !== undefined ? t0 + rel(seg, c.at) : mark ? vt(mark.t / 1000) - (c.lead ?? 0.3) : null;
      if (t !== null) add({ t, kind: 'pop', gain: 0.4 });
    }
    (seg.facts ?? []).forEach((f, i) => {
      const t = t0 + rel(seg, f.at, AT.fact(i)) + 0.05;
      add({ t, kind: typeof f.value === 'number' && f.value >= 1000 ? 'count' : 'tick', gain: 0.45 });
    });
    for (const st of seg.steps ?? []) {
      const mark = st.mark ? m?.marks?.find((x) => x.name === st.mark) : null;
      const t = st.at !== undefined ? t0 + rel(seg, st.at) : mark ? vt(mark.t / 1000) - 0.1 : t0 + AT.step((seg.steps ?? []).indexOf(st));
      if (t !== null) add({ t: t + 0.1, kind: 'ding', gain: 0.35 });
    }
  }
  for (const c of seg.sfx ?? []) add({ ...c, t: t0 + rel(seg, c.t) });
}

export const sfx = out;
