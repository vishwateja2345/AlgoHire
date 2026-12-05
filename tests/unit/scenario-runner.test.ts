import { describe, expect, it, vi } from 'vitest';
import { Stack } from '../../scenarios/lib/http';
import { ComponentCtl, directBase } from '../../scenarios/lib/hardening';
import { simUrlForPlatform } from '../../scenarios/lib/pubworld';
import { runScenario } from '../../scenarios/lib/runner';
import type { Scenario } from '../../scenarios/lib/runner';

const options = { seed: 'audit', scale: 'tiny', quiet: true };
const fixture = (run: Scenario['run']): Scenario => ({ id: 99, slug: 'test', title: 'Test scenario', invariants: [], level: 'minimum', run });

it('uses the Compose network URL for service-to-simulator webhooks when the runner is on the host', async () => {
  vi.stubEnv('SCENARIO_PROCESS_CONTROL', 'compose');
  vi.stubEnv('SERVICE_HOST_MODE', undefined);
  vi.stubEnv('SERVICE_URL_DEPARTMENT_ENDPOINT', undefined);
  try {
    expect(await simUrlForPlatform('department-endpoint', 8205)).toBe('http://department-endpoint:8205');
    vi.stubEnv('SERVICE_URL_DEPARTMENT_ENDPOINT', 'http://fixture:8080/');
    expect(await simUrlForPlatform('department-endpoint', 8205)).toBe('http://fixture:8080');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('pauses and resumes the scoring API and its separate worker in Compose', async () => {
  const stack = new Stack('http://localhost:8080');
  const call = vi.spyOn(stack.chaos, 'call').mockResolvedValue({});
  const control = new ComponentCtl(stack);
  vi.spyOn(control, 'mechanism').mockResolvedValue('compose');
  await control.take('scoring', 'pause');
  await control.give('scoring');
  expect(call.mock.calls).toEqual([
    ['scoring', 'pause'], ['scoring-worker', 'pause'],
    ['scoring', 'resume'], ['scoring-worker', 'resume'],
  ]);
});

it('uses the selected gateway base for direct gateway probes', () => {
  vi.stubEnv('DIRECT_URL_GATEWAY', undefined);
  try {
    expect(directBase('gateway', 'http://127.0.0.1:38080/')).toBe('http://127.0.0.1:38080');
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('scenario shutdown and invariant verification', () => {
  it('keeps the normal fault settings when a caller supplies a custom candidate count', async () => {
    const stack = new Stack('http://localhost:8080');
    vi.spyOn(stack, 'invariants').mockResolvedValue({ ok: true, checked: 80, failed: [], unreachable: [], services: [] });
    const report = await runScenario(stack, fixture(async (ctx) => {
      ctx.eq('candidate count', ctx.pick({ tiny: 400, small: 1500 }), 120);
      ctx.eq('drop rate', ctx.pick({ tiny: 0.08, small: 0.04 }, { useCandidateCount: false }), 0.08);
    }), { ...options, scale: '120' });
    expect(report.ok).toBe(true);
  });

  it('restores the test environment and evaluates invariants when an operation throws', async () => {
    const stack = new Stack('http://localhost:8080');
    let restored = false;
    const invariants = vi.spyOn(stack, 'invariants').mockImplementation(async () => {
      expect(restored).toBe(true);
      return { ok: true, checked: 80, failed: [], unreachable: [], services: [] };
    });
    const report = await runScenario(stack, fixture(async (ctx) => {
      ctx.onCleanup(async () => { restored = true; });
      throw new Error('a fixture operation failed');
    }), options);
    expect(invariants).toHaveBeenCalledOnce();
    expect(report.ok).toBe(false);
    expect(report.checks).toMatchObject([
      { name: 'scenario completed without error', ok: false },
      { name: 'all 80 service invariants hold', ok: true },
    ]);
  });

  it('records cleanup failures and continues restoring other resources', async () => {
    const stack = new Stack('http://localhost:8080');
    const order: string[] = [];
    vi.spyOn(stack, 'invariants').mockImplementation(async () => {
      order.push('invariants');
      return { ok: true, checked: 80, failed: [], unreachable: [], services: [] };
    });
    const report = await runScenario(stack, fixture(async (ctx) => {
      ctx.onCleanup(async () => { order.push('first'); });
      ctx.onCleanup(async () => { order.push('second'); throw new Error('cleanup failed'); });
    }), options);
    expect(order).toEqual(['second', 'first', 'invariants']);
    expect(report.ok).toBe(false);
    expect(report.checks).toContainEqual({ name: 'scenario restored the test environment', ok: false, detail: 'cleanup failed' });
  });
});
