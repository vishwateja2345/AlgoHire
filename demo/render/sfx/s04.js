/* The sound of scene 4, 'Break it, on purpose'. Data only (absolute video seconds), plus the few times the picture and the sound must agree on, so the scene imports them from here.
   The voice is the recording (render/voice.js): every callout, number, verdict and sound lands on the word that names it. The run's own moments come from the recorded files: when the card worker
   died and came back (events.json), when the count of cards issued passed each thousand (samples.json), and the lines the scenario printed (terminal.json); the voice is anchored to them
   (cues.js), so "one", "two", "three" end on the kills and "accounted" starts on the finish. The engine's zoom into the scene brings its own riser and hit (transitions.js), so none is cued here. */
import { S4, capToVideo } from '../cues.js';
import { when, whenEnd } from '../voice.js';

const V = capToVideo;

/** the recorded run in capture seconds (the clock of tools/scenario-live.mjs) */
export const RUN = {
  /** applicants added, centres listed, everyone seated: the three set-up numbers, as printed */
  world: [3.538, 3.696, 6.727],
  release: 8.296,
  kills: [10.097, 18.943, 22.831],
  restarts: [10.237, 19.155, 23.13],
  /** when the count of cards issued passed each of the first five thousands (the sixth is the run finishing) */
  thousands: [15.199, 17.4, 19.539, 23.644, 27.856],
  /** the run reported all 6,000 done: "accounted" starts here */
  finish: 32.276,
  /** the last check printed its verdict */
  verified: 48.868,
};

/** the set-up, on the first line: "6,000" counts up under the opening words and lands on "cards"; "3" lands on "kill"; the three stages land on "different stages"; the control room takes over after "stages" */
export const OPEN = {
  count0: when('S04.1', 'now') + 0.05,
  six: when('S04.1', 'cards'),
  kill: when('S04.1', 'kill'),
  stages: when('S04.1', 'different'),
  hand: when('S04.1', 'stages') + 0.17,
};

/** the verdicts land on the words that say them: "no gaps", "no duplicates" */
export const VERDICT = { gaps: when('S04.done', 'no') + 0.1, duplicates: when('S04.done', 'no', 1) + 0.1 };

/** the focus ring that follows "Each time, the worker restarts and the work carries on": the kills, the restarts, the work going on */
export const RING = { kills: when('S04.run', 'each'), restarts: when('S04.run', 'restarts'), work: when('S04.run', 'carries'), end: whenEnd('S04.run', 'on') + 0.1 };

/** the log line that explains each kill lights up while the voice says where in the run it struck */
export const LOGHL = [
  { from: when('S04.k1', 'right'), to: whenEnd('S04.k1', 'planned') + 0.15 },
  { from: when('S04.k2', 'after'), to: whenEnd('S04.k2', 'saved') + 0.15 },
  { from: when('S04.k3', 'in'), to: whenEnd('S04.k3', 'batch') + 0.1 },
];

/** how many of the 80 checks stand behind each of the ten rules, then the rest of them (supporting checks), as the portal's integrity page groups them (web/src/pages/console/control/invariants-map.ts).
 *  The rules are not named here: the close names them. This scene counts the checks, 80 bubbles in eleven rows. */
export const CHECKS = [10, 4, 4, 13, 4, 9, 9, 9, 6, 3, 9];

/** the log and the real screen leave a moment after the last check reports; the board arrives as "platform" is said, the checks fill from "integrity" to the start of "Every one holds",
 *  and the verdict lands on "holds" */
export const BOARD = (() => {
  const GAP = 0.036;
  const exit = V(RUN.verified) + 1.15;
  const t0 = when('S04.inv', 'integrity');
  const total = CHECKS.reduce((a, b) => a + b, 0);
  const PER = (when('S04.inv', 'every') - t0 - (CHECKS.length - 1) * GAP) / total;
  let t = t0;
  const rows = CHECKS.map((n) => {
    const start = t;
    t = start + n * PER + GAP;
    return { start, end: start + n * PER, fills: Array.from({ length: n }, (_, j) => start + j * PER) };
  });
  return { exit, enter: when('S04.inv', 'platform') - 0.25, t0, rows, verdict: when('S04.inv', 'holds') + 0.03 };
})();

const [k1, k2, k3] = RUN.kills.map(V);
const [r1, r2, r3] = RUN.restarts.map(V);

export const sfx = [
  /* the set-up: the count rolls up to "cards", "3" lands on "kill", the three stages tick in on "different stages" */
  { t: OPEN.six - 0.5, kind: 'count', gain: 0.45 },
  { t: OPEN.kill, kind: 'thud', gain: 0.55 },
  ...[0, 0.15, 0.3].map((d) => ({ t: OPEN.stages + d, kind: 'tick', gain: 0.3 })),
  { t: S4.v0, kind: 'riser', dur: 0.9, gain: 0.3 },

  /* the run, at its own times */
  { t: V(RUN.world[0]), kind: 'tick', gain: 0.4 },
  { t: V(RUN.world[2]), kind: 'tick', gain: 0.4 },
  { t: V(RUN.release), kind: 'blip', gain: 0.6 },
  ...RUN.thousands.map((c) => ({ t: V(c), kind: 'tick', gain: 0.45 })),
  { t: V(RUN.finish), kind: 'tick', gain: 0.9 },

  { t: k1, kind: 'kill' },
  { t: r1, kind: 'restart', gain: 0.8 },
  { t: k2, kind: 'kill' },
  { t: r2, kind: 'restart', gain: 0.8 },
  { t: k3, kind: 'kill' },
  { t: r3, kind: 'restart', gain: 0.8 },

  /* the voice explains each kill (a line lights up), then sums up (a ring follows kills, restarts, the work going on) */
  ...LOGHL.map((l) => ({ t: l.from, kind: 'pop', gain: 0.3 })),
  { t: RING.kills, kind: 'pop', gain: 0.35 },
  { t: RING.restarts, kind: 'blip', gain: 0.3 },
  { t: RING.work, kind: 'blip', gain: 0.3 },

  /* the verdicts, on "no gaps" and "no duplicates", and the wait for the last check, played faster */
  { t: V(S4.waitFrom), kind: 'whoosh', dir: 'up', gain: 0.3 },
  { t: VERDICT.gaps, kind: 'stamp', gain: 0.8 },
  { t: VERDICT.duplicates, kind: 'stamp', gain: 0.8 },

  /* the checks: the board arrives, the bubbles fill rule by rule, the verdict lands on "holds" */
  { t: BOARD.enter, kind: 'whoosh', dir: 'rl', gain: 0.3 },
  ...BOARD.rows.slice(0, 10).map((row, i) => ({ t: row.end + 0.1, kind: 'ding', gain: 0.24 + i * 0.02, pan: +(-0.35 + i * 0.07).toFixed(2) })),
  { t: BOARD.verdict, kind: 'stamp', gain: 0.7 },
  { t: BOARD.verdict, kind: 'chime', gain: 0.9 },
];
