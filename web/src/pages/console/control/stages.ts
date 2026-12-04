/* The ten stages of the exam pipeline, and which components, queues and invariants belong to each.
   Clicking a stage in the rail filters the other panels with this table. */

export type StageId = 'applications' | 'fees' | 'allocation' | 'cards' | 'exam' | 'scanning' | 'scoring' | 'results' | 'notifications' | 'departments';

export interface StageDef {
  id: StageId;
  label: string;
  /** services, worker deployments and simulators that do this stage's work */
  components: string[];
  /** numbered invariants (1-10) that protect it */
  invariants: number[];
}

export const STAGES: StageDef[] = [
  { id: 'applications', label: 'Applications', components: ['applications', 'identity'], invariants: [1] },
  { id: 'fees', label: 'Fees', components: ['payments', 'payments-worker', 'payment-gateway'], invariants: [1] },
  { id: 'allocation', label: 'Seat allocation', components: ['allocation', 'allocation-worker'], invariants: [2, 3] },
  { id: 'cards', label: 'Admit cards', components: ['admitcards', 'cards-worker', 'lookup'], invariants: [8] },
  { id: 'exam', label: 'Examination', components: ['scanning', 'scan-hub'], invariants: [4] },
  { id: 'scanning', label: 'Scanning', components: ['scanning', 'scan-worker', 'scan-hub'], invariants: [4] },
  { id: 'scoring', label: 'Scoring', components: ['keys', 'scoring', 'scoring-worker'], invariants: [4, 5, 6] },
  { id: 'results', label: 'Results', components: ['results', 'results-worker', 'lookup'], invariants: [6, 7, 8] },
  { id: 'notifications', label: 'Messages', components: ['notifications', 'notify-worker', 'sms-vendor', 'whatsapp-vendor'], invariants: [9] },
  { id: 'departments', label: 'Departments', components: ['departments', 'dispatch-worker', 'department-endpoint'], invariants: [7] },
];

export const stageById = (id: StageId | null): StageDef | undefined => STAGES.find((s) => s.id === id);

/** worker deployment (compose service) -> the service whose code it runs */
export const WORKER_OF: Record<string, string> = {
  'allocation-worker': 'allocation',
  'cards-worker': 'admitcards',
  'scan-worker': 'scanning',
  'scoring-worker': 'scoring',
  'payments-worker': 'payments',
  'notify-worker': 'notifications',
  'results-worker': 'results',
  'dispatch-worker': 'departments',
};
