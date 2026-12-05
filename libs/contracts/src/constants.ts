export const EVENTS_EXCHANGE = 'ph.events';
export const JOBS_EXCHANGE = 'ph.jobs';

/** Header names used on the wire (HTTP and AMQP). */
export const HEADERS = {
  traceId: 'x-trace-id',
  serviceToken: 'x-service-token',
  idempotencyKey: 'idempotency-key',
  attempt: 'x-attempt',
  error: 'x-error',
  originalQueue: 'x-original-queue',
} as const;

export const SERVICES = [
  'gateway',
  'identity',
  'applications',
  'payments',
  'allocation',
  'admitcards',
  'scanning',
  'keys',
  'scoring',
  'results',
  'lookup',
  'notifications',
  'departments',
  'ledger',
] as const;
export type ServiceName = (typeof SERVICES)[number];

export const SERVICE_PORTS: Record<ServiceName, number> = {
  gateway: 8080,
  identity: 8101,
  applications: 8102,
  payments: 8103,
  allocation: 8104,
  admitcards: 8105,
  scanning: 8106,
  keys: 8107,
  scoring: 8108,
  results: 8109,
  lookup: 8110,
  notifications: 8111,
  departments: 8112,
  ledger: 8113,
};

export const SIMULATORS = ['payment-gateway', 'sms-vendor', 'whatsapp-vendor', 'scan-hub', 'department-endpoint'] as const;
export type SimulatorName = (typeof SIMULATORS)[number];
export const SIM_PORTS: Record<SimulatorName, number> = {
  'payment-gateway': 8201,
  'sms-vendor': 8202,
  'whatsapp-vendor': 8203,
  'scan-hub': 8204,
  'department-endpoint': 8205,
};

/** Base URL of a service inside the compose network (or localhost in dev). */
export function serviceUrl(name: ServiceName | SimulatorName): string {
  const envKey = `SERVICE_URL_${name.toUpperCase().replace(/-/g, '_')}`;
  const override = process.env[envKey];
  if (override) return override.replace(/\/$/, '');
  const port = (SERVICE_PORTS as Record<string, number>)[name] ?? (SIM_PORTS as Record<string, number>)[name];
  const host = process.env.SERVICE_HOST_MODE === 'localhost' ? 'localhost' : name;
  return `http://${host}:${port}`;
}

/**
 * Edge routing table. First match wins, so specific prefixes come before general ones.
 * The gateway does not rewrite paths: what a service documents is what the client calls.
 */
export const GATEWAY_ROUTES: Array<{ match: RegExp; service: ServiceName }> = [
  { match: /^\/api\/v1\/auth(\/|$)/, service: 'identity' },
  { match: /^\/api\/v1\/exams\/[^/]+\/results\/(lookup|me|status)(\/|$|\?)/, service: 'lookup' },
  // public result-page feeds (notice board, statistics); without this row the generic /results prefix below sends them to `results`
  { match: /^\/api\/v1\/exams\/[^/]+\/results\/(notifications|stats)(\/|$|\?)/, service: 'lookup' },
  { match: /^\/api\/v1\/exams\/[^/]+\/cards\/(me\/status|status|lookup)(\/|$|\?)/, service: 'lookup' },
  { match: /^\/api\/v1\/exams\/[^/]+\/timeline(\/|$|\?)/, service: 'lookup' },
  // exam-day check-in: the card decision is read from the lookup read model (the roll call is under /attendance, which is scanning's)
  { match: /^\/api\/v1\/exams\/[^/]+\/checkin(\/|$|\?)/, service: 'lookup' },
  { match: /^\/api\/v1\/exams\/[^/]+\/readmodel(\/|$|\?)/, service: 'lookup' },
  { match: /^\/api\/v1\/verify(\/|$)/, service: 'lookup' },
  { match: /^\/api\/v1\/exams\/[^/]+\/applications(\/|$)/, service: 'applications' },
  { match: /^\/api\/v1\/exams\/[^/]+\/payments(\/|$)/, service: 'payments' },
  { match: /^\/api\/v1\/webhooks\/payment-gateway(\/|$)/, service: 'payments' },
  { match: /^\/api\/v1\/exams\/[^/]+\/allocation(\/|$)/, service: 'allocation' },
  { match: /^\/api\/v1\/exams\/[^/]+\/cards(\/|$)/, service: 'admitcards' },
  { match: /^\/api\/v1\/(hubs|uploads)(\/|$)/, service: 'scanning' },
  { match: /^\/api\/v1\/exams\/[^/]+\/(scanning|review|attendance|sheets)(\/|$)/, service: 'scanning' },
  { match: /^\/api\/v1\/exams\/[^/]+\/(keys|objections)(\/|$)/, service: 'keys' },
  { match: /^\/api\/v1\/exams\/[^/]+\/scoring(\/|$)/, service: 'scoring' },
  { match: /^\/api\/v1\/exams\/[^/]+\/results(\/|$)/, service: 'results' },
  { match: /^\/api\/v1\/webhooks\/(sms|whatsapp)(\/|$)/, service: 'notifications' },
  { match: /^\/api\/v1\/exams\/[^/]+\/notifications(\/|$)/, service: 'notifications' },
  { match: /^\/api\/v1\/exams\/[^/]+\/departments(\/|$)/, service: 'departments' },
  { match: /^\/api\/v1\/departments(\/|$)/, service: 'departments' },
  { match: /^\/api\/v1\/history(\/|$)/, service: 'ledger' },
  { match: /^\/api\/v1\/exams(\/|$)/, service: 'applications' },
];

/** Exam-wide fixed facts from the brief. */
export const EXAM_FACTS = {
  questionsPerShift: 150,
  options: ['A', 'B', 'C', 'D'] as string[],
  /** marks are integers in hundredths: +1.00 / -0.25 / 0 */
  marking: { correct: 100, wrong: -25, blank: 0 },
  feePaise: 50_000,
  objectionFeePaise: 10_000,
  shifts: 3,
};

/** Reference data shared by seeding, allocation, departments and the UI. */
export const DISTRICTS: Array<{ code: string; name: string }> = [
  'Tirupati', 'Chittoor', 'Annamayya', 'Nellore', 'Kadapa', 'Anantapur', 'Sathya Sai', 'Kurnool', 'Nandyal', 'Prakasam',
  'Bapatla', 'Guntur', 'Palnadu', 'Krishna', 'Vijayawada', 'Eluru', 'West Godavari', 'East Godavari', 'Kakinada', 'Konaseema',
  'Visakhapatnam', 'Anakapalli', 'Vizianagaram', 'Srikakulam', 'Manyam', 'Alluri Sitarama', 'Chandragiri', 'Saptagiri Hills', 'Rayala North', 'Delta Coast',
].map((name, i) => ({ code: `D${String(i + 1).padStart(2, '0')}`, name }));

export const DEPARTMENT_NAMES: string[] = [
  'Revenue', 'Rural Development', 'Municipal Administration', 'Public Health', 'School Education', 'Higher Education', 'Agriculture', 'Horticulture',
  'Irrigation', 'Roads and Buildings', 'Panchayat Raj', 'Transport', 'Forest', 'Police Administration', 'Fire Services', 'Prisons',
  'Treasuries and Accounts', 'Registration and Stamps', 'Commercial Taxes', 'Excise', 'Labour', 'Women and Child Welfare', 'Social Welfare', 'Tribal Welfare',
  'Minority Welfare', 'Fisheries', 'Animal Husbandry', 'Dairy Development', 'Cooperation', 'Industries', 'Mines and Geology', 'Energy',
  'Housing', 'Information and PR', 'Tourism', 'Archives', 'Legislature Secretariat', 'Planning', 'Survey and Settlements', 'Disaster Management',
];

export const deptId = (n: number): string => `dept-${String(n).padStart(2, '0')}`;
/** Posts follow a fixed convention so seeding can reference them without asking the departments service. */
export const postId = (deptNo: number, k: number): string => `${deptId(deptNo)}-P${k}`;
export const POSTS_PER_DEPT = 2;
export const DEPARTMENT_COUNT = 40;

export const centreId = (n: number): string => `C-${String(n).padStart(3, '0')}`;
export const districtOfCentre = (n: number): string => DISTRICTS[(n - 1) % DISTRICTS.length]!.code;
export const rollNoOf = (n: number): string => `SG26${String(n).padStart(6, '0')}`;
