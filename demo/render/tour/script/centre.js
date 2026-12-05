/* The words of every page are in ../../narration.js, under `centre.<segment id>`. */
export const chapter = {
  id: 'centre',
  part: 'Exam centre',
  role: { name: 'Exam centre', job: 'Checks candidates in at the gate and marks their attendance.', email: 'centre001@ssrb.demo', art: 'verify', tone: 'green' },
  segments: [
    { id: 'card', kind: 'card' },
    {
      id: 'signin', kind: 'signin', shot: 't-login-centre', layout: 'split', speed: 1.5,
      sync: { mark: 'desk-title', word: 'opens' },
      kicker: 'Exam centre · Sign-in', window: 'Sign-in', title: 'A login for each centre',
      steps: [{ label: 'Choose the centre', mark: 'role-button' }, { label: 'Confirm', mark: 'dialog' }, { label: 'The desk opens', mark: 'desk-title' }],
      camera: [
        { t: 0, view: 'mark:role-row', air: 1.5 },
        { t: 'mark:dialog', view: 'mark:dialog', air: 2, lead: 0.3, dur: 0.5 },
        { t: 'mark:desk-title', view: 'mark:desk-figure', air: 1.1, lead: 0.3, dur: 0.6 },
      ],
      callouts: [{ mark: 'role-row', label: 'Scans cards at the door', hold: 0.7 }],
    },
    {
      id: 'checkin', kind: 'desk', shot: 'checkin-desk', tag: 'Camera feed: a clip of the real card',
      sync: { mark: 'camera', word: 'scans' },
      kicker: 'Exam centre · Check-in', title: 'Scan, admit, mark present',
      camera: [{ t: 0, view: 'cover' }],
      callouts: [
        { mark: 'progress-before', label: '12 present so far', hold: 0.6, at: 0.35, size: 26, pad: 4 },
        { mark: 'camera', label: 'Scans the QR code', hold: 1.0, at: 'word:each', size: 26, pad: 4 },
        { mark: 'verdict', label: 'Marked present at 13:52', hold: 1.8, at: 'word:marks', tone: 'green', size: 26, pad: 4 },
      ],
      facts: [
        { value: 'Admit', label: 'genuine, current card', tone: 'good', at: 'word:card' },
        { value: '13:52', label: 'marked present', at: 'word:marks' },
        { value: '13 of 18', size: 70, label: 'seats now present', at: 'word:present' },
      ],
      sfx: [{ t: 'word:scans', kind: 'click', gain: 0.6 }, { t: 'word:card', kind: 'scan', gain: 0.8 }],
    },
    {
      id: 'count', kind: 'desk', shot: 'checkin-desk', layout: 'split', from: 3.2, tag: 'Camera feed: a clip of the real card',
      kicker: 'Exam centre · Attendance', window: 'Check-in desk', title: 'Attendance, as it happens',
      camera: [{ t: 0, view: { cx: 820, cy: 563, z: 2.1 } }],
      facts: [
        { value: 13, label: 'present', tone: 'good', at: 0.44, fmt: (v) => String(v >= 12.5 ? 13 : 12) },
        { value: 5, label: 'not yet checked in', at: 0.44, fmt: (v) => String(v >= 4.81 ? 5 : 6) },
        { value: '18', label: 'seats in this shift', at: 1.0 },
      ],
    },
  ],
};
