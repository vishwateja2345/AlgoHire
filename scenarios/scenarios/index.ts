import type { Scenario } from '../lib/runner';
import { scenario01 } from './01-payment-timeout';
import { scenario02 } from './02-allocation';
import { scenario03 } from './03-centre-cancellation';
import { scenario04 } from './04-admitcards-worker-killed';
import { scenario05 } from './05-photo-update-priority';
import { scenario06 } from './06-mass-card-downloads';
import { scenario07 } from './07-hub-upload-resume';
import { scenario08 } from './08-unreadable-review-queue';
import { scenario09 } from './09-objections-refunds';
import { scenario10 } from './10-revised-key';
import { scenario11 } from './11-scoring-crash';
import { scenario12 } from './12-result-day';
import { scenario13 } from './13-notifications-at-scale';
import { scenario14 } from './14-corrected-revision';
import { scenario15 } from './15-late-attendance';
import { scenario16 } from './16-corrupt-sheet';
import { scenario17 } from './17-event-versioning';
import { scenario18 } from './18-merit-rebuild';
import { scenario19 } from './19-privacy-authorisation';
import { scenario20 } from './20-rolling-outages';
import { scenario21 } from './21-chaos-soak';
import { scenario22 } from './22-exam-day-checkin';

export const SCENARIOS: readonly Scenario[] = [
  scenario01,
  scenario02,
  scenario03,
  scenario04,
  scenario05,
  scenario06,
  scenario07,
  scenario08,
  scenario09,
  scenario10,
  scenario11,
  scenario12,
  scenario13,
  scenario14,
  scenario15,
  scenario16,
  scenario17,
  scenario18,
  scenario19,
  scenario20,
  scenario21,
  scenario22,
];
