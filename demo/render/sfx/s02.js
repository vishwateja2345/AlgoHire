/* Scene 2, "How it is built": the moments of the scene and their sound.
   `K` holds the moments in video seconds. The picture follows the recorded voice: every moment is the time at which the recording says the word that names the thing
   (voice.js: when / lineStart / lineEnd, measured from the recording), so a re-recorded or re-timed line re-times the picture and the sound together.
   scenes/s02.js draws the moments and the cues below land on the same frames.
   The lines: S02.1 "Multiple services, one front door. Each owns its database."  S02.2 "They never touch each other's data. They only announce events."
   S02.3 "A record and its announcement are saved together, so they never disagree."  S02.4 "If a message arrives twice, it's acted on once."
   S02.5 "Slow work runs in the background, retried, then set aside after the retry limit." */
import { SCENES } from '../cues.js';
import { lineEnd, lineStart, when } from '../voice.js';

const T0 = SCENES.s02.start;
const say = (id) => (word, nth = 0) => when(id, word, nth);
const a = say('S02.1');
const b = say('S02.2');
const c = say('S02.3');
const d = say('S02.4');
const e = say('S02.5');

export const K = {
  /* 1. services, one front door, a database each */
  door: T0 - 0.2, // the door starts to land, under the scan line that opens the scene
  card: lineStart('S02.1') - 0.1, // the first card pops, then one every 50 ms ("Multiple")
  count: a('services') + 0.25, // the count reaches 13 as "services" is said
  doorLit: a('one') - 0.05, // "one front door": the door lights from the left ...
  doorRing: a('front'), // ... and is outlined
  db: a('owns') - 0.05, // "Each owns its database": the cylinders pop, one every 45 ms
  dbTag: a('database'), // ... and one is named
  dbTagEnd: lineEnd('S02.1'),
  /* 2. walls between the databases; one shared rail of announcements */
  wall: lineEnd('S02.1') + 0.1, // the partitions rise, up as "touch" is said
  lock: b('each'), // every database is locked, one every 40 ms: the last as "data" is said
  rail: b('they', 1), // the announcements rail is drawn
  send: b('announce'), // one announcement leaves "Applications" for three services
  land: [b('events'), b('events') + 0.2, b('events') + 0.6], // ... and is heard
  /* 3. a record and its announcement, saved together; the camera steps back for the close-ups */
  back: lineEnd('S02.2') + 0.35, // the skeleton steps back to the top of the frame
  panel1: lineStart('S02.3') - 0.4,
  rowA: c('record'),
  rowB: c('announcement'),
  bar: c('are'), // "One action": the two are grouped under a header ...
  brace: c('are') + 0.1, // ... and bracketed
  tickA: c('saved'),
  tickB: c('saved') + 0.1,
  saved: c('together'), // the verdict lands
  both: c('never'), // both rows turn together: both kept, or neither
  leave: c('disagree') - 0.1, // the saved announcement leaves Applications for Payments
  hear: c('disagree') + 0.52, // ... and arrives
  panel1End: lineEnd('S02.3') - 0.2,
  /* 4. the same announcement twice: acted on once */
  panel2: lineEnd('S02.3') - 0.1,
  header: lineEnd('S02.3') + 0.5, // the table of messages seen
  lane: lineEnd('S02.3') + 0.8,
  count0: lineEnd('S02.3') + 1.3, // the two counters appear: arrived, acted on
  pk1: d('message') - 0.2, // the message travels ...
  arrive1: d('arrives'), // ... and arrives
  pk2: d('twice') - 0.42,
  arrive2: d('twice'), // ... twice
  match: d('twice') + 0.25, // the two are seen to be the same
  acted: d('acted'), // the first is acted on
  stamp: d('on'), // the second is "Seen already: ignored"
  once: d('once'), // once
  panel2End: lineEnd('S02.4') - 0.15,
  /* 5. slow work in the background: retried, then set aside after the retry limit (the urgent lane belongs to beat 4, not here) */
  panel3: lineEnd('S02.4') - 0.25,
  bulk: lineEnd('S02.4') + 0.2, // the queue of waiting cards fills
  exit: [0, 0.8, 1.6, 2.4, 3.2].map((x) => +(e('runs') + x).toFixed(3)), // "runs": the queue is worked off, one card at a time
  track: e('background') + 0.1, // the retry track is drawn
  tries: e('retried'), // the job fails and waits, eight times
  tryStep: 0.26,
  tray: e('set'), // "set aside": the tray
  drop: e('limit'), // "the retry limit": the job lands in the tray
  lit: lineEnd('S02.5') + 0.05, // the line is said: everything lights, the whole system holds together
};

const T = (t, o) => ({ t: +t.toFixed(3), ...o });
export const sfx = [
  /* the front door lands on the scan line's own thud (transitions.js); the cards and their count follow */
  T(K.card, { kind: 'count', gain: 0.4 }),
  T(K.card, { kind: 'pop', gain: 0.4, pan: -0.6 }),
  T(K.card + 0.3, { kind: 'pop', gain: 0.35, pan: -0.1 }),
  T(K.card + 0.6, { kind: 'pop', gain: 0.35, pan: 0.5 }),
  T(K.doorLit, { kind: 'whoosh', dir: 'lr', gain: 0.3 }),
  T(K.db, { kind: 'pop', gain: 0.35, pan: -0.3 }),
  T(K.db + 0.3, { kind: 'pop', gain: 0.35, pan: 0.4 }),
  T(K.dbTag, { kind: 'pop', gain: 0.45 }),
  /* walls, locks, the rail and what travels on it */
  T(K.wall + 0.35, { kind: 'thud', gain: 0.4, pan: -0.3 }),
  T(K.wall + 0.8, { kind: 'thud', gain: 0.3, pan: 0.3 }),
  T(K.lock, { kind: 'count', gain: 0.3 }),
  T(K.rail, { kind: 'whoosh', dir: 'lr', gain: 0.35 }),
  T(K.land[0], { kind: 'blip', gain: 0.5, pan: -0.2 }),
  T(K.land[1], { kind: 'blip', gain: 0.5, pan: 0.0 }),
  T(K.land[2], { kind: 'blip', gain: 0.5, pan: 0.6 }),
  /* the close-ups */
  T(K.back, { kind: 'whoosh', dir: 'down', gain: 0.3 }),
  T(K.rowA, { kind: 'pop', gain: 0.4, pan: -0.2 }),
  T(K.rowB, { kind: 'pop', gain: 0.4, pan: -0.2 }),
  T(K.brace + 0.15, { kind: 'tick', gain: 0.4, pan: 0.1 }),
  T(K.saved, { kind: 'lock', gain: 0.85 }),
  T(K.both, { kind: 'tick', gain: 0.4, pan: 0.1 }),
  T(K.leave, { kind: 'blip', gain: 0.4, pan: -0.3 }),
  T(K.hear, { kind: 'blip', gain: 0.45, pan: -0.1 }),
  T(K.header, { kind: 'paper', gain: 0.25 }),
  T(K.count0, { kind: 'pop', gain: 0.35, pan: 0.4 }),
  T(K.arrive1, { kind: 'blip', gain: 0.5, pan: -0.2 }),
  T(K.arrive2, { kind: 'blip', gain: 0.5, pan: -0.2 }),
  T(K.match, { kind: 'tick', gain: 0.3, pan: -0.2 }),
  T(K.acted, { kind: 'tick', gain: 0.5 }),
  T(K.stamp, { kind: 'deny', gain: 0.5, pan: 0.1 }),
  T(K.once, { kind: 'ding', gain: 0.35 }),
  /* background work */
  T(K.bulk, { kind: 'paper', gain: 0.3 }),
  ...Array.from({ length: 8 }, (_, k) => T(K.tries + k * K.tryStep, { kind: 'tick', gain: 0.45, pan: -0.4 + k * 0.12 })),
  T(K.tray, { kind: 'pop', gain: 0.4, pan: 0.5 }),
  T(K.drop, { kind: 'thud', gain: 0.7, pan: 0.4 }),
  T(K.lit, { kind: 'chime', gain: 0.4 }),
];
