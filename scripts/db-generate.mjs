// Generates SQL migrations for every service that has a schema.ts (drizzle-kit, no database needed).
// Usage: npm run db:generate [-- <service> [--name <migration name>]]
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const only = args.find((a) => !a.startsWith('--'));
const nameIdx = args.indexOf('--name');
const name = nameIdx >= 0 ? args[nameIdx + 1] : undefined;

const services = readdirSync(path.join(root, 'services')).filter((s) => existsSync(path.join(root, 'services', s, 'schema.ts')));
for (const s of services) {
  if (only && s !== only) continue;
  const out = path.join('services', s, 'drizzle');
  const argv = ['drizzle-kit', 'generate', '--dialect=postgresql', `--schema=./services/${s}/schema.ts`, `--out=./${out}`];
  if (name) argv.push(`--name=${name}`);
  console.log(`> ${s}`);
  execFileSync('npx', argv, { cwd: root, stdio: 'inherit' });
}
