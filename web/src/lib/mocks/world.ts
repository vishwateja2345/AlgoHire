import { DEPARTMENT_NAMES, DISTRICTS, deptId, postId } from '../reference';
import { DAY, HOUR, STAGES, between, hex, ist, pickFrom, rng, scn, uuidFrom } from './core';

/** Session start: everything relative ("opens 30 days ago", "results in 3 minutes") hangs off this. */
export const T0 = Date.now();

const postExam = scn.results !== 'not' || scn.keys !== 'none';
const cardsPhase = STAGES.indexOf(scn.journey) >= STAGES.indexOf('seated');
const examDate = T0 + (postExam ? -7 : cardsPhase ? 7 : 38) * DAY;
const istDate = (value: number) => new Date(value + 5.5 * HOUR).toISOString().slice(0, 10);

export const SHIFT_DEFS = [
  { id: 1, label: 'Shift 1', date: istDate(examDate), startTime: '09:30', endTime: '12:30' },
  { id: 2, label: 'Shift 2', date: istDate(examDate), startTime: '14:30', endTime: '17:30' },
  { id: 3, label: 'Shift 3', date: istDate(examDate + DAY), startTime: '09:30', endTime: '12:30' },
];

export interface MockExam {
  id: string;
  name: string;
  shortName: string;
  year: number;
  shifts: typeof SHIFT_DEFS;
  applicationOpensAt: string;
  applicationClosesAt: string;
  feePaise: number;
  objectionFeePaise: number;
  questionsPerShift: number;
  options: string[];
  marking: { correct: number; wrong: number; blank: number };
  config?: unknown;
}

const baseExam = (id: string, name: string, shortName: string, year: number): MockExam => ({
  id,
  name,
  shortName,
  year,
  shifts: SHIFT_DEFS,
  applicationOpensAt: new Date(T0 - 50 * DAY).toISOString(),
  applicationClosesAt: new Date(T0 + (postExam ? -15 : cardsPhase ? -3 : 3) * DAY).toISOString(),
  feePaise: 50_000,
  objectionFeePaise: 10_000,
  questionsPerShift: 150,
  options: ['A', 'B', 'C', 'D'],
  marking: { correct: 100, wrong: -25, blank: 0 },
});

export const EXAMS: MockExam[] = [
  baseExam('cre-2026', 'Combined Recruitment Examination 2026', 'CRE-2026', 2026),
  baseExam('g2-rehearsal', 'Group II Services · full rehearsal', 'G2-REHEARSAL', 2026),
];
export const DEFAULT_EXAM = EXAMS[0]!;
export const examById = (id: string): MockExam | undefined => EXAMS.find((e) => e.id === id);

/* ------------------------------------------------------------------ accounts */
export interface MockAccount {
  role: string;
  email: string;
  password: string;
  note: string;
  name: string;
  sub: string;
  deptId?: string;
  hubId?: string;
  centreId?: string;
}
const acct = (role: string, name: string, note: string, extra: Partial<MockAccount> = {}): MockAccount => ({
  role,
  email: `${role}@ssrb.demo`,
  password: `demo-${role}-2026`,
  note,
  name,
  sub: uuidFrom(`acct:${role}`),
  ...extra,
});
export const ACCOUNTS: MockAccount[] = [
  acct('candidate', 'Asha Rao', 'A candidate with an application, fee and seat'),
  acct('admin', 'Platform Operator', 'Clock, simulators, fault injection, invariants'),
  acct('controller', 'S. Ramakrishna', 'Centres, allocation, admit cards'),
  acct('finance', 'K. Padmavathi', 'Fee ledger, refunds, disputes'),
  acct('scanning_ops', 'T. Venkatesh', 'Hubs, attendance, review queue'),
  acct('reviewer', 'M. Sowjanya', 'Transcribes unreadable sheets'),
  acct('key_expert', 'Dr. B. Narasimha Rao', 'Answer keys and objections'),
  acct('results_officer', 'V. Lakshmi Devi', 'Normalisation, revisions, publication'),
  acct('helpdesk', 'P. Ashok Kumar', 'Candidate timelines'),
  { role: 'department', email: 'dept01@ssrb.demo', password: 'demo-dept-2026', note: 'Revenue department', name: 'Revenue Department', sub: uuidFrom('acct:dept01'), deptId: 'dept-01' },
  { role: 'department', email: 'dept02@ssrb.demo', password: 'demo-dept-2026', note: 'Rural Development department', name: 'Rural Development Department', sub: uuidFrom('acct:dept02'), deptId: 'dept-02' },
  { role: 'hub', email: 'hub01@ssrb.demo', password: 'demo-hub-2026', note: 'Scanning hub 01 (machine account)', name: 'Hub 01', sub: uuidFrom('acct:hub01'), hubId: 'hub-01' },
  { role: 'centre', email: 'centre001@ssrb.demo', password: 'demo-centre-2026', note: 'Exam centre C-001 (machine account)', name: 'Centre C-001', sub: uuidFrom('acct:centre001'), centreId: 'C-001' },
];

/* ------------------------------------------------------------------ people */
const FIRST = ['Meghana', 'Venkata', 'Lakshmi', 'Sai', 'Ananya', 'Harika', 'Pranav', 'Divya', 'Srinivas', 'Bhargavi', 'Kiran', 'Sowmya', 'Rajesh', 'Swathi', 'Manoj', 'Keerthi', 'Naveen', 'Padmaja', 'Ravi', 'Tejaswini', 'Suresh', 'Anitha', 'Mahesh', 'Pooja', 'Charan', 'Nandini', 'Vamsi', 'Deepika', 'Harsha', 'Jyothi', 'Karthik', 'Revathi', 'Ashok', 'Sirisha', 'Gopi', 'Madhavi', 'Uday', 'Vaishnavi', 'Narendra', 'Sravani'];
const LAST = ['Reddy', 'Naidu', 'Rao', 'Chowdary', 'Sharma', 'Varma', 'Gupta', 'Kumar', 'Yadav', 'Prasad', 'Raju', 'Murthy', 'Babu', 'Goud', 'Shetty', 'Pillai', 'Kandula', 'Pothula', 'Gudipati', 'Chinta', 'Vemula', 'Nalluri', 'Tadepalli', 'Mandava'];

export interface Person {
  i: number;
  candidateId: string;
  rollNo: string;
  name: string;
  dob: string;
}
export const rollNo = (n: number): string => `SG26${String(n).padStart(6, '0')}`;
export function person(i: number): Person {
  const r = rng(`person:${i}`);
  const y = between(r, 1995, 2005);
  const m = between(r, 1, 12);
  const d = between(r, 1, 28);
  return {
    i,
    candidateId: uuidFrom(`cand:${i}`),
    rollNo: rollNo(i),
    name: `${pickFrom(r, FIRST)} ${pickFrom(r, LAST)} ${pickFrom(r, LAST)}`.replace(/(\w+) (\w+) \2/, '$1 $2'),
    dob: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
  };
}

/** The candidate who signs in with the demo account. */
export const ME = {
  candidateId: ACCOUNTS[0]!.sub,
  rollNo: 'SG26000123',
  name: 'Asha Rao',
  dob: '1999-07-21',
  phone: '+919876501234',
  email: 'candidate@ssrb.demo',
  category: 'OBC',
  shift: 2,
};

/* ------------------------------------------------------------------ centres */
const KINDS = ['Government Polytechnic', 'Zilla Parishad High School', 'Engineering College', 'Degree College', 'Junior College', 'Model School', 'Institute of Technology', 'Women\u2019s College'];
export interface MockCentre {
  centreId: string;
  name: string;
  district: string;
  address: string;
  seatsPerShift: number;
  groundSeats: number;
  scribeSlots: number;
  status: 'ACTIVE' | 'CANCELLED';
  assigned: number[];
  groundAssigned: number[];
  scribeAssigned: number[];
}
let centreCache: MockCentre[] | null = null;
export function centres(): MockCentre[] {
  if (centreCache) return centreCache;
  const out: MockCentre[] = [];
  const total = 450;
  for (let n = 1; n <= total; n++) {
    const r = rng(`centre:${n}`);
    const d = DISTRICTS[(n - 1) % DISTRICTS.length]!;
    const seats = between(r, 200, 1200);
    const fill = 0.9 + r() * 0.085;
    const a = [0, 1, 2].map(() => Math.round(seats * Math.min(1, fill + (r() - 0.5) * 0.05)));
    const ground = Math.max(1, Math.round(seats * (0.04 + r() * 0.04)));
    const scribe = Math.max(1, Math.round(seats * (0.02 + r() * 0.02)));
    out.push({
      centreId: `C-${String(n).padStart(3, '0')}`,
      name: `${d.name} ${pickFrom(r, KINDS)} ${Math.ceil(n / DISTRICTS.length)}`,
      district: d.code,
      address: `${between(r, 1, 120)}, ${pickFrom(r, ['Station Road', 'Gandhi Road', 'Market Street', 'Bypass Road', 'Temple Street', 'College Road'])}, ${d.name}`,
      seatsPerShift: seats,
      groundSeats: ground,
      scribeSlots: scribe,
      status: 'ACTIVE',
      assigned: a,
      groundAssigned: a.map((x) => Math.min(ground, Math.round(ground * (x / seats) * (0.8 + r() * 0.2)))),
      scribeAssigned: a.map((x) => Math.min(scribe, Math.round(scribe * (x / seats) * (0.7 + r() * 0.3)))),
    });
  }
  centreCache = out;
  return out;
}
export const centreById = (id: string): MockCentre | undefined => centres().find((c) => c.centreId === id);
/** the demo candidate's seat */
export const MY_CENTRE_ID = 'C-001';

export const deptOf = (n: number) => ({ id: deptId(n), name: DEPARTMENT_NAMES[n - 1]! });
export const POST_VACANCIES = (n: number, k: number): number => 20 + ((n * 37 + k * 11) % 90);
export const postIdOf = postId;

export const token = (seed: string, n = 12): string => hex(rng(seed), n);
