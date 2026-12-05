/* The words of every page are in ../../narration.js, under `keys.<segment id>`. */
export const chapter = {
  id: 'keys',
  part: 'Subject expert',
  role: { name: 'Subject expert', job: 'Owns the answer key: publishes its versions and settles objections.', email: 'key_expert@ssrb.demo', art: 'keys', tone: 'green' },
  segments: [
    { id: 'card', kind: 'card' },
    {
      id: 'signin', kind: 'signin', shot: 't-login-key_expert', layout: 'split',
      speed: 1.2, sync: { mark: 'desk-title', word: 'answer' },
      kicker: 'Keys · Sign in', window: 'Sign in', title: 'Choose, confirm, in',
      camera: [
        { t: 0, view: { x: 1250, y: 560, w: 1260, h: 864 }, air: 1 },
        { t: 'mark:dialog', view: 'mark:dialog', air: 1.7, lead: 0.1 },
        { t: 'mark:desk-title', view: 'all', lead: 0.2 },
      ],
      callouts: [{ mark: 'role-row', label: 'Subject expert', hold: 0.6 }],
      steps: [
        { label: 'Choose Subject expert', mark: 'role-button' },
        { label: 'Confirm the account', mark: 'dialog' },
        { label: 'Answer keys open', mark: 'desk-title' },
      ],
    },
    {
      // scrolls at 1.25-1.8 s of the footage; the key's cells change at the clicks (3.6 s and 4.8 s)
      // the first view stops short of the table's right-hand columns (a stamp and a reason that are not for a close-up)
      id: 'versions', kind: 'desk', shot: 't-keys-versions', layout: 'flip', speed: 1.25,
      kicker: 'Keys · Versions', window: 'Answer keys and objections', title: 'Versioned, shift by shift',
      camera: [
        { t: 0, view: { x: 537, y: 300, w: 1353, h: 928 }, air: 1 },
        { t: 'mark:grid', view: 'mark:grid', air: 1, lead: 0.6 },
      ],
      callouts: [
        { mark: 'two-answers', label: 'Two answers accepted', at: 1.64, hold: 0.9 },
      ],
      facts: [
        { value: 'Version 1', size: 52, label: 'final: results are built on it', at: 'word:versioned' },
        { value: 150, label: 'questions in every shift', at: 'word:questions' },
        { value: 3, label: 'shifts, all covered by every version', at: 'word:shift' },
      ],
    },
    {
      id: 'objections', kind: 'desk', shot: 't-keys-objections', layout: 'flip',
      kicker: 'Keys · Objections', window: 'Answer keys and objections', title: 'One rule decides each',
      camera: [{ t: 0, view: { x: 500, y: 27, w: 2060, h: 1413 }, air: 1 }],
      callouts: [
        { mark: 'rule', label: 'The decision rule', at: 0.5, hold: 0.9 },
        { mark: 'standing', label: 'Where each one stands', at: 1.73, hold: 1.4 },
        { mark: 'decide', label: 'Finalising decides the rest', at: 3.98, hold: 0.9 },
      ],
      bullets: [
        { text: 'Upheld only if the key entry changed', at: 'word:candidate' },
        { text: 'No discretion', at: 'word:decided' },
        { text: 'Each decided exactly once', at: 'word:before' },
      ],
      facts: [{ value: 0, label: 'objections waiting for a decision', tone: 'good', at: 'word:finalised' }],
    },
  ],
};
