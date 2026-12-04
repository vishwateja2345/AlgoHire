// Bundles every runnable (services, simulators, scenario runner, load test, seed)
// into dist/ with esbuild. Third-party packages stay external (installed in the image),
// our own libs (@ph/*) are inlined through the tsconfig path aliases.
import { build } from 'esbuild';
import { readdirSync, existsSync, rmSync, renameSync } from 'node:fs';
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

// Build next to the live folder and swap at the end: services started from dist/ (and tools that read it) never see
// a half-built or missing folder while the bundle is being written.
const outDir = path.join(root, 'dist');
const stagingDir = `${outDir}.building`;
rmSync(stagingDir, { recursive: true, force: true });
const t0 = Date.now();
await build({
  entryPoints: entries,
  outdir: stagingDir,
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
rmSync(`${outDir}.old`, { recursive: true, force: true });
if (existsSync(outDir)) renameSync(outDir, `${outDir}.old`);
renameSync(stagingDir, outDir);
rmSync(`${outDir}.old`, { recursive: true, force: true });
console.log(`bundled ${entries.length} entrypoints in ${Date.now() - t0}ms`);
