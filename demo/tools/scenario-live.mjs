/* Runs scenario 4 for real (admit cards for the whole exam, the card worker killed three times) and records everything about it on one clock:
     - the terminal: every line the scenario prints, with the moment it arrived
     - the progress: cards ISSUED / QUEUED, asked of the platform every 250 ms
     - the worker: when its container died and when it started again (Docker's own events)
     - the screen: the Admit card desk of the scenario's exam, as a controller sees it
   Written to work/footage/scenario4/ and work/footage/cards-live/.

     node scenario-live.mjs [seed=7]                                                                                               */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, asRole, caller, sleep, tokenFor } from './lib.mjs';
import { openStudio, record } from './recorder.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const out = path.resolve(here, '..', 'work', 'footage', 'scenario4');
mkdirSync(out, { recursive: true });
const seed = process.argv[2] ?? '7';
const project = process.env.COMPOSE_PROJECT_NAME ?? 'phdemo';

const t0 = Date.now();
const lines = [];
const samples = [];
const events = [];
let examId = null;
let exitCode = null;
let released = false;

/* docker's own account of the worker dying and coming back */
const docker = spawn('docker', ['events', '--filter', 'type=container', '--filter', 'event=die', '--filter', 'event=start', '--filter', `name=${project}-cards-worker`, '--format', '{{json .}}'], { stdio: ['ignore', 'pipe', 'ignore'] });
docker.stdout.setEncoding('utf8');
let dockerBuf = '';
docker.stdout.on('data', (d) => {
  dockerBuf += d;
  let i;
  while ((i = dockerBuf.indexOf('\n')) >= 0) {
    const raw = dockerBuf.slice(0, i);
    dockerBuf = dockerBuf.slice(i + 1);
    try {
      const e = JSON.parse(raw);
      events.push({ t: Math.round(e.timeNano / 1e6), action: e.Action ?? e.status, container: e.Actor?.Attributes?.name });
    } catch {
      /* not an event */
    }
  }
});

const scenario = spawn('docker', ['compose', '-p', project, '--profile', 'tools', 'run', '--rm', '-T', 'scenario', 'run', '4', '--seed', seed, '--scale', 'tiny'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
let buf = '';
scenario.stdout.setEncoding('utf8');
scenario.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const text = buf.slice(0, i).replace(/\r$/, '');
    buf = buf.slice(i + 1);
    lines.push({ t: Date.now(), text });
    console.log(`  | ${text}`);
    const m = text.match(/exam (s04-[a-z0-9-]+) /);
    if (m && !examId) examId = m[1];
    if (/release the admit cards/.test(text)) released = true;
  }
});
scenario.stderr.on('data', () => undefined);
const done = new Promise((resolve) =>
  scenario.on('close', (code) => {
    exitCode = code;
    resolve();
  }),
);

/* progress, asked of the platform while the run goes on */
const admin = caller(await tokenFor('admin'));
const sampler = (async () => {
  while (exitCode === null) {
    if (examId) {
      try {
        const r = await admin('GET', `/api/v1/exams/${examId}/cards/summary`, undefined, { attempts: 1, ok: [404, 409] });
        const c = r.body?.cards;
        if (c) samples.push({ t: Date.now(), issued: c.ISSUED ?? 0, queued: c.QUEUED ?? 0, generating: c.GENERATING ?? 0 });
      } catch {
        /* the service is being restarted: no sample is a sample too */
      }
    }
    await sleep(250);
  }
})();

/* the screen: the Admit card desk of that exam, from just before the release */
const studio = await openStudio();
studio.base = BASE;
const ui = (async () => {
  while (!released && exitCode === null) await sleep(100);
  if (exitCode !== null) return;
  const ctx = await asRole(studio, 'controller');
  await record(
    studio,
    'cards-live',
    async (shot, page) => {
      await page.getByText('Release progress').first().waitFor({ timeout: 30000 }).catch(() => undefined);
      await shot.mark('progress', page.locator('main'), { pad: 0 });
      while (exitCode === null) await sleep(200);
      await sleep(2500);
    },
    { ctx, url: `${BASE}/console/cards?exam=${examId}` },
  );
})();

await done;
await Promise.allSettled([sampler, ui]);
docker.kill();
await studio.close();
writeFileSync(path.join(out, 'terminal.json'), JSON.stringify({ startEpochMs: t0, examId, seed, exitCode, lines }, null, 1));
writeFileSync(path.join(out, 'samples.json'), JSON.stringify(samples));
writeFileSync(path.join(out, 'events.json'), JSON.stringify(events, null, 1));
console.log(`scenario 4 exit ${exitCode}; ${lines.length} lines, ${samples.length} samples, ${events.length} worker events; exam ${examId}`);
process.exit(exitCode === 0 ? 0 : 1);
