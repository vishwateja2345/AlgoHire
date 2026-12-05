/* The words of every page are in ../../narration.js, under `front.<segment id>`. The front door has no role card: it is the public face of the portal. */
export const chapter = {
  id: 'front',
  part: 'The front door',
  segments: [
    {
      id: 'home', kind: 'desk', shot: 't-home', layout: 'wide', speed: 1, sync: { mark: 'notice-board', word: 'notices' },
      kicker: 'Front door · Home', window: 'Public portal · Home', title: 'The public portal',
      camera: [
        { t: 0, view: 'cover' },
        { t: 'mark:notice-board', lead: 0.6, view: { x: 40, y: 190, w: 1800, h: 665 }, air: 1, dur: 0.8 },
        { t: 'mark:charter', lead: 0.3, view: { x: 650, y: 255, w: 1860, h: 686 }, air: 1, dur: 0.8 },
      ],
      callouts: [
        { mark: 'quick-links', label: 'Candidate corner', side: 'bottom', lead: 0.3, hold: 0.9 },
        { mark: 'charter', label: 'One seat, one valid card', align: 'right', at: 'word:admit', lead: 0, hold: 1.0 },
      ],
      facts: [
        { value: 4, label: 'notices on the board', size: 60, at: 'word:notices' },
        { value: '10 Feb', label: 'results declared, 10:00 IST', size: 60, at: 'word:results' },
        { value: 1514, label: 'admit cards, each with a QR code', size: 60, at: 'word:verify' },
      ],
    },
    {
      id: 'notices', kind: 'desk', shot: 't-notices', layout: 'flip', speed: 1, from: 0,
      kicker: 'Front door · Notices', window: 'Public portal · Notices', title: 'Every notice, in full',
      camera: [
        { t: 0, view: { x: 90, y: 276, w: 1700, h: 1164 }, air: 1 },
        { t: 'mark:notice', lead: 0.9, view: 'mark:notice', air: 1.1, dur: 0.8 },
        { t: 'mark:schedule', lead: 0.55, view: 'mark:schedule', air: 1.2, dur: 0.8 },
      ],
      callouts: [
        { mark: 'register', label: 'Every official notice', at: 0.05, lead: 0, hold: 0.8 },
        { mark: 'notice', label: 'Newest first, opened in full', at: 'word:newest', lead: 0, hold: 1.0 },
        { mark: 'schedule', label: 'The exam schedule, in full', lead: 0, hold: 0.9 },
      ],
      facts: [
        { value: 1462, label: 'candidates in the result notice', at: 'word:first' },
        { value: 3, label: 'shifts over 2 days', at: 'word:text' },
      ],
    },
    {
      id: 'help', kind: 'desk', shot: 't-help', layout: 'split', speed: 1, sync: { mark: 'faq', word: 'candidates' },
      kicker: 'Front door · Help', window: 'Public portal · Help and FAQs', title: 'Help without signing in',
      camera: [
        { t: 0, view: { x: 90, y: 276, w: 1700, h: 1164 }, air: 1 },
        { t: 'mark:status', lead: 0.7, view: { x: 88, y: 190, w: 1680, h: 1200 }, air: 1, dur: 0.8 },
        { t: 'mark:faq', lead: 0.6, view: { x: 60, y: 70, w: 1780, h: 1270 }, air: 1, dur: 0.8 },
      ],
      callouts: [
        { mark: 'checker', label: 'No sign-in needed', lead: 0.3, hold: 0.4 },
        { mark: 'faq', label: 'Most-asked questions', lead: 0.3, hold: 0.3 },
        { mark: 'answer', label: 'Charged twice? Refunded once', lead: 0.3, hold: 0.9 },
      ],
      facts: [
        { value: 2, label: 'tools that need no sign-in', at: 'word:self-service' },
        { value: 500, prefix: '₹', label: 'one fee per applicant', at: 'word:most' },
      ],
    },
    {
      id: 'lookup', kind: 'desk', shot: 't-results-lookup', layout: 'flip', speed: 1.4, sync: { mark: 'headline', word: 'birth' },
      kicker: 'Front door · Results', window: 'Public portal · Results', title: 'Look up a result',
      camera: [
        { t: 0, view: { x: 60, y: 160, w: 1700, h: 1000 }, air: 1 },
        { t: 'mark:headline', lead: 0.55, view: { x: 380, y: 300, w: 1900, h: 1140 }, air: 1, dur: 0.7 },
      ],
      callouts: [{ mark: 'headline', label: 'Score report, no sign-in', align: 'right', lead: 0.25, hold: 0.8 }],
      facts: [
        { value: 'SG26000001', label: 'roll number', size: 50, at: 'word:roll' },
        { value: '21 Jul 1999', label: 'date of birth', size: 52, at: 'word:date' },
      ],
    },
    {
      id: 'verify', kind: 'desk', shot: 't-verify-public', layout: 'split', speed: 1, sync: { mark: 'verdict', word: 'genuine' },
      kicker: 'Front door · Verify', window: 'Public portal · Verify an admit card', title: 'Is this card genuine?',
      camera: [
        { t: 0, view: { x: 40, y: 430, w: 1900, h: 1010 }, air: 1 },
        { t: 'mark:verdict', lead: 0.55, view: 'mark:verdict', air: 1.2, dur: 0.7 },
        { t: 'mark:card-facts', lead: 0.45, view: 'mark:card-facts', air: 1.12, dur: 0.7 },
      ],
      callouts: [
        { mark: 'code', label: 'Code from the card', lead: 0.25, hold: 0.35 },
        { mark: 'verdict', label: 'Valid, and still current', tone: 'green', lead: 0, hold: 0.8 },
        { mark: 'card-facts', label: 'No name, no photograph', lead: 0, hold: 1.0 },
      ],
      facts: [
        { value: 'VALID', label: 'genuine and current', tone: 'good', size: 60, at: 'word:genuine' },
        { value: 1, label: 'card version, and it is current', at: 'word:signing' },
      ],
      sfx: [{ t: 'word:genuine', kind: 'chime', gain: 0.45 }],
    },
    {
      id: 'register', kind: 'desk', shot: 't-register', layout: 'wide', speed: 1.2, from: 0.5,
      kicker: 'Front door · Register', window: 'Public portal · Register', title: 'One form, once',
      camera: [
        { t: 0, view: { cx: 1280, cy: 939, z: 1.524 } },
        { t: 'end:once', view: { cx: 1280, cy: 640, z: 1.524 }, dur: 0.7 },
      ],
      callouts: [{ mark: 'after-you-register', label: 'One profile, every exam', side: 'bottom', at: 'word:profile', hold: 1.6 }],
      facts: [
        { value: 4, label: 'details in one form', size: 60, at: 'word:form' },
        { value: 1, label: 'profile, kept and reused', size: 60, at: 'word:profile' },
        { value: 3, label: 'steps after you register', size: 60, at: 'word:exam' },
      ],
    },
    {
      id: 'signin', kind: 'desk', shot: 't-login-tabs', layout: 'flip', speed: 1.3, sync: { mark: 'group-departments', word: 'desk' },
      kicker: 'Front door · Sign in', window: 'Public portal · Sign in', title: 'One page, every desk',
      camera: [
        { t: 0, view: 'cover' },
        { t: 'mark:group-officials', lead: 0.5, view: { cx: 1920, cy: 600, z: 2.0 }, dur: 0.8 },
      ],
      callouts: [{ mark: 'group-departments', label: '2 recruiting departments', align: 'right', lead: 0, hold: 0.8 }],
      facts: [
        { value: 1, label: 'candidate account', size: 60, at: 'word:account' },
        { value: 9, label: 'officials’ desks', size: 60, at: 'word:every' },
        { value: 2, label: 'recruiting departments', size: 60, at: 'word:desk' },
      ],
    },
  ],
};
