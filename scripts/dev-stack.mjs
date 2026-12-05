// Local runner for the bundled platform (no containers for the app itself): runs every service and simulator from dist/
// as a supervised background process against the compose data stores (postgres, redis, rabbitmq, seaweedfs).
// The supervisor mirrors compose's `restart: unless-stopped`: a component that dies (crash, chaos kill, OOM) is started again
// after a second, a component you `down` stays down. That is what lets the fault-injection scenarios kill workers for real.
//
//   node scripts/dev-stack.mjs up [name...]      start everything (or just the named components)
//   node scripts/dev-stack.mjs down [name...]    stop (SIGTERM, then SIGKILL after 5 s); no names = everything incl. the supervisor
//   node scripts/dev-stack.mjs restart <name...> down + up
//   node scripts/dev-stack.mjs status            pid, restarts, /healthz of each component
// Rebuild first with `node scripts/build.mjs`. Logs: /tmp/ph-dev/<name>.log
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dir = '/tmp/ph-dev';
const desiredFile = path.join(dir, 'desired.json');
const stateFile = path.join(dir, 'state.json');
const legacyPids = path.join(dir, 'pids.json');
const supervisorPid = path.join(dir, 'supervisor.pid');
mkdirSync(dir, { recursive: true });

const COMPONENTS = {
  ledger: ['services', 8113],
  identity: ['services', 8101],
  applications: ['services', 8102],
  payments: ['services', 8103],
  allocation: ['services', 8104],
  admitcards: ['services', 8105],
  scanning: ['services', 8106],
  keys: ['services', 8107],
  scoring: ['services', 8108],
  results: ['services', 8109],
  lookup: ['services', 8110],
  notifications: ['services', 8111],
  departments: ['services', 8112],
  gateway: ['services', 8080],
  'payment-gateway': ['simulators', 8201],
  'sms-vendor': ['simulators', 8202],
  'whatsapp-vendor': ['simulators', 8203],
  'scan-hub': ['simulators', 8204],
  'department-endpoint': ['simulators', 8205],
  'legacy-consumer': ['simulators', 8206],
};

const baseEnv = {
  ...process.env,
  SERVICE_HOST_MODE: 'localhost',
  ROLE: 'all',
  DEMO_MODE: process.env.DEMO_MODE ?? 'true',
  CHAOS_ENABLED: process.env.CHAOS_ENABLED ?? 'true',
  LOG_LEVEL: process.env.LOG_LEVEL ?? 'info',
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL ?? 'http://localhost:8080',
  PAYMENT_GATEWAY_PUBLIC_URL: 'http://localhost:8201',
  JWT_SECRET: process.env.JWT_SECRET ?? 'dev-only-jwt-secret-change-me',
  SERVICE_TOKEN: process.env.SERVICE_TOKEN ?? 'dev-only-service-token',
  QR_SECRET: process.env.QR_SECRET ?? 'dev-only-qr-secret',
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET ?? 'dev-only-webhook-secret',
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY ?? 'ph-access',
  S3_SECRET_KEY: process.env.S3_SECRET_KEY ?? 'ph-secret-key',
  RABBITMQ_MGMT_URL: 'http://localhost:15672',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f, d) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'));
  } catch {
    return d;
  }
};
const writeJson = (f, v) => {
  writeFileSync(`${f}.tmp`, JSON.stringify(v));
  renameSync(`${f}.tmp`, f);
};
const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const names = (args) => (args.length ? args : Object.keys(COMPONENTS));
const supervisorAlive = () => alive(Number(existsSync(supervisorPid) ? readFileSync(supervisorPid, 'utf8') : 0));

/* ---------------------------------------------------------------- supervisor */
async function supervise() {
  writeFileSync(supervisorPid, String(process.pid));
  const running = new Map(); // name -> { pid, child?, restarts, since, backoff }
  // adopt components a previous version of this script started
  for (const [n, pid] of Object.entries(readJson(legacyPids, {}))) if (alive(pid)) running.set(n, { pid, restarts: 0, since: Date.now(), backoff: 1000 });

  const start = (name, prior) => {
    const spec = COMPONENTS[name];
    const main = path.join(root, 'dist', spec[0], name, 'main.js');
    if (!existsSync(main)) return null;
    const log = openSync(path.join(dir, `${name}.log`), 'a');
    const child = spawn('node', ['--enable-source-maps', main], { cwd: root, env: baseEnv, stdio: ['ignore', log, log] });
    closeSync(log);
    const entry = { pid: child.pid, child, restarts: prior?.restarts ?? 0, since: Date.now(), backoff: prior?.backoff ?? 1000, lastExit: prior?.lastExit };
    child.on('exit', (code, signal) => {
      const cur = running.get(name);
      if (cur && cur.child === child) running.set(name, { ...cur, pid: 0, child: undefined, lastExit: `${signal ?? code} at ${new Date().toISOString()}`, exitedAt: Date.now() });
    });
    return entry;
  };

  const stop = async (name) => {
    const e = running.get(name);
    if (!e || !alive(e.pid)) return;
    process.kill(e.pid, 'SIGTERM');
    for (let i = 0; i < 25 && alive(e.pid); i++) await sleep(200);
    if (alive(e.pid)) process.kill(e.pid, 'SIGKILL');
  };

  let quietSince = 0;
  for (;;) {
    const desired = readJson(desiredFile, {});
    for (const name of Object.keys(COMPONENTS)) {
      const e = running.get(name);
      const isUp = e && alive(e.pid);
      if (desired[name] && !isUp) {
        if (e?.exitedAt && Date.now() - e.exitedAt < e.backoff) continue; // brief back-off after a crash
        const next = start(name, e && { restarts: e.restarts + (e.exitedAt ? 1 : 0), backoff: e.exitedAt && Date.now() - e.since < 5000 ? Math.min(e.backoff * 2, 8000) : 1000, lastExit: e.lastExit });
        if (next) running.set(name, next);
      } else if (!desired[name] && isUp) {
        await stop(name);
        running.delete(name);
      }
    }
    writeJson(
      stateFile,
      Object.fromEntries([...running].map(([n, e]) => [n, { pid: alive(e.pid) ? e.pid : 0, restarts: e.restarts, since: e.since, lastExit: e.lastExit }])),
    );
    const anyDesired = Object.values(desired).some(Boolean);
    const anyUp = [...running.values()].some((e) => alive(e.pid));
    if (!anyDesired && !anyUp) {
      quietSince ||= Date.now();
      if (Date.now() - quietSince > 2000) break;
    } else quietSince = 0;
    await sleep(500);
  }
  writeJson(stateFile, {});
  try {
    writeFileSync(supervisorPid, '0');
  } catch {
    /* ignore */
  }
}

/* ---------------------------------------------------------------- commands */
function setDesired(list, value) {
  const d = readJson(desiredFile, {});
  for (const n of list) {
    if (!COMPONENTS[n]) console.error(`unknown component ${n}`);
    else d[n] = value;
  }
  writeJson(desiredFile, d);
}

function ensureSupervisor() {
  if (supervisorAlive()) return;
  const log = openSync(path.join(dir, 'supervisor.log'), 'a');
  const child = spawn('node', [path.join(root, 'scripts/dev-stack.mjs'), 'supervise'], { cwd: root, detached: true, stdio: ['ignore', log, log] });
  child.unref();
  closeSync(log);
}

async function waitFor(cond, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (cond()) return true;
    await sleep(250);
  }
  return false;
}

async function status() {
  const state = readJson(stateFile, {});
  const desired = readJson(desiredFile, {});
  console.log(`supervisor ${supervisorAlive() ? 'running' : 'not running'}`);
  for (const name of Object.keys(COMPONENTS)) {
    const s = state[name];
    let health = '-';
    if (s?.pid && alive(s.pid)) {
      try {
        const r = await fetch(`http://127.0.0.1:${COMPONENTS[name][1]}/healthz`, { signal: AbortSignal.timeout(1500) });
        health = r.ok ? 'healthy' : `http ${r.status}`;
      } catch {
        health = 'no answer';
      }
    }
    const up = s?.pid && alive(s.pid);
    console.log(`${name.padEnd(20)} ${up ? `pid ${String(s.pid).padEnd(7)}` : desired[name] ? 'restarting ' : 'stopped    '} ${health.padEnd(10)} ${s?.restarts ? `restarts ${s.restarts}` : ''}${s?.lastExit ? `  last exit ${s.lastExit}` : ''}`);
  }
}

const [cmd = 'status', ...rest] = process.argv.slice(2);
if (cmd === 'supervise') await supervise();
else if (cmd === 'up') {
  setDesired(names(rest), true);
  ensureSupervisor();
  const ok = await waitFor(() => names(rest).every((n) => readJson(stateFile, {})[n]?.pid), 20000);
  console.log(ok ? `started ${names(rest).length} component(s); logs in ${dir}/<name>.log` : 'some components are not built yet (run node scripts/build.mjs); see status');
} else if (cmd === 'down') {
  setDesired(names(rest), false);
  const ok = await waitFor(() => names(rest).every((n) => !readJson(stateFile, {})[n]?.pid), 30000);
  console.log(ok ? 'stopped' : 'some components are still stopping');
} else if (cmd === 'restart') {
  if (!rest.length) throw new Error('usage: restart <name...>');
  setDesired(rest, false);
  await waitFor(() => rest.every((n) => !readJson(stateFile, {})[n]?.pid), 30000);
  setDesired(rest, true);
  ensureSupervisor();
  await waitFor(() => rest.every((n) => readJson(stateFile, {})[n]?.pid), 20000);
  console.log(`restarted ${rest.join(', ')}`);
} else await status();
