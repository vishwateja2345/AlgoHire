import { uuidv5 } from '@ph/kernel';
import type { Logger, Pool } from '@ph/kernel';
import type { Role } from '@ph/contracts';
import { hashPasswordGated } from './passwords';

export interface UserRow {
  id: string;
  email: string;
  phone: string | null;
  password_hash: string;
  role: Role;
  display_name: string;
  dept_id: string | null;
  hub_id: string | null;
  centre_id: string | null;
  created_at: Date;
}

export interface UserView {
  id: string;
  role: Role;
  name: string;
  /** absent for tokens minted without an account (demo mint, service token) */
  email?: string;
  phone?: string;
  deptId?: string;
  hubId?: string;
  centreId?: string;
}

export function toUserView(r: UserRow): UserView {
  return {
    id: r.id,
    role: r.role,
    name: r.display_name,
    email: r.email,
    ...(r.phone ? { phone: r.phone } : {}),
    ...(r.dept_id ? { deptId: r.dept_id } : {}),
    ...(r.hub_id ? { hubId: r.hub_id } : {}),
    ...(r.centre_id ? { centreId: r.centre_id } : {}),
  };
}

/** E-mails are compared case-insensitively; they are stored lower-cased (the table CHECKs it). */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** Digits-only phones become E.164 with the Indian country code; returns null when it cannot be a phone number. */
export function normalizePhone(raw: string): string | null {
  const s = raw.trim().replace(/[\s().-]/g, '');
  if (/^\d{10}$/.test(s)) return `+91${s}`;
  if (/^91\d{10}$/.test(s)) return `+${s}`;
  if (/^\+\d{10,15}$/.test(s)) return s;
  return null;
}

export const isUuid = (s: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export interface DemoAccount {
  id: string;
  role: Role;
  email: string;
  password: string;
  name: string;
  note: string;
  deptId?: string;
  hubId?: string;
  centreId?: string;
}

const demo = (role: Role, local: string, password: string, name: string, note: string, scope: Pick<DemoAccount, 'deptId' | 'hubId' | 'centreId'> = {}): DemoAccount => {
  const email = `${local}@ssrb.demo`;
  // ids are derived from the e-mail so every restart / replica / fresh database yields the same account ids
  return { id: uuidv5(`demo-account:${email}`), role, email, password, name, note, ...scope };
};

/** The logins the demo and the scenario runner can rely on (only seeded when DEMO_MODE=true). */
export const DEMO_ACCOUNTS: DemoAccount[] = [
  demo('admin', 'admin', 'demo-admin-2026', 'Platform Admin', 'Platform operator: exam clock, simulators, invariants, recovery tools.'),
  demo('controller', 'controller', 'demo-controller-2026', 'Controller of Examinations', 'Centres, seat allocation and admit cards.'),
  demo('finance', 'finance', 'demo-finance-2026', 'Finance Officer', 'Fee ledger, refunds, reconciliation.'),
  demo('scanning_ops', 'scanning_ops', 'demo-scanning_ops-2026', 'Scanning Supervisor', 'Scan batches, review queue and attendance oversight.'),
  demo('reviewer', 'reviewer', 'demo-reviewer-2026', 'Sheet Reviewer', 'Human transcription of unreadable answer sheets.'),
  demo('key_expert', 'key_expert', 'demo-key_expert-2026', 'Subject Expert', 'Answer keys and objections.'),
  demo('results_officer', 'results_officer', 'demo-results_officer-2026', 'Results Officer', "Normalisation, revisions and publication (chairman's office)."),
  demo('helpdesk', 'helpdesk', 'demo-helpdesk-2026', 'Helpdesk Agent', 'Candidate helpdesk: masked lookups and timelines.'),
  demo('department', 'dept01', 'demo-dept-2026', 'Department 01 Liaison', 'Recruiting department dept-01 (selection lists).', { deptId: 'dept-01' }),
  demo('department', 'dept02', 'demo-dept-2026', 'Department 02 Liaison', 'Recruiting department dept-02 (selection lists).', { deptId: 'dept-02' }),
  demo('hub', 'hub01', 'demo-hub-2026', 'Scanning Hub 01', 'Scanning hub service account (hub-01).', { hubId: 'hub-01' }),
  demo('centre', 'centre001', 'demo-centre-2026', 'Exam Centre C-001', 'Exam centre service account (C-001).', { centreId: 'C-001' }),
  demo('candidate', 'candidate', 'demo-candidate-2026', 'Asha Rao', 'A candidate who can register, apply and pay.'),
];

/**
 * Idempotent upsert by e-mail (safe to run on every boot, on several replicas at once: each statement is its
 * own transaction and the unique e-mail constraint arbitrates). Resets the documented demo credentials.
 */
export async function seedDemoAccounts(pool: Pool, log?: Logger): Promise<number> {
  const sorted = [...DEMO_ACCOUNTS].sort((a, b) => a.email.localeCompare(b.email));
  await Promise.all(
    sorted.map(async (a) => {
      const hash = await hashPasswordGated(a.password);
      await pool.query(
        `insert into users (id, email, phone, password_hash, role, display_name, dept_id, hub_id, centre_id)
         values ($1, $2, null, $3, $4, $5, $6, $7, $8)
         on conflict (email) do update
           set password_hash = excluded.password_hash, role = excluded.role, display_name = excluded.display_name,
               dept_id = excluded.dept_id, hub_id = excluded.hub_id, centre_id = excluded.centre_id`,
        [a.id, a.email, hash, a.role, a.name, a.deptId ?? null, a.hubId ?? null, a.centreId ?? null],
      );
    }),
  );
  log?.info({ accounts: sorted.length }, 'demo accounts seeded');
  return sorted.length;
}

export const publicDemoAccounts = (): Array<{ role: Role; email: string; password: string; note: string }> =>
  DEMO_ACCOUNTS.map(({ role, email, password, note }) => ({ role, email, password, note }));
