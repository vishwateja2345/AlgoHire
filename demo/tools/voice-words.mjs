#!/usr/bin/env node
/* Prints when every word of a line is said, in video time and from the start of the line:  node tools/voice-words.mjs S03.08 S04.k1 controller.alloc     (no ids: every line of the short film)
   Use it to place a number, a stamp or a tag on the word that names it; in a short-film scene, import { when, whenEnd } from '../voice.js' (beats: '../../voice.js'); on a page of the
   tour, write the word itself: at: 'word:merit' (render/tour/sync.js). */
import { CUES as SHORT } from '../render/cues.js';
import { CUES as TOUR } from '../render/tour/cues.js';
import { VOICE } from '../render/voice-data.js';

const ids = process.argv.slice(2);
const all = [...SHORT, ...TOUR];
for (const cue of ids.length ? ids.map((id) => all.find((c) => c.id === id) ?? { id, at: NaN }) : SHORT) {
  const v = VOICE[cue.id];
  if (!v) {
    console.log(`${cue.id}: not in the recording`);
    continue;
  }
  console.log(`\n${cue.id}  starts ${cue.at}  ends ${(cue.at + v.len).toFixed(2)}  (slot ${Number.isFinite(cue.slot) ? cue.slot : '-'} s)`);
  console.log(v.words.map(([w, s, e]) => `  ${(cue.at + s).toFixed(2)}  +${s.toFixed(2)}  ${w}`).join('\n'));
}
