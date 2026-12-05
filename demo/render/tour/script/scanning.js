/* The words of every page are in ../../narration.js, under `scanning.<segment id>`. */
export const chapter = {
  id: 'scanning',
  part: 'Scanning operations',
  role: { name: 'Scanning operations', job: 'Receives the answer sheets from every scan hub and watches them being read.', email: 'scanning_ops@ssrb.demo', art: 'sheet', tone: 'blue' },
  segments: [
    { id: 'card', kind: 'card' },
    {
      id: 'signin', kind: 'signin', shot: 't-login-scanning_ops', layout: 'flip', speed: 1.1,
      kicker: 'Scanning · Sign-in', window: 'Sign-in', title: 'Hubs, attendance, review',
      steps: [{ label: 'Choose Scanning', mark: 'role-button' }, { label: 'Confirm', mark: 'dialog' }, { label: 'The desk opens', mark: 'desk-title' }],
      camera: [
        { t: 0, view: 'mark:role-row', air: 1.5 },
        { t: 'mark:dialog', view: 'mark:dialog', air: 2, lead: 0.3, dur: 0.5 },
        { t: 'mark:desk-title', view: 'mark:desk-figure', air: 1.1, lead: 0.3, dur: 0.6 },
      ],
      callouts: [{ mark: 'role-row', label: 'Sheet scanning and attendance', hold: 0.7 }, { mark: 'desk-figure', label: 'Scanning is complete', hold: 1.6, tone: 'green' }],
    },
    {
      id: 'sheets', kind: 'desk', shot: 'scanning-desk', layout: 'wide',
      sync: { mark: 'hubs', word: 'accounted' },
      kicker: 'Scanning · Sheets', window: 'Scanning and review', title: 'Every sheet accounted for',
      camera: [{ t: 0, view: 'mark:summary', air: 1.1 }, { t: 'mark:hubs', view: { x: 550, y: 700, w: 1960, h: 700 }, air: 1.02, lead: 0.4, dur: 0.6 }],
      callouts: [{ mark: 'summary', label: 'Where scanning stands', hold: 2, at: 'word:sheets' }],
      facts: [
        { value: 1462, label: 'sheets received', at: 'word:sheets' },
        { value: 1462, label: 'sheets read, 0 held', tone: 'good', at: 'word:received' },
        { value: 30, label: 'scan hubs', at: 'word:accounted' },
      ],
    },
    {
      id: 'attendance', kind: 'desk', shot: 't-scanning-attendance', layout: 'split',
      sync: { mark: 'attendance', word: 'attendance' },
      kicker: 'Scanning · Attendance', window: 'Attendance', title: 'Present or absent, every one',
      camera: [{ t: 0, view: 'mark:attendance', air: 1.6 }, { t: 'word:marked', view: 'mark:attendance', air: 1.3, dur: 0.6 }],
      callouts: [{ mark: 'attendance', label: 'Present and absent', hold: 2.6, at: 'word:attendance' }],
      facts: [
        { value: 1462, label: 'present', tone: 'good', at: 'word:present' },
        { value: 52, label: 'absent', at: 'word:absent' },
      ],
    },
  ],
};
