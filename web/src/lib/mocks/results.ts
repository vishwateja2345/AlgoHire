/* Result day as the public sees it: the gate, lookups, notices, statistics and QR verification.
   Every candidate's marks come from one small population model (a bounded beta distribution fitted to the shift statistics), so a
   rank, a percentile, the histogram and the cut-offs always agree with one another. The wire shapes follow services/lookup. */
import { DEPARTMENT_NAMES } from '../reference';
import { DAY, HOUR, PUBLIC, bad, between, err, hex, ist, iso, mockNow, pickFrom, reg, rng, scn } from './core';
import { W } from './state';
import { DEFAULT_EXAM, ME, SHIFT_DEFS, T0, centres, person } from './world';

/* ------------------------------------------------------------------ the gate */
const dayIst = (ms: number): string => new Date(ms + 5.5 * HOUR).toISOString().slice(0, 10);
export const PUBLISHED_REV1 = ist(dayIst(T0), '11:00') - DAY;
export const PUBLISHED_REV2 = T0 - 2 * HOUR;

// `?publishin=25` makes the "announced" scenario go live in 25 seconds (reviews, screenshots, the demo video)
const quick = Number(new URLSearchParams(location.search).get('publishin'));
if (Number.isFinite(quick) && quick > 0) W.publishAt = Date.now() + quick * 1000;
// `?skew=4` makes the lookup lag the status by 4 seconds: the gate already says LIVE, the lookup still answers 425 (a replica a beat behind)
const SKEW_MS = Math.max(0, Number(new URLSearchParams(location.search).get('skew')) || 0) * 1000;

export interface Gate {
  state: 'NOT_ANNOUNCED' | 'ANNOUNCED' | 'LIVE';
  publishAt?: string;
  revision?: number;
  publishedAt?: string;
}
export function gate(): Gate {
  const now = mockNow();
  switch (scn.results) {
    case 'not':
      return { state: 'NOT_ANNOUNCED' };
    case 'announced':
      if (now >= W.publishAt) return { state: 'LIVE', revision: 1, publishAt: iso(W.publishAt), publishedAt: iso(W.publishAt) };
      return { state: 'ANNOUNCED', publishAt: iso(W.publishAt) };
    case 'live':
      return { state: 'LIVE', revision: 1, publishAt: iso(PUBLISHED_REV1), publishedAt: iso(PUBLISHED_REV1) };
    default:
      return { state: 'LIVE', revision: 2, publishAt: iso(PUBLISHED_REV1), publishedAt: iso(PUBLISHED_REV2) };
  }
}
export const publishedAtOf = (rev: number): number => (rev === 1 ? (scn.results === 'announced' ? W.publishAt : PUBLISHED_REV1) : PUBLISHED_REV2);

reg('GET', '/api/v1/exams/:examId/results/status', PUBLIC, () => gate());

/** Not live yet: 425 with the announced minute and nothing else (exactly what the lookup service sends). */
function requireLive(): Gate {
  const g = gate();
  const lagging = scn.results === 'announced' && mockNow() < W.publishAt + SKEW_MS;
  if (g.state !== 'LIVE' || lagging) throw err(425, 'NOT_YET_PUBLISHED', 'Results have not been published yet.', { publishAt: g.publishAt ?? iso(W.publishAt) });
  return g;
}

/* ------------------------------------------------------------------ the population: three shifts, two revisions */
export const POPULATION = 874_215;
const SHIFT_N: Record<number, number> = { 1: 301_480, 2: 297_226, 3: 275_509 };

interface Spec {
  rev: 1 | 2;
  keyVersion: number;
  specVersion: number;
  /** RAW marks per shift, in marks */
  shifts: Record<number, { mean: number; sd: number }>;
  overall: { mean: number; sd: number };
}
function makeSpec(rev: 1 | 2, keyVersion: number, specVersion: number, shifts: Spec['shifts']): Spec {
  let mean = 0;
  for (const s of [1, 2, 3]) mean += (SHIFT_N[s]! * shifts[s]!.mean) / POPULATION;
  let v = 0;
  for (const s of [1, 2, 3]) v += (SHIFT_N[s]! * (shifts[s]!.sd ** 2 + (shifts[s]!.mean - mean) ** 2)) / POPULATION;
  return { rev, keyVersion, specVersion, shifts, overall: { mean, sd: Math.sqrt(v) } };
}
const SPECS: Record<1 | 2, Spec> = {
  1: makeSpec(1, 2, 1, { 1: { mean: 78.1, sd: 21.6 }, 2: { mean: 75.12, sd: 21.1 }, 3: { mean: 76.05, sd: 21.5 } }),
  // the correction: shift 2's key moved (Q17, Q88, Q103), so its raw marks rose a little and its normalisation was recomputed
  2: makeSpec(2, 3, 2, { 1: { mean: 78.1, sd: 21.6 }, 2: { mean: 75.47, sd: 21.04 }, 3: { mean: 76.05, sd: 21.5 } }),
};

const normX100 = (rawX100: number, shift: number, sp: Spec): number => {
  const s = sp.shifts[shift]!;
  return Math.floor(100 * (((rawX100 / 100 - s.mean) / s.sd) * sp.overall.sd + sp.overall.mean) + 0.5);
};

/** bounded beta on [LO, HI] with the spec's overall mean and SD: survival function by a cumulative table */
const LO = -10;
const HI = 152;
interface Dist {
  S: (x: number) => number;
  inv: (s: number) => number;
}
const dists = new Map<number, Dist>();
function distFor(sp: Spec): Dist {
  const hit = dists.get(sp.rev);
  if (hit) return hit;
  const m = (sp.overall.mean - LO) / (HI - LO);
  const v = (sp.overall.sd / (HI - LO)) ** 2;
  const k = (m * (1 - m)) / v - 1;
  const a = m * k;
  const b = (1 - m) * k;
  const steps = 20_000;
  const cum = new Float64Array(steps + 1);
  let t = 0;
  for (let i = 0; i < steps; i++) {
    const u = (i + 0.5) / steps;
    t += u ** (a - 1) * (1 - u) ** (b - 1);
    cum[i + 1] = t;
  }
  const S = (x: number): number => {
    const u = Math.min(1, Math.max(0, (x - LO) / (HI - LO))) * steps;
    const i = Math.min(steps - 1, Math.floor(u));
    return 1 - (cum[i]! + (cum[i + 1]! - cum[i]!) * (u - i)) / t;
  };
  const inv = (s: number): number => {
    let lo = LO;
    let hi = HI;
    for (let i = 0; i < 48; i++) {
      const mid = (lo + hi) / 2;
      if (S(mid) > s) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  const d = { S, inv };
  dists.set(sp.rev, d);
  return d;
}
const rankOf = (n100: number, rev: 1 | 2): number => Math.max(1, 1 + Math.round(POPULATION * distFor(SPECS[rev]).S(n100 / 100)));
const marksAtRank = (rank: number, rev: 1 | 2): number => Math.round(100 * distFor(SPECS[rev]).inv((rank - 0.5) / POPULATION));

/* ------------------------------------------------------------------ candidates */
interface Marked {
  /** what the candidate marked on the three questions the correction touched */
  q17: string;
  q88: string;
  q103: string;
}
interface Cand {
  roll: string;
  dob: string;
  name: string;
  shift: 1 | 2 | 3;
  c: number;
  w: number;
  b: number;
  marked: Marked;
  post: string;
  /** the candidate has no result in the published revision (RESULT_NOT_FOUND) */
  noResult?: boolean;
  /** the correction did not touch this row: it is carried into revision 2 unchanged, with no per-candidate diff (`change: null`) */
  carry?: boolean;
  /** pinned cut-off of the candidate's post, relative to the candidate's own rank: [revision 1, revision 2] places inside (+) or outside (−) */
  edge?: [number, number];
}
const MARKED_NONE: Marked = { q17: 'A', q88: 'D', q103: 'A' };

/** the demo candidate and companions that make every state of the result page reachable */
const SAMPLES: Cand[] = [
  { roll: ME.rollNo, dob: ME.dob, name: ME.name, shift: 2, c: 129, w: 9, b: 12, marked: { q17: 'C', q88: '-', q103: 'C' }, post: 'dept-04-P1', edge: [420, 1040] },
  { roll: 'SG26000456', dob: '1998-07-22', name: 'Ananya Reddy Pothula', shift: 1, c: 121, w: 17, b: 12, marked: MARKED_NONE, post: 'dept-07-P2', carry: true },
  { roll: 'SG26000501', dob: '1999-11-03', name: 'Harsha Vardhan Nalluri', shift: 2, c: 124, w: 11, b: 15, marked: { q17: 'C', q88: 'A', q103: 'C' }, post: 'dept-12-P2', edge: [-190, 640] },
  { roll: 'SG26000777', dob: '1997-01-30', name: 'Keerthi Priya Chinta', shift: 2, c: 128, w: 8, b: 14, marked: { q17: 'A', q88: 'D', q103: 'A' }, post: 'dept-09-P1', edge: [75, -110] },
  { roll: 'SG26000999', dob: '2001-05-09', name: 'Manoj Kumar Tadepalli', shift: 3, c: 100, w: 20, b: 30, marked: MARKED_NONE, post: 'dept-20-P1', noResult: true },
];

/** any other roll number SG26xxxxxx is a deterministic synthetic candidate */
function syntheticCand(i: number): Cand {
  const p = person(i);
  const r = rng(`marks:${p.rollNo}`);
  const shift = (1 + (i % 3)) as 1 | 2 | 3;
  const c = between(r, 55, 138);
  const w = between(r, 4, Math.min(45, 150 - c - 3));
  const marked: Marked = { q17: pickFrom(r, ['B', 'C', 'A', 'D', '-', '-']), q88: pickFrom(r, ['D', '-', 'A', 'A']), q103: pickFrom(r, ['A', 'C', 'B', 'D', '-']) };
  return { roll: p.rollNo, dob: p.dob, name: p.name, shift, c, w, b: 150 - c - w, marked, post: POSTS[between(r, 0, POSTS.length - 1)]!.postId };
}

interface Reason {
  q: number;
  kind: 'ANSWER_CHANGED' | 'ALTERNATE_ACCEPTED' | 'DROPPED';
  before: string;
  after: string;
  yourAnswer: string;
  deltaX100: number;
}
/** What the revised key of shift 2 (Q17 B→C, Q88 dropped, Q103 A→AC) does to one candidate: counts and per-question reasons. */
function keyEffect(m: Marked): { reasons: Reason[]; dC: number; dW: number; dB: number; dBonus: number } {
  const reasons: Reason[] = [];
  let dC = 0;
  let dW = 0;
  let dB = 0;
  let dBonus = 0;
  if (m.q17 === 'B') {
    reasons.push({ q: 17, kind: 'ANSWER_CHANGED', before: 'B', after: 'C', yourAnswer: 'B', deltaX100: -125 });
    dC -= 1;
    dW += 1;
  } else if (m.q17 === 'C') {
    reasons.push({ q: 17, kind: 'ANSWER_CHANGED', before: 'B', after: 'C', yourAnswer: 'C', deltaX100: 125 });
    dC += 1;
    dW -= 1;
  }
  dBonus += 1; // Q88 is dropped for everybody
  if (m.q88 === 'D') dC -= 1; // it was correct, now it is a credit: same marks, moved line
  else if (m.q88 === '-') {
    reasons.push({ q: 88, kind: 'DROPPED', before: 'D', after: '!', yourAnswer: '-', deltaX100: 100 });
    dB -= 1;
  } else {
    reasons.push({ q: 88, kind: 'DROPPED', before: 'D', after: '!', yourAnswer: m.q88, deltaX100: 125 });
    dW -= 1;
  }
  if (m.q103 === 'C') {
    reasons.push({ q: 103, kind: 'ALTERNATE_ACCEPTED', before: 'A', after: 'AC', yourAnswer: 'C', deltaX100: 125 });
    dC += 1;
    dW -= 1;
  }
  return { reasons, dC, dW, dB, dBonus };
}

interface Standing {
  correct: number;
  wrong: number;
  blank: number;
  bonus: number;
  rawX100: number;
  normalisedX100: number;
  rank: number;
}
function standing(c: Cand, rev: 1 | 2): Standing {
  let { c: correct, w: wrong, b: blank } = c;
  let bonus = 0;
  if (rev === 2 && c.shift === 2) {
    const e = keyEffect(c.marked);
    correct += e.dC;
    wrong += e.dW;
    blank += e.dB;
    bonus += e.dBonus;
  }
  const rawX100 = (correct + bonus) * 100 - wrong * 25;
  const normalisedX100 = normX100(rawX100, c.shift, SPECS[rev]);
  return { correct, wrong, blank, bonus, rawX100, normalisedX100, rank: rankOf(normalisedX100, rev) };
}

/* ------------------------------------------------------------------ posts and cut-offs */
const pad2 = (n: number): string => String(n).padStart(2, '0');
const POSTS = DEPARTMENT_NAMES.flatMap((name, i) =>
  [1, 2].map((k) => ({ deptId: `dept-${pad2(i + 1)}`, postId: `dept-${pad2(i + 1)}-P${k}`, postTitle: `${name} · Post ${k}` })),
);
const VACANCIES: Record<string, number> = (() => {
  const raw = POSTS.map((p) => 20 + Math.floor(rng(`vac:${p.postId}`)() * 41));
  const sum = raw.reduce((a, b) => a + b, 0);
  const scaled = raw.map((v) => Math.max(10, Math.round((v * 3200) / sum)));
  scaled[0] = scaled[0]! + (3200 - scaled.reduce((a, b) => a + b, 0));
  return Object.fromEntries(POSTS.map((p, i) => [p.postId, scaled[i]!]));
})();

interface WireCutoff {
  deptId: string;
  postId: string;
  postTitle: string;
  selected: number;
  lastSelectedRank: number;
  lastSelectedNormalisedX100: number;
}
const cutoffCache = new Map<number, Map<string, WireCutoff>>();
function cutoffs(rev: 1 | 2): Map<string, WireCutoff> {
  const hit = cutoffCache.get(rev);
  if (hit) return hit;
  const out = new Map<string, WireCutoff>();
  for (const p of POSTS) {
    const r = rng(`cut:${p.postId}`);
    const v = VACANCIES[p.postId]!;
    // popular posts close among the first few hundred ranks, unpopular ones deep into the list
    let rank = Math.round(Math.exp(Math.log(160) + r() * (Math.log(24_000) - Math.log(160))));
    rank = Math.max(Math.ceil(v * 1.05), Math.round(rank * (rev === 2 ? 1 + (rng(`cut2:${p.postId}`)() - 0.5) * 0.06 : 1)));
    out.set(p.postId, { ...p, selected: v, lastSelectedRank: rank, lastSelectedNormalisedX100: marksAtRank(rank, rev) });
  }
  for (const s of SAMPLES) {
    if (!s.edge) continue;
    const rank = Math.max(1, standing(s, rev).rank + s.edge[rev - 1]!);
    const p = POSTS.find((x) => x.postId === s.post)!;
    out.set(s.post, { ...p, selected: VACANCIES[s.post]!, lastSelectedRank: rank, lastSelectedNormalisedX100: marksAtRank(rank, rev) });
  }
  cutoffCache.set(rev, out);
  return out;
}
const selectionOf = (c: Cand, rev: 1 | 2, rank: number): { deptId: string; postId: string; postTitle: string } | null => {
  const co = cutoffs(rev).get(c.post);
  const p = POSTS.find((x) => x.postId === c.post);
  return co && p && rank <= co.lastSelectedRank ? { deptId: p.deptId, postId: p.postId, postTitle: p.postTitle } : null;
};

/* ------------------------------------------------------------------ the candidate's document */
const REASON_REV2 = 'Answer key corrected after expert review of shift 2 (Q17, Q88, Q103); shift 2 normalisation recomputed.';

function docOf(c: Cand, top: 1 | 2) {
  const at = (rev: 1 | 2) => iso(publishedAtOf(rev));
  const s1 = standing(c, 1);
  const sel1 = selectionOf(c, 1, s1.rank);
  const entry1 = { revision: 1, publishedAt: at(1), kind: 'INITIAL', reason: null as string | null, normalisedX100: s1.normalisedX100, rank: s1.rank, selection: sel1, change: null as unknown };
  const revisions: Array<typeof entry1> = [entry1];
  let cur = s1;
  let curSel = sel1;
  let explain: unknown = null;
  if (top === 2 && c.carry) {
    revisions.push({ revision: 2, publishedAt: at(2), kind: 'CORRECTION', reason: REASON_REV2, normalisedX100: s1.normalisedX100, rank: s1.rank, selection: sel1, change: null });
  } else if (top === 2) {
    const s2 = standing(c, 2);
    const sel2 = selectionOf(c, 2, s2.rank);
    revisions.push({
      revision: 2,
      publishedAt: at(2),
      kind: 'CORRECTION',
      reason: REASON_REV2,
      normalisedX100: s2.normalisedX100,
      rank: s2.rank,
      selection: sel2,
      change: { prevRevision: 1, prevRank: s1.rank, prevNormalisedX100: s1.normalisedX100, prevSelection: sel1 },
    });
    const p1 = SPECS[1];
    const p2 = SPECS[2];
    explain = {
      prev: { keyVersion: p1.keyVersion, specVersion: p1.specVersion, rawX100: s1.rawX100, normalisedX100: s1.normalisedX100 },
      rawDeltaX100: s2.rawX100 - s1.rawX100,
      normalisedDeltaX100: s2.normalisedX100 - s1.normalisedX100,
      reasons: c.shift === 2 ? keyEffect(c.marked).reasons : [],
      normalisation: {
        shift: c.shift,
        prevShiftMean: p1.shifts[c.shift]!.mean,
        prevShiftSd: p1.shifts[c.shift]!.sd,
        shiftMean: p2.shifts[c.shift]!.mean,
        shiftSd: p2.shifts[c.shift]!.sd,
        prevOverallMean: p1.overall.mean,
        prevOverallSd: p1.overall.sd,
        overallMean: p2.overall.mean,
        overallSd: p2.overall.sd,
      },
    };
    cur = s2;
    curSel = sel2;
  }
  const sp = SPECS[top];
  return {
    rollNo: c.roll,
    name: c.name,
    revision: top,
    publishedAt: at(top),
    kind: top === 2 ? 'CORRECTION' : 'INITIAL',
    keyVersion: sp.keyVersion,
    specVersion: sp.specVersion,
    marks: { rawX100: cur.rawX100, correct: cur.correct, wrong: cur.wrong, blank: cur.blank, normalisedX100: cur.normalisedX100, shift: c.shift },
    rank: cur.rank,
    selection: curSel,
    revisions,
    explain,
    sheet: { available: true },
  };
}

const topRevision = (): 1 | 2 => ((gate().revision ?? 1) >= 2 ? 2 : 1);
const byRoll = (roll: string): Cand | undefined => {
  const s = SAMPLES.find((x) => x.roll === roll);
  if (s) return s;
  const m = /^SG26(\d{6})$/.exec(roll);
  if (m && Number(m[1]) > 0) return syntheticCand(Number(m[1]));
  return undefined;
};

/** kept for the portal mocks: the document of the demo candidate (or of any roll) at the revision that is live now */
export function resultDocFor(roll: string, _name: string, isMe: boolean) {
  const c = isMe ? SAMPLES[0]! : (byRoll(roll) ?? syntheticCand(1));
  return docOf(c, topRevision());
}

/* ------------------------------------------------------------------ lookups */
const fails: number[] = [];
const MAGIC_LIMITED = 'SG26000429';

reg(
  'POST',
  '/api/v1/exams/:examId/results/lookup',
  PUBLIC,
  (c) => {
    const b = c.body as { rollNo?: unknown; dob?: unknown };
    const roll = String(b.rollNo ?? '').trim().toUpperCase();
    const dob = String(b.dob ?? '');
    if (!/^[A-Z0-9-]{3,24}$/.test(roll)) throw bad('rollNo: Roll number, e.g. SG26000001 (case-insensitive)');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(Date.parse(dob))) throw bad('dob: Date of birth, YYYY-MM-DD');
    const g = requireLive();
    const now = Date.now();
    while (fails.length && now - fails[0]! > 60_000) fails.shift();
    if (roll === MAGIC_LIMITED || fails.length >= 5) throw err(429, 'RATE_LIMITED', 'Too many attempts. Please wait a minute and try again.');
    const cand = byRoll(roll);
    if (!cand || cand.dob !== dob) {
      fails.push(now);
      throw err(404, 'NOT_FOUND', 'No matching candidate. Check the roll number and date of birth.');
    }
    if (cand.noResult) throw err(404, 'RESULT_NOT_FOUND', 'No result is recorded for this roll number.');
    return docOf(cand, (g.revision ?? 1) >= 2 ? 2 : 1);
  },
  { delay: 420 },
);

reg('GET', '/api/v1/exams/:examId/results/me', ['candidate'], () => {
  requireLive();
  return docOf(SAMPLES[0]!, topRevision());
});

/* ------------------------------------------------------------------ notice board */
reg('GET', '/api/v1/exams/:examId/results/notifications', PUBLIC, () => {
  const g = gate();
  if (g.state !== 'LIVE') return { items: [] };
  const item = (rev: 1 | 2) => ({
    revision: rev,
    kind: rev === 1 ? 'INITIAL' : 'CORRECTION',
    publishedAt: iso(publishedAtOf(rev)),
    publishAt: iso(publishedAtOf(rev)),
    reason: rev === 1 ? null : REASON_REV2,
    changedCount: rev === 1 ? null : 412_906,
    keyVersion: SPECS[rev].keyVersion,
    specVersion: SPECS[rev].specVersion,
    count: POPULATION,
  });
  return { items: (g.revision ?? 1) >= 2 ? [item(2), item(1)] : [item(1)] };
});

/* ------------------------------------------------------------------ statistics (hundredths of a mark, as the service sends them) */
const round4 = (x: number): number => Math.round(x * 1e4) / 1e4;
const moments = (meanMarks: number, sdMarks: number) => ({ mean: round4(meanMarks * 100), sd: round4(sdMarks * 100), meanMarks: Math.round(meanMarks * 100) / 100, sdMarks: Math.round(sdMarks * 100) / 100 });

function statsDoc(rev: 1 | 2) {
  const sp = SPECS[rev];
  const d = distFor(sp);
  const maxX100 = marksAtRank(1, rev);
  const minX100 = Math.round(100 * d.inv(1 - 0.5 / POPULATION));
  const first = Math.floor(minX100 / 500);
  const last = Math.floor(maxX100 / 500);
  const hist: Array<{ from: number; to: number; count: number }> = [];
  for (let b = first; b <= last; b++) {
    const hiEdge = b === last ? HI : (b + 1) * 5;
    const loEdge = b === first ? LO : b * 5;
    hist.push({ from: b * 500, to: (b + 1) * 500, count: Math.round(POPULATION * (d.S(loEdge) - d.S(hiEdge))) });
  }
  const total = hist.reduce((a, h) => a + h.count, 0);
  const biggest = hist.reduce((bi, h, i) => (h.count > hist[bi]!.count ? i : bi), 0);
  hist[biggest]!.count += POPULATION - total;
  return {
    revision: rev,
    publishedAt: iso(publishedAtOf(rev)),
    candidates: POPULATION,
    ...moments(sp.overall.mean, sp.overall.sd),
    max: maxX100,
    min: minX100,
    histogram: hist,
    shifts: [1, 2, 3].map((s) => ({ shift: s, n: SHIFT_N[s]!, ...moments(sp.shifts[s]!.mean, sp.shifts[s]!.sd) })),
    overall: moments(sp.overall.mean, sp.overall.sd),
    cutoffs: [...cutoffs(rev).values()].sort((a, b) => a.postId.localeCompare(b.postId)),
  };
}
reg('GET', '/api/v1/exams/:examId/results/stats', PUBLIC, () => {
  const g = requireLive();
  return statsDoc((g.revision ?? 1) >= 2 ? 2 : 1);
});

/* ------------------------------------------------------------------ admit-card verification (public, from the QR) */
export function cardToken(version: number): string {
  return `${hex(rng(`ctok:${version}`), 24)}.${hex(rng(`csig:${version}`), 14)}`;
}

function matchesDemoCard(token: string, version: number): boolean {
  const current = cardToken(version);
  const legacy = current.slice(0, 22) + current.slice(24);
  return token === current || token === legacy;
}

reg('GET', '/api/v1/verify/:token', PUBLIC, (c) => {
  const t = c.params.token!;
  const low = t.toLowerCase();
  const base = (cv: number, ci: number) => {
    const ce = centres()[ci]!;
    const sh = SHIFT_DEFS[1]!;
    return { cardVersion: cv, examName: DEFAULT_EXAM.name, centre: { name: ce.name, district: ce.district }, shift: { label: sh.label, date: sh.date, startTime: sh.startTime }, issuedAt: new Date(T0 - 2 * DAY).toISOString() };
  };
  const issuedVersion = Array.from({ length: W.cardVersion }, (_, index) => index + 1).find((v) => matchesDemoCard(t, v));
  let kind: string;
  if (low.startsWith('valid') || (W.stage === 'ready' && issuedVersion === W.cardVersion)) kind = 'VALID';
  else if (low.startsWith('replaced') || low.startsWith('seat') || (issuedVersion !== undefined && (issuedVersion < W.cardVersion || W.stage === 'replaced'))) kind = 'SEAT';
  else if (low.startsWith('photo')) kind = 'PHOTO';
  else if (low.startsWith('withdrawn')) kind = 'WITHDRAWN';
  else kind = 'UNKNOWN';
  if (kind === 'VALID') return { valid: true, status: 'VALID', ...base(W.cardVersion, 0 + W.centreIdx) };
  if (kind === 'UNKNOWN') return { valid: false, status: 'UNKNOWN' };
  if (kind === 'WITHDRAWN') return { valid: false, status: 'WITHDRAWN', ...base(1, 3), invalidatedAt: new Date(T0 - 6 * HOUR).toISOString(), reason: 'WITHDRAWN' };
  return { valid: false, status: 'SUPERSEDED', ...base(issuedVersion ?? 1, 3), invalidatedAt: new Date(T0 - 3 * HOUR).toISOString(), reason: kind === 'SEAT' ? 'SEAT_CHANGED' : 'PHOTO_UPDATED' };
});
