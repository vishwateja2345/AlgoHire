/* The sound of the engine's own transitions (cues.js): a scan line opens the architecture and the close, the journey rises in, each step pushes the last away, "break it" zooms in.
   Short, on the frame the change starts. Data only. */
import { TRANSITIONS } from '../cues.js';

export const sfx = TRANSITIONS.flatMap((tr) => {
  const t0 = tr.at - tr.dur / 2;
  if (tr.kind === 'wipe' || tr.kind === 'wipeDown') {
    return [
      { t: t0 + 0.1, kind: 'riser', dur: 0.8, gain: 0.55 },
      { t: t0, kind: 'whoosh', dir: 'lr', gain: 0.75 },
      { t: tr.at, kind: 'thud', gain: 0.5 },
    ];
  }
  if (tr.kind === 'rise' || tr.kind === 'wipeUp') {
    return [
      { t: t0, kind: 'whoosh', dir: 'up', gain: 0.7 },
      { t: tr.at + 0.1, kind: 'thud', gain: 0.4 },
    ];
  }
  if (tr.kind === 'zoom') {
    return [
      { t: t0 + 0.1, kind: 'riser', dur: 0.8, gain: 0.5 },
      { t: t0, kind: 'whoosh', dir: 'up', gain: 0.6 },
      { t: tr.at, kind: 'hit', gain: 0.5 },
    ];
  }
  return [
    { t: t0, kind: 'whoosh', dir: 'rl', gain: 0.4 },
    { t: tr.at + 0.2, kind: 'tick', gain: 0.45 },
  ];
});
