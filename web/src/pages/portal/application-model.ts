/* The application form as data: the draft the candidate is typing, how it maps to what the applications service stores,
   and the rules it checks. The rules mirror services/applications/profile.ts so a mistake is caught before the request;
   the server still decides, and its words are shown verbatim when it disagrees. */
import type { Profile } from '../../lib/portal';
import { CATEGORIES, DISTRICTS, POSTS, WAIVER_CATEGORIES } from '../../lib/reference';

export type SectionId = 'personal' | 'category' | 'access' | 'districts' | 'posts' | 'photo' | 'declaration' | 'review';

export interface SectionDef {
  id: SectionId;
  label: string;
  /** shown under the label in the section list */
  hint: string;
  optional?: boolean;
}
export const SECTIONS: SectionDef[] = [
  { id: 'personal', label: 'Personal details', hint: 'Name, date of birth, phone, email' },
  { id: 'category', label: 'Category and fee waiver', hint: 'Your category; a waiver claim if you have one' },
  { id: 'access', label: 'Access arrangements', hint: 'Ground-floor seat, scribe', optional: true },
  { id: 'districts', label: 'District preferences', hint: 'Up to three, in order' },
  { id: 'posts', label: 'Post preferences', hint: 'Posts you want, in order' },
  { id: 'photo', label: 'Photograph', hint: 'PNG or JPEG, up to 1 MB' },
  { id: 'declaration', label: 'Declaration', hint: 'Confirm the answers are true' },
  { id: 'review', label: 'Check your answers and submit', hint: 'Last step' },
];

export interface Draft {
  name: string;
  dob: string;
  phone: string;
  email: string;
  category: string;
  waive: boolean;
  waiverCategory: string;
  certificateNo: string;
  groundFloor: boolean;
  scribe: boolean;
  districts: [string, string, string];
  posts: string[];
}

export const EMPTY_DRAFT: Draft = {
  name: '',
  dob: '',
  phone: '',
  email: '',
  category: '',
  waive: false,
  waiverCategory: '',
  certificateNo: '',
  groundFloor: false,
  scribe: false,
  districts: ['', '', ''],
  posts: [],
};

/** A stored phone is E.164; the form shows the ten digits of an Indian number and the whole number otherwise. */
const phoneForForm = (p: string): string => (p.startsWith('+91') && p.length === 13 ? p.slice(3) : p);

export function toDraft(p: Profile | null | undefined): Draft {
  if (!p) return { ...EMPTY_DRAFT };
  const d = (p.districtPrefs ?? []).filter(Boolean);
  return {
    name: p.name ?? '',
    dob: p.dob ?? '',
    phone: phoneForForm(p.phone ?? ''),
    email: p.email ?? '',
    category: p.category ?? '',
    waive: !!p.waiverClaim,
    waiverCategory: p.waiverClaim?.category ?? '',
    certificateNo: p.waiverClaim?.certificateNo ?? '',
    groundFloor: !!p.needs?.groundFloor,
    scribe: !!p.needs?.scribe,
    districts: [d[0] ?? '', d[1] ?? '', d[2] ?? ''],
    posts: (p.postPrefs ?? []).filter(Boolean),
  };
}

/* ------------------------------------------------------------------ field rules */
export const MIN_DOB = '1940-01-01';
export const MAX_POSTS = 10;
export const MAX_PHOTO_BYTES = 1_048_576;

export function isCalendarDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** Digits only become +91…; an international number keeps its +; anything else is not a phone number. */
export function normalizePhone(raw: string): string | null {
  const s = raw.trim().replace(/[\s().-]/g, '');
  if (/^\d{10}$/.test(s)) return `+91${s}`;
  if (/^91\d{10}$/.test(s)) return `+${s}`;
  if (/^\+\d{10,15}$/.test(s)) return s;
  return null;
}
export const cleanName = (s: string): string => s.trim().replace(/\s+/g, ' ');

export interface Issue {
  /** the field it is about: also the `data-field` the error summary jumps to */
  key: string;
  section: SectionId;
  message: string;
  /** `missing`: nothing entered yet; `invalid`: something entered that cannot be saved */
  kind: 'missing' | 'invalid';
}

const issue = (key: string, section: SectionId, message: string, kind: Issue['kind']): Issue => ({ key, section, message, kind });
const label = (cs: ReadonlyArray<{ code: string; label: string }>, code: string): string => cs.find((c) => c.code === code)?.label ?? code;
export const categoryLabel = (code: string): string => label(CATEGORIES, code);
export const waiverLabel = (code: string): string => label(WAIVER_CATEGORIES, code);

/** Every problem with the draft as it stands. `today` is the examination clock's date (YYYY-MM-DD, IST). */
export function draftIssues(d: Draft, today: string): Issue[] {
  const out: Issue[] = [];
  const name = cleanName(d.name);
  if (!name) out.push(issue('name', 'personal', 'Enter your full name', 'missing'));
  else if (name.length < 2) out.push(issue('name', 'personal', 'Your name must have at least 2 characters', 'invalid'));
  else if (name.length > 100) out.push(issue('name', 'personal', 'Your name must be 100 characters or fewer', 'invalid'));

  if (!d.dob) out.push(issue('dob', 'personal', 'Enter your date of birth', 'missing'));
  else if (!isCalendarDate(d.dob)) out.push(issue('dob', 'personal', 'Date of birth must be a real date', 'invalid'));
  else if (d.dob < MIN_DOB) out.push(issue('dob', 'personal', 'Date of birth must not be before 1 January 1940', 'invalid'));
  else if (d.dob > today) out.push(issue('dob', 'personal', 'Date of birth cannot be in the future', 'invalid'));

  if (!d.phone.trim()) out.push(issue('phone', 'personal', 'Enter your mobile number', 'missing'));
  else if (!normalizePhone(d.phone)) out.push(issue('phone', 'personal', 'Enter a 10-digit mobile number, or an international number starting with + and the country code', 'invalid'));

  const email = d.email.trim();
  if (!email) out.push(issue('email', 'personal', 'Enter your email address', 'missing'));
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) out.push(issue('email', 'personal', 'Enter an email address in the correct format, like name@example.com', 'invalid'));

  if (!d.category) out.push(issue('category', 'category', 'Select your category', 'missing'));
  if (d.waive) {
    if (!d.waiverCategory) out.push(issue('waiverCategory', 'category', 'Select the category of your fee waiver claim', 'missing'));
    const cert = d.certificateNo.trim();
    if (!cert) out.push(issue('certificateNo', 'category', 'Enter the certificate number for your fee waiver claim', 'missing'));
    else if (cert.length < 3 || cert.length > 40) out.push(issue('certificateNo', 'category', 'A certificate number has 3 to 40 characters', 'invalid'));
  }

  const chosen = d.districts.filter(Boolean);
  if (chosen.length === 0) out.push(issue('district-1', 'districts', 'Choose at least one district', 'missing'));
  else {
    const gap = d.districts.findIndex((x, i) => !x && d.districts.slice(i + 1).some(Boolean));
    if (gap >= 0) out.push(issue(`district-${gap + 1}`, 'districts', `Choose your ${['1st', '2nd', '3rd'][gap]} preference before the ones after it`, 'invalid'));
    if (new Set(chosen).size !== chosen.length) out.push(issue('district-1', 'districts', 'Each district can be chosen only once', 'invalid'));
  }

  if (d.posts.length === 0) out.push(issue('posts', 'posts', 'Choose at least one post', 'missing'));
  else if (d.posts.length > MAX_POSTS) out.push(issue('posts', 'posts', `Choose at most ${MAX_POSTS} posts`, 'invalid'));
  return out;
}

/* ------------------------------------------------------------------ what to send */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The fields of one section that differ from what the server holds and can be saved, in the shape PUT .../applications/me takes
 * (fields sent replace, fields left out keep their value, null clears). Fields that are invalid are left out; their issues come from `draftIssues`.
 */
export function sectionPatch(id: SectionId, d: Draft, server: Draft, issues: Issue[]): Record<string, unknown> {
  const bad = (key: string): boolean => issues.some((i) => i.key === key && i.kind === 'invalid');
  const patch: Record<string, unknown> = {};
  const put = (field: string, value: unknown, serverValue: unknown, empty: boolean, serverEmpty: boolean) => {
    if (empty) {
      if (!serverEmpty) patch[field] = null;
    } else if (!same(value, serverValue)) patch[field] = value;
  };
  switch (id) {
    case 'personal': {
      const name = cleanName(d.name);
      if (!bad('name')) put('name', name, cleanName(server.name), !name, !server.name);
      if (!bad('dob')) put('dob', d.dob, server.dob, !d.dob, !server.dob);
      if (!bad('phone')) {
        const p = normalizePhone(d.phone);
        const sp = normalizePhone(server.phone);
        put('phone', p, sp, !d.phone.trim(), !server.phone);
      }
      if (!bad('email')) put('email', d.email.trim().toLowerCase(), server.email.trim().toLowerCase(), !d.email.trim(), !server.email);
      break;
    }
    case 'category': {
      put('category', d.category, server.category, !d.category, !server.category);
      if (!d.waive) {
        if (server.waive) patch.waiverClaim = null;
      } else if (!bad('certificateNo') && d.waiverCategory && d.certificateNo.trim()) {
        const claim = { category: d.waiverCategory, certificateNo: d.certificateNo.trim() };
        if (!same(claim, { category: server.waiverCategory, certificateNo: server.certificateNo.trim() })) patch.waiverClaim = claim;
      }
      break;
    }
    case 'access':
      if (d.groundFloor !== server.groundFloor || d.scribe !== server.scribe) patch.needs = { groundFloor: d.groundFloor, scribe: d.scribe };
      break;
    case 'districts': {
      const chosen = d.districts.filter(Boolean);
      if (!issues.some((i) => i.section === 'districts' && i.kind === 'invalid')) put('districtPrefs', chosen, server.districts.filter(Boolean), chosen.length === 0, server.districts.every((x) => !x));
      break;
    }
    case 'posts':
      if (!bad('posts')) put('postPrefs', d.posts, server.posts, d.posts.length === 0, server.posts.length === 0);
      break;
    default:
      break;
  }
  return patch;
}

/** Everything that differs, across sections: what a final save before submitting sends in one request. */
export function fullPatch(d: Draft, server: Draft, issues: Issue[]): Record<string, unknown> {
  return (['personal', 'category', 'access', 'districts', 'posts'] as SectionId[]).reduce<Record<string, unknown>>((acc, s) => ({ ...acc, ...sectionPatch(s, d, server, issues) }), {});
}

/** Which section a server-side `path` ("districtPrefs", "waiverClaim.certificateNo", "photo" ...) belongs to, and the field to focus. */
export function fieldOfPath(path: string): { key: string; section: SectionId } {
  const head = path.split('.')[0] ?? '';
  switch (head) {
    case 'name':
    case 'dob':
    case 'phone':
    case 'email':
      return { key: head, section: 'personal' };
    case 'category':
      return { key: 'category', section: 'category' };
    case 'waiverClaim':
      return { key: path.includes('certificate') ? 'certificateNo' : 'waiverCategory', section: 'category' };
    case 'needs':
      return { key: 'groundFloor', section: 'access' };
    case 'districtPrefs':
      return { key: 'district-1', section: 'districts' };
    case 'postPrefs':
      return { key: 'posts', section: 'posts' };
    case 'photo':
      return { key: 'photo', section: 'photo' };
    default:
      return { key: head || 'form', section: 'review' };
  }
}

export const FIELD_LABEL: Record<string, string> = {
  name: 'Full name',
  dob: 'Date of birth',
  phone: 'Mobile number',
  email: 'Email address',
  category: 'Category',
  waiverCategory: 'Fee waiver category',
  certificateNo: 'Certificate number',
  'district-1': 'District preferences',
  posts: 'Post preferences',
  photo: 'Photograph',
  declaration: 'Declaration',
};

/* ------------------------------------------------------------------ section status (the task list) */
export type SectionState = 'done' | 'doing' | 'todo' | 'wait';

export function sectionState(id: SectionId, d: Draft, issues: Issue[], o: { hasPhoto: boolean; declared: boolean; visited: boolean }): SectionState {
  const mine = issues.filter((i) => i.section === id);
  switch (id) {
    case 'personal': {
      const filled = [d.name, d.dob, d.phone, d.email].filter((x) => x.trim()).length;
      return mine.length === 0 ? 'done' : filled === 0 ? 'todo' : 'doing';
    }
    case 'category': {
      const started = !!d.category || d.waive;
      return mine.length === 0 ? 'done' : started ? 'doing' : 'todo';
    }
    case 'access':
      return o.visited || d.groundFloor || d.scribe ? 'done' : 'todo';
    case 'districts':
      return mine.length === 0 ? 'done' : d.districts.some(Boolean) ? 'doing' : 'todo';
    case 'posts':
      return mine.length === 0 ? 'done' : d.posts.length ? 'doing' : 'todo';
    case 'photo':
      return o.hasPhoto ? 'done' : 'todo';
    case 'declaration':
      return o.declared ? 'done' : 'todo';
    case 'review':
      return issues.length === 0 && o.hasPhoto && o.declared ? 'todo' : 'wait';
  }
}

export const districtsOf = (d: Draft): string[] => d.districts.filter(Boolean);
export const DISTRICT_OPTIONS = DISTRICTS;
export const POST_OPTIONS = POSTS;
