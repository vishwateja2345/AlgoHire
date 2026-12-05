/* The words of every page are in ../../narration.js, under `reviewer.<segment id>`. */
export const chapter = {
  id: 'reviewer',
  part: 'Sheet reviewer',
  role: { name: 'Sheet reviewer', job: 'Transcribes any answer sheet the scanner could not read with confidence.', email: 'reviewer@ssrb.demo', art: 'sheet', tone: 'maroon' },
  segments: [
    { id: 'card', kind: 'card' },
    {
      id: 'signin', kind: 'signin', shot: 't-login-reviewer', layout: 'split',
      speed: 1.1, sync: { mark: 'desk-title', word: 'person' },
      kicker: 'Reviewer · Sign in', window: 'Sign in', title: 'Choose, confirm, in',
      camera: [
        { t: 0, view: { x: 1250, y: 560, w: 1260, h: 864 }, air: 1 },
        { t: 'mark:dialog', view: 'mark:dialog', air: 1.7, lead: 0.1 },
        { t: 'mark:desk-title', view: 'all', lead: 0.2 },
      ],
      callouts: [{ mark: 'role-row', label: 'Sheet reviewer', hold: 0.6 }],
      steps: [
        { label: 'Choose Sheet reviewer', mark: 'role-button' },
        { label: 'Confirm the account', mark: 'dialog' },
        { label: 'Scanning and review opens', mark: 'desk-title' },
      ],
    },
    {
      id: 'queue', kind: 'desk', shot: 't-reviewer-queue', layout: 'flip', from: 0.3, speed: 1.15,
      kicker: 'Reviewer · Queue', window: 'Scanning and review', title: 'Held until resolved',
      camera: [
        { t: 0, view: 'mark:queue', air: 1.35 },
        { t: 'mark:clean', view: 'mark:clean', air: 1.1 },
        { t: 'mark:rule', view: 'mark:rule', air: 1.1 },
      ],
      callouts: [
        { mark: 'queue', label: 'Every reason, counted', hold: 0.9 },
        { mark: 'clean', label: 'Nothing waiting', tone: 'green', hold: 0.8 },
        { mark: 'rule', label: 'Publication waits for it', hold: 0.8, side: 'bottom' },
      ],
      bullets: [
        { text: 'Each sheet waits under its reason', at: 'word:requiring' },
        { text: 'Every decision carries a name', at: 'word:review' },
        { text: 'Publication stays blocked until the queue is clear', at: 'word:until' },
      ],
      facts: [{ value: 0, label: 'sheets waiting for a person', tone: 'good', at: 'word:resolved' }],
    },
  ],
};
