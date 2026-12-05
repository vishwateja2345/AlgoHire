/* The words of every page are in ../../narration.js, under `finance.<segment id>`. */
export const chapter = {
  id: 'finance',
  part: 'Finance',
  role: { name: 'Finance', job: 'Sees every payment, reconciles the bank, handles waivers, disputes and refunds.', email: 'finance@ssrb.demo', art: 'fee', tone: 'sun' },
  segments: [
    { id: 'card', kind: 'card' },
    {
      id: 'signin', kind: 'signin', shot: 't-login-finance', layout: 'split', speed: 1.3,
      sync: { mark: 'desk-title', word: 'every:1' },
      kicker: 'Finance · Sign-in', window: 'Sign-in', title: 'Every payment, every dispute',
      steps: [{ label: 'Choose Finance', mark: 'role-button' }, { label: 'Confirm', mark: 'dialog' }, { label: 'The desk opens', mark: 'desk-title' }],
      camera: [
        { t: 0, view: 'mark:role-row', air: 1.5 },
        { t: 'mark:dialog', view: 'mark:dialog', air: 1.4, lead: 0.25, dur: 0.4 },
        { t: 'mark:desk-title', view: 'mark:desk-figure', air: 1.1, lead: 0.2, dur: 0.6 },
        { t: 'word:dispute', view: { x: 556, y: 1140, w: 1100, h: 200 }, air: 1.1, dur: 0.5 },
      ],
      callouts: [{ mark: 'role-row', label: 'Payments, refunds, disputes', hold: 0.9 }],
    },
    {
      id: 'ledger', kind: 'desk', shot: 't-finance-ledger', layout: 'wide', speed: 1.25,
      sync: { mark: 'payments', word: 'paid' },
      kicker: 'Finance · Payments', window: 'Finance desk', title: 'Money in, money out',
      camera: [{ t: 0, view: 'cover' }, { t: 'word:paid', view: { x: 560, y: 520, w: 1940, h: 600 }, air: 1.02, dur: 0.6 }],
      callouts: [
        { mark: 'payments', label: 'Fees paid', hold: 0.5 },
        { mark: 'waivers', label: 'Fees waived', hold: 0.45, tone: 'navy', align: 'right' },
        { mark: 'net', label: 'Total collected', hold: 0.3, tone: 'green', align: 'right' },
      ],
      facts: [
        { value: 13, label: 'payments received', at: 'word:paid' },
        { value: 2, label: 'fees waived', at: 'word:waived' },
        { value: 6500, prefix: '₹', label: 'collected, nothing refunded', at: 'word:total', tone: 'good' },
      ],
    },
    {
      id: 'disputes', kind: 'desk', shot: 't-finance-disputes', layout: 'wide',
      sync: { mark: 'refunds', word: 'disagree' },
      kicker: 'Finance · Disputes', window: 'Disputes', title: 'Nothing in dispute',
      camera: [{ t: 0, view: { x: 480, y: 560, w: 2080, h: 880 }, air: 1 }],
      callouts: [
        { mark: 'disputes', label: 'Disputes: none open', at: 'word:disputes', hold: 0.6, align: 'right' },
        { mark: 'none', label: 'Bank and confirmation agree', at: 'word:when', hold: 0.7, tone: 'green', align: 'right' },
        { mark: 'refunds', label: 'Refunds: none yet', at: 'word:disagree', hold: 1.0, align: 'right' },
      ],
      facts: [
        { value: 0, label: 'payments in dispute', at: 'word:only', tone: 'good' },
        { value: 0, label: 'refunds processed', at: 'word:disagree', tone: 'good' },
      ],
    },
  ],
};
