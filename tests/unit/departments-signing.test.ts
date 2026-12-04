import { describe, expect, it } from 'vitest';
import { hmacHex } from '@ph/kernel';
import { DEPARTMENT_NAMES, POSTS_PER_DEPT, deptId, postId } from '@ph/contracts';
import { MAX_SKEW_SECONDS, signature, verifySignature } from '../../services/departments/signing';
import { RETRY_BACKOFF_MS, RETRY_HORIZON_MS, RETRY_REPEAT_MS, afterFailure, retryDelayMs } from '../../services/departments/schedule';
import { DEFAULT_TOTAL_VACANCIES, generateDepartments, targetVacancies } from '../../services/departments/generate';
import { validateWebhookUrl } from '../../services/departments/url';

describe('webhook signature (how a department verifies)', () => {
  const secret = 'a-department-secret';
  const body = JSON.stringify({ eventId: 'e1', seq: 3, posts: [] });
  const now = 1_800_000_000;
  const good = () => ({ secret, timestamp: String(now), signature: signature(secret, now, body), rawBody: body, nowSeconds: now });

  it('is v1=hex(HMAC-SHA256(secret, timestamp + "." + rawBody))', () => {
    expect(signature(secret, now, body)).toBe(`v1=${hmacHex(secret, `${now}.${body}`)}`);
    expect(verifySignature(good())).toEqual({ ok: true });
  });

  it('rejects a tampered body, a different secret, a tampered timestamp and a missing or malformed signature', () => {
    expect(verifySignature({ ...good(), rawBody: body.replace('"seq":3', '"seq":4') })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifySignature({ ...good(), secret: 'someone-else' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifySignature({ ...good(), timestamp: String(now + 1) })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifySignature({ ...good(), signature: good().signature.slice(0, -2) })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifySignature({ ...good(), signature: undefined })).toEqual({ ok: false, reason: 'MISSING' });
    expect(verifySignature({ ...good(), timestamp: undefined })).toEqual({ ok: false, reason: 'MISSING' });
    expect(verifySignature({ ...good(), timestamp: 'yesterday' })).toEqual({ ok: false, reason: 'MALFORMED_TIMESTAMP' });
  });

  it('rejects a replay: a correctly signed request older (or newer) than 5 minutes is refused', () => {
    expect(verifySignature({ ...good(), nowSeconds: now + MAX_SKEW_SECONDS })).toEqual({ ok: true }); // exactly at the edge
    expect(verifySignature({ ...good(), nowSeconds: now + MAX_SKEW_SECONDS + 1 })).toEqual({ ok: false, reason: 'STALE_TIMESTAMP' });
    expect(verifySignature({ ...good(), nowSeconds: now - MAX_SKEW_SECONDS - 1 })).toEqual({ ok: false, reason: 'STALE_TIMESTAMP' });
  });

  it('covers the exact bytes: re-serialising the JSON (key order, whitespace) breaks the signature', () => {
    const pretty = JSON.stringify(JSON.parse(body), null, 2);
    expect(verifySignature({ ...good(), rawBody: pretty })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });
});

describe('retry schedule on the exam clock', () => {
  const t0 = Date.parse('2026-12-12T04:30:00Z');

  it('backs off 5 s, 30 s, 2 min, 10 min, 1 h, then every 6 h', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(retryDelayMs)).toEqual([5_000, 30_000, 120_000, 600_000, 3_600_000, RETRY_REPEAT_MS, RETRY_REPEAT_MS, RETRY_REPEAT_MS]);
    expect(RETRY_BACKOFF_MS).toEqual([5_000, 30_000, 120_000, 600_000, 3_600_000]);
  });

  it('schedules the next attempt after each failure relative to the failure time', () => {
    expect(afterFailure({ failedAttempts: 1, firstDueMs: t0, nowMs: t0 })).toEqual({ state: 'PENDING', nextAttemptAtMs: t0 + 5_000 });
    expect(afterFailure({ failedAttempts: 2, firstDueMs: t0, nowMs: t0 + 5_000 })).toEqual({ state: 'PENDING', nextAttemptAtMs: t0 + 35_000 });
    // a runner jumped the clock a day: the retry is due at once, the NEXT delay counts from when it failed
    const day = t0 + 24 * 3_600_000;
    expect(afterFailure({ failedAttempts: 2, firstDueMs: t0, nowMs: day })).toEqual({ state: 'PENDING', nextAttemptAtMs: day + 30_000 });
  });

  it('is DEAD once the 72-hour horizon is reached; the last attempt is the one scheduled for the deadline itself', () => {
    const deadline = t0 + RETRY_HORIZON_MS;
    expect(afterFailure({ failedAttempts: 9, firstDueMs: t0, nowMs: deadline - 1_000 })).toEqual({ state: 'PENDING', nextAttemptAtMs: deadline }); // clamped to the deadline
    expect(afterFailure({ failedAttempts: 10, firstDueMs: t0, nowMs: deadline })).toEqual({ state: 'DEAD' });
    expect(afterFailure({ failedAttempts: 10, firstDueMs: t0, nowMs: deadline + 3_600_000 })).toEqual({ state: 'DEAD' });
  });

  it('simulating a department that never answers: about 18 attempts over 3 days, strictly increasing times, then DEAD', () => {
    let now = t0;
    let failed = 0;
    const times: number[] = [];
    for (;;) {
      failed++;
      times.push(now);
      const next = afterFailure({ failedAttempts: failed, firstDueMs: t0, nowMs: now });
      if (next.state === 'DEAD') break;
      expect(next.nextAttemptAtMs).toBeGreaterThan(now);
      now = next.nextAttemptAtMs;
    }
    expect(failed).toBeGreaterThanOrEqual(15);
    expect(failed).toBeLessThanOrEqual(25);
    expect(times[times.length - 1]! - t0).toBe(RETRY_HORIZON_MS);
  });
});

describe('demo department generation', () => {
  it('is deterministic, names departments from the reference list, and vacancies sum EXACTLY to the target with one per post at least', () => {
    for (const total of [80, 81, 500, 3_200, 12_345]) {
      const d = generateDepartments({ count: 40, seed: 'x', totalVacancies: total });
      expect(d).toHaveLength(40);
      expect(d[0]).toMatchObject({ deptId: deptId(1), name: DEPARTMENT_NAMES[0] });
      expect(d[0]!.posts.map((p) => p.postId)).toEqual(Array.from({ length: POSTS_PER_DEPT }, (_, k) => postId(1, k + 1)));
      const all = d.flatMap((x) => x.posts);
      expect(all.reduce((a, p) => a + p.vacancies, 0)).toBe(total);
      expect(all.every((p) => p.vacancies >= 1)).toBe(true);
    }
    expect(generateDepartments({ count: 40, seed: 'x', totalVacancies: 3_200 })).toEqual(generateDepartments({ count: 40, seed: 'x', totalVacancies: 3_200 }));
    expect(generateDepartments({ count: 40, seed: 'x', totalVacancies: 3_200 })).not.toEqual(generateDepartments({ count: 40, seed: 'y', totalVacancies: 3_200 }));
  });

  it('never goes below one vacancy per post even when asked for fewer, and supports fewer departments', () => {
    const d = generateDepartments({ count: 5, seed: 's', totalVacancies: 3 });
    expect(d.flatMap((x) => x.posts).reduce((a, p) => a + p.vacancies, 0)).toBe(5 * POSTS_PER_DEPT);
  });

  it('scales vacancies with the applicant pool (3,200 per 9 lakh) unless given explicitly', () => {
    expect(targetVacancies({ posts: 80 })).toBe(DEFAULT_TOTAL_VACANCIES);
    expect(targetVacancies({ posts: 80, targetCandidates: 900_000 })).toBe(3_200);
    expect(targetVacancies({ posts: 80, targetCandidates: 450_000 })).toBe(1_600);
    expect(targetVacancies({ posts: 80, targetCandidates: 5_000 })).toBe(80); // never fewer than one per post
    expect(targetVacancies({ posts: 80, totalVacancies: 777, targetCandidates: 5_000 })).toBe(777);
  });
});

describe('webhook url validation', () => {
  it('accepts http(s) endpoints in demo mode (local simulator) and refuses credentials, odd schemes and the metadata address always', () => {
    expect(validateWebhookUrl('http://localhost:8205/hook/dept-01', { demoMode: true })).toBe('http://localhost:8205/hook/dept-01');
    expect(validateWebhookUrl('https://dept.example.gov/hook', { demoMode: false })).toBe('https://dept.example.gov/hook');
    for (const bad of ['not a url', 'ftp://x/y', 'file:///etc/passwd', 'http://user:pw@host/x', 'http://169.254.169.254/latest/meta-data', 'http://metadata.google.internal/x']) {
      expect(() => validateWebhookUrl(bad, { demoMode: true }), bad).toThrow();
    }
  });

  it('outside demo mode only public https endpoints are allowed', () => {
    for (const bad of ['http://dept.example.gov/hook', 'https://localhost/hook', 'https://127.0.0.1/hook', 'https://10.1.2.3/hook', 'https://192.168.0.9/hook', 'https://172.16.5.5/hook']) {
      expect(() => validateWebhookUrl(bad, { demoMode: false }), bad).toThrow();
    }
  });
});
