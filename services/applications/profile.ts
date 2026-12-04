import { z } from 'zod';
import { DEPARTMENT_COUNT, DISTRICTS, POSTS_PER_DEPT, postId } from '@ph/contracts';
import { isCalendarDate } from './dates';

export const CATEGORIES = ['GEN', 'OBC', 'SC', 'ST', 'EWS'] as const;
export const WAIVER_CATEGORIES = ['BPL', 'PWD', 'EX_SERVICEMAN'] as const;
export type Category = (typeof CATEGORIES)[number];
export type WaiverCategory = (typeof WAIVER_CATEGORIES)[number];

export const DISTRICT_CODES: string[] = DISTRICTS.map((d) => d.code);
/** The 80 posts follow a fixed naming convention (dept-NN-P1 / P2), so they can be validated without asking the departments service. */
export const POST_IDS: string[] = Array.from({ length: DEPARTMENT_COUNT }, (_, d) => Array.from({ length: POSTS_PER_DEPT }, (_, k) => postId(d + 1, k + 1))).flat();

export const MAX_POST_PREFS = 10;
export const MIN_DOB = '1940-01-01';

export interface Issue {
  path: string;
  message: string;
}

export interface Needs {
  groundFloor: boolean;
  scribe: boolean;
}
export interface WaiverClaim {
  category: WaiverCategory;
  certificateNo: string;
}

/** What is stored while the application is a draft: every field optional, but whatever is present is valid and normalised. */
export interface Profile {
  name?: string;
  dob?: string;
  phone?: string;
  email?: string;
  category?: Category;
  needs?: Needs;
  districtPrefs?: string[];
  postPrefs?: string[];
  waiverClaim?: WaiverClaim | null;
}

/** A profile that may be submitted. */
export interface FullProfile {
  name: string;
  dob: string;
  phone: string;
  email: string;
  category: Category;
  needs: Needs;
  districtPrefs: string[];
  postPrefs: string[];
  waiverClaim: WaiverClaim | null;
}

const DistrictCode = z.enum(DISTRICT_CODES as [string, ...string[]]);
const PostId = z.enum(POST_IDS as [string, ...string[]]);

export const NeedsSchema = z.object({
  groundFloor: z.boolean().describe('Needs a ground-floor room'),
  scribe: z.boolean().describe('Needs a scribe'),
});

export const WaiverClaimSchema = z.object({
  category: z.enum(WAIVER_CATEGORIES).describe('Waiver category; the payments service decides eligibility'),
  certificateNo: z.string().min(3).max(40),
});

const distinct = (xs: readonly string[]): boolean => new Set(xs).size === xs.length;

/**
 * Body of PUT .../applications/me. A draft may be saved incomplete (a form being filled in), so every field is optional;
 * the full rules are applied at submit time (`validateForSubmit`). Fields that are sent replace the stored ones, fields
 * that are left out keep their value, and `null` clears a field.
 */
export const DraftProfileSchema = z
  .object({
    name: z.string().min(2).max(100).nullish(),
    dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dob must be YYYY-MM-DD').nullish().describe('Date of birth, YYYY-MM-DD'),
    phone: z.string().min(10).max(20).nullish().describe('Mobile number: 10 digits (read as +91) or international (+...)'),
    email: z.email().max(254).nullish(),
    category: z.enum(CATEGORIES).nullish(),
    needs: NeedsSchema.nullish(),
    districtPrefs: z.array(DistrictCode).max(3).nullish().describe('1-3 distinct district codes (D01..D30), most preferred first'),
    postPrefs: z.array(PostId).max(MAX_POST_PREFS).nullish().describe('Post ids (dept-NN-P1 / dept-NN-P2), most preferred first, distinct'),
    waiverClaim: WaiverClaimSchema.nullish().describe('Fee waiver claim; null clears it'),
  })
  .superRefine((v, ctx) => {
    if (v.districtPrefs && !distinct(v.districtPrefs)) ctx.addIssue({ code: 'custom', path: ['districtPrefs'], message: 'district preferences must be distinct' });
    if (v.postPrefs && !distinct(v.postPrefs)) ctx.addIssue({ code: 'custom', path: ['postPrefs'], message: 'post preferences must be distinct' });
  });
export type DraftProfileInput = z.infer<typeof DraftProfileSchema>;

/* ---------------------------------------------------------------- field rules (pure) */

/** Why a date of birth is not acceptable, or null. `today` is the exam clock's date (YYYY-MM-DD), never the machine's. */
export function dobProblem(dob: string, today: string): string | null {
  if (!isCalendarDate(dob)) return 'dob must be a real calendar date in YYYY-MM-DD form';
  if (dob < MIN_DOB) return `dob must not be before ${MIN_DOB}`;
  if (dob > today) return 'dob cannot be in the future';
  return null;
}

/** Digits-only phones become E.164 with the Indian country code; null when it cannot be a phone number. */
export function normalizePhone(raw: string): string | null {
  const s = raw.trim().replace(/[\s().-]/g, '');
  if (/^\d{10}$/.test(s)) return `+91${s}`;
  if (/^91\d{10}$/.test(s)) return `+${s}`;
  if (/^\+\d{10,15}$/.test(s)) return s;
  return null;
}

export interface NormalizedDraft {
  /** the fields that were sent (valid, cleaned) */
  patch: Profile;
  /** keys sent as null: to be removed from the stored profile */
  clear: Array<keyof Profile>;
  issues: Issue[];
}

/** Validates the date/phone rules and cleans the input (trimmed name, lower-cased e-mail, E.164 phone). */
export function normalizeDraft(input: DraftProfileInput, today: string): NormalizedDraft {
  const issues: Issue[] = [];
  const patch: Profile = {};
  const clear: Array<keyof Profile> = [];
  const nulled = (key: keyof Profile): boolean => {
    if (input[key] !== null) return false;
    clear.push(key);
    return true;
  };

  if (input.name !== undefined && !nulled('name')) {
    const name = input.name!.trim().replace(/\s+/g, ' ');
    if (name.length < 2) issues.push({ path: 'name', message: 'name must have at least 2 characters' });
    else patch.name = name;
  }
  if (input.dob !== undefined && !nulled('dob')) {
    const problem = dobProblem(input.dob!, today);
    if (problem) issues.push({ path: 'dob', message: problem });
    else patch.dob = input.dob!;
  }
  if (input.phone !== undefined && !nulled('phone')) {
    const phone = normalizePhone(input.phone!);
    if (!phone) issues.push({ path: 'phone', message: 'phone must be a 10 digit number or an international number (+...)' });
    else patch.phone = phone;
  }
  if (input.email !== undefined && !nulled('email')) patch.email = input.email!.trim().toLowerCase();
  if (input.category !== undefined && !nulled('category')) patch.category = input.category!;
  if (input.needs !== undefined && !nulled('needs')) patch.needs = { groundFloor: input.needs!.groundFloor, scribe: input.needs!.scribe };
  if (input.districtPrefs !== undefined && !nulled('districtPrefs')) patch.districtPrefs = [...input.districtPrefs!];
  if (input.postPrefs !== undefined && !nulled('postPrefs')) patch.postPrefs = [...input.postPrefs!];
  if (input.waiverClaim !== undefined && !nulled('waiverClaim')) {
    patch.waiverClaim = { category: input.waiverClaim!.category, certificateNo: input.waiverClaim!.certificateNo.trim() };
  }
  return { patch, clear, issues };
}

const REQUIRED_FOR_SUBMIT: Array<keyof Profile> = ['name', 'dob', 'phone', 'email', 'category', 'districtPrefs', 'postPrefs'];

export type SubmitCheck = { ok: true; profile: FullProfile } | { ok: false; issues: Issue[] };

/** The rules applied when a candidate submits: everything present, 1-3 district preferences, at least one post. */
export function validateForSubmit(stored: unknown, today: string): SubmitCheck {
  const parsed = DraftProfileSchema.safeParse(stored ?? {});
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
  const { patch: profile, issues } = normalizeDraft(parsed.data, today);
  for (const key of REQUIRED_FOR_SUBMIT) {
    if (profile[key] === undefined && !issues.some((i) => i.path === key)) issues.push({ path: key, message: 'required to submit' });
  }
  if (profile.districtPrefs && profile.districtPrefs.length < 1) issues.push({ path: 'districtPrefs', message: 'choose between 1 and 3 districts' });
  if (profile.postPrefs && profile.postPrefs.length < 1) issues.push({ path: 'postPrefs', message: 'choose at least one post' });
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    profile: {
      name: profile.name!,
      dob: profile.dob!,
      phone: profile.phone!,
      email: profile.email!,
      category: profile.category!,
      needs: profile.needs ?? { groundFloor: false, scribe: false },
      districtPrefs: profile.districtPrefs!,
      postPrefs: profile.postPrefs!,
      waiverClaim: profile.waiverClaim ?? null,
    },
  };
}

/* ---------------------------------------------------------------- masking for the helpdesk */

/** "Venkata Teja" -> "V*** T***" */
export function maskName(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `${Array.from(w)[0]}***`)
    .join(' ');
}

/** "+919876543210" -> "+91******3210": country code and the last four digits stay. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) return '*'.repeat(digits.length);
  const cc = phone.startsWith('+') ? digits.slice(0, Math.max(0, digits.length - 10)) : '';
  const stars = Math.max(0, digits.length - cc.length - 4);
  return `${cc ? `+${cc}` : ''}${'*'.repeat(stars)}${digits.slice(-4)}`;
}
