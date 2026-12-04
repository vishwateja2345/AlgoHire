import { DISTRICTS } from '@ph/contracts';
import type { CandidateRecord } from '@ph/contracts';
import { Rng, hash32, uuidv5 } from '@ph/kernel';
import { rollNoOf } from './rolls';
import { POST_IDS, WAIVER_CATEGORIES } from './profile';
import type { Category, FullProfile } from './profile';

/**
 * Deterministic synthetic applicants for demos, scenario runs and load tests.
 * Everything about candidate #i (except its id, which only depends on the exam) is a pure function of (seed, i, rates):
 * the same inputs always give the same people, a different seed gives different people, and a crashed seeding run that is
 * repeated produces exactly the data an uninterrupted run would have.
 */

export interface AvatarRef {
  key: string;
  sha256: string;
}

export interface SeedSpec {
  examId: string;
  seed: string;
  needsRate: number;
  waiverRate: number;
  /** district codes the preferences are drawn from (default: all 30) */
  districts: string[];
  /** submittedAt is spread over this window (exam application window) */
  window: { startMs: number; endMs: number };
  /** the pre-generated avatar photos (32) */
  avatars: AvatarRef[];
}

export interface SeededApplicant {
  index: number;
  candidateId: string;
  rollSeq: number;
  rollNo: string;
  profile: FullProfile;
  submittedAt: string;
  photo: { key: string; version: 1; sha256: string };
  waived: boolean;
}

const GIVEN_A = ['Ra', 'Su', 'Ve', 'Ma', 'Ka', 'La', 'Sri', 'Pra', 'Ni', 'Ar', 'Hi', 'Sa', 'Ge', 'Bha', 'Ku', 'Dha', 'Ja', 'Vi', 'Mu', 'Na', 'Pa', 'Ta', 'De', 'Go', 'Ke', 'Se', 'Sha', 'Ish', 'Um', 'An'];
const GIVEN_B = ['vi', 'ma', 'ni', 'ka', 'la', 'ra', 'ta', 'ya', 'na', 'shi', 'ti', 'ri', 'ja', 'sha', 'nu', 'di', 'ku', 'su', 've', 'dha'];
const GIVEN_C = ['n', 'sh', 'ya', 'ni', 'th', 'ta', 'ka', 'la', 'mi', 'ju', 'ra', 'dhar', 'kar', 'esh', 'ndra', 'nath', 'tha', 'nya', 'vathi', 'kumar', 'rani', 'devi', 'kanth', 'teja', 'priya', 'sri'];
const SURNAME_A = ['Re', 'Na', 'Ch', 'Ra', 'Pa', 'Ma', 'Sa', 'Ga', 'Ba', 'Ye', 'Ko', 'Va', 'Gu', 'Ta', 'Du', 'Po', 'Bo', 'Pu', 'Ve', 'Mu', 'Ka', 'Je'];
const SURNAME_B = ['ddy', 'idu', 'ndy', 'ju', 'lu', 'mi', 'nti', 'nam', 'ni', 'ya', 'ri', 'ddi', 'tti', 'rthy', 'swamy', 'lingam', 'sekhar', 'charyulu', 'murthy', 'rao', 'shetty', 'kumar', 'varma', 'raju'];

const CATEGORY_CUTS: Array<[number, Category]> = [
  [0.4, 'GEN'],
  [0.7, 'OBC'],
  [0.85, 'SC'],
  [0.9, 'ST'],
  [1, 'EWS'],
];

const DOB_START_MS = Date.UTC(1995, 0, 1);
const DOB_DAYS = 4018; // 1995-01-01 .. 2005-12-31 inclusive
const DAY_MS = 86_400_000;
const HOME_CLUSTER = 5; // "home" districts: the allowed district at a random position and the four after it
const HOME_SHARE = 0.7;

export const AVATAR_COUNT = 32;
export const avatarKey = (n: number): string => `seed/avatar-${n}.png`;

/** The candidate id of seeded applicant #index. Only depends on the exam, so a runner can compute any seeded candidate's id. */
export const candidateIdOf = (examId: string, index: number): string => uuidv5(`${examId}:cand:${index}`);

/** murmur3 finalizer: a bijection on 32 bits, so distinct indices never share a random stream start. */
function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function rngFor(seed: string, index: number): Rng {
  return new Rng(fmix32((hash32(seed) ^ fmix32(Math.imul(index + 1, 0x9e3779b1) >>> 0)) >>> 0));
}

const pickOf = <T>(rng: Rng, xs: readonly T[]): T => xs[rng.int(0, xs.length - 1)]!;

function makeName(rng: Rng): string {
  const given = pickOf(rng, GIVEN_A) + (rng.chance(0.5) ? pickOf(rng, GIVEN_B) : '') + pickOf(rng, GIVEN_C);
  const surname = pickOf(rng, SURNAME_A) + pickOf(rng, SURNAME_B);
  return `${given} ${surname}`;
}

/** Draws from `pool`; when the draw is taken already, probes forward (wrapping) to the next free element. */
function pickFree(rng: Rng, pool: readonly string[], taken: readonly string[]): string | null {
  const start = rng.int(0, pool.length - 1);
  for (let i = 0; i < pool.length; i++) {
    const v = pool[(start + i) % pool.length]!;
    if (!taken.includes(v)) return v;
  }
  return null;
}

function makeDistrictPrefs(rng: Rng, allowed: readonly string[]): string[] {
  const want = Math.min(3, allowed.length);
  const home = rng.int(0, allowed.length - 1);
  const cluster = Array.from({ length: Math.min(HOME_CLUSTER, allowed.length) }, (_, i) => allowed[(home + i) % allowed.length]!);
  const prefs: string[] = [];
  while (prefs.length < want) {
    const fromHome = rng.next() < HOME_SHARE;
    const pick = (fromHome ? pickFree(rng, cluster, prefs) : null) ?? pickFree(rng, allowed, prefs);
    prefs.push(pick!);
  }
  return prefs;
}

function makePostPrefs(rng: Rng): string[] {
  const r = rng.next();
  const want = r < 0.5 ? 1 : r < 0.85 ? 2 : 3;
  const prefs: string[] = [];
  while (prefs.length < want) prefs.push(pickFree(rng, POST_IDS, prefs)!);
  return prefs;
}

export function generateApplicant(spec: SeedSpec, index: number): SeededApplicant {
  const rng = rngFor(spec.seed, index);
  const name = makeName(rng);
  const dob = new Date(DOB_START_MS + rng.int(0, DOB_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  // +91 followed by a number starting with 5: mobile numbers in India start with 6-9, so these can never reach a real person
  const phone = `+915${String(rng.int(0, 999_999_999)).padStart(9, '0')}`;
  const c = rng.next();
  const category = CATEGORY_CUTS.find(([cut]) => c < cut)![1];

  const needy = rng.next() < spec.needsRate;
  let scribe = false;
  let groundFloor = false;
  if (needy) {
    scribe = rng.next() < 0.3;
    groundFloor = scribe ? rng.next() < 0.5 : true; // every needy candidate needs at least one accommodation
  }

  const districtPrefs = makeDistrictPrefs(rng, spec.districts);
  const postPrefs = makePostPrefs(rng);
  const lo = Math.min(spec.window.startMs, spec.window.endMs);
  const hi = Math.max(spec.window.startMs, spec.window.endMs);
  const submittedAt = new Date(Math.floor(lo + rng.next() * (hi - lo))).toISOString();
  const avatar = spec.avatars[rng.int(0, spec.avatars.length - 1)]!;

  const waived = rng.next() < spec.waiverRate;
  const waiverClaim = waived ? { category: pickOf(rng, WAIVER_CATEGORIES), certificateNo: `CERT-${String(rng.int(0, 999_999)).padStart(6, '0')}` } : null;

  const rollSeq = index + 1;
  return {
    index,
    candidateId: candidateIdOf(spec.examId, index),
    rollSeq,
    rollNo: rollNoOf(rollSeq),
    profile: { name, dob, phone, email: `cand${index}@example.test`, category, needs: { groundFloor, scribe }, districtPrefs, postPrefs, waiverClaim },
    submittedAt,
    photo: { key: avatar.key, version: 1, sha256: avatar.sha256 },
    waived,
  };
}

export function generateChunk(spec: SeedSpec, startIndex: number, count: number): SeededApplicant[] {
  const out: SeededApplicant[] = new Array(count);
  for (let i = 0; i < count; i++) out[i] = generateApplicant(spec, startIndex + i);
  return out;
}

/** The shape every downstream service receives in `application.completed`. */
export function toCandidateRecord(a: SeededApplicant): CandidateRecord {
  const p = a.profile;
  return {
    candidateId: a.candidateId,
    rollNo: a.rollNo,
    name: p.name,
    dob: p.dob,
    phone: p.phone,
    email: p.email,
    category: p.category,
    needs: p.needs,
    districtPrefs: p.districtPrefs,
    postPrefs: p.postPrefs,
    submittedAt: a.submittedAt,
    photo: a.photo,
    waived: a.waived,
  };
}

export const ALL_DISTRICT_CODES: string[] = DISTRICTS.map((d) => d.code);
