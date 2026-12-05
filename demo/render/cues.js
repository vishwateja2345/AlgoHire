/* The timing of the video and the words spoken at each moment. One source for everything that needs to agree: the renderer (what is on screen when),
   the voice-over files, the subtitles and the cue sheet, and the mux that lays a recorded voice over the picture.
   Times are seconds from the start of the video. Plain data: no DOM, so Node can import it too. */

export const DURATION = 176;

export const SCENES = {
  s01: { start: 0, end: 9, title: 'Title' },
  s02: { start: 9, end: 39, title: 'Architecture' },
  s03: { start: 39, end: 111, title: 'One candidate' },
  s04: { start: 111, end: 167, title: 'Break it' },
  s05: { start: 167, end: 176, title: 'Close' },
};

/* ------------------------------------------------------------------ one candidate, ten beats */
export const BEAT_NAMES = ['Apply', 'Pay', 'Seat', 'Card', 'Check-in', 'Sheet', 'Seal', 'Result', 'Department', 'Trace'];
export const BEAT_DUR = [6, 7, 7, 7, 8, 6.5, 6, 9, 7.5, 8];
export const BEAT_START = BEAT_DUR.reduce((acc, d, i) => (acc.push(i === 0 ? SCENES.s03.start : acc[i - 1] + BEAT_DUR[i - 1]), acc), []);

/* ------------------------------------------------------------------ scenario 4, live
   The run was recorded once (tools/scenario-live.mjs): its terminal lines, the card counts and the worker's deaths all carry the moment they happened,
   in seconds since the command started ("capture time"). The video plays that run in real time, from the moment its first line appeared. */
export const S4 = {
  /** video time at which capture time `c0` is shown */
  v0: SCENES.s04.start + 8.5,
  c0: 2.4,
  /** the wait for the platform-wide checks was 15 s of silence: it is played five times faster */
  waitFrom: 33.5,
  waitTo: 48.9,
  waitSpeed: 5,
  /** when the card worker's container died (Docker's events), in capture time */
  kills: [10.1, 18.9, 22.8],
  /** when the release started and finished */
  release: 8.3,
  finish: 32.3,
};
/** capture time (s) -> video time (s) */
export const capToVideo = (c) => {
  if (c <= S4.waitFrom) return S4.v0 + (c - S4.c0);
  const afterWait = S4.v0 + (S4.waitFrom - S4.c0) + (S4.waitTo - S4.waitFrom) / S4.waitSpeed;
  if (c <= S4.waitTo) return S4.v0 + (S4.waitFrom - S4.c0) + (c - S4.waitFrom) / S4.waitSpeed;
  return afterWait + (c - S4.waitTo);
};

/* ------------------------------------------------------------------ the voice-over
   Each cue is one clip of speech, generated on its own so that it lands on its picture. `at` is where the clip starts; `slot` is the longest it may run
   before it collides with the next picture. Written for ~2.5 words a second. Numbers are spelled out, names have a phonetic form in `say`. */
const b = (i, offset = 0.5) => +(BEAT_START[i] + offset).toFixed(2);
export const CUES = [
  { id: 'S01', at: 0.8, slot: 8.7, text: 'ParikshaHub: the platform behind a nine-lakh-candidate recruitment exam. How it\u2019s built. One candidate\u2019s journey. Then we break it.', say: 'Pareeksha Hub: the platform behind a nine-lakh-candidate recruitment exam. How it\u2019s built. One candidate\u2019s journey. Then we break it.' },

  { id: 'S02.1', at: 9.8, slot: 4.4, text: 'Thirteen services behind one front door. Each owns its database.' },
  { id: 'S02.2', at: 14.6, slot: 4.3, text: 'They never touch each other\u2019s data. They only announce events.' },
  { id: 'S02.3', at: 19.0, slot: 5.0, text: 'A record and its announcement are saved together, so they never disagree.' },
  { id: 'S02.4', at: 24.2, slot: 4.8, text: 'If the same message arrives twice, it is acted on once.' },
  { id: 'S02.5', at: 29.5, slot: 7.5, text: 'Slow work runs in the background: retried, then set aside after eight tries. Urgent cards go first.' },

  { id: 'S03.01', at: b(0), slot: 5.8, text: 'A candidate applies. The application and its announcement are saved together.' },
  { id: 'S03.02', at: b(1), slot: 6.3, text: 'He pays at the bank. A repeated callback still means one charge.' },
  { id: 'S03.03', at: b(2), slot: 6.8, text: 'Seat allocation is repeatable. Recompute it, and the results match.' },
  { id: 'S03.04', at: b(3), slot: 6.4, text: 'Replacement cards go first. A replaced card stops verifying at once.' },
  { id: 'S03.05', at: b(4), slot: 7.3, text: 'At the gate, a tablet scans the QR code. The answer never depends on other services.' },
  { id: 'S03.06', at: b(5), slot: 6.3, text: 'Thirty hubs upload sheets. Interrupted uploads resume; duplicates are ignored.' },
  { id: 'S03.07', at: b(6), slot: 7.4, text: 'Marks are normalised across shifts, then sealed until the announced minute.' },
  { id: 'S03.08', at: b(7, 3.0), slot: 5.9, text: 'At the announced minute, the seal opens for everyone at once. Rank twenty-seven. Selected.' },
  { id: 'S03.09', at: b(8), slot: 7.4, text: 'The department receives a signed notification: delivered once, acknowledged, and any correction is a numbered revision.' },
  { id: 'S03.10', at: b(9), slot: 7.4, text: 'One timeline for the candidate, and every request can be followed across all services.' },

  { id: 'S04.1', at: 111.6, slot: 7.4, text: 'Now we break it. Scenario four: issue six thousand admit cards, and kill the worker three times.' },
  { id: 'S04.k1', at: +(capToVideo(S4.kills[0]) - 0.7).toFixed(2), slot: 3.6, text: 'Kill one: right after the run is planned.' },
  { id: 'S04.k2', at: +(capToVideo(S4.kills[1]) - 0.8).toFixed(2), slot: 3.6, text: 'Kill two: after a batch is saved.' },
  { id: 'S04.k3', at: +(capToVideo(S4.kills[2]) - 0.8).toFixed(2), slot: 3.6, text: 'Kill three: in the middle of a batch.' },
  { id: 'S04.run', at: +(capToVideo(S4.kills[2]) + 3.0).toFixed(2), slot: 4.6, text: 'Each time, the worker restarts and the work carries on.' },
  { id: 'S04.done', at: +(capToVideo(S4.finish) + 0.8).toFixed(2), slot: 5.7, text: 'Six thousand of six thousand. One card each: no gaps, no duplicates.' },
  { id: 'S04.inv', at: +(capToVideo(S4.finish) + 6.6).toFixed(2), slot: 6.2, text: 'Then all eighty platform checks run against the live system. Every one holds.' },

  { id: 'S05', at: 167.4, slot: 8.4, text: 'Ten invariants. Twenty-two scenarios. One command runs them all. Nothing lost, nothing counted twice.' },
];

/** the words of one cue as they should be sent to the voice generator */
export const spoken = (cue) => cue.say ?? cue.text;
