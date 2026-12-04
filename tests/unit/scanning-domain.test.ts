import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Semaphore } from '../../services/scanning/deps';
import { collapseEntries, conflictImageKey, foldAttendance, isNewer, placeholderCandidateId, primaryImageKey, quarantineKey, readJobId, rescanImageKey, sheetIdOf } from '../../services/scanning/domain';
import type { AttendanceEntry, AttendanceRecord } from '../../services/scanning/domain';

const seq = () => {
  let n = 0;
  return () => ++n;
};
const finalStatus = (state: Map<string, AttendanceRecord>) => [...state.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([roll, r]) => `${roll}:${r.status}@${r.recordedAtMs}`);

describe('scanning domain: ids and keys', () => {
  it('sheet ids are a pure function of (exam, roll): the same everywhere, different for other rolls and exams', () => {
    expect(sheetIdOf('exam-1', 'SG26000001')).toBe(sheetIdOf('exam-1', 'SG26000001'));
    expect(sheetIdOf('exam-1', 'SG26000001')).not.toBe(sheetIdOf('exam-1', 'SG26000002'));
    expect(sheetIdOf('exam-1', 'SG26000001')).not.toBe(sheetIdOf('exam-2', 'SG26000001'));
    expect(sheetIdOf('exam-1', 'SG26000001')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(placeholderCandidateId('exam-1', 'SG26000001')).not.toBe(sheetIdOf('exam-1', 'SG26000001'));
  });

  it('object keys follow the convention and never collide across kinds', () => {
    const sha = 'ab'.repeat(32);
    expect(primaryImageKey('x', 'SG26000001')).toBe('x/SG26000001.png');
    expect(quarantineKey('x', 'SG26000001', sha)).toBe('x/quarantine/SG26000001-abababab.bin');
    const keys = new Set([primaryImageKey('x', 'R'), rescanImageKey('x', 'R', sha), conflictImageKey('x', 'R', sha), quarantineKey('x', 'R', sha)]);
    expect(keys.size).toBe(4);
    expect(readJobId('x', 'R', sha)).toBe(readJobId('x', 'R', sha));
    expect(readJobId('x', 'R', sha)).not.toBe(readJobId('x', 'R', 'cd'.repeat(32)));
  });
});

describe('scanning domain: attendance last-write-wins (pure model of the SQL upsert)', () => {
  it('orders by device time first, arrival only breaks ties', () => {
    expect(isNewer({ recordedAtMs: 2, arrivalSeq: 1 }, { recordedAtMs: 1, arrivalSeq: 99 })).toBe(true);
    expect(isNewer({ recordedAtMs: 1, arrivalSeq: 99 }, { recordedAtMs: 2, arrivalSeq: 1 })).toBe(false);
    expect(isNewer({ recordedAtMs: 5, arrivalSeq: 2 }, { recordedAtMs: 5, arrivalSeq: 1 })).toBe(true);
    expect(isNewer({ recordedAtMs: 5, arrivalSeq: 1 }, { recordedAtMs: 5, arrivalSeq: 1 })).toBe(false);
  });

  it('a late-arriving older entry never overwrites a newer one; a tie goes to the later arrival', () => {
    const state = new Map<string, AttendanceRecord>();
    const next = seq();
    foldAttendance(state, [{ rollNo: 'R1', status: 'PRESENT', recordedAtMs: 1000 }], next);
    expect(foldAttendance(state, [{ rollNo: 'R1', status: 'ABSENT', recordedAtMs: 500 }], next)).toEqual([{ rollNo: 'R1', verdict: 'STALE' }]);
    expect(state.get('R1')!.status).toBe('PRESENT');
    expect(foldAttendance(state, [{ rollNo: 'R1', status: 'ABSENT', recordedAtMs: 1000 }], next)).toEqual([{ rollNo: 'R1', verdict: 'APPLIED' }]);
    expect(state.get('R1')!.status).toBe('ABSENT');
    expect(foldAttendance(state, [{ rollNo: 'R1', status: 'ABSENT', recordedAtMs: 2000 }], next)).toEqual([{ rollNo: 'R1', verdict: 'UPDATED' }]); // newer, same status: no effective change
  });

  it('within one request the later entry wins a tie and the earlier one is reported as superseded', () => {
    const { winners, superseded } = collapseEntries([
      { rollNo: 'R1', recordedAtMs: 5, tag: 'a' },
      { rollNo: 'R2', recordedAtMs: 5, tag: 'b' },
      { rollNo: 'R1', recordedAtMs: 5, tag: 'c' },
      { rollNo: 'R1', recordedAtMs: 1, tag: 'd' },
    ]);
    expect(winners.map((w) => w.entry.tag).sort()).toEqual(['b', 'c']);
    expect(superseded.sort()).toEqual([0, 3]);
  });

  /** timelines with distinct device times per roll, so the converged state is uniquely defined */
  const timelines = fc
    .array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 12 })
    .chain((counts) =>
      fc.tuple(
        ...counts.map((n, roll) =>
          fc
            .uniqueArray(fc.integer({ min: 0, max: 10_000 }), { minLength: n, maxLength: n })
            .chain((times) => fc.tuple(...times.map((t) => fc.constantFrom('PRESENT' as const, 'ABSENT' as const).map((status): AttendanceEntry => ({ rollNo: `R${roll}`, status, recordedAtMs: t }))))),
        ),
      ),
    )
    .map((perRoll) => perRoll.flat());

  it('any delivery order, any batching and any replays converge to the same final state as in-order delivery', () => {
    fc.assert(
      fc.property(timelines, fc.integer(), fc.integer({ min: 1, max: 7 }), fc.integer({ min: 0, max: 3 }), (entries, seed, batchSize, replays) => {
        const inOrder = new Map<string, AttendanceRecord>();
        foldAttendance(inOrder, [...entries].sort((a, b) => a.recordedAtMs - b.recordedAtMs), seq());

        const chaos = new Map<string, AttendanceRecord>();
        const next = seq();
        let s = seed >>> 0 || 1;
        const rnd = () => {
          s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
          return s / 4294967296;
        };
        const shuffled = [...entries].sort(() => rnd() - 0.5);
        const batches: AttendanceEntry[][] = [];
        for (let i = 0; i < shuffled.length; i += batchSize) batches.push(shuffled.slice(i, i + batchSize));
        const delivery = [...batches];
        for (let r = 0; r < replays; r++) delivery.push(batches[Math.floor(rnd() * batches.length)]!); // a flaky centre resends
        delivery.sort(() => rnd() - 0.5);
        for (const b of delivery) foldAttendance(chaos, b, next);

        expect(finalStatus(chaos)).toEqual(finalStatus(inOrder));
      }),
      { numRuns: 200 },
    );
  });

  it('effective changes are exactly the status flips along the order the entries were applied', () => {
    const state = new Map<string, AttendanceRecord>();
    const next = seq();
    const verdicts = foldAttendance(
      state,
      [
        { rollNo: 'R1', status: 'PRESENT', recordedAtMs: 1 },
        { rollNo: 'R2', status: 'ABSENT', recordedAtMs: 1 },
      ],
      next,
    );
    expect(verdicts.map((v) => v.verdict)).toEqual(['APPLIED', 'APPLIED']);
    const again = foldAttendance(state, [{ rollNo: 'R1', status: 'PRESENT', recordedAtMs: 1 }], next); // the very same entry replayed
    expect(again).toEqual([{ rollNo: 'R1', verdict: 'UPDATED' }]); // later arrival wins the tie, status unchanged: nothing to announce
  });
});

describe('scanning: bounding concurrent accepts', () => {
  it('never runs more than the permitted number at once, keeps FIFO order, and a failing task releases its permit', async () => {
    const gate = new Semaphore(3);
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    const task = (i: number, fail = false) =>
      gate.run(async () => {
        order.push(i);
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        if (fail) throw new Error(`task ${i} failed`);
        return i;
      });
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => task(i, i % 4 === 0)));
    expect(peak).toBe(3);
    expect(order).toEqual([...Array(12).keys()]);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(3);
    expect(await task(99)).toBe(99); // the gate is fully open again
  });
});
