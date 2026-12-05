import { describe, expect, it } from 'vitest';
import { examNowMs, noteExamNow } from '../../web/src/lib/clock';

describe('the examination’s own clock in the web app', () => {
  it('follows the instant the exam reports and keeps ticking from it, so a countdown agrees with the servers when the clock has been moved', async () => {
    const reported = '2027-02-10T04:29:42.000Z';
    noteExamNow(reported);
    const first = examNowMs();
    expect(Math.abs(first - Date.parse(reported))).toBeLessThan(100);
    await new Promise((r) => setTimeout(r, 120));
    expect(examNowMs() - first).toBeGreaterThanOrEqual(100);
  });

  it('ignores an answer that carries no usable time', () => {
    noteExamNow('2030-01-01T00:00:00.000Z');
    const before = examNowMs();
    noteExamNow('not a time');
    noteExamNow(undefined);
    noteExamNow(null);
    expect(Math.abs(examNowMs() - before)).toBeLessThan(100);
  });
});
