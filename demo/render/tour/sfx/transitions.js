/* The sound of the engine's own transitions in the tour (kinds as in ../cues.js TRANSITIONS): short, on the frame the change starts. Data only. */
import { TRANSITIONS } from '../cues.js';

export const sfx = TRANSITIONS.flatMap((tr) => {
  const t0 = tr.at - tr.dur / 2;
  if (tr.kind === 'wipe' || tr.kind === 'wipeDown') {
    return [
      { t: t0 + 0.1, kind: 'riser', dur: 0.8, gain: 0.5 },
      { t: t0, kind: 'whoosh', dir: 'lr', gain: 0.7 },
      { t: tr.at, kind: 'thud', gain: 0.45 },
    ];
  }
  if (tr.kind === 'rise' || tr.kind === 'wipeUp') {
    return [
      { t: t0, kind: 'whoosh', dir: 'up', gain: 0.65 },
      { t: tr.at + 0.1, kind: 'thud', gain: 0.4 },
    ];
  }
  if (tr.kind === 'zoom') {
    return [
      { t: t0 + 0.1, kind: 'riser', dur: 0.8, gain: 0.45 },
      { t: t0, kind: 'whoosh', dir: 'up', gain: 0.55 },
      { t: tr.at, kind: 'hit', gain: 0.45 },
    ];
  }
  return [
    { t: t0, kind: 'whoosh', dir: 'rl', gain: 0.35 },
    { t: tr.at + 0.2, kind: 'tick', gain: 0.4 },
  ];
});
