import { SERVICES, SIMULATORS, serviceUrl } from '@ph/contracts';
import { sleep } from '@ph/kernel';

// Blocks until every service and simulator answers /healthz (used by CI, README quick-start and the seeder).
//   node dist/scripts/wait-for-stack.js [--timeout 180]
async function main(): Promise<void> {
  const i = process.argv.indexOf('--timeout');
  const timeoutMs = (i >= 0 ? Number(process.argv[i + 1]) : 180) * 1000;
  const targets = [...SERVICES, ...SIMULATORS].map((n) => ({ n, url: serviceUrl(n) }));
  const t0 = Date.now();
  let pending = targets;
  while (pending.length > 0) {
    const results = await Promise.all(
      pending.map(async (t) => {
        try {
          const r = await fetch(`${t.url}/healthz`, { signal: AbortSignal.timeout(2000) });
          return r.ok ? null : t;
        } catch {
          return t;
        }
      }),
    );
    pending = results.filter((x): x is (typeof targets)[number] => x !== null);
    if (pending.length === 0) break;
    if (Date.now() - t0 > timeoutMs) {
      console.error(`timed out waiting for: ${pending.map((p) => p.n).join(', ')}`);
      process.exit(1);
    }
    await sleep(1500);
  }
  console.log(`stack ready: ${targets.length} components healthy in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

void main();
