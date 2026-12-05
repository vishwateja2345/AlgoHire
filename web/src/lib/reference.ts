/* Reference data shared with the backend (mirrors libs/contracts/src/constants.ts; the web workspace cannot import it). */
export const DISTRICTS: Array<{ code: string; name: string }> = [
  'Tirupati', 'Chittoor', 'Annamayya', 'Nellore', 'Kadapa', 'Anantapur', 'Sathya Sai', 'Kurnool', 'Nandyal', 'Prakasam',
  'Bapatla', 'Guntur', 'Palnadu', 'Krishna', 'Vijayawada', 'Eluru', 'West Godavari', 'East Godavari', 'Kakinada', 'Konaseema',
  'Visakhapatnam', 'Anakapalli', 'Vizianagaram', 'Srikakulam', 'Manyam', 'Alluri Sitarama', 'Chandragiri', 'Saptagiri Hills', 'Rayala North', 'Delta Coast',
].map((name, i) => ({ code: `D${String(i + 1).padStart(2, '0')}`, name }));

export const districtName = (code: string | undefined | null): string => DISTRICTS.find((d) => d.code === code)?.name ?? code ?? '—';

export const DEPARTMENT_NAMES: string[] = [
  'Revenue', 'Rural Development', 'Municipal Administration', 'Public Health', 'School Education', 'Higher Education', 'Agriculture', 'Horticulture',
  'Irrigation', 'Roads and Buildings', 'Panchayat Raj', 'Transport', 'Forest', 'Police Administration', 'Fire Services', 'Prisons',
  'Treasuries and Accounts', 'Registration and Stamps', 'Commercial Taxes', 'Excise', 'Labour', 'Women and Child Welfare', 'Social Welfare', 'Tribal Welfare',
  'Minority Welfare', 'Fisheries', 'Animal Husbandry', 'Dairy Development', 'Cooperation', 'Industries', 'Mines and Geology', 'Energy',
  'Housing', 'Information and PR', 'Tourism', 'Archives', 'Legislature Secretariat', 'Planning', 'Survey and Settlements', 'Disaster Management',
];
export const DEPARTMENT_COUNT = 40;
export const POSTS_PER_DEPT = 2;
export const deptId = (n: number): string => `dept-${String(n).padStart(2, '0')}`;
export const postId = (deptNo: number, k: number): string => `${deptId(deptNo)}-P${k}`;

export interface PostOption {
  id: string;
  deptNo: number;
  dept: string;
  k: number;
  title: string;
}
export const POSTS: PostOption[] = Array.from({ length: DEPARTMENT_COUNT }, (_, i) => i + 1).flatMap((deptNo) =>
  Array.from({ length: POSTS_PER_DEPT }, (_, j) => j + 1).map((k) => ({
    id: postId(deptNo, k),
    deptNo,
    dept: DEPARTMENT_NAMES[deptNo - 1]!,
    k,
    title: `${DEPARTMENT_NAMES[deptNo - 1]} · Post ${k}`,
  })),
);
export const postTitle = (id: string | undefined | null): string => POSTS.find((p) => p.id === id)?.title ?? id ?? '—';
export const deptName = (id: string | undefined | null): string => {
  const m = /^dept-(\d+)$/.exec(id ?? '');
  return m ? (DEPARTMENT_NAMES[Number(m[1]) - 1] ?? id!) : (id ?? '—');
};

export const CATEGORIES = [
  { code: 'GEN', label: 'General' },
  { code: 'OBC', label: 'Other Backward Classes' },
  { code: 'SC', label: 'Scheduled Caste' },
  { code: 'ST', label: 'Scheduled Tribe' },
  { code: 'EWS', label: 'Economically Weaker Section' },
];
export const WAIVER_CATEGORIES = [
  { code: 'BPL', label: 'Below Poverty Line household' },
  { code: 'PWD', label: 'Person with disability' },
  { code: 'EX_SERVICEMAN', label: 'Ex-serviceman' },
];

/* ------------------------------------------------------------------ roles */
export const ROLE_LABEL: Record<string, string> = {
  candidate: 'Candidate',
  admin: 'Platform admin',
  controller: 'Controller of Examinations',
  finance: 'Finance',
  scanning_ops: 'Scanning operations',
  reviewer: 'Sheet reviewer',
  key_expert: 'Subject expert',
  results_officer: 'Results officer',
  helpdesk: 'Helpdesk',
  department: 'Recruiting department',
  hub: 'Scanning hub',
  centre: 'Exam centre',
  service: 'Service',
};
export const STAFF_ROLES = ['admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk'];
export const OPS_ROLES = ['admin', 'controller', 'finance', 'scanning_ops', 'results_officer', 'key_expert', 'helpdesk'];
export const isStaff = (role?: string | null): boolean => !!role && STAFF_ROLES.includes(role);

export interface Desk {
  to: string;
  label: string;
  roles: string[];
  hint: string;
}
/** Every desk of the staff console. `admin` passes every gate, as on the server. */
export const DESKS: Desk[] = [
  { to: '/console', label: 'Control room', roles: OPS_ROLES, hint: 'Examination progress, incidents and service health' },
  { to: '/console/allocation', label: 'Allocation', roles: ['controller', 'admin'], hint: 'Centres, seats, runs, cancellations' },
  { to: '/console/cards', label: 'Admit cards', roles: ['controller', 'admin', 'helpdesk'], hint: 'Release run, progress, card history' },
  { to: '/console/finance', label: 'Finance', roles: ['finance', 'admin'], hint: 'Ledger, disputes, reconciliation' },
  { to: '/console/scanning', label: 'Scanning', roles: ['scanning_ops', 'reviewer', 'admin'], hint: 'Hubs, attendance, review queue' },
  { to: '/console/checkin', label: 'Exam-day check-in', roles: ['centre', 'scanning_ops', 'admin'], hint: 'Scan admit cards at an exam centre and mark candidates present' },
  { to: '/console/keys', label: 'Answer keys', roles: ['key_expert', 'admin'], hint: 'Key versions, objections' },
  { to: '/console/results', label: 'Results desk', roles: ['results_officer', 'admin'], hint: 'Normalisation, revisions, publication' },
  { to: '/console/helpdesk', label: 'Helpdesk', roles: ['helpdesk', 'admin'], hint: 'Candidate timeline and canned answers' },
  { to: '/console/notifications', label: 'Notifications', roles: ['results_officer', 'admin', 'helpdesk'], hint: 'Campaigns, alerts' },
];
export const desksFor = (role?: string | null): Desk[] => DESKS.filter((d) => !!role && (role === 'admin' || d.roles.includes(role)));

export function homeFor(role?: string | null): string {
  switch (role) {
    case 'candidate':
      return '/portal';
    case 'department':
      return '/dept';
    case 'controller':
      return '/console/allocation';
    case 'finance':
      return '/console/finance';
    case 'scanning_ops':
    case 'reviewer':
      return '/console/scanning';
    case 'centre':
      return '/console/checkin';
    case 'key_expert':
      return '/console/keys';
    case 'results_officer':
      return '/console/results';
    case 'helpdesk':
      return '/console/helpdesk';
    case 'admin':
      return '/console';
    default:
      return '/';
  }
}

/**
 * Can this role open this page? Mirrors the route guards in App.tsx (`admin` passes every gate). Used after sign-in so
 * that a person who switches to another account lands on their own desk instead of on the page the previous account
 * was refused at.
 */
export function canOpen(role: string | null | undefined, path: string): boolean {
  if (!role) return false;
  const p = (path.split(/[?#]/)[0] ?? '').replace(/\/+$/, '') || '/';
  if (role === 'admin') return true;
  if (p === '/portal' || p.startsWith('/portal/')) return role === 'candidate';
  if (p === '/dept' || p.startsWith('/dept/')) return role === 'department';
  if (p === '/console' || p.startsWith('/console/')) {
    const desk = DESKS.filter((d) => d.to !== '/console' && (p === d.to || p.startsWith(`${d.to}/`)))[0] ?? DESKS[0]!;
    return desk.roles.includes(role);
  }
  return true;
}

/** Where to go after signing in: the page the person was after if their role may open it, otherwise their own desk. */
export const landingFor = (role: string | null | undefined, next: string | null): string => (next && canOpen(role, next) ? next : homeFor(role));

export const SHIFT_NAMES = ['Shift 1', 'Shift 2', 'Shift 3'];
