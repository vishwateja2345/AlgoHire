import { describe, expect, it } from 'vitest';
import { loadConfig, productionConfigProblems } from '@ph/kernel';

const base = loadConfig('lookup', 0, { database: false });
const real = { jwtSecret: 'a3f1c9d27b5e4086a3f1c9d27b5e4086', serviceToken: '9b2d4f6a8c0e1357', qrSecret: 'f00dfeedcafebabe1234567890abcdef', webhookSecret: '0123456789abcdef0123' };

describe('kernel config: a production process never runs on the published development secrets', () => {
  it('demonstration mode accepts the defaults, so that a fresh clone starts with one command', () => {
    expect(productionConfigProblems({ ...base, demoMode: true })).toEqual([]);
  });

  it('outside demonstration mode every development secret is named, and none of them is printed', () => {
    const problems = productionConfigProblems({ ...base, demoMode: false });
    expect(problems.map((p) => p.split(' ')[0])).toEqual(['JWT_SECRET', 'SERVICE_TOKEN', 'QR_SECRET', 'WEBHOOK_SECRET']);
    for (const p of problems) expect(p).not.toContain('dev-only');
  });

  it('accepts real secrets and refuses one that is too short to be a secret', () => {
    expect(productionConfigProblems({ ...base, ...real, demoMode: false })).toEqual([]);
    expect(productionConfigProblems({ ...base, ...real, jwtSecret: 'changeme', demoMode: false })).toEqual(['JWT_SECRET is shorter than 16 characters']);
  });
});
