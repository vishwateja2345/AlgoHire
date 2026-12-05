/* b05 · Check-in: the moments of the picture, each on the word of the recording that names it (voice.js), and the sound that goes with them. Absolute video times; scenes/beats/b05.js draws
   the same moments. The voice says "A tablet scans the QR code at the gate. It never waits on other services." The clip of the tablet is played at x1 around the scan (the scan is the point),
   so the verdict lands where the clip puts it, offset to the end of "gate"; the tap on "Scan with camera" falls on "scans" and the camera opens on "QR" without any help. Data only (no DOM). */
import { when, whenEnd } from '../voice.js';

const ID = 'S03.05';

/** seconds of the recorded clip (checkin-desk) where its events happen; from `scroll` the page scrolls back to its top, where the live count is, and is then at rest from `rest` */
export const FOOT = { tap: 2.53, camera: 3.15, read: 4.13, verdict: 4.21, scroll: 7.44, rest: 8.99 };

export const K = {
  verdict: whenEnd(ID, 'gate'), // "...at the gate": ADMIT lands and the count goes from 12 to 13
  qr: when(ID, 'QR'), // "QR code": the code is outlined in the camera
  other: when(ID, 'other'), // "other services": the path to them is drawn, and not taken
  services: when(ID, 'services'), // ...and they are not asked
  scroll: whenEnd(ID, 'services'), // the voice is done: the real page scrolls back to its live count
};
K.tap = K.verdict - (FOOT.verdict - FOOT.tap); // the tap on "Scan with camera" (on "scans")
K.camera = K.verdict - (FOOT.verdict - FOOT.camera); // the camera opens (on "QR")
K.read = K.verdict - (FOOT.verdict - FOOT.read); // the code is read
K.rest = K.scroll + (FOOT.rest - FOOT.scroll); // the page is at the top, at rest
K.totals = K.scroll + 0.35; // the exam-day totals count up as the page scrolls

export const sfx = [
  { t: K.tap, kind: 'click', gain: 0.65 },
  { t: K.read, kind: 'scan', gain: 0.9 },
  { t: K.verdict, kind: 'ding', gain: 0.75 },
  { t: K.services, kind: 'pop', gain: 0.5, pan: 0.2 },
  { t: K.totals, kind: 'count', gain: 0.55, pan: 0.3 },
];
