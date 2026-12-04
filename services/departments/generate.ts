import { DEPARTMENT_NAMES, POSTS_PER_DEPT, deptId, postId } from '@ph/contracts';
import { Rng } from '@ph/kernel';

/**
 * Deterministic demo data: ~40 departments named from DEPARTMENT_NAMES, POSTS_PER_DEPT posts each (postId(d,k): the
 * seeding convention the applications service uses for candidate preferences), vacancies drawn so they SUM EXACTLY to the
 * target with at least one vacancy per post. Same (count, seed, totalVacancies) => same output.
 */

export interface GeneratedPost {
  postId: string;
  title: string;
  vacancies: number;
}
export interface GeneratedDepartment {
  deptId: string;
  name: string;
  posts: GeneratedPost[];
}

export const DEFAULT_TOTAL_VACANCIES = 3_200;
export const FULL_SCALE_CANDIDATES = 900_000;

const ROLES = ['Junior Assistant', 'Technical Officer', 'Field Inspector', 'Senior Clerk'];

/** Vacancies to generate: explicit, else scaled with the applicant pool (3,200 for 9 lakh), never fewer than one per post. */
export function targetVacancies(o: { totalVacancies?: number; targetCandidates?: number; posts: number }): number {
  const wanted = o.totalVacancies ?? (o.targetCandidates ? Math.round((DEFAULT_TOTAL_VACANCIES * o.targetCandidates) / FULL_SCALE_CANDIDATES) : DEFAULT_TOTAL_VACANCIES);
  return Math.max(o.posts, wanted);
}

export function generateDepartments(o: { count: number; seed: string; totalVacancies: number }): GeneratedDepartment[] {
  const rng = new Rng(`departments:${o.seed}`);
  const posts: GeneratedPost[] = [];
  const out: GeneratedDepartment[] = [];
  for (let d = 1; d <= o.count; d++) {
    const dept: GeneratedDepartment = { deptId: deptId(d), name: DEPARTMENT_NAMES[(d - 1) % DEPARTMENT_NAMES.length]! + (d > DEPARTMENT_NAMES.length ? ` ${Math.ceil(d / DEPARTMENT_NAMES.length)}` : ''), posts: [] };
    for (let k = 1; k <= POSTS_PER_DEPT; k++) {
      const p = { postId: postId(d, k), title: `${dept.name}: ${ROLES[(d + k) % ROLES.length]}`, vacancies: 1 };
      dept.posts.push(p);
      posts.push(p);
    }
    out.push(dept);
  }
  const total = Math.max(o.totalVacancies, posts.length);
  const extra = total - posts.length;
  // spread the remainder proportionally to random weights, then hand the few units lost to rounding to random posts
  const weights = posts.map(() => 1 + rng.int(0, 9));
  const sum = weights.reduce((a, b) => a + b, 0);
  let given = 0;
  posts.forEach((p, i) => {
    const share = Math.floor((extra * weights[i]!) / sum);
    p.vacancies += share;
    given += share;
  });
  for (let left = extra - given; left > 0; left--) posts[rng.int(0, posts.length - 1)]!.vacancies++;
  return out;
}
