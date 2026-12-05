/* Small helpers shared by the shoot scripts: signed-in browser contexts, and API calls as an operator. */
export const BASE = process.env.BASE_URL ?? 'http://localhost:8080';
export const EXAM = process.env.DEMO_EXAM ?? 'ssrb-demo';

export const ACCOUNTS = {
  candidate: ['candidate@ssrb.demo', 'demo-candidate-2026'],
  admin: ['admin@ssrb.demo', 'demo-admin-2026'],
  controller: ['controller@ssrb.demo', 'demo-controller-2026'],
  finance: ['finance@ssrb.demo', 'demo-finance-2026'],
  scanning_ops: ['scanning_ops@ssrb.demo', 'demo-scanning_ops-2026'],
  reviewer: ['reviewer@ssrb.demo', 'demo-reviewer-2026'],
  key_expert: ['key_expert@ssrb.demo', 'demo-key_expert-2026'],
  results_officer: ['results_officer@ssrb.demo', 'demo-results_officer-2026'],
  helpdesk: ['helpdesk@ssrb.demo', 'demo-helpdesk-2026'],
  department: ['dept01@ssrb.demo', 'demo-dept-2026'],
  centre: ['centre001@ssrb.demo', 'demo-centre-2026'],
};

const tokens = new Map();
export async function tokenFor(role) {
  if (tokens.has(role)) return tokens.get(role);
  const [email, password] = ACCOUNTS[role];
  const res = await fetch(`${BASE}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  if (!res.ok) throw new Error(`login as ${role}: ${res.status}`);
  const token = (await res.json()).token;
  tokens.set(role, token);
  return token;
}

/** a browser context that is already signed in as `role` (the token is placed where the app keeps it) */
export async function asRole(studio, role, opts = {}) {
  const token = await tokenFor(role);
  const ctx = await studio.newContext(opts);
  await ctx.addInitScript((t) => {
    try {
      localStorage.setItem('ph.token', t);
    } catch {
      /* no storage */
    }
  }, token);
  return ctx;
}

export async function api(role, method, path, body) {
  const token = await tokenFor(role);
  const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** a patient caller bound to one token: asks again when the edge sheds load (429) or a service restarts (502-504); a refusal is returned as data */
export function caller(token) {
  return async function call(method, path, body, { attempts = 10, ok } = {}) {
    let last;
    for (let i = 1; i <= attempts; i++) {
      try {
        const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
        const text = await res.text();
        let json = text;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          /* keep text */
        }
        if ([429, 502, 503, 504].includes(res.status) && i < attempts) {
          await sleep(Math.min(4000, 300 * i));
          continue;
        }
        if (!res.ok && !(ok ?? []).includes(res.status)) throw Object.assign(new Error(`${method} ${path} -> ${res.status} ${typeof json === 'string' ? json.slice(0, 200) : JSON.stringify(json).slice(0, 300)}`), { status: res.status, body: json });
        return { status: res.status, body: json };
      } catch (e) {
        last = e;
        if (e.status !== undefined || i >= attempts) throw e;
        await sleep(Math.min(4000, 300 * i));
      }
    }
    throw last;
  };
}

/** a token minted by the admin (demo mode): centres, hubs */
export async function mint(claims) {
  const admin = caller(await tokenFor('admin'));
  return (await admin('POST', '/api/v1/auth/mint', claims)).body.token;
}

export async function pmap(items, width, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

export async function until(label, fn, { timeoutMs = 120_000, everyMs = 500 } = {}) {
  const t0 = Date.now();
  let lastErr;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for: ${label}${lastErr ? ` (last error: ${lastErr.message})` : ''}`);
    await sleep(everyMs);
  }
}
