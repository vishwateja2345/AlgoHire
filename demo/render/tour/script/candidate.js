/* The words of every page are in ../../narration.js, under `candidate.<segment id>`. The candidate is Asha Rao, roll SG26000001. */
export const chapter = {
  id: 'candidate',
  part: 'Candidate',
  role: { name: 'Candidate', job: 'Applies, pays the fee, downloads the admit card and sees the result.', email: 'candidate@ssrb.demo', art: 'apply', tone: 'blue' },
  segments: [
    { id: 'card', kind: 'card' },
    {
      id: 'signin', kind: 'signin', shot: 't-login-candidate', layout: 'split', speed: 1, sync: { mark: 'desk-title', word: 'opens' },
      kicker: 'Candidate · Sign in', window: 'Sign in', title: 'Choose, confirm, in',
      camera: [
        { t: 0, view: { cx: 1920, cy: 1000, z: 2.0 } },
        { t: 'mark:dialog', lead: 0.25, view: 'mark:dialog', air: 1.5, dur: 0.6 },
        { t: 1.65, view: { cx: 1920, cy: 1000, z: 2.0 }, dur: 0.5 },
        { t: 'mark:desk-title', lead: 0.35, view: { x: 60, y: 300, w: 1820, h: 1140 }, air: 1, dur: 0.7 },
      ],
      steps: [
        { label: 'Choose the account', mark: 'role-button' },
        { label: 'Confirm', mark: 'dialog' },
        { label: 'The portal opens', mark: 'desk-title' },
      ],
    },
    {
      id: 'dashboard', kind: 'desk', shot: 't-cand-dashboard', layout: 'flip', speed: 1.3, sync: { mark: 'steps', word: 'where' },
      kicker: 'Candidate · Dashboard', window: 'Dashboard', title: 'Where you stand',
      camera: [
        { t: 0, view: 'mark:steps', air: 1.04 },
        { t: 'mark:dates', lead: 0.25, view: { x: 650, y: 380, w: 1850, h: 700 }, air: 1, dur: 0.7 },
      ],
      callouts: [
        { mark: 'steps', label: '5 of 6 steps completed', at: 'word:where', lead: 0, hold: 0.7 },
        { mark: 'what-next', label: 'Marks revised? You’re told', side: 'bottom', lead: 0, hold: 0.8 },
      ],
      facts: [{ value: 5, suffix: ' of 6', label: 'steps completed', at: 'word:where' }],
    },
    {
      id: 'application', kind: 'desk', shot: 't-cand-application', layout: 'split', speed: 1, from: 0,
      kicker: 'Candidate · Application', window: 'Online application', title: 'Submitted, roll number issued',
      camera: [
        { t: 0, view: { x: 640, y: 700, w: 1300, h: 700 }, air: 1 },
        { t: 'mark:sheet', lead: 0.3, view: { cx: 1564, cy: 632, z: 1.506 }, dur: 0.7 },
      ],
      callouts: [
        { mark: 'person', label: 'Answers are frozen', at: 'word:submitted', lead: 0, hold: 1.3 },
      ],
      facts: [
        { value: '5 Dec 2026', label: 'submitted, 17:25 IST', size: 52, at: 'word:submitted' },
        { value: 'SG26000001', label: 'roll number issued', size: 50, at: 'word:roll' },
      ],
    },
    {
      id: 'fee', kind: 'desk', shot: 't-cand-fee', layout: 'wide', speed: 1, from: -0.55,
      kicker: 'Candidate · Fee', window: 'Fee and receipts', title: 'Paid through the bank',
      camera: [
        { t: 0, view: { x: 640, y: 110, w: 1830, h: 676 }, air: 1 },
        { t: 'word:paid', view: { x: 1000, y: 128, w: 1500, h: 553 }, air: 1, dur: 0.6 },
        { t: 'word:with', view: { x: 770, y: 120, w: 1588, h: 586 }, air: 1, dur: 0.6 },
      ],
      callouts: [{ mark: 'amount', label: 'Amount paid', lead: 0.1, hold: 1.2 }],
      facts: [
        { value: 500, prefix: '₹', label: 'examination fee paid', size: 60, at: 'word:paid' },
        { value: 'PAID', label: 'confirmed by the bank', tone: 'good', size: 60, at: 'word:bank' },
        { value: 'R-000001', label: 'receipt number', size: 54, at: 'word:receipt' },
      ],
    },
    {
      id: 'admit', kind: 'desk', shot: 't-cand-admit', layout: 'flip', speed: 1.25, sync: { mark: 'qr', word: 'carries' },
      kicker: 'Candidate · Admit card', window: 'Admit card', title: 'A card anyone can verify',
      camera: [
        { t: 0, view: 'cover' },
        { t: 'mark:qr-dialog', lead: 0.3, view: 'mark:qr-dialog', air: 1.25, dur: 0.6 },
        { t: 'word:that', view: { x: 560, y: 150, w: 1960, h: 1100 }, air: 1, dur: 0.8 },
      ],
      callouts: [
        { mark: 'qr-dialog', label: 'Scan it, or type the code', lead: 0.1, hold: 0.8 },
        { mark: 'check', label: 'Anyone can check: VALID', tone: 'green', lead: 0, hold: 0.8 },
      ],
      facts: [
        { value: 1, label: 'card version: only the latest is valid', at: 'word:anyone' },
        { value: 'VALID', label: 'what the public check says', tone: 'good', size: 60, at: 'word:verify' },
      ],
    },
    {
      id: 'key', kind: 'desk', shot: 't-cand-key', layout: 'split', speed: 1.3, sync: { mark: 'fees', word: 'objections' },
      kicker: 'Candidate · Answer key', window: 'Answer key', title: 'The answer key, published',
      camera: [
        { t: 0, view: { x: 640, y: 520, w: 1850, h: 800 }, air: 1 },
        { t: 'mark:grid', lead: 0.5, view: { x: 676, y: 305, w: 1190, h: 816 }, air: 1, dur: 0.7 },
        { t: 'mark:fees', lead: 1.0, view: 'mark:fees', air: 1.1, dur: 0.7 },
      ],
      callouts: [
        { mark: 'status', label: 'Key version 1 is final', at: 0.05, lead: 0, hold: 0.5 },
        { mark: 'fees', label: 'The rules, in plain words', lead: 0.1, hold: 1.0 },
      ],
      facts: [
        { value: 150, label: 'questions in the key for this paper', at: 'word:key' },
        { value: 1, label: 'key version, declared final', at: 'word:published' },
      ],
    },
    {
      id: 'result', kind: 'desk', shot: 't-cand-result', layout: 'wide', speed: 1, from: 0,
      kicker: 'Candidate · Result', window: 'My result', title: 'Rank, score, selection',
      camera: [
        { t: 0, view: { x: 656, y: 112, w: 1824, h: 673 }, air: 1 },
        { t: 'word:the:1', view: 'mark:headline', air: 1.04, dur: 0.7 },
        { t: 'word:score', view: { x: 660, y: 870, w: 1780, h: 658 }, air: 1, dur: 0.7 },
      ],
      callouts: [
        { mark: 'headline', label: 'Marks, rank, percentile', at: 'word:rank', lead: 0, hold: 0.5 },
        { mark: 'verdict', label: 'Selected: Field Inspector', tone: 'green', at: 'word:selection', lead: 0, hold: 1.0 },
      ],
      facts: [
        { value: 27, label: 'rank, of 1,462 candidates', size: 60, at: 'word:rank' },
        { value: 125.59, decimals: 2, label: 'normalised marks', size: 60, at: 'word:score' },
        { value: 'SELECTED', label: 'Revenue: Field Inspector', tone: 'good', size: 54, at: 'word:selection' },
      ],
      sfx: [
        { t: 'word:selection', kind: 'riser', dur: 1.2, gain: 0.5 },
        { t: 'word:selection', kind: 'stamp', gain: 0.6 },
        { t: 'word:selection', kind: 'chime', gain: 0.45 },
      ],
    },
    {
      id: 'messages', kind: 'desk', shot: 't-cand-messages', layout: 'flip', speed: 1, from: 0,
      kicker: 'Candidate · Messages', window: 'Messages', title: 'Every message, kept',
      camera: [{ t: 0, view: 'all' }],
      callouts: [
        { mark: 'intro', label: 'Every message, recorded here', at: 0.05, lead: 0, hold: 1.0 },
        { mark: 'delivery', label: 'SMS delivered, 10:00 IST', align: 'right', at: 'word:sent', lead: 0, hold: 1.0 },
      ],
      facts: [
        { value: '10:00 IST', label: 'result message delivered by SMS', size: 52, at: 'word:sent' },
        { value: 1, label: 'message sent, and kept here', at: 'word:kept' },
      ],
    },
  ],
};
