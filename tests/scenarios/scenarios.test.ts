import { beforeAll, describe, expect, it } from 'vitest';
import { Stack } from '../../scenarios/lib/http';
import { formatReport, runScenario } from '../../scenarios/lib/runner';
import { SCENARIOS } from '../../scenarios/scenarios';

/**
 * Every scenario of the brief as an automated test against the RUNNING stack (docker compose up).
 * Each one provisions its own exam, injects its faults through the documented interfaces and ends with
 * every platform invariant plus simulator ground truth. Same seed => same data and same faults.
 *
 *   BASE_URL=http://localhost:8080 SCENARIO_SEED=1 SCENARIO_SCALE=tiny npx vitest run --project scenarios
 *   SCENARIO_ONLY=4,11 ...   to select scenarios
 */
const base = process.env.BASE_URL ?? 'http://localhost:8080';
const seed = process.env.SCENARIO_SEED ?? '1';
const scale = process.env.SCENARIO_SCALE ?? 'tiny';
const only = process.env.SCENARIO_ONLY?.split(',').map(Number);

describe(`brief scenarios (seed ${seed}, scale ${scale})`, () => {
  let stack: Stack;
  beforeAll(async () => {
    stack = new Stack(base);
    await stack.connect();
  });

  for (const sc of SCENARIOS) {
    if (only && !only.includes(sc.id)) continue;
    it(`#${String(sc.id).padStart(2, '0')} ${sc.title} [invariants ${sc.invariants.join(',')}]`, async () => {
      const report = await runScenario(stack, sc, { seed, scale, quiet: true });
      if (!report.ok) throw new Error(`\n${formatReport(report)}`);
      expect(report.ok).toBe(true);
      expect(report.checks.length).toBeGreaterThan(0);
    });
  }
});
