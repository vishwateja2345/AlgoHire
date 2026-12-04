import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Gate, GateFullError, hashPassword, verifyPassword } from '../../services/identity/passwords';
import { DEMO_ACCOUNTS, normalizeEmail, normalizePhone, publicDemoAccounts } from '../../services/identity/accounts';
import { ROLES } from '@ph/contracts';

describe('password hashing (scrypt N=2^14)', () => {
  it('verifies the right password and only that one', async () => {
    const h = await hashPassword('correct horse battery staple');
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(await verifyPassword('correct horse battery staple', h)).toBe(true);
    expect(await verifyPassword('correct horse battery stapl', h)).toBe(false);
    expect(await verifyPassword('', h)).toBe(false);
    expect(await verifyPassword('Correct horse battery staple', h)).toBe(false);
  });

  it('a random salt per hash: the same password never hashes the same twice', async () => {
    const [a, b] = await Promise.all([hashPassword('same password'), hashPassword('same password')]);
    expect(a).not.toBe(b);
    expect(await verifyPassword('same password', a)).toBe(true);
    expect(await verifyPassword('same password', b)).toBe(true);
    expect(a).not.toContain('same password');
  });

  it('handles unicode and very long passwords', async () => {
    const pw = 'pässwörd-密码-🔑'.repeat(8);
    expect(await verifyPassword(pw, await hashPassword(pw))).toBe(true);
  });

  it('a tampered or malformed stored value is simply "no" (never throws, never accepts)', async () => {
    const h = await hashPassword('pw-pw-pw-pw');
    const parts = h.split('$');
    const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    expect(await verifyPassword('pw-pw-pw-pw', [...parts.slice(0, 5), flip(parts[5]!)].join('$'))).toBe(false);
    expect(await verifyPassword('pw-pw-pw-pw', [...parts.slice(0, 4), flip(parts[4]!), parts[5]].join('$'))).toBe(false);
    for (const junk of ['', 'hunter2', 'scrypt', 'scrypt$1$2$3', 'bcrypt$16384$8$1$c2FsdHNhbHQ=$aGFzaA==', 'scrypt$16384$8$1$$', 'scrypt$x$8$1$c2FsdHNhbHQ=$aGFzaGhhc2hoYXNoaGFzaA==']) {
      expect(await verifyPassword('pw-pw-pw-pw', junk), junk).toBe(false);
    }
  });

  it('refuses hostile cost parameters instead of burning memory', async () => {
    const salt = randomBytes(16).toString('base64');
    const key = randomBytes(32).toString('base64');
    const t0 = Date.now();
    expect(await verifyPassword('x', `scrypt$1073741824$8$1$${salt}$${key}`)).toBe(false); // N = 2^30
    expect(await verifyPassword('x', `scrypt$16383$8$1$${salt}$${key}`)).toBe(false); // not a power of two
    expect(await verifyPassword('x', `scrypt$16384$8$999$${salt}$${key}`)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('the hashing gate (bounded concurrency, load shedding)', () => {
  const gate = (limit: number, queue: number) => new Gate(limit, queue);
  const tick = () => new Promise<void>((r) => setTimeout(r, 5));

  it('never runs more than `limit` jobs at once and finishes everything it accepted', async () => {
    const g = gate(3, 100);
    let active = 0;
    let peak = 0;
    const done: number[] = [];
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        g.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await tick();
          active--;
          done.push(i);
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(done).toHaveLength(40);
    expect(g.stats()).toEqual({ active: 0, queued: 0 });
  });

  it('serves waiters in arrival order', async () => {
    const g = gate(1, 10);
    const order: number[] = [];
    await Promise.all(Array.from({ length: 6 }, (_, i) => g.run(async () => void (await tick(), order.push(i)))));
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('sheds load beyond the queue immediately instead of piling up', async () => {
    const g = gate(1, 2);
    let release!: () => void;
    const blocker = new Promise<void>((r) => (release = r));
    const running = [g.run(() => blocker), g.run(() => blocker), g.run(() => blocker)]; // 1 active + 2 queued
    await tick();
    expect(g.stats()).toEqual({ active: 1, queued: 2 });
    await expect(g.run(async () => 'x')).rejects.toBeInstanceOf(GateFullError);
    release();
    await Promise.all(running);
    await expect(g.run(async () => 'ok')).resolves.toBe('ok'); // and recovers
  });

  it('a failing job frees its slot', async () => {
    const g = gate(1, 5);
    await expect(g.run(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(Promise.all([g.run(async () => 1), g.run(async () => 2)])).resolves.toEqual([1, 2]);
    expect(g.stats()).toEqual({ active: 0, queued: 0 });
  });
});

describe('account helpers', () => {
  it('e-mails are trimmed and lower-cased; phones become E.164', () => {
    expect(normalizeEmail('  Asha.Rao@Example.COM ')).toBe('asha.rao@example.com');
    expect(normalizePhone('98765 43210')).toBe('+919876543210');
    expect(normalizePhone('+91-98765-43210')).toBe('+919876543210');
    expect(normalizePhone('nope')).toBeNull();
  });

  it('the demo roster is exactly what the brief promises', () => {
    const by = new Map(DEMO_ACCOUNTS.map((a) => [a.email, a]));
    expect(by.size).toBe(DEMO_ACCOUNTS.length);
    for (const role of ['admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk', 'candidate'] as const) {
      expect(by.get(`${role}@ssrb.demo`)).toMatchObject({ role, password: `demo-${role}-2026` });
    }
    expect(by.get('dept01@ssrb.demo')).toMatchObject({ role: 'department', deptId: 'dept-01', password: 'demo-dept-2026' });
    expect(by.get('dept02@ssrb.demo')).toMatchObject({ role: 'department', deptId: 'dept-02', password: 'demo-dept-2026' });
    expect(by.get('hub01@ssrb.demo')).toMatchObject({ role: 'hub', hubId: 'hub-01' });
    expect(by.get('centre001@ssrb.demo')).toMatchObject({ role: 'centre', centreId: 'C-001' });
    for (const a of DEMO_ACCOUNTS) {
      expect(ROLES).toContain(a.role);
      expect(a.password.length).toBeGreaterThanOrEqual(8);
      expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(publicDemoAccounts().every((a) => Object.keys(a).sort().join() === 'email,note,password,role')).toBe(true);
  });
});
