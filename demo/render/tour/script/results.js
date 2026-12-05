/* The words of every page are in ../../narration.js, under `results.<segment id>`. */
export const chapter = {
  id: 'results',
  part: 'Results officer',
  role: { name: 'Results officer', job: 'Scores and normalises the marks, publishes the result and tells everyone.', email: 'results_officer@ssrb.demo', art: 'result', tone: 'maroon' },
  segments: [
    { id: 'card', kind: 'card' },
    {
      id: 'signin', kind: 'signin', shot: 't-login-results_officer', layout: 'split',
      speed: 1.2, sync: { mark: 'desk-title', word: 'publishes' },
      kicker: 'Results · Sign in', window: 'Sign in', title: 'Choose, confirm, in',
      camera: [
        { t: 0, view: { x: 1250, y: 560, w: 1260, h: 864 }, air: 1 },
        { t: 'mark:dialog', view: 'mark:dialog', air: 1.7, lead: 0.1 },
        { t: 'mark:desk-title', view: 'all', lead: 0.2 },
      ],
      callouts: [{ mark: 'role-row', label: 'Results officer', hold: 0.6 }],
      steps: [
        { label: 'Choose Results officer', mark: 'role-button' },
        { label: 'Confirm the account', mark: 'dialog' },
        { label: 'The results desk opens', mark: 'desk-title' },
      ],
    },
    {
      // the page scrolls at 1.3-1.65 s and 3.0-3.5 s of the footage: a callout holds only between the scrolls
      id: 'scoring', kind: 'desk', shot: 't-results_officer-scoring', layout: 'flip', from: -0.15,
      kicker: 'Results · Scoring', window: 'Scoring and normalisation', title: 'Every shift on one scale',
      camera: [{ t: 0, view: { x: 500, y: 27, w: 2060, h: 1413 }, air: 1 }],
      callouts: [
        { mark: 'formula', label: 'One formula, every shift', at: 'word:then', hold: 0.6 },
        { mark: 'shifts', label: 'All moved onto 76.16', at: 3.75, hold: 1.2 },
      ],
      facts: [
        { value: 1462, label: 'sheets scored, every one', at: 'word:every' },
        { value: 83.15, decimals: 2, label: 'Shift 1 mean mark', at: 'word:shifts' },
        { value: 67.73, decimals: 2, label: 'Shift 2 mean mark', at: 'word:so' },
      ],
    },
    {
      // typing and the table closing up end at 3.5 s of the footage
      id: 'merit', kind: 'desk', shot: 't-results_officer-merit', layout: 'wide', from: -0.13, speed: 1.2,
      kicker: 'Results · Merit list', window: 'Merit list', title: 'Every candidate, ranked',
      camera: [
        { t: 0, view: { x: 540, y: 250, w: 1960, h: 724 }, air: 1 },
        { t: 'mark:top', view: { x: 540, y: 640, w: 1960, h: 724 }, air: 1, lead: 0.5 },
        { t: 2.3, view: { x: 540, y: 716, w: 1960, h: 724 }, air: 1 },
      ],
      callouts: [
        { mark: 'rule', label: 'Ranked by normalised marks', at: 'word:merit', hold: 1.3 },
        { mark: 'candidate', label: 'Selected: Revenue: Field Inspector', at: 3.2, hold: 1.2 },
      ],
      facts: [
        { value: 1462, label: 'candidates, every one ranked', at: 'word:candidate' },
        { value: 27, label: 'rank of SG26000001', at: 'word:every:1' },
        { value: 125.59, decimals: 2, label: 'normalised marks (raw 115.00)', at: 'word:post' },
      ],
    },
    {
      // the first 3.8 s of the footage hold still while the countdown ticks; the page then scrolls
      id: 'publish', kind: 'desk', shot: 'results-desk-sealed', layout: 'split', from: -0.65,
      kicker: 'Results · Publication', window: 'Publication', title: 'Sealed until its minute',
      camera: [
        { t: 0, view: { x: 500, y: 54, w: 2020, h: 1386 }, air: 1 },
        { t: 'word:stays', view: { x: 1100, y: 150, w: 1420, h: 974 }, air: 1 },
      ],
      callouts: [{ mark: 'seal', label: 'Counting down to release', at: 2.3, hold: 1.5, side: 'bottom' }],
      facts: [
        { value: 1462, label: 'eligible sheets scored: a gate check', at: 'word:gated' },
        { value: '10:00 IST', size: 60, label: 'Wed 10 Feb 2027: live for everyone at once', at: 'word:release' },
      ],
      sfx: [{ t: 'word:sealed', kind: 'lock', gain: 0.6 }],
    },
    {
      // scrolls at 1.25-1.65 s of the footage
      id: 'revisions', kind: 'desk', shot: 't-results_officer-revisions', layout: 'flip', speed: 1.2,
      kicker: 'Results · Revisions', window: 'Revisions', title: 'Corrections are numbered',
      camera: [{ t: 0, view: { x: 500, y: 27, w: 2060, h: 1413 }, air: 1 }],
      callouts: [
        { mark: 'ledger', label: 'Revision 1: live', at: 0.1, hold: 0.6 },
        { mark: 'lineage', label: 'Tracks what it replaces', at: 2.4, hold: 0.5 },
      ],
      facts: [
        { value: 'Revision 1', size: 56, label: 'live now: the first publication', at: 'word:correction' },
        { value: 1462, label: 'candidates in it', at: 'word:numbered' },
      ],
    },
    {
      // the table closes up at 2.25 s; the heading below it (a typo in the product) shows from 3.55 s, so the camera stays above it and the page ends before the scroll at 4.05 s
      id: 'selections', kind: 'desk', shot: 't-results_officer-selections', layout: 'wide', from: 0.1,
      kicker: 'Results · Selections', window: 'Selections by post', title: 'Each post, its own cut-off',
      camera: [
        { t: 0, view: { x: 560, y: 716, w: 1960, h: 724 }, air: 1 },
        { t: 1.9, view: { x: 560, y: 576, w: 1960, h: 724 }, air: 1, dur: 0.7 },
      ],
      callouts: [
        { mark: 'posts', label: 'Every post, its vacancies', at: 0.05, hold: 1.35 },
        { mark: 'cutoff', label: 'Cut-off: the last selected', at: 2.9, hold: 0.7 },
      ],
      facts: [
        { value: 80, label: 'posts, each with its vacancies', at: 'word:post' },
        { value: 6, label: 'vacancies, all filled', at: 'word:vacancies' },
        { value: 107.26, decimals: 2, label: 'cut-off marks, at position 167', at: 3.0 },
      ],
    },
    {
      // scrolls at 2.25-2.8 s and 3.9-4.3 s of the footage
      id: 'campaign', kind: 'desk', shot: 't-results_officer-campaign', layout: 'split',
      kicker: 'Results · Campaign', window: 'Notification campaigns', title: 'Every candidate, told',
      camera: [
        { t: 0, view: 'mark:reached', air: 1.5 },
        { t: 'mark:channels', view: 'mark:channels', air: 1.2, lead: 0.8 },
        { t: 'mark:clock', view: 'mark:clock', air: 1.2, lead: 0.8 },
      ],
      callouts: [
        { mark: 'reached', label: 'Every candidate reached', at: 0.4, hold: 1.4 },
        { mark: 'channels', label: 'Every message tracked', at: 2.9, hold: 0.6 },
        { mark: 'clock', label: 'Every step, timed', at: 4.4, hold: 1.0 },
      ],
      facts: [
        { value: 1462, label: 'candidates reached: 100%', at: 'word:reaches' },
        { value: 25, label: 'needed another channel', at: 'word:delivery' },
        { value: '2 min 33 s', size: 56, label: 'to reach every candidate', at: 'word:message' },
      ],
    },
  ],
};
