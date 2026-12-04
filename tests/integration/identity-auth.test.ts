import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { ROLES } from '@ph/contracts';
import { createHttpApp, createLogger, createRedis, createTestDb, loadConfig, signToken, sleep, verifyToken } from '@ph/kernel';
import type { KernelConfig, Redis, ServiceContext, TestDb } from '@ph/kernel';
import { DEMO_ACCOUNTS, seedDemoAccounts } from '../../services/identity/accounts';
import { routes } from '../../services/identity/routes';

const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';

interface Res {
  status: number;
  body: any;
  headers: Headers;
  ms: number;
}

interface Idn {
  db: TestDb;
  redis: Redis;
  cfg: KernelConfig;
  http: (method: string, path: string, o?: { token?: string; body?: unknown; headers?: Record<string, string> }) => Promise<Res>;
  close: () => Promise<void>;
}

async function start(demoMode: boolean, redisOverride?: Redis): Promise<Idn> {
  const db = await createTestDb('identity');
  const redis = redisOverride ?? createRedis(REDIS);
  redis.on?.('error', () => undefined);
  const cfg: KernelConfig = { ...loadConfig('identity', 0), demoMode };
  const log = createLogger('identity-test', 'test', 'silent');
  const ctx = { cfg, pool: db.pool, redis, log } as unknown as ServiceContext;
  const app = createHttpApp({ cfg, routes: routes(ctx), pool: db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const http: Idn['http'] = async (method, path, o = {}) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    const t0 = Date.now();
    const res = await fetch(base + path, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* plain text */
    }
    return { status: res.status, body, headers: res.headers, ms: Date.now() - t0 };
  };
  return {
    db,
    redis,
    cfg,
    http,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      redis.disconnect();
      await db.drop();
    },
  };
}

let id: Idn;
beforeAll(async () => {
  id = await start(true);
});
afterAll(async () => {
  await id.close();
});

const newEmail = (tag = 'user') => `${tag}-${randomUUID().slice(0, 8)}@example.test`;
const ip = () => ({ 'x-forwarded-for': `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}` });
/** The limiter uses fixed 60 s windows; never let a rate-limit test straddle a window boundary (it would see the counter reset). */
const withinOneWindow = async (needMs = 7_000): Promise<void> => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < needMs) await sleep(left + 100);
};
const register = (email: string, over: Record<string, unknown> = {}, headers: Record<string, string> = ip()) =>
  id.http('POST', '/api/v1/auth/register', { body: { email, phone: '9876543210', password: 'correct horse battery', name: 'Asha Rao', ...over }, headers });
const login = (email: string, password: string, headers: Record<string, string> = ip()) => id.http('POST', '/api/v1/auth/login', { body: { email, password }, headers });
const admin = () => signToken({ sub: randomUUID(), role: 'admin' }, id.cfg.jwtSecret);

describe('register', () => {
  it('creates a candidate account and signs the caller in: sub is the candidate id, the password is stored only as a scrypt hash', async () => {
    const email = newEmail('Asha.Rao').toUpperCase().replace('@EXAMPLE.TEST', '@Example.Test');
    const res = await register(email, { phone: ' 98765 43210 ', name: '  Asha Rao ' });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ role: 'candidate', name: 'Asha Rao', email: email.toLowerCase(), phone: '+919876543210' });
    const claims = verifyToken(res.body.token, id.cfg.jwtSecret);
    expect(claims).toMatchObject({ sub: res.body.user.id, role: 'candidate' });
    const [row] = (await id.db.pool.query(`select email, password_hash from users where id = $1`, [res.body.user.id])).rows;
    expect(row.email).toBe(email.toLowerCase());
    expect(row.password_hash).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(row.password_hash).not.toContain('correct horse');
  });

  it('answers 409 EMAIL_TAKEN for a duplicate address, whatever its letter case', async () => {
    const email = newEmail('dup');
    expect((await register(email)).status).toBe(201);
    const again = await register(email.toUpperCase());
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('EMAIL_TAKEN');
    expect((await id.db.pool.query(`select 1 from users where lower(email) = $1`, [email])).rowCount).toBe(1);
  });

  it('20 simultaneous registrations of one address create exactly one account', async () => {
    const email = newEmail('race');
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => register(email, {}, { 'x-forwarded-for': `10.9.9.${i + 1}` })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(19);
    expect((await id.db.pool.query(`select 1 from users where email = $1`, [email])).rowCount).toBe(1);
  });

  it('validates the input', async () => {
    for (const bad of [{ email: 'nope' }, { password: 'short' }, { phone: '12' }, { name: '   ' }, { name: '' }, { password: 'x'.repeat(200) }]) {
      const res = await register(newEmail(), bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
    }
    expect((await id.http('POST', '/api/v1/auth/register', { body: {} })).status).toBe(400);
  });

  it('is rate limited per IP + e-mail, with Retry-After; other addresses and other IPs are unaffected', async () => {
    await withinOneWindow();
    const email = newEmail('limited');
    const sameIp = { 'x-forwarded-for': '10.7.7.7' };
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await register(email, {}, sameIp)).status);
    expect(statuses.slice(0, 1)).toEqual([201]);
    expect(statuses.slice(1, 5)).toEqual([409, 409, 409, 409]);
    expect(statuses.slice(5)).toEqual([429, 429]);
    const limited = await register(email, {}, sameIp);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect((await register(newEmail('other'), {}, sameIp)).status).toBe(201); // another address from the same IP
    expect((await register(email, {}, { 'x-forwarded-for': '10.7.7.8' })).status).toBe(409); // the same address from another IP: counted separately
  });
});

describe('login', () => {
  it('returns a token and the user; the e-mail is case-insensitive', async () => {
    const email = newEmail('login');
    const reg = await register(email);
    const res = await login(email.toUpperCase(), 'correct horse battery');
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: reg.body.user.id, role: 'candidate', name: 'Asha Rao' });
    expect(verifyToken(res.body.token, id.cfg.jwtSecret)).toMatchObject({ sub: reg.body.user.id, role: 'candidate', name: 'Asha Rao' });
  });

  it('answers a wrong password and an unknown e-mail with the identical 401 (and the same CPU work)', async () => {
    const email = newEmail('uniform');
    await register(email);
    const wrong = await login(email, 'not the password');
    const unknown = await login(newEmail('ghost'), 'not the password');
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    const strip = (b: any) => ({ ...b, traceId: undefined });
    expect(strip(wrong.body)).toEqual(strip(unknown.body));
    expect(wrong.headers.get('content-type')).toBe(unknown.headers.get('content-type'));
    expect(Number(wrong.headers.get('content-length'))).toBe(Number(unknown.headers.get('content-length')));
    // an unknown address still pays for a password hash, so response time does not reveal which addresses exist
    expect(unknown.ms).toBeGreaterThan(15);
    expect(wrong.ms).toBeGreaterThan(15);
  });

  it('is rate limited per IP + e-mail: 10 attempts per window, then 429 with Retry-After (a correct password does not help)', async () => {
    await withinOneWindow();
    const email = newEmail('brute');
    await register(email);
    const same = { 'x-forwarded-for': '10.8.8.8' };
    for (let i = 0; i < 10; i++) expect((await login(email, `guess-${i}`, same)).status).toBe(401);
    const blocked = await login(email, 'correct horse battery', same);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await login(email, 'correct horse battery', { 'x-forwarded-for': '10.8.8.9' })).status).toBe(200); // the real owner elsewhere
  });

  it('survives a burst of concurrent logins (bounded hashing, nothing deadlocks)', async () => {
    const email = newEmail('burst');
    await register(email);
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => login(email, 'correct horse battery', { 'x-forwarded-for': `10.6.6.${i + 1}` })));
    expect(results.every((r) => r.status === 200)).toBe(true);
  });

  it('keeps limiting (10 per window, per process) when Redis is too slow to answer, instead of failing open', async () => {
    const stuck = { incr: () => new Promise<never>(() => undefined), expire: () => new Promise<never>(() => undefined), disconnect: () => undefined } as unknown as Redis;
    const slow = await start(true, stuck);
    try {
      await withinOneWindow(15_000);
      const email = newEmail('slowredis');
      const call = (password: string) => slow.http('POST', '/api/v1/auth/login', { body: { email, password }, headers: { 'x-forwarded-for': '10.9.9.9' } });
      for (let i = 0; i < 10; i++) expect((await call(`guess-${i}`)).status).toBe(401);
      const blocked = await call('guess-10');
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
      expect((await slow.http('POST', '/api/v1/auth/login', { body: { email: newEmail('other'), password: 'guess' }, headers: { 'x-forwarded-for': '10.9.9.9' } })).status).toBe(401); // another e-mail is not affected
    } finally {
      await slow.close();
    }
  });
});

describe('me', () => {
  it('returns the stored account for a user token, the claims for a minted token, and the service principal', async () => {
    const reg = await register(newEmail('me'));
    const mine = await id.http('GET', '/api/v1/auth/me', { token: reg.body.token });
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ id: reg.body.user.id, role: 'candidate', name: 'Asha Rao', user: { id: reg.body.user.id } });
    const stranger = signToken({ sub: 'seeded-candidate-17', role: 'candidate', name: 'Seeded' }, id.cfg.jwtSecret);
    expect((await id.http('GET', '/api/v1/auth/me', { token: stranger })).body).toMatchObject({ id: 'seeded-candidate-17', role: 'candidate', name: 'Seeded' });
    const svc = await id.http('GET', '/api/v1/auth/me', { headers: { 'x-service-token': id.cfg.serviceToken } });
    expect(svc.body).toMatchObject({ id: 'service', role: 'service' });
    expect((await id.http('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await id.http('GET', '/api/v1/auth/me', { token: 'garbage' })).status).toBe(401);
    expect((await id.http('GET', '/api/v1/auth/me', { token: jwt.sign({ role: 'admin' }, 'wrong-secret', { subject: 'x' }) })).status).toBe(401);
  });
});

describe('staff and service accounts', () => {
  it('admin creates accounts of any role; each logs in with the claims its role needs', async () => {
    const cases = [
      { role: 'controller' },
      { role: 'finance' },
      { role: 'department', deptId: 'dept-07' },
      { role: 'hub', hubId: 'hub-03' },
      { role: 'centre', centreId: 'C-042' },
      { role: 'service' },
    ] as const;
    for (const c of cases) {
      const email = newEmail(c.role);
      const created = await id.http('POST', '/api/v1/auth/users', { token: admin(), body: { email, password: 'staff-password-1', name: `${c.role} user`, ...c } });
      expect(created.status, c.role).toBe(201);
      expect(created.body.user).toMatchObject({ role: c.role, email });
      const res = await login(email, 'staff-password-1');
      expect(res.status).toBe(200);
      expect(verifyToken(res.body.token, id.cfg.jwtSecret)).toMatchObject({ role: c.role, ...('deptId' in c ? { deptId: c.deptId } : {}), ...('hubId' in c ? { hubId: c.hubId } : {}), ...('centreId' in c ? { centreId: c.centreId } : {}) });
    }
  });

  it('is admin only; rejects a role without its scope claim and duplicate addresses', async () => {
    const body = { email: newEmail('x'), password: 'staff-password-1', name: 'Some Staff', role: 'controller' };
    for (const role of ROLES.filter((r) => r !== 'admin' && r !== 'service')) {
      expect((await id.http('POST', '/api/v1/auth/users', { token: signToken({ sub: randomUUID(), role }, id.cfg.jwtSecret), body })).status, role).toBe(403);
    }
    expect((await id.http('POST', '/api/v1/auth/users', { body })).status).toBe(401);
    for (const role of ['department', 'hub', 'centre']) {
      const res = await id.http('POST', '/api/v1/auth/users', { token: admin(), body: { ...body, email: newEmail('y'), role } });
      expect(res.status, role).toBe(400);
    }
    expect((await id.http('POST', '/api/v1/auth/users', { token: admin(), body: { ...body, role: 'wizard' } })).status).toBe(400);
    expect((await id.http('POST', '/api/v1/auth/users', { token: admin(), body })).status).toBe(201);
    const dup = await id.http('POST', '/api/v1/auth/users', { token: admin(), body: { ...body, email: body.email.toUpperCase() } });
    expect(dup.status).toBe(409);
  });
});

describe('mint (demo/test control)', () => {
  it('mints a token for any role without a password; claims and lifetime are honoured', async () => {
    const res = await id.http('POST', '/api/v1/auth/mint', { token: admin(), body: { role: 'hub', hubId: 'hub-09', name: 'Hub Nine', ttlSec: 120 } });
    expect(res.status).toBe(200);
    expect(verifyToken(res.body.token, id.cfg.jwtSecret)).toMatchObject({ role: 'hub', hubId: 'hub-09', name: 'Hub Nine', sub: res.body.sub });
    const decoded = jwt.decode(res.body.token) as { exp: number; iat: number };
    expect(decoded.exp - decoded.iat).toBe(120);
    const dept = await id.http('POST', '/api/v1/auth/mint', { token: admin(), body: { role: 'department', deptId: 'dept-02', sub: 'dept-user-2' } });
    expect(verifyToken(dept.body.token, id.cfg.jwtSecret)).toMatchObject({ role: 'department', deptId: 'dept-02', sub: 'dept-user-2' });
    const cand = await id.http('POST', '/api/v1/auth/mint', { token: admin(), body: { role: 'candidate', sub: 'cand-1' } });
    expect(verifyToken(cand.body.token, id.cfg.jwtSecret)).toMatchObject({ role: 'candidate', sub: 'cand-1' });
  });

  it('mints candidate tokens in bulk: sub is the candidate id (5000 at once)', async () => {
    const ids = Array.from({ length: 5000 }, () => randomUUID());
    const res = await id.http('POST', '/api/v1/auth/mint', { token: admin(), body: { candidateIds: ids } });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.tokens)).toHaveLength(5000);
    for (const cid of [ids[0]!, ids[2500]!, ids[4999]!]) expect(verifyToken(res.body.tokens[cid], id.cfg.jwtSecret)).toMatchObject({ sub: cid, role: 'candidate' });
    expect((await id.http('POST', '/api/v1/auth/mint', { token: admin(), body: { candidateIds: [...ids, randomUUID()] } })).status).toBe(400); // 5001
  });

  it('refuses ambiguous or incomplete requests and everybody but admins', async () => {
    for (const body of [{}, { candidateIds: [] }, { role: 'candidate', candidateIds: ['a'] }, { role: 'wizard' }, { role: 'admin', ttlSec: 0 }, { role: 'admin', ttlSec: 99_999_999 }]) {
      expect((await id.http('POST', '/api/v1/auth/mint', { token: admin(), body })).status, JSON.stringify(body)).toBe(400);
    }
    // a test control: scope claims are the receiving service's business, not enforced when minting
    for (const body of [{ role: 'department' }, { role: 'hub' }, { role: 'centre' }]) {
      expect((await id.http('POST', '/api/v1/auth/mint', { token: admin(), body })).status, JSON.stringify(body)).toBe(200);
    }
    for (const role of ['candidate', 'controller', 'helpdesk'] as const) {
      expect((await id.http('POST', '/api/v1/auth/mint', { token: signToken({ sub: randomUUID(), role }, id.cfg.jwtSecret), body: { role: 'admin' } })).status, role).toBe(403);
    }
    expect((await id.http('POST', '/api/v1/auth/mint', { body: { role: 'admin' } })).status).toBe(401);
  });

  it('does not exist (404) when DEMO_MODE is off, for admins too; demo-accounts likewise', async () => {
    const off = await start(false);
    try {
      const adminOff = signToken({ sub: randomUUID(), role: 'admin' }, off.cfg.jwtSecret);
      const mint = await off.http('POST', '/api/v1/auth/mint', { token: adminOff, body: { role: 'admin' } });
      expect(mint.status).toBe(404);
      expect(mint.body.error.code).toBe('DEMO_DISABLED');
      expect((await off.http('POST', '/api/v1/auth/mint', { token: adminOff, body: { candidateIds: ['a'] } })).status).toBe(404);
      expect((await off.http('GET', '/api/v1/auth/demo-accounts')).status).toBe(404);
    } finally {
      await off.close();
    }
  });
});

describe('demo accounts', () => {
  it('are listed publicly and seeded idempotently: one login per role, documented passwords', async () => {
    await seedDemoAccounts(id.db.pool);
    await seedDemoAccounts(id.db.pool); // boot of a second replica / restart
    const list = await id.http('GET', '/api/v1/auth/demo-accounts');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    expect(list.body).toHaveLength(DEMO_ACCOUNTS.length);
    for (const a of list.body) expect(Object.keys(a).sort()).toEqual(['email', 'note', 'password', 'role']);
    const byEmail = new Map<string, any>(list.body.map((a: any) => [a.email, a]));
    for (const role of ['admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk', 'candidate']) {
      expect(byEmail.get(`${role}@ssrb.demo`)).toMatchObject({ role, password: `demo-${role}-2026` });
    }
    expect(byEmail.get('dept01@ssrb.demo')).toMatchObject({ role: 'department', password: 'demo-dept-2026' });
    expect(byEmail.get('dept02@ssrb.demo')).toMatchObject({ role: 'department', password: 'demo-dept-2026' });
    expect(byEmail.get('hub01@ssrb.demo')).toMatchObject({ role: 'hub' });
    expect(byEmail.get('centre001@ssrb.demo')).toMatchObject({ role: 'centre' });
    expect((await id.db.pool.query(`select count(*)::int as n from users where email like '%@ssrb.demo'`)).rows[0].n).toBe(DEMO_ACCOUNTS.length);
  });

  it('every listed login works and carries the right claims', async () => {
    await seedDemoAccounts(id.db.pool);
    const list = (await id.http('GET', '/api/v1/auth/demo-accounts')).body as Array<{ role: string; email: string; password: string }>;
    for (const a of list) {
      const res = await login(a.email, a.password);
      expect(res.status, a.email).toBe(200);
      const claims = verifyToken(res.body.token, id.cfg.jwtSecret);
      expect(claims.role).toBe(a.role);
      if (a.email === 'dept01@ssrb.demo') expect(claims.deptId).toBe('dept-01');
      if (a.email === 'dept02@ssrb.demo') expect(claims.deptId).toBe('dept-02');
      if (a.email === 'hub01@ssrb.demo') expect(claims.hubId).toBe('hub-01');
      if (a.email === 'centre001@ssrb.demo') expect(claims.centreId).toBe('C-001');
    }
  });

  it('keep stable ids across restarts, and the upsert resets tampered credentials to the documented ones', async () => {
    await seedDemoAccounts(id.db.pool);
    const before = (await id.db.pool.query(`select id from users where email = 'candidate@ssrb.demo'`)).rows[0].id;
    await id.db.pool.query(`update users set role = 'helpdesk' where email = 'candidate@ssrb.demo'`);
    await seedDemoAccounts(id.db.pool);
    const after = (await id.db.pool.query(`select id, role from users where email = 'candidate@ssrb.demo'`)).rows[0];
    expect(after).toEqual({ id: before, role: 'candidate' });
  });

  it('seeds correctly when several replicas boot at the same time', async () => {
    const fresh = await createTestDb('identity');
    try {
      await Promise.all([seedDemoAccounts(fresh.pool), seedDemoAccounts(fresh.pool), seedDemoAccounts(fresh.pool)]);
      expect((await fresh.pool.query(`select count(*)::int as n from users`)).rows[0].n).toBe(DEMO_ACCOUNTS.length);
    } finally {
      await fresh.drop();
    }
  });
});

describe('the database refuses what the application would never write', () => {
  const insert = (over: Record<string, unknown>) => {
    const row = { id: randomUUID(), email: newEmail('raw'), password_hash: 'scrypt$16384$8$1$c2FsdHNhbHQ=$aGFzaGhhc2hoYXNoaGFzaA==', role: 'candidate', display_name: 'Raw', dept_id: null, hub_id: null, centre_id: null, ...over };
    return id.db.pool.query(`insert into users (id, email, password_hash, role, display_name, dept_id, hub_id, centre_id) values ($1,$2,$3,$4,$5,$6,$7,$8)`, [row.id, row.email, row.password_hash, row.role, row.display_name, row.dept_id, row.hub_id, row.centre_id]);
  };

  it('upper-case e-mails, case-variant duplicates, unknown roles, missing scope claims and clear-text passwords', async () => {
    await expect(insert({ email: 'Mixed@Case.test' })).rejects.toThrow(/users_email_lower/);
    const email = newEmail('twin');
    await insert({ email });
    await expect(insert({ email })).rejects.toThrow(/users_email_uq/);
    await expect(insert({ role: 'wizard' })).rejects.toThrow(/users_role_valid/);
    await expect(insert({ role: 'department' })).rejects.toThrow(/users_scope_claims/);
    await expect(insert({ role: 'hub' })).rejects.toThrow(/users_scope_claims/);
    await expect(insert({ role: 'centre' })).rejects.toThrow(/users_scope_claims/);
    await expect(insert({ password_hash: 'hunter2' })).rejects.toThrow(/users_password_is_scrypt/);
  });

  it('IDEN-1..3 hold for everything the tests created', async () => {
    const res = await id.http('GET', '/internal/exams/any/invariants', { headers: { 'x-service-token': id.cfg.serviceToken } });
    expect(res.status).toBe(200);
    expect(res.body.service).toBe('identity');
    expect(res.body.checks.map((c: { id: string }) => c.id)).toEqual(['IDEN-1', 'IDEN-2', 'IDEN-3']);
    expect(res.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect((await id.http('GET', '/internal/exams/any/invariants', { token: admin() })).status).toBe(403); // service token only
  });
});
