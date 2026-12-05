/* The words of every page are in ../../narration.js, under `controller.<segment id>`. */
export const chapter = {
  id: 'controller',
  part: 'Controller of Examinations',
  role: { name: 'Controller of Examinations', job: 'Runs the exam: centres, seats and admit cards.', email: 'controller@ssrb.demo', art: 'hall', tone: 'sun' },
  segments: [
    { id: 'card', kind: 'card' },
    {
      id: 'signin', kind: 'signin', shot: 't-login-controller', layout: 'flip', speed: 1.25,
      sync: { mark: 'desk-title', word: 'centres' },
      kicker: 'Controller · Sign-in', window: 'Sign-in', title: 'Runs the exam',
      steps: [{ label: 'Choose the Controller', mark: 'role-button' }, { label: 'Confirm', mark: 'dialog' }, { label: 'The desk opens', mark: 'desk-title' }],
      camera: [
        { t: 0, view: 'mark:role-row', air: 1.5 },
        { t: 'mark:dialog', view: 'mark:dialog', air: 1.4, lead: 0.25, dur: 0.4 },
        { t: 'mark:desk-title', view: 'mark:desk-figure', air: 1.1, lead: 0.2, dur: 0.6 },
        { t: 'word:admit', view: { x: 0, y: 150, w: 1500, h: 700 }, air: 1, dur: 0.5 },
      ],
      callouts: [{ mark: 'role-row', label: 'Centres, seats, admit cards', hold: 0.9 }],
    },
    {
      id: 'alloc', kind: 'desk', shot: 'alloc-determinism', layout: 'split', speed: 1.3,
      sync: { mark: 'verdict', word: 'again' },
      kicker: 'Controller · Seats', window: 'Seat allocation', title: 'Every candidate, one seat',
      camera: [
        { t: 0, view: 'cover' },
        { t: 'word:seats', view: 'mark:seated', air: 1.9, dur: 0.7 },
        { t: 'word:place', view: { x: 560, y: 900, w: 1930, h: 520 }, air: 1, dur: 0.7 },
        { t: 'word:running', view: { x: 1372, y: 906, w: 1096, h: 484 }, air: 1.15, dur: 0.6 },
      ],
      callouts: [
        { mark: 'seated', label: 'Everyone seated', at: 'word:seats', hold: 1.4, pad: 40 },
        { mark: 'verdict', label: 'Same result on recompute', at: 'word:running', hold: 1.6, tone: 'green' },
      ],
      facts: [
        { value: 1514, label: 'candidates seated', at: 'word:everyone' },
        { value: 1, label: 'seat per candidate', at: 'word:one' },
        { value: 'Identical', size: 60, label: 'when recomputed', tone: 'good', at: 'word:again' },
      ],
    },
    {
      id: 'centres', kind: 'desk', shot: 't-controller-centres', layout: 'wide',
      sync: { mark: 'shifts', word: 'seats' },
      kicker: 'Controller · Centres', window: 'Centres and seats', title: 'Centres, seats, shifts',
      camera: [
        { t: 0, view: { x: 500, y: 120, w: 2060, h: 780 }, air: 1 },
        { t: 'word:thousands', view: { x: 700, y: 120, w: 1860, h: 700 }, air: 1, dur: 0.7 },
      ],
      callouts: [
        { mark: 'count', label: '30 centres', at: 'word:centres', hold: 0.7, align: 'right' },
        { mark: 'seats', label: '1,605 seats in all', at: 'word:seats', hold: 0.5, side: 'bottom', align: 'right' },
        { mark: 'shifts', label: 'Seats in each shift', at: 'word:shifts', hold: 1.0, tone: 'navy' },
      ],
      facts: [
        { value: 30, label: 'centres', at: 'word:centres' },
        { value: 1605, label: 'seats in three shifts', at: 'word:seats' },
        { value: 3, label: 'shifts', at: 'word:shifts' },
      ],
    },
    {
      id: 'cards', kind: 'desk', shot: 'cards-desk', layout: 'split',
      sync: { mark: 'progress', word: 'issued' },
      kicker: 'Controller · Cards', window: 'Admit cards', title: 'Cards in bulk, in seconds',
      camera: [
        { t: 0, view: { x: 547, y: 170, w: 1960, h: 860 }, air: 1 },
        { t: 'word:are', view: { x: 500, y: 690, w: 1300, h: 330 }, air: 1, dur: 0.6 },
        { t: 'word:within', view: { x: 700, y: 790, w: 1200, h: 230 }, air: 1, dur: 0.5 },
      ],
      callouts: [{ mark: 'progress', label: 'All 1,514 issued', at: 'word:issued', hold: 1.2 }],
      facts: [
        { value: 1514, label: 'admit cards issued', at: 'word:issued', size: 88 },
        { value: 414, label: 'cards a second, on average', at: 'word:bulk', size: 88 },
        { value: 4, label: 'it took, start to finish', suffix: ' s', at: 'word:seconds', size: 88, tone: 'good' },
      ],
      sfx: [{ t: 'word:seconds', kind: 'chime', gain: 0.35 }],
    },
  ],
};
