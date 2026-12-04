import { describe, expect, it } from 'vitest';
import { ApiError, describeError } from '../../web/src/lib/errors';

const api = (status: number, code: string, message: string, trace = 'abc123') => new ApiError(status, code, message, undefined, trace);

describe('what a person is told when a request fails', () => {
  it('never shows plumbing: driver, broker, route and proxy wording becomes a plain sentence', () => {
    for (const e of [
      api(500, 'INTERNAL', 'internal error'),
      api(502, 'UPSTREAM_UNAVAILABLE', 'a component this request depends on did not answer, retry in a moment'),
      api(503, 'BROKER_MGMT_UNAVAILABLE', 'the RabbitMQ management API did not answer (timed out)'),
      api(404, 'NOT_FOUND', 'no route GET /null'),
      api(400, 'BAD_REQUEST', 'select * from users: connection terminated'),
      new TypeError('Failed to fetch'),
    ]) {
      const v = describeError(e);
      expect(v.text).not.toMatch(/rabbit|route|select|connection terminated|internal error|upstream|Failed to fetch/i);
      expect(v.text.endsWith('.')).toBe(true);
    }
  });

  it('classifies the common failures and says whether trying again can help', () => {
    expect(describeError(new TypeError('Failed to fetch'))).toMatchObject({ kind: 'offline', retryable: true });
    expect(describeError(api(401, 'UNAUTHORIZED', 'authentication required'))).toMatchObject({ kind: 'session', retryable: false });
    expect(describeError(api(403, 'FORBIDDEN', 'role finance may not call this endpoint'))).toMatchObject({ kind: 'denied', retryable: false });
    expect(describeError(api(429, 'RATE_LIMITED', 'too many requests from this address'))).toMatchObject({ kind: 'limited', retryable: true });
    expect(describeError(api(503, 'BUSY', 'the service is busy, retry in a moment'))).toMatchObject({ kind: 'busy', retryable: true });
    expect(describeError(api(500, 'INTERNAL', 'internal error'))).toMatchObject({ kind: 'server', retryable: true });
  });

  it('keeps messages the services wrote for people, tidied into a sentence', () => {
    expect(describeError(api(409, 'OBJECTION_KEY_CHANGED', 'The answer key has changed. Review the current key before filing your objection.')).text).toBe('The answer key has changed. Review the current key before filing your objection.');
    expect(describeError(api(422, 'VALIDATION', 'date of birth is required')).text).toBe('Date of birth is required.');
    expect(describeError(api(404, 'NO_MARKS', 'no marks for you yet')).text).toBe('No marks for you yet.');
  });

  it('keeps the reference a helpdesk can look up', () => {
    expect(describeError(api(500, 'INTERNAL', 'internal error', 'tr-9f2')).reference).toBe('tr-9f2');
  });
});
