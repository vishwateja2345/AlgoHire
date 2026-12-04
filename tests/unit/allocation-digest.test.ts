import { describe, expect, it } from 'vitest';
import { digestOf, hash32 } from '@ph/kernel';
import { allocInputDigest, allocOutputDigest, allocOutputTuples, allocSortApplicants, allocTieHash, allocate } from '@ph/domain';
import { makeApplicants, makeBoard, mulberry32, shuffled } from './allocation-helpers';

describe('allocation digests', () => {
  const slots = makeBoard({ districts: 3, centresPerDistrict: 3, seats: 9, ground: 2, scribe: 1 });
  const applicants = makeApplicants({ n: 120, districts: 3, rng: mulberry32(8), groundRate: 0.05, scribeRate: 0.04 });

  it('outputDigest is exactly the kernel digestOf over the sorted (candidateId, centreId, shift, seatNo) tuples', () => {
    const r = allocate({ applicants, slots, seed: 'ssrb' });
    const tuples = r.assignments.map((a) => [a.candidateId, a.centreId, a.shift, a.seatNo]).sort((x, y) => (x[0]! < y[0]! ? -1 : 1));
    expect(allocOutputDigest(r.assignments)).toBe(digestOf(tuples));
    expect(allocOutputTuples(r.assignments)).toEqual(tuples);
  });

  it('inputDigest is exactly the kernel digestOf over {applicants, seed, slots} in canonical order', () => {
    const doc = {
      applicants: allocSortApplicants(applicants).map((a) => [a.candidateId, a.rollNo, new Date(a.submittedAt).toISOString(), a.prefs.slice(0, 3), a.groundFloor, a.scribe]),
      seed: 'ssrb',
      slots: [...slots].sort((x, y) => (x.centreId < y.centreId ? -1 : x.centreId > y.centreId ? 1 : x.shift - y.shift)).map((s) => [s.centreId, s.shift, s.district, s.capacity, s.groundCapacity, s.scribeCapacity, 0, 0, 0]),
    };
    expect(allocInputDigest({ applicants, slots, seed: 'ssrb' })).toBe(digestOf(doc));
  });

  it('same input digest => same output digest, whatever the input order; a changed input changes the input digest', () => {
    const base = { applicants, slots, seed: 'ssrb' };
    const d0 = allocInputDigest(base);
    const o0 = allocOutputDigest(allocate(base).assignments);
    for (let i = 1; i <= 4; i++) {
      const rng = mulberry32(i);
      const again = { applicants: shuffled(applicants, rng), slots: shuffled(slots, rng), seed: 'ssrb' };
      expect(allocInputDigest(again)).toBe(d0);
      expect(allocOutputDigest(allocate(again).assignments)).toBe(o0);
    }
    expect(allocInputDigest({ ...base, seed: 'other' })).not.toBe(d0);
    expect(allocInputDigest({ ...base, applicants: applicants.slice(1) })).not.toBe(d0);
    expect(allocInputDigest({ ...base, slots: slots.map((s, i) => (i === 0 ? { ...s, capacity: s.capacity + 1 } : s)) })).not.toBe(d0);
  });

  it('submission instants are canonicalised (epoch ms and ISO text digest the same)', () => {
    const one = [{ candidateId: 'a', rollNo: 'r', submittedAt: '2026-11-01T10:00:00.000Z', prefs: ['D01'], groundFloor: false, scribe: false }];
    const two = [{ ...one[0]!, submittedAt: Date.parse('2026-11-01T10:00:00Z') }];
    expect(allocInputDigest({ applicants: one, slots, seed: 's' })).toBe(allocInputDigest({ applicants: two, slots, seed: 's' }));
  });

  it('the tie-break hash is deterministic, seeded and well spread', () => {
    expect(allocTieHash('a', 'C-001#1')).toBe(allocTieHash('a', 'C-001#1'));
    expect(allocTieHash('a', 'C-001#1')).not.toBe(allocTieHash('b', 'C-001#1'));
    const hs = new Set(Array.from({ length: 2000 }, (_, i) => allocTieHash('ssrb', `C-${i}#1`)));
    expect(hs.size).toBe(2000);
    expect(typeof hash32('x')).toBe('number'); // the kernel hash exists too; the domain keeps its own so it stays pure
  });
});
