import { describe, expect, it, vi } from 'vitest';
import { sharedReading } from '../../services/gateway/shared-reading';

describe('control room snapshot reads', () => {
  it('shares concurrent reads within one exam and fetches fresh data after completion', async () => {
    const load = vi.fn(async (exam: string) => exam);
    const snapshot = sharedReading(load);
    const first = snapshot.read('exam-a');
    expect(snapshot.read('exam-a')).toBe(first);
    await expect(snapshot.read('exam-b')).resolves.toBe('exam-b');
    await expect(first).resolves.toBe('exam-a');
    await snapshot.read('exam-a');
    expect(load.mock.calls).toEqual([['exam-a'], ['exam-b'], ['exam-a']]);
  });

  it('retries failed reads immediately and observes mutation invalidation', async () => {
    const load = vi.fn(async (_key: string) => 2).mockRejectedValueOnce(new Error('offline'));
    const snapshot = sharedReading(load, 500);
    await expect(snapshot.read('platform')).rejects.toThrow('offline');
    const restored = snapshot.read('platform');
    await restored;
    expect(snapshot.read('platform')).toBe(restored);
    snapshot.invalidate('platform');
    expect(snapshot.read('platform')).not.toBe(restored);
  });

  it('keeps a newer reading when an invalidated request completes late', async () => {
    let finish!: (value: string) => void;
    const snapshot = sharedReading(vi.fn(async (_key: string) => 'new')
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; })), 500);
    const older = snapshot.read('platform');
    await Promise.resolve();
    snapshot.invalidate('platform');
    const newer = snapshot.read('platform');
    await newer;
    finish('old');
    await older;
    expect(snapshot.read('platform')).toBe(newer);
  });
});
