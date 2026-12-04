// Bundles every runnable (services, simulators, scenario runner, load test, seed)
// into dist/ with esbuild. Third-party packages stay external (installed in the image),
// our own libs (@ph/*) are inlined through the tsconfig path aliases.
import { build } from 'esbuild';
import { readdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const entries = [];

for (const group of ['services', 'simulators']) {
  for (const name of readdirSync(path.join(root, group))) {
    const main = path.join(root, group, name, 'main.ts');
    if (existsSync(main)) entries.push(main);
  }
}
for (const extra of ['scenarios/cli.ts', 'scenarios/seed-demo.ts', 'loadtest/lookup-load.ts', 'scripts/wait-for-stack.ts']) {
  if (existsSync(path.join(root, extra))) entries.push(path.join(root, extra));
}

rmSync(path.join(root, 'dist'), { recursive: true, force: true });
const t0 = Date.now();
await build({
  entryPoints: entries,
  outdir: path.join(root, 'dist'),
  outbase: root,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  packages: 'external',
  sourcemap: true,
  logLevel: 'warning',
  tsconfig: path.join(root, 'tsconfig.json'),
});
console.log(`bundled ${entries.length} entrypoints in ${Date.now() - t0}ms`);
