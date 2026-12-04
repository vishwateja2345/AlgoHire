/* Shared by the login and registration pages. */

export interface DemoAccount {
  role: string;
  email: string;
  password: string;
  note?: string;
}

/** the accounts the platform seeds in demonstration mode; used when the server does not list them */
export const DEFAULT_DEMOS: DemoAccount[] = [
  { role: 'candidate', email: 'candidate@ssrb.demo', password: 'demo-candidate-2026', note: 'A candidate with an application, fee and seat' },
  ...['admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk'].map((role) => ({ role, email: `${role}@ssrb.demo`, password: `demo-${role}-2026` })),
  { role: 'department', email: 'dept01@ssrb.demo', password: 'demo-dept-2026', note: 'Receives the selection list of its posts' },
  { role: 'department', email: 'dept02@ssrb.demo', password: 'demo-dept-2026', note: 'Receives the selection list of its posts' },
];

/** only same-site paths may be followed after sign-in */
export const safeNext = (n: string | null): string | null => (n && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : null);
