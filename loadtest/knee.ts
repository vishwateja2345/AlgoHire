/**
 * The knee of a load curve: where a system stops keeping up with an open-loop ramp, and which process was saturated there.
 * Pure (no I/O) so that it can be tested with synthetic steps: tests/unit/loadtest-knee.test.ts.
 */
export interface KneeStep {
  /** offered arrival rate, requests per second */
  rate: number;
  p95: number;
  p99: number;
  /** share of the launched requests that did NOT get the expected answer (wrong status, timeout, transport error, shed by the client) */
  errorRate: number;
  /** answered / launched */
  completionRatio: number;
  /** expected answers per second */
  goodputRps: number;
  /** the load generator could not hold the schedule: this step says nothing about the system */
  generatorLimited: boolean;
  /** a process under test was restarted (or unreachable) during the step: this step says nothing about the system either */
  restarted?: string[];
  status: Record<string, number>;
  timeouts: number;
  transportErrors: number;
  /** CPU cores burned by each process under test during the step (from its /metrics) */
  cpuCores: Record<string, number>;
  generatorCores: number;
  /** generator processes (the saturation of ONE of them is what limits the generator); default 1 */
  generatorProcesses?: number;
  /** round trip (ms) of the dependencies of the lookup path, sampled beside the load */
  rtt?: Record<string, { p50: number; p99: number; max: number }>;
  /** event-loop delay p99 (ms) of each process under test (about 10 ms of it is the sampling resolution) */
  loopLagP99Ms?: Record<string, number>;
  loadavg: number;
}

export interface KneeOptions {
  /** error share above which a step counts as degraded (default 1%) */
  maxError: number;
  /** p99 (ms) a step may have and still count as meeting the SLO */
  sloP99: number;
  machineCores: number;
}

export interface Knee {
  baseline: { rate: number; p95: number; p99: number } | null;
  firstDegraded: { rate: number; reasons: string[] } | null;
  /** highest offered rate whose step had <= 0.1% errors, >= 98% answered and p99 within the SLO, with no degradation before it counted against it */
  maxGoodRate: number | null;
  limiting: string;
  detail: string;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;

/** A dependency round trip this slow (p99, beside the load) is what the lookup's own 250 ms Redis bound and 3 s breaker react to */
export const SLOW_DEPENDENCY_P99_MS = 100;
/** An event loop this late (p99) with the process using little CPU means the process is not being scheduled */
export const STARVED_LOOP_P99_MS = 100;

export function detectKnee(steps: readonly KneeStep[], o: KneeOptions): Knee {
  const usable = steps.filter((s) => !s.generatorLimited && !(s.restarted && s.restarted.length > 0));
  const baseline = usable.find((s) => s.errorRate <= o.maxError && s.completionRatio >= 0.98) ?? null;
  // a latency step counts as degraded when p95 is well beyond the baseline
  const latBad = (s: KneeStep): boolean => !!baseline && s !== baseline && s.p95 > Math.max(3 * baseline.p95, baseline.p95 + 100);

  // pass 1: what is wrong with each step on its own
  const own = new Map<KneeStep, string[]>();
  let bestGoodput = 0;
  for (const s of usable) {
    const reasons: string[] = [];
    if (s.completionRatio < 0.95) reasons.push(`only ${r1(s.completionRatio * 100)}% of the requests were answered (a queue is building)`);
    if (s.errorRate > o.maxError) reasons.push(`${r1(s.errorRate * 100)}% errors (${JSON.stringify(s.status)}, ${s.timeouts} timeouts, ${s.transportErrors} transport errors)`);
    if (latBad(s)) reasons.push(`p95 ${s.p95} ms is ${r1(s.p95 / Math.max(1, baseline!.p95))}x the baseline ${baseline!.p95} ms`);
    if (bestGoodput > 0 && s.goodputRps < 0.9 * bestGoodput) reasons.push(`goodput fell to ${s.goodputRps}/s from ${bestGoodput}/s`);
    bestGoodput = Math.max(bestGoodput, s.goodputRps);
    own.set(s, reasons);
  }

  // pass 2: a shared, noisy machine has bad seconds. A step is the knee only when the next step is bad too (or there is no next step yet:
  // the run then measures one more step, and a good one clears the suspicion)
  let firstDegraded: Knee['firstDegraded'] = null;
  let maxGoodRate: number | null = null;
  let kneeStep: KneeStep | null = null;
  for (let i = 0; i < usable.length; i++) {
    const s = usable[i]!;
    const reasons = own.get(s)!;
    const next = usable[i + 1];
    if (reasons.length > 0 && (!next || own.get(next)!.length > 0) && !firstDegraded) {
      firstDegraded = { rate: s.rate, reasons: next ? [...reasons, 'and the next step is as bad'] : reasons };
      kneeStep = s;
    }
    if (!reasons.length && s.errorRate <= 0.001 && s.completionRatio >= 0.98 && s.p99 <= o.sloP99) maxGoodRate = s.rate;
  }
  // which component was the limit at the knee (or in the last step when there is none), by the strongest evidence first
  const at = kneeStep ?? usable[usable.length - 1] ?? null;
  let limiting = 'not determined';
  let detail = '';
  if (at) {
    const cores = Object.entries(at.cpuCores).sort((a, b) => b[1] - a[1]);
    const top = cores[0];
    const rtt = Object.entries(at.rtt ?? {}).sort((a, b) => b[1].p99 - a[1].p99);
    const slowest = rtt[0];
    const lag = Object.entries(at.loopLagP99Ms ?? {}).sort((a, b) => b[1] - a[1])[0];
    const rejected = at.status['429'] ?? 0;
    const failed = Math.round(at.errorRate * (Object.values(at.status).reduce((a, b) => a + b, 0) + at.timeouts + at.transportErrors));
    const perGenerator = at.generatorCores / Math.max(1, at.generatorProcesses ?? 1);
    detail =
      `at ${at.rate}/s: ${cores.map(([k, v]) => `${k} ${v} cores`).join(', ')}, load generator ${at.generatorCores} cores in ${at.generatorProcesses ?? 1} process(es)` +
      `${rtt.length ? `, round trip p99 ${rtt.map(([k, v]) => `${k} ${v.p99} ms`).join(', ')}` : ''}${lag ? `, event-loop lag p99 ${lag[0]} ${lag[1]} ms` : ''}, load average ${at.loadavg}`;
    if (kneeStep === null) limiting = `not reached: no step degraded in the tested range (the last step was ${at.rate}/s; raise --rates)`;
    else if (rejected > 0 && rejected >= 0.5 * Math.max(1, failed)) limiting = `the per-address rate limiter (HTTP 429: ${rejected} refusals): a policy limit, not capacity; one test machine is one address`;
    else if (top && top[1] >= 0.85) limiting = `${top[0]} (one Node process at ${top[1]} cores: its single thread is the ceiling)`;
    else if (perGenerator >= 0.85) limiting = 'the load generator itself (run it from a second machine)';
    else if (slowest && slowest[1].p99 >= SLOW_DEPENDENCY_P99_MS) {
      limiting = `${slowest[0]}: its round trip p99 was ${slowest[1].p99} ms beside the load (p50 ${slowest[1].p50} ms) while the busiest Node process used only ${top?.[1] ?? 0} cores${at.loadavg > o.machineCores * 1.5 ? `; the machine hosting it was oversubscribed (load average ${at.loadavg} on ${o.machineCores} cores)` : ''}`;
    } else if (at.loadavg > o.machineCores * 1.5) limiting = `the machine: load average ${at.loadavg} on ${o.machineCores} cores (shared and oversubscribed), no single process saturated${lag && lag[1] >= STARVED_LOOP_P99_MS ? `; ${lag[0]} event loop p99 ${lag[1]} ms at ${top?.[1] ?? 0} cores: it was not scheduled` : ''}`;
    else limiting = 'a dependency not measured here (Redis or Postgres: compare `docker stats`), no Node process saturated';
  }
  return { baseline: baseline ? { rate: baseline.rate, p95: baseline.p95, p99: baseline.p99 } : null, firstDegraded, maxGoodRate, limiting, detail };
}
