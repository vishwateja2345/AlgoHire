import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Architecture rules of the assessment ("services own their data and talk through events"; "no service reads
 * another's database"; "time is something your system can be told"), enforced on the source tree so a refactor
 * cannot quietly break them.
 */
const root = path.resolve(import.meta.dirname, '../..');
const SERVICES = readdirSync(path.join(root, 'services')).filter((d) => statSync(path.join(root, 'services', d)).isDirectory());
const SIMULATORS = readdirSync(path.join(root, 'simulators')).filter((d) => statSync(path.join(root, 'simulators', d)).isDirectory());

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'drizzle' || name === 'devtools' || name === 'dist') continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}
const src = (file: string): string => readFileSync(file, 'utf8');
const rel = (file: string): string => path.relative(root, file);
const importsOf = (code: string): string[] => [...code.matchAll(/(?:from|import|require\()\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);

describe('service boundaries', () => {
  for (const [group, names] of [['services', SERVICES], ['simulators', SIMULATORS]] as const) {
    for (const name of names) {
      it(`${group}/${name} imports only its own code, @ph/* libraries and third-party packages`, () => {
        const own = path.join(root, group, name);
        const bad: string[] = [];
        for (const file of walk(own)) {
          for (const spec of importsOf(src(file))) {
            if (!spec.startsWith('.')) {
              if (spec.startsWith('@ph/') || !spec.includes('/services/')) continue;
              bad.push(`${rel(file)} -> ${spec}`);
              continue;
            }
            const target = path.resolve(path.dirname(file), spec);
            const insideOwn = target === own || target.startsWith(own + path.sep);
            const insideLibs = target.startsWith(path.join(root, 'libs') + path.sep);
            if (!insideOwn && !insideLibs) bad.push(`${rel(file)} -> ${spec}`);
          }
        }
        expect(bad, `cross-service imports (talk through events or HTTP instead)`).toEqual([]);
      });
    }
  }

  it('no service opens another service\'s database', () => {
    const bad: string[] = [];
    for (const name of SERVICES) {
      for (const file of walk(path.join(root, 'services', name))) {
        for (const other of SERVICES) {
          if (other === name) continue;
          if (new RegExp(`svc_${other}\\b|/${other}['"\`]`).test(src(file).replace(/\/\/.*$/gm, '')) && /postgres(ql)?:\/\//.test(src(file))) bad.push(`${rel(file)} mentions the ${other} database`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('every service has its own database and role in the compose file', () => {
    const compose = src(path.join(root, 'compose.yaml'));
    for (const name of SERVICES.filter((s) => !['gateway'].includes(s))) {
      const re = new RegExp(`DATABASE_URL:\\s*postgres://svc_${name}:svc_${name}@postgres:5432/${name}\\b`);
      expect(re.test(compose), `compose.yaml gives ${name} no dedicated DATABASE_URL`).toBe(true);
    }
  });
});

describe('time and randomness are injected, not ambient', () => {
  it('the pure domain library never reads the wall clock, randomness, the network or the database', () => {
    const bad: string[] = [];
    for (const file of walk(path.join(root, 'libs/domain/src'))) {
      const code = src(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      for (const pat of [/Date\.now\(/, /new Date\(\s*\)/, /Math\.random\(/, /from 'pg'/, /from 'node:(fs|net|http|https|child_process)'/, /fetch\(/]) {
        if (pat.test(code)) bad.push(`${rel(file)} uses ${pat}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('business deadlines use the injected exam clock: wall-clock reads in services are only in the reviewed allow-list', () => {
    // Each entry is a file that legitimately measures wall time (latency, lease timeouts, retry back-off against infrastructure).
    // Business decisions (deadlines, publication, expiry of payments/uploads) must use `ctx.clock` / the exam clock.
    const count = (file: string): number => (src(file).match(/Date\.now\(\)|new Date\(\)/g) ?? []).length;
    const perService: Record<string, number> = {};
    for (const name of SERVICES) perService[name] = walk(path.join(root, 'services', name)).reduce((n, f) => n + count(f), 0);
    // A budget, not a free pass: it must only ever go down. Raise it only with a comment explaining why the clock cannot be used.
    const budget: Record<string, number> = { admitcards: 25, lookup: 25, notifications: 12, gateway: 6, scanning: 6, allocation: 4, applications: 4, payments: 4, scoring: 4, results: 4, identity: 3, departments: 2, keys: 2, ledger: 2 };
    for (const [name, n] of Object.entries(perService)) expect(n, `${name} reads the wall clock ${n} times`).toBeLessThanOrEqual(budget[name] ?? 2);
  });
});

describe('every service speaks the platform protocol', () => {
  it('each domain service is started through the kernel (health, metrics, tracing, chaos hooks, outbox relay)', () => {
    for (const name of SERVICES) {
      const main = path.join(root, 'services', name, 'main.ts');
      expect(existsSync(main), `${name}/main.ts`).toBe(true);
      expect(/runService\(/.test(src(main)), `${name}/main.ts must call runService`).toBe(true);
    }
  });

  it('each domain service exposes its invariant checks to the control plane', () => {
    for (const name of SERVICES.filter((s) => !['gateway', 'ledger'].includes(s))) {
      const all = walk(path.join(root, 'services', name)).map(src).join('\n');
      expect(/internal\/exams\/:examId\/invariants/.test(all), `${name} has no /internal/exams/:examId/invariants route`).toBe(true);
    }
  });

  it('services publish events only through the transactional outbox, never straight to the broker', () => {
    // Reviewed exceptions: a consumer that re-queues ITS OWN job to a retry tier with publisher confirms before acking the original.
    const allowed = new Set(['services/notifications/handlers.ts']);
    const bad: string[] = [];
    for (const name of SERVICES) {
      for (const file of walk(path.join(root, 'services', name))) {
        const code = src(file).replace(/\/\/.*$/gm, '');
        if (/\bbroker\.publish\(|\bchannel\.publish\(|\.sendToQueue\(/.test(code) && !allowed.has(rel(file))) bad.push(rel(file));
      }
    }
    expect(bad, 'use ctx.outbox / emit() inside the same transaction as the state change').toEqual([]);
  });
});
