import { Rng, errMsg, sleep } from '@ph/kernel';
import { Stack } from './http';

export type ScaleName = 'tiny' | 'small' | 'medium' | 'large' | 'full';
export const SCALE_NAMES: ScaleName[] = ['tiny', 'small', 'medium', 'large', 'full'];

export interface Check {
  name: string;
  ok: boolean;
  detail?: unknown;
}

export interface ScenarioReport {
  id: number;
  title: string;
  examId: string;
  seed: string;
  scale: string;
  ok: boolean;
  durationMs: number;
  checks: Check[];
  error?: string;
  steps: Array<{ name: string; ms: number }>;
}

export interface ScenarioCtx {
  stack: Stack;
  examId: string;
  seed: string;
  scale: string;
  rng: Rng;
  /** pick a size by scale: ctx.pick({ tiny: 200, small: 1000, medium: 5000, large: 20000, full: 900000 }) */
  pick(sizes: Partial<Record<ScaleName, number>> & { tiny: number }): number;
  log(msg: string): void;
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** soft assertion: records and continues so one run reports every violated invariant */
  check(name: string, ok: boolean, detail?: unknown): boolean;
  eq<T>(name: string, actual: T, expected: T): boolean;
  /** register undo actions (resume paused services, reset simulators, reset clock); always run, in reverse order */
  onCleanup(fn: () => Promise<void>): void;
  /** extra end-of-scenario checks (simulator ground truth); run together with the platform invariants */
  finalChecks(fn: () => Promise<void>): void;
}

export interface Scenario {
  id: number;
  slug: string;
  title: string;
  /** brief invariants (1..10) this scenario stresses */
  invariants: number[];
  level: 'minimum' | 'strong' | 'outstanding';
  run(ctx: ScenarioCtx): Promise<void>;
}

export interface RunOptions {
  seed: string;
  scale: string;
  quiet?: boolean;
  examId?: string;
  log?: (s: string) => void;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export async function runScenario(stack: Stack, sc: Scenario, o: RunOptions): Promise<ScenarioReport> {
  const t0 = Date.now();
  const examId = o.examId ?? `s${pad(sc.id)}-${o.seed.toLowerCase().replace(/[^a-z0-9]/g, '')}-${Date.now().toString(36).slice(-4)}`;
  const rng = new Rng(`${sc.id}:${o.seed}`);
  const checks: Check[] = [];
  const steps: Array<{ name: string; ms: number }> = [];
  const cleanups: Array<() => Promise<void>> = [];
  const finals: Array<() => Promise<void>> = [];
  const out = o.log ?? ((s: string) => console.log(s));

  const ctx: ScenarioCtx = {
    stack,
    examId,
    seed: o.seed,
    scale: o.scale,
    rng,
    pick: (sizes) => {
      const explicit = Number(o.scale);
      if (Number.isFinite(explicit) && explicit > 0) return Math.max(1, Math.round(explicit));
      return (sizes as Record<string, number>)[o.scale] ?? sizes.tiny;
    },
    log: (m) => !o.quiet && out(`    ${m}`),
    step: async (name, fn) => {
      const s = Date.now();
      if (!o.quiet) out(`  > ${name}`);
      try {
        return await fn();
      } finally {
        steps.push({ name, ms: Date.now() - s });
      }
    },
    check: (name, ok, detail) => {
      checks.push({ name, ok, detail: ok ? undefined : detail });
      if (!o.quiet) out(`    ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `  ${short(detail)}`}`);
      return ok;
    },
    eq: (name, actual, expected) => ctx.check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected }),
    onCleanup: (fn) => void cleanups.push(fn),
    finalChecks: (fn) => void finals.push(fn),
  };

  if (!o.quiet) out(`\n#${pad(sc.id)} ${sc.title}\n  exam ${examId} · seed ${o.seed} · scale ${o.scale}`);
  let error: string | undefined;
  try {
    await sc.run(ctx);
    for (const f of finals) await f();
    await ctx.step('verify every platform invariant', async () => {
      const inv = await waitForInvariants(stack, examId);
      ctx.check(`all ${inv.checked} service invariants hold`, inv.ok, { failed: inv.failed, unreachable: inv.unreachable });
      for (const f of inv.failed) ctx.check(`${f.service}: ${f.id} ${f.name}`, false, f.detail);
    });
  } catch (e) {
    error = errMsg(e);
    ctx.check('scenario completed without error', false, error);
  } finally {
    for (const c of cleanups.reverse()) await c().catch((e) => out(`    cleanup failed: ${errMsg(e)}`));
  }
  const ok = !error && checks.every((c) => c.ok);
  return { id: sc.id, title: sc.title, examId, seed: o.seed, scale: o.scale, ok, durationMs: Date.now() - t0, checks, error, steps };
}

/** Invariants are evaluated against settled state: retry briefly while an in-flight handler finishes. */
async function waitForInvariants(stack: Stack, examId: string) {
  let last = await stack.invariants(examId);
  for (let i = 0; i < 5 && !last.ok; i++) {
    await sleep(1500);
    last = await stack.invariants(examId);
  }
  return last;
}

function short(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s && s.length > 260 ? `${s.slice(0, 260)}…` : (s ?? '');
}

export function formatReport(r: ScenarioReport): string {
  const bad = r.checks.filter((c) => !c.ok);
  const head = `${r.ok ? 'PASS' : 'FAIL'}  #${pad(r.id)} ${r.title}  (${(r.durationMs / 1000).toFixed(1)}s, ${r.checks.length} checks, exam ${r.examId})`;
  return [head, ...bad.map((c) => `      x ${c.name} ${short(c.detail)}`)].join('\n');
}
