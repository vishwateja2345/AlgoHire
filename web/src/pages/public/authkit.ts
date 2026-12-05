/* Shared by the login and registration pages. */

export interface DemoAccount {
  role: string;
  email: string;
  password: string;
  note?: string;
}

/** only same-site paths may be followed after sign-in */
export const safeNext = (n: string | null): string | null => (n && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : null);

/** What each demonstration account is for, in plain words (the server's own note is only a fallback for a role not listed). */
export const ROLE_NOTE: Record<string, string> = {
  candidate: 'Applies, pays the fee, downloads the admit card, objects to the answer key, checks the result',
  admin: 'Runs the platform: examination clock, system checks and recovery tools',
  controller: 'Centres, seat allocation and admit cards',
  finance: 'Fee payments, refunds and payment disputes',
  scanning_ops: 'Answer-sheet scanning and attendance',
  centre: 'Scans admit cards at the exam centre door and marks candidates present',
  reviewer: 'Reads the answer sheets a machine could not',
  key_expert: 'Answer keys and objections',
  results_officer: 'Result preparation and publication',
  helpdesk: 'Answers candidates’ questions about their own case',
  department: 'Selection list and notifications for one recruiting department',
};
