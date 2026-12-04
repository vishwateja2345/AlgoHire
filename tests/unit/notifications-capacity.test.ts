import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { CAPACITY_SAFETY, assignChannels, planCapacity, smsCutoffKey, stableOrder, stableSortKey } from '../../services/notifications/capacity';
import { bucketParams } from '../../services/notifications/config';

const base = { windowSeconds: 1800, smsRatePerSec: 100, waRatePerSec: 500, smsPricePaise: 18, waPricePaise: 55 };

describe('capacity planner', () => {
  it('9 lakh targets in a 30 minute window: 162,000 on SMS, the rest on WhatsApp, both lanes finish inside the window', () => {
    const p = planCapacity({ ...base, targets: 900_000 });
    expect(p.smsCapacity).toBe(180_000); // 100/s x 1800 s = 20% of the audience: the conflict
    expect(p.smsShare).toBe(162_000);
    expect(p.smsPlanned).toBe(162_000);
    expect(p.waPlanned).toBe(738_000);
    expect(p.smsSeconds).toBe(1_620);
    expect(p.waSeconds).toBe(1_476);
    expect(p.finishSeconds).toBeLessThanOrEqual(1_800);
    expect(p.feasible).toBe(true);
    expect(p.allSmsSeconds).toBe(9_000); // option (a): 2.5 hours
    expect(p.smsHeadroom).toBe(18_000);
    expect(p.waHeadroom).toBe(162_000); // room for the ~3,240 SMS drops to escalate
    expect(p.waHeadroom).toBeGreaterThan(0.02 * p.smsPlanned);
  });

  it('reports the cost trade-off in paise, with the alternatives', () => {
    const p = planCapacity({ ...base, targets: 900_000 });
    expect(p.cost.smsPaise).toBe(162_000 * 18);
    expect(p.cost.waPaise).toBe(738_000 * 55);
    expect(p.cost.totalPaise).toBe(162_000 * 18 + 738_000 * 55);
    expect(p.cost.allSmsPaise).toBe(900_000 * 18);
    expect(p.cost.allWaPaise).toBe(900_000 * 55);
    expect(p.cost.savingVsAllWaPaise).toBe(p.cost.allWaPaise - p.cost.totalPaise);
    expect(p.cost.totalPaise).toBeLessThan(p.cost.allWaPaise);
  });

  it('small campaigns go entirely to the cheap channel', () => {
    for (const targets of [0, 1, 600, 5_000, 162_000]) {
      const p = planCapacity({ ...base, targets });
      expect(p.smsPlanned).toBe(targets);
      expect(p.waPlanned).toBe(0);
      expect(p.feasible).toBe(true);
    }
    expect(planCapacity({ ...base, targets: 162_001 }).waPlanned).toBe(1);
  });

  it('a window long enough for SMS alone (option a) moves everybody to SMS', () => {
    const p = planCapacity({ ...base, windowSeconds: 10_000, targets: 900_000 });
    expect(p.smsPlanned).toBe(900_000);
    expect(p.waPlanned).toBe(0);
  });

  it('a window that is too small is reported as infeasible with the minimum window that would work', () => {
    const p = planCapacity({ ...base, windowSeconds: 600, targets: 900_000 });
    expect(p.feasible).toBe(false);
    expect(p.overflow).toBeGreaterThan(0);
    expect(p.minimumWindowSeconds).toBe(Math.ceil(900_000 / (600 * CAPACITY_SAFETY)));
    // the advertised minimum window really is feasible
    expect(planCapacity({ ...base, windowSeconds: p.minimumWindowSeconds, targets: 900_000 }).feasible).toBe(true);
    expect(p.notes.join(' ')).toContain('INFEASIBLE');
  });

  it('is monotone and conserves targets (property)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2_000_000 }), fc.integer({ min: 1, max: 20_000 }), fc.integer({ min: 1, max: 500 }), fc.integer({ min: 1, max: 5_000 }), (targets, window, sms, wa) => {
        const p = planCapacity({ ...base, targets, windowSeconds: window, smsRatePerSec: sms, waRatePerSec: wa });
        expect(p.smsPlanned + p.waPlanned).toBe(targets);
        expect(p.smsPlanned).toBeLessThanOrEqual(p.smsShare);
        expect(p.smsPlanned).toBe(Math.min(targets, p.smsShare));
        const more = planCapacity({ ...base, targets: targets + 1, windowSeconds: window, smsRatePerSec: sms, waRatePerSec: wa });
        expect(more.smsPlanned).toBeGreaterThanOrEqual(p.smsPlanned);
        expect(more.waPlanned).toBeGreaterThanOrEqual(p.waPlanned);
        expect(p.feasible).toBe(p.waPlanned <= p.waShare);
      }),
      { numRuns: 300 },
    );
  });
});

describe('stable channel assignment', () => {
  const ids = Array.from({ length: 1_000 }, (_, i) => `cand-${i * 7919}`);

  it('md5 order is deterministic and independent of input order (reruns are identical)', () => {
    const a = stableOrder(ids);
    const b = stableOrder([...ids].reverse());
    expect(a).toEqual(b);
    expect(stableOrder(ids)).toEqual(a);
    expect(stableSortKey('x')).toMatch(/^[0-9a-f]{32}$/);
  });

  it('the first smsPlanned in stable order go to SMS, the rest to WhatsApp', () => {
    const plan = planCapacity({ ...base, windowSeconds: 5, targets: ids.length, smsRatePerSec: 100 }); // share = 450
    expect(plan.smsPlanned).toBe(450);
    const m = assignChannels(ids, plan);
    const order = stableOrder(ids);
    expect(order.slice(0, 450).every((id) => m.get(id) === 'SMS')).toBe(true);
    expect(order.slice(450).every((id) => m.get(id) === 'WHATSAPP')).toBe(true);
    expect([...m.values()].filter((c) => c === 'SMS')).toHaveLength(450);
    // shuffled input => same assignment
    expect(assignChannels([...ids].reverse(), plan)).toEqual(m);
  });

  it('one cutoff key reproduces the split (what the SQL planner relies on)', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.uuid(), { minLength: 1, maxLength: 300 }), fc.integer({ min: 0, max: 320 }), (uuids, sms) => {
        const m = assignChannels(uuids, { smsPlanned: sms });
        const cutoff = smsCutoffKey(uuids, sms);
        for (const id of uuids) expect(m.get(id)).toBe(cutoff === null || stableSortKey(id) < cutoff ? 'SMS' : 'WHATSAPP');
      }),
      { numRuns: 100 },
    );
  });
});

describe('token bucket parameters', () => {
  it('rate + burst equals the vendor cap, so any 1-second window releases at most cap tokens', () => {
    expect(bucketParams(100, 0.95)).toEqual({ rate: 95, burst: 5 });
    expect(bucketParams(500, 0.95)).toEqual({ rate: 475, burst: 25 });
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 10_000 }), fc.double({ min: 0.5, max: 1, noNaN: true }), (cap, f) => {
        const { rate, burst } = bucketParams(cap, f);
        expect(rate).toBeGreaterThanOrEqual(1);
        expect(burst).toBeGreaterThanOrEqual(1);
        expect(rate + burst).toBeLessThanOrEqual(cap + 1);
      }),
    );
  });
});
