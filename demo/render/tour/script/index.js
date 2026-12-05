/* The tour, chapter by chapter, in the order of an examination's life. Each chapter file exports `chapter = { id, part, role?, segments: [...] }` (see ../kinds.js for the segment kinds). */
import { chapter as open } from './open.js';
import { chapter as front } from './front.js';
import { chapter as candidate } from './candidate.js';
import { chapter as finance } from './finance.js';
import { chapter as controller } from './controller.js';
import { chapter as centre } from './centre.js';
import { chapter as scanning } from './scanning.js';
import { chapter as reviewer } from './reviewer.js';
import { chapter as keys } from './keys.js';
import { chapter as results } from './results.js';
import { chapter as dept } from './dept.js';
import { chapter as helpdesk } from './helpdesk.js';
import { chapter as admin } from './admin.js';
import { chapter as numbers } from './numbers.js';
import { chapter as close } from './close.js';

export const SCRIPT = [open, front, candidate, finance, controller, centre, scanning, reviewer, keys, results, dept, helpdesk, admin, numbers, close];
