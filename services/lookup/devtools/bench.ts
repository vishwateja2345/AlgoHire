import http from 'node:http';
import { Rng } from '@ph/kernel';
import { demoDob, demoRoll } from './demo';

/**
 * Closed-loop load test of the lookup hot path against a RUNNING lookup process (publish a demo exam first, see demo.ts).
 *
 *   npx tsx services/lookup/devtools/bench.ts --exam demo-1 --candidates 20000 --seconds 8 --steps 32,128,256
 *        [--path lookup|status|stats|verify|cards] [--base http://localhost:8110] [--token <qr token for --path verify>]
 *
 * Every virtual user sends a request, waits for the answer, repeats. Each request carries a random X-Forwarded-For so the per-IP
 * limiter does not hide the real cost; roll numbers are random over --candidates, so the cache sees a realistic mix of hits and misses.
 */
function flag(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1]! : def;
}

const pct = (sorted: number[], p: number): number => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! : 0);

async function cpuSeconds(base: string): Promise<number | null> {
  try {
    const text = await (await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(3000) })).text();
    const get = (m: string) => Number(new RegExp(`^${m} ([0-9.eE+-]+)$`, 'm').exec(text)?.[1] ?? NaN);
    const v = get('process_cpu_user_seconds_total') + get('process_cpu_system_seconds_total');
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

async function step(base: URL, kind: string, exam: string, candidates: number, token: string, concurrency: number, seconds: number, rng: Rng) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const lat: number[] = [];
  const status: Record<string, number> = {};
  let errors = 0;
  let stop = false;
  const cpu0 = await cpuSeconds(base.origin);
  const t0 = Date.now();
  setTimeout(() => (stop = true), seconds * 1000);
  const one = () =>
    new Promise<void>((resolve) => {
      const n = rng.int(1, candidates);
      const method = kind === 'lookup' || kind === 'cards' ? 'POST' : 'GET';
      const path =
        kind === 'lookup' ? `/api/v1/exams/${exam}/results/lookup` : kind === 'cards' ? `/api/v1/exams/${exam}/cards/lookup` : kind === 'status' ? `/api/v1/exams/${exam}/results/status` : kind === 'stats' ? `/api/v1/exams/${exam}/results/stats` : `/api/v1/verify/${token}`;
      const body = method === 'POST' ? JSON.stringify({ rollNo: demoRoll(n), dob: demoDob(n) }) : undefined;
      const headers: Record<string, string | number> = { 'x-forwarded-for': `10.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(1, 254)}` };
      if (body) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = Buffer.byteLength(body);
      }
      const start = process.hrtime.bigint();
      const req = http.request({ host: base.hostname, port: base.port, path, method, agent, headers }, (res) => {
        res.resume();
        res.on('end', () => {
          lat.push(Number(process.hrtime.bigint() - start) / 1e6);
          status[res.statusCode ?? 0] = (status[res.statusCode ?? 0] ?? 0) + 1;
          resolve();
        });
      });
      req.on('error', () => {
        errors++;
        resolve();
      });
      req.setTimeout(15_000, () => req.destroy());
      req.end(body);
    });
  await Promise.all(Array.from({ length: concurrency }, async () => void (await (async () => { while (!stop) await one(); })())));
  const elapsed = (Date.now() - t0) / 1000;
  const cpu1 = await cpuSeconds(base.origin);
  agent.destroy();
  lat.sort((a, b) => a - b);
  return {
    concurrency,
    seconds: Number(elapsed.toFixed(1)),
    requests: lat.length,
    rps: Math.round(lat.length / elapsed),
    status,
    errors,
    p50ms: Number(pct(lat, 50).toFixed(2)),
    p95ms: Number(pct(lat, 95).toFixed(2)),
    p99ms: Number(pct(lat, 99).toFixed(2)),
    maxMs: Number((lat[lat.length - 1] ?? 0).toFixed(1)),
    serverCpuCores: cpu0 !== null && cpu1 !== null ? Number(((cpu1 - cpu0) / elapsed).toFixed(2)) : null,
  };
}

async function main(): Promise<void> {
  const base = new URL(flag('base', 'http://localhost:8110'));
  const exam = flag('exam', '');
  if (!exam) throw new Error('--exam <examId> is required');
  const kind = flag('path', 'lookup');
  const candidates = Number(flag('candidates', '3000'));
  const seconds = Number(flag('seconds', '8'));
  const steps = flag('steps', '32,128,256').split(',').map(Number);
  const rng = new Rng(Number(flag('seed', '7')));
  for (const c of steps) console.log(JSON.stringify({ path: kind, ...(await step(base, kind, exam, candidates, flag('token', ''), c, seconds, rng)) }));
}

void main();
