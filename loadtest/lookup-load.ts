import http from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { serviceUrl } from '@ph/contracts';
import { Rng, sleep } from '@ph/kernel';
import { Stack } from '../scenarios/lib/http';

/**
 * Load test of the result lookup path (the 20-lakh-visitors-in-the-first-hour problem), scaled down.
 *
 *   node dist/loadtest/lookup-load.js --exam <examId> [--target gateway|lookup] [--steps 25,100,250,500,1000]
 *        [--seconds 8] [--sample 2000] [--base http://gateway:8080]
 *
 * Closed loop: C virtual users each issue a lookup, wait for the answer, repeat. We step C upwards and
 * record, per step, throughput, latency percentiles, error mix and the CPU the target processes burned
 * (scraped from their /metrics) - the knee of the curve shows where the system starts to struggle and
 * which process is the bottleneck. Run against an exam whose result is published (see scenario 12).
 */
interface Sample {
  rollNo: string;
  dob: string;
}

interface StepResult {
  concurrency: number;
  seconds: number;
  requests: number;
  rps: number;
  ok: number;
  status: Record<string, number>;
  errors: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  cpuCores: Record<string, number>;
}

function flag(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : (process.env[`LOAD_${name.toUpperCase()}`] ?? def);
}

async function cpuSeconds(url: string): Promise<number | null> {
  try {
    const text = await (await fetch(`${url}/metrics`, { signal: AbortSignal.timeout(3000) })).text();
    const get = (m: string) => Number(new RegExp(`^${m} ([0-9.eE+-]+)$`, 'm').exec(text)?.[1] ?? NaN);
    const v = get('process_cpu_user_seconds_total') + get('process_cpu_system_seconds_total');
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

async function runStep(target: URL, path: string, examId: string, samples: Sample[], concurrency: number, seconds: number, rng: Rng, watch: Record<string, string>): Promise<StepResult> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency, maxFreeSockets: concurrency });
  const lat: number[] = [];
  const status: Record<string, number> = {};
  let errors = 0;
  let stop = false;
  const cpu0: Record<string, number | null> = {};
  for (const [k, u] of Object.entries(watch)) cpu0[k] = await cpuSeconds(u);
  const t0 = Date.now();
  setTimeout(() => (stop = true), seconds * 1000);

  const one = (s: Sample) =>
    new Promise<void>((resolve) => {
      const body = JSON.stringify({ rollNo: s.rollNo, dob: s.dob });
      const start = process.hrtime.bigint();
      const req = http.request(
        { host: target.hostname, port: target.port, path, method: 'POST', agent, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-forwarded-for': `10.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(1, 254)}` } },
        (res) => {
          res.resume();
          res.on('end', () => {
            lat.push(Number(process.hrtime.bigint() - start) / 1e6);
            status[res.statusCode ?? 0] = (status[res.statusCode ?? 0] ?? 0) + 1;
            resolve();
          });
        },
      );
      req.on('error', () => {
        errors++;
        resolve();
      });
      req.setTimeout(15_000, () => req.destroy());
      req.end(body);
    });

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (!stop) await one(samples[rng.int(0, samples.length - 1)]!);
    }),
  );
  const elapsed = (Date.now() - t0) / 1000;
  const cpuCores: Record<string, number> = {};
  for (const [k, u] of Object.entries(watch)) {
    const c1 = await cpuSeconds(u);
    if (c1 !== null && cpu0[k] !== null && cpu0[k] !== undefined) cpuCores[k] = Number(((c1 - cpu0[k]!) / elapsed).toFixed(2));
  }
  agent.destroy();
  lat.sort((a, b) => a - b);
  const ok = (status['200'] ?? 0) + (status['425'] ?? 0);
  void examId;
  return {
    concurrency,
    seconds: Number(elapsed.toFixed(1)),
    requests: lat.length,
    rps: Math.round(lat.length / elapsed),
    ok,
    status,
    errors,
    p50: Number(percentile(lat, 50).toFixed(1)),
    p95: Number(percentile(lat, 95).toFixed(1)),
    p99: Number(percentile(lat, 99).toFixed(1)),
    max: Number((lat[lat.length - 1] ?? 0).toFixed(1)),
    cpuCores,
  };
}

async function main(): Promise<void> {
  const base = (flag('base', process.env.BASE_URL ?? 'http://localhost:8080') as string).replace(/\/$/, '');
  const examId = flag('exam');
  if (!examId) throw new Error('--exam <examId> is required (an exam whose result is published; run scenario 12 first)');
  const targetName = flag('target', 'gateway') as 'gateway' | 'lookup';
  const steps = (flag('steps', '25,100,250,500,1000') as string).split(',').map(Number);
  const seconds = Number(flag('seconds', '8'));
  const sampleSize = Number(flag('sample', '2000'));
  const stack = new Stack(base);
  await stack.connect();

  const samples: Sample[] = [];
  let cursor: string | undefined;
  while (samples.length < sampleSize) {
    const r = await stack.admin.get<{ items: Array<{ rollNo: string; dob: string }>; nextCursor?: string }>(`/api/v1/exams/${examId}/applications/export`, { query: { limit: Math.min(2000, sampleSize - samples.length), cursor } });
    samples.push(...r.body.items.map((i) => ({ rollNo: i.rollNo, dob: i.dob })));
    if (!r.body.nextCursor || r.body.items.length === 0) break;
    cursor = r.body.nextCursor;
  }
  if (samples.length === 0) throw new Error('no candidates to look up in this exam');

  const status = await stack.anon.get(`/api/v1/exams/${examId}/results/status`, { ok: [404] });
  console.log(`exam ${examId}: results ${status.body?.state ?? '?'}; ${samples.length} candidates sampled; target=${targetName}`);

  const targetUrl = new URL(targetName === 'lookup' ? serviceUrl('lookup') : base);
  const path = `/api/v1/exams/${examId}/results/lookup`;
  const watch: Record<string, string> = { lookup: serviceUrl('lookup') };
  if (targetName === 'gateway') watch.gateway = serviceUrl('gateway');
  const rng = new Rng(Number(flag('seed', '7')));

  await runStep(targetUrl, path, examId, samples, 20, 2, rng, watch); // warm-up: JIT, pools, Redis cache
  const results: StepResult[] = [];
  for (const c of steps) {
    const r = await runStep(targetUrl, path, examId, samples, c, seconds, rng, watch);
    results.push(r);
    console.log(`C=${String(c).padStart(5)}  ${String(r.rps).padStart(6)} rps  p50 ${String(r.p50).padStart(7)}ms  p95 ${String(r.p95).padStart(7)}ms  p99 ${String(r.p99).padStart(7)}ms  errors ${r.errors}  status ${JSON.stringify(r.status)}  cpu ${JSON.stringify(r.cpuCores)}`);
    await sleep(500);
  }

  const best = results.reduce((a, b) => (b.rps > a.rps ? b : a));
  const knee = results.find((r) => r.p99 > 500 || r.errors > 0 || (r.status['429'] ?? 0) > 0 || (r.status['503'] ?? 0) > 0);
  const summary = {
    exam: examId,
    target: targetName,
    resultsState: status.body?.state,
    candidatesSampled: samples.length,
    peakRps: best.rps,
    peakAtConcurrency: best.concurrency,
    firstStrugglingStep: knee ? { concurrency: knee.concurrency, p99: knee.p99, errors: knee.errors, status: knee.status } : null,
    steps: results,
    at: new Date().toISOString(),
  };
  mkdirSync('loadtest/results', { recursive: true });
  const file = `loadtest/results/lookup-${targetName}-${Date.now()}.json`;
  writeFileSync(file, JSON.stringify(summary, null, 2));
  console.log(`\npeak ${best.rps} rps at C=${best.concurrency}; ${knee ? `struggles from C=${knee.concurrency} (p99 ${knee.p99} ms)` : 'no struggle observed in the tested range'}\nreport: ${file}`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
