import { describe, expect, it } from 'vitest';
import { detectKnee } from '../../loadtest/knee';
import type { KneeStep } from '../../loadtest/knee';

const opts = { maxError: 0.01, sloP99: 1000, machineCores: 10 };

const step = (rate: number, o: Partial<KneeStep> = {}): KneeStep => ({
  rate,
  p95: 20,
  p99: 40,
  errorRate: 0,
  completionRatio: 1,
  goodputRps: rate,
  generatorLimited: false,
  status: { '200': rate },
  timeouts: 0,
  transportErrors: 0,
  cpuCores: { lookup: 0.3, gateway: 0.4 },
  generatorCores: 0.1,
  loadavg: 2,
  ...o,
});

describe('load test knee detector', () => {
  it('a healthy ramp has no knee and the highest rate meeting the SLO is the last one', () => {
    const k = detectKnee([step(100), step(200), step(400, { p95: 30, p99: 60 }), step(800, { p95: 45, p99: 90 })], opts);
    expect(k.firstDegraded).toBeNull();
    expect(k.maxGoodRate).toBe(800);
    expect(k.baseline?.rate).toBe(100);
  });

  it('a queue building up is the knee, and the saturated single-threaded process is named', () => {
    const k = detectKnee(
      [step(100), step(400), step(800, { completionRatio: 0.7, goodputRps: 560, errorRate: 0.3, p95: 4000, p99: 9000, timeouts: 200, cpuCores: { lookup: 0.4, gateway: 0.97 } })],
      opts,
    );
    expect(k.firstDegraded?.rate).toBe(800);
    expect(k.firstDegraded?.reasons.join(' ')).toMatch(/answered/);
    expect(k.maxGoodRate).toBe(400);
    expect(k.limiting).toMatch(/^gateway/);
  });

  it('one noisy latency step on a shared machine is not a knee, but latency that stays bad is', () => {
    const noisy = detectKnee([step(100), step(200, { p95: 400, p99: 500 }), step(400), step(800)], opts);
    expect(noisy.firstDegraded).toBeNull();
    const real = detectKnee([step(100), step(200, { p95: 400, p99: 500 }), step(400, { p95: 700, p99: 900 }), step(800)], opts);
    expect(real.firstDegraded?.rate).toBe(200);
  });

  it('a collapse in goodput is a knee even when nothing errors', () => {
    const k = detectKnee([step(100), step(400), step(800, { goodputRps: 300, completionRatio: 0.99 })], opts);
    expect(k.firstDegraded?.reasons.join(' ')).toMatch(/goodput fell/);
  });

  it('a burst of errors in one step is noise when the next step is clean, and a knee when it persists', () => {
    const burst = detectKnee([step(100), step(400, { errorRate: 0.02, status: { '200': 390, '503': 10 } }), step(600), step(800)], opts);
    expect(burst.firstDegraded).toBeNull();
    const real = detectKnee([step(100), step(400, { errorRate: 0.02 }), step(600, { errorRate: 0.1 }), step(800, { errorRate: 0.4 })], opts);
    expect(real.firstDegraded?.rate).toBe(400);
    expect(real.firstDegraded?.reasons.join(' ')).toMatch(/next step is as bad/);
  });

  it('steps the load generator could not hold say nothing about the system', () => {
    const k = detectKnee([step(100), step(400), step(3200, { generatorLimited: true, completionRatio: 0.2, errorRate: 0.8 })], opts);
    expect(k.firstDegraded).toBeNull();
    expect(k.maxGoodRate).toBe(400);
  });

  it('a step during which somebody restarted the shared service says nothing about the system either', () => {
    const k = detectKnee([step(100), step(400), step(800, { restarted: ['lookup'], completionRatio: 0, errorRate: 1, status: { '502': 6400 } }), step(1200)], opts);
    expect(k.firstDegraded).toBeNull();
    expect(k.maxGoodRate).toBe(1200);
  });

  it('with no process saturated the machine or an unmeasured dependency is blamed, not a Node process', () => {
    const slow = [step(100), step(400, { errorRate: 0.2, completionRatio: 0.8, loadavg: 40 })];
    expect(detectKnee(slow, opts).limiting).toMatch(/^the machine/);
    const quietMachine = [step(100), step(400, { errorRate: 0.2, completionRatio: 0.8, loadavg: 3 })];
    expect(detectKnee(quietMachine, opts).limiting).toMatch(/dependency not measured/);
  });

  it('nothing is blamed when no step degraded', () => {
    const k = detectKnee([step(100), step(400, { loadavg: 40 })], opts);
    expect(k.firstDegraded).toBeNull();
    expect(k.limiting).toMatch(/^not reached.*400\/s/);
    expect(k.detail).toMatch(/at 400\/s/);
  });

  it('a limiter that refuses is named as a policy limit, not as capacity', () => {
    const k = detectKnee([step(50), step(200, { errorRate: 0.5, status: { '200': 100, '429': 100 }, cpuCores: { gateway: 0.2, lookup: 0.1 } })], opts);
    expect(k.firstDegraded?.rate).toBe(200);
    expect(k.limiting).toMatch(/rate limiter/);
  });

  it('a slow dependency measured beside the load is blamed when no Node process is busy', () => {
    const k = detectKnee(
      [step(100), step(400, { errorRate: 0.2, completionRatio: 0.8, loadavg: 35, cpuCores: { lookup: 0.2 }, rtt: { redis: { p50: 9, p99: 588, max: 1800 }, postgres: { p50: 3, p99: 40, max: 90 } } })],
      opts,
    );
    expect(k.limiting).toMatch(/^redis: its round trip p99 was 588 ms/);
    expect(k.limiting).toMatch(/oversubscribed/);
    expect(k.detail).toMatch(/redis 588 ms/);
    const fine = detectKnee([step(100), step(400, { errorRate: 0.2, completionRatio: 0.8, loadavg: 3, rtt: { redis: { p50: 1, p99: 4, max: 9 } } })], opts);
    expect(fine.limiting).toMatch(/dependency not measured/);
  });

  it('the generator is limited by its busiest process, not by the sum of its processes', () => {
    const busy = detectKnee([step(100), step(3000, { errorRate: 0.3, completionRatio: 0.7, generatorCores: 2.7, generatorProcesses: 3, cpuCores: { lookup: 0.6 }, loadavg: 3 })], opts);
    expect(busy.limiting).toMatch(/load generator/);
    const spread = detectKnee([step(100), step(3000, { errorRate: 0.3, completionRatio: 0.7, generatorCores: 1.5, generatorProcesses: 3, cpuCores: { lookup: 0.6 }, loadavg: 3 })], opts);
    expect(spread.limiting).not.toMatch(/load generator/);
  });
});
