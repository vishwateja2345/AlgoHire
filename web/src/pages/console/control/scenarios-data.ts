/* The 18 scenarios of the assessment, in one line each, with where in this room to watch them.
   Nothing here is a result: the pass/fail of a run is printed by the scenario runner (`npm run scenario -- run <n>`) and by the invariants panel. */

export interface ScenarioDef {
  n: number;
  title: string;
  /** what to look at in the control room while it runs */
  watch?: string;
}

export const SCENARIOS: ScenarioDef[] = [
  { n: 1, title: 'An applicant pays; the gateway times out, then sends the success callback twice, one of them an hour late.', watch: 'Payment gateway panel: slow order creation, 2 callbacks per payment; advance the clock by 1 h.' },
  { n: 2, title: 'Allocation for 9 lakh applicants: no centre overfilled, every accessibility need met, an identical result when run again.', watch: 'Invariants 2 and 3; Allocation stage in the rail.' },
  { n: 3, title: 'A centre with 900 candidates cancels three days before the exam: they move, cards are reissued, old cards turn invalid, each is told once.', watch: 'Admit cards stage; jobs.cards.render; invariant 8.' },
  { n: 4, title: 'Admit card generation for 9 lakh runs in the background; a worker is killed halfway; the run finishes with no gaps and no duplicates.', watch: 'Kill cards-worker; jobs.cards.render stalls, then drains again.' },
  { n: 5, title: 'A candidate updates their photo after the card was generated: only their card is regenerated, ahead of the bulk run.', watch: 'jobs.cards.render (priority queue).' },
  { n: 6, title: 'Thousands download admit cards while generation is still running; they see where theirs is and nothing falls over.', watch: 'lookup and admitcards tiles; q.lookup.cards.' },
  { n: 7, title: 'A hub\u2019s upload breaks halfway and resumes; another hub uploads the same batch twice.', watch: 'Scan hub panel; Scanning stage.' },
  { n: 8, title: '3,000 sheets cannot be read by machine: they go to a review queue and scoring does not wait unless it must.', watch: 'Scanning stage: review items open.' },
  { n: 9, title: '12,000 objections are filed and paid for; upheld ones are refunded exactly once.', watch: 'Invariant 1; jobs.payments.refund.' },
  { n: 10, title: 'The revised key changes 3 answers and drops 1 question: affected sheets are re-scored, normalisation recomputed, candidates see why marks changed.', watch: 'Scoring stage; jobs.scoring.rescore.' },
  { n: 11, title: 'A scoring worker crashes halfway through re-scoring 3 lakh sheets.', watch: 'Kill scoring-worker; jobs.scoring.rescore and q.scoring.sheets.' },
  { n: 12, title: 'Results go live at the announced minute, for everyone at once; lookups keep working at peak with the scoring services stopped.', watch: 'Pause scoring and scoring-worker; jump the exam clock to the minute.' },
  { n: 13, title: '9 lakh SMS go through a vendor limited to 100 a second that silently drops 2%; unreached candidates are reached another way; nobody gets a duplicate.', watch: 'SMS vendor panel: drop rate, rate limit; jobs.notify.sms.' },
  { n: 14, title: 'After publication one shift\u2019s normalisation is found wrong: a corrected revision is published, ranks change, every department is told, including one whose endpoint is down for a day.', watch: 'Department endpoint panel: take one department down, advance the clock by 1 day.' },
  { n: 15, title: 'Attendance from an offline centre arrives hours late and out of order; a sheet uploaded for a candidate marked absent is flagged, not scored.', watch: 'Exam stage; invariant 4.' },
  { n: 16, title: 'A corrupt sheet image enters the queue: it blocks nothing behind it and someone is told.', watch: 'jobs.scan.read; dead letters drawer; notifications alerts.' },
  { n: 17, title: 'One event type changes shape: services on the old and new versions run side by side and nothing breaks.', watch: 'Event versions panel: retire card.issued v1 is refused while the legacy consumer lives.' },
  { n: 18, title: 'The merit list is deleted and rebuilt from the system\u2019s own history; it matches the published one exactly.', watch: 'Results stage; invariant 7 (digests).' },
];

export const SCALES = ['tiny', 'small', 'medium', 'large', 'full'] as const;

/** repo-relative documents (the gateway does not serve them) */
export const DOCS: Array<{ path: string; what: string }> = [
  { path: 'README.md', what: 'one-command setup, demo logins, tests, scenarios, load test, scaling a worker' },
  { path: 'docs/solution.md', what: 'requirements, decisions, invariants and how each is enforced' },
  { path: 'docs/events.md', what: 'every event and queue: shapes, versions, producers, consumers, retries' },
  { path: 'docs/openapi.yaml', what: 'every public and department endpoint' },
  { path: 'docs/dev-guide.md', what: 'how a service and a worker are built' },
  { path: 'docs/operations.md', what: 'release day and result day: what scales, what breaks first' },
];
