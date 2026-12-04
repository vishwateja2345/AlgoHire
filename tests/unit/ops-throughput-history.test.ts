import { describe, expect, it } from 'vitest';
import { throughputHistory } from '../../services/gateway/ops';

const at = (i: number): number => 1_800_000_000_000 + i * 30_000;
type Series = Array<{ sample: number; timestamp: number }>;
// RabbitMQ lists samples newest first on a 30 s grid. publish/ack samples are running counters, the queue total is a gauge.
const series = (values: number[]): Series => values.map((sample, i) => ({ sample, timestamp: at(i) })).reverse();
const overview = (waiting: number[], sent: number[], handled: number[]) => ({
  queue_totals: { messages_details: { samples: series(waiting) } },
  message_stats: { publish_details: { samples: series(sent) }, ack_details: { samples: series(handled) } },
});

describe('control room throughput history', () => {
  it('takes rates between real updates when the broker repeats every reading twice', () => {
    // the broker refreshes about once a minute, so each reading shows up on two 30 s samples
    const rows = throughputHistory(overview([10, 10, 20, 20, 15, 15], [100, 100, 130, 130, 190, 190], [50, 50, 80, 80, 170, 170]));
    expect(rows).toEqual([
      { t: at(2), waiting: 20, sentPerMin: 30, handledPerMin: 30 },
      { t: at(4), waiting: 15, sentPerMin: 60, handledPerMin: 90 },
    ]);
  });

  it('works when every sample is a real update', () => {
    const rows = throughputHistory(overview([10, 20, 15], [100, 130, 190], [50, 80, 170]));
    expect(rows).toEqual([
      { t: at(1), waiting: 20, sentPerMin: 60, handledPerMin: 60 },
      { t: at(2), waiting: 15, sentPerMin: 120, handledPerMin: 180 },
    ]);
  });

  it('ignores the all-zero padding sample at the start of a window', () => {
    const rows = throughputHistory(overview([0, 230, 231, 233], [0, 75_000, 75_030, 75_090], [0, 110_000, 110_040, 110_160]));
    expect(rows.map((r) => r.sentPerMin)).toEqual([60, 120]);
    expect(rows.map((r) => r.handledPerMin)).toEqual([80, 240]);
  });

  it('never reports a negative rate after a broker restart resets its counters', () => {
    const rows = throughputHistory(overview([4, 5, 6], [900, 3, 9], [900, 3, 9]));
    expect(rows.every((r) => r.sentPerMin >= 0 && r.handledPerMin >= 0)).toBe(true);
    expect(rows[0]).toMatchObject({ sentPerMin: 0, handledPerMin: 0 });
  });

  it('reports an idle system as zero rates instead of an empty chart', () => {
    const rows = throughputHistory(overview([5, 5, 5, 5, 5], [900, 900, 900, 900, 900], [900, 900, 900, 900, 900]));
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.waiting === 5 && r.sentPerMin === 0 && r.handledPerMin === 0)).toBe(true);
  });

  it('ends with a zero once nothing has changed for longer than one refresh', () => {
    const rows = throughputHistory(overview([10, 20, 20, 20, 20, 20], [100, 160, 160, 160, 160, 160], [100, 130, 130, 130, 130, 130]));
    expect(rows[rows.length - 1]).toEqual({ t: at(5), waiting: 20, sentPerMin: 0, handledPerMin: 0 });
    expect(rows[0]).toEqual({ t: at(1), waiting: 20, sentPerMin: 120, handledPerMin: 60 });
  });

  it('returns nothing when the broker has no history yet', () => {
    expect(throughputHistory({})).toEqual([]);
  });
});
