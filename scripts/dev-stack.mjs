// Local runner for the bundled platform (no containers for the app itself): starts every service and simulator
// from dist/ as a background process against the compose data stores (postgres, redis, rabbitmq, seaweedfs).
// Faster than `docker compose up --build` while developing:  node scripts/build.mjs && node scripts/dev-stack.mjs up
//   up [name...]      start everything (or just the named components); already-running ones are left alone
//   down [name...]    SIGTERM, then SIGKILL after 5 s
//   restart <name>    down + up
//   status            pid, port health and last log line of each component
// Logs: /tmp/ph-dev/<name>.log
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dir = '/tmp/ph-dev';
const pidFile = path.join(dir, 'pids.json');
mkdirSync(dir, { recursive: true });

const SERVICES = {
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
  DEMO_MODE: 'true',
  CHAOS_ENABLED: 'true',
  LOG_LEVEL: process.env.LOG_LEVEL ?? 'info',
  PUBLIC_BASE_URL: 'http://localhost:8080',
  PAYMENT_GATEWAY_PUBLIC_URL: 'http://localhost:8201',
  JWT_SECRET: process.env.JWT_SECRET ?? 'dev-only-jwt-secret-change-me',
  SERVICE_TOKEN: process.env.SERVICE_TOKEN ?? 'dev-only-service-token',
  QR_SECRET: process.env.QR_SECRET ?? 'dev-only-qr-secret',
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET ?? 'dev-only-webhook-secret',
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY ?? 'ph-access',
  S3_SECRET_KEY: process.env.S3_SECRET_KEY ?? 'ph-secret-key',
  RABBITMQ_MGMT_URL: 'http://localhost:15672',
};

const load = () => (existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, 'utf8')) : {});
const save = (p) => writeFileSync(pidFile, JSON.stringify(p, null, 2));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const names = (args) => (args.length ? args : Object.keys(SERVICES));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function up(args) {
  const pids = load();
  for (const name of names(args)) {
    const spec = SERVICES[name];
    if (!spec) {
      console.error(`unknown component ${name}`);
      continue;
    }
    if (pids[name] && alive(pids[name])) {
      console.log(`${name.padEnd(20)} already running (pid ${pids[name]})`);
      continue;
    }
    const main = path.join(root, 'dist', spec[0], name, 'main.js');
    if (!existsSync(main)) {
      console.error(`${name.padEnd(20)} not built (${path.relative(root, main)}); run node scripts/build.mjs`);
      continue;
    }
    const log = openSync(path.join(dir, `${name}.log`), 'a');
    const child = spawn('node', ['--enable-source-maps', main], { cwd: root, env: baseEnv, detached: true, stdio: ['ignore', log, log] });
    child.unref();
    closeSync(log);
    pids[name] = child.pid;
    console.log(`${name.padEnd(20)} started (pid ${child.pid}, port ${spec[1]})`);
  }
  save(pids);
}

async function down(args) {
  const pids = load();
  const targets = names(args).filter((n) => pids[n] && alive(pids[n]));
  for (const n of targets) process.kill(pids[n], 'SIGTERM');
  for (let i = 0; i < 25 && targets.some((n) => alive(pids[n])); i++) await sleep(200);
  for (const n of targets) {
    if (alive(pids[n])) process.kill(pids[n], 'SIGKILL');
    console.log(`${n.padEnd(20)} stopped`);
    delete pids[n];
  }
  save(pids);
}

async function status() {
  const pids = load();
  for (const name of Object.keys(SERVICES)) {
    const pid = pids[name];
    let health = '-';
    if (pid && alive(pid)) {
      try {
        const r = await fetch(`http://127.0.0.1:${SERVICES[name][1]}/healthz`, { signal: AbortSignal.timeout(1500) });
        health = r.ok ? 'healthy' : `http ${r.status}`;
      } catch {
        health = 'no answer';
      }
    }
    console.log(`${name.padEnd(20)} ${pid && alive(pid) ? `pid ${String(pid).padEnd(7)}` : 'stopped    '} ${health}`);
  }
}

const [cmd = 'status', ...rest] = process.argv.slice(2);
if (cmd === 'up') await up(rest);
else if (cmd === 'down') await down(rest);
else if (cmd === 'restart') {
  await down(rest);
  await up(rest);
} else await status();
