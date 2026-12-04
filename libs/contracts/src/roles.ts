export const ROLES = [
  'candidate', // applicants
  'admin', // platform operators: clock, simulators, invariants, recovery tools
  'controller', // controller of examinations: centres, allocation, admit cards
  'finance', // fee ledger, refunds, reconciliation
  'scanning_ops', // scanning agency supervisors: batches, review queue, attendance oversight
  'reviewer', // human sheet reviewers
  'key_expert', // subject experts: answer keys and objections
  'results_officer', // results desk / chairman's office: normalisation, revisions, publication
  'helpdesk', // candidate helpdesk
  'department', // recruiting department (deptId claim)
  'hub', // scanning hub service account (hubId claim)
  'centre', // exam centre service account (centreId claim)
  'service', // internal service-to-service
] as const;
export type Role = (typeof ROLES)[number];

export const STAFF_ROLES: Role[] = ['admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk'];

export interface Principal {
  sub: string;
  role: Role;
  name?: string;
  deptId?: string;
  hubId?: string;
  centreId?: string;
}
