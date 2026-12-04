import type { Scenario } from '../lib/runner';

// Scenario modules are registered here in id order (written after the services exist).
export const SCENARIOS: Scenario[] = [];

import { scenario01 } from './01-payment-timeout';
SCENARIOS.push(scenario01);

import { scenario02 } from './02-allocation';
SCENARIOS.push(scenario02);

import { scenario04 } from './04-admitcards-worker-killed';
SCENARIOS.push(scenario04);

import { scenario05 } from './05-photo-update-priority';
SCENARIOS.push(scenario05);

import { scenario06 } from './06-mass-card-downloads';
SCENARIOS.push(scenario06);

import { scenario07 } from './07-hub-upload-resume';
SCENARIOS.push(scenario07);

import { scenario12 } from './12-result-day';
SCENARIOS.push(scenario12);

import { scenario08 } from './08-unreadable-review-queue';
SCENARIOS.push(scenario08);

import { scenario16 } from './16-corrupt-sheet';
SCENARIOS.push(scenario16);

import { scenario15 } from './15-late-attendance';
SCENARIOS.push(scenario15);

import { scenario10 } from './10-revised-key';
SCENARIOS.push(scenario10);

import { scenario11 } from './11-scoring-crash';
SCENARIOS.push(scenario11);

import { scenario09 } from './09-objections-refunds';
SCENARIOS.push(scenario09);

import { scenario14 } from './14-corrected-revision';
SCENARIOS.push(scenario14);

import { scenario18 } from './18-merit-rebuild';
SCENARIOS.push(scenario18);

import { scenario13 } from './13-notifications-at-scale';
SCENARIOS.push(scenario13);

import { scenario17 } from './17-event-versioning';
SCENARIOS.push(scenario17);

import { scenario19 } from './19-privacy-authorisation';
SCENARIOS.push(scenario19);
