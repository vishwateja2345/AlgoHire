import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DISTRICTS, centreId, districtOfCentre } from '@ph/contracts';
import type { ServiceContext } from '@ph/kernel';
import { BIGGEST_MIN, SEAT_FLOOR, generateCentres, summariseCentres } from '../../services/allocation/generate';
import { routes } from '../../services/allocation/routes';

describe('centre generator', () => {
  it('is deterministic: same parameters, same centres; another seed, other centres', () => {
    const a = generateCentres({ seed: 'x' }, 3);
    expect(generateCentres({ seed: 'x' }, 3)).toEqual(a);
    expect(generateCentres({ seed: 'y' }, 3)).not.toEqual(a);
    expect(generateCentres({}, 3)).toEqual(generateCentres({ seed: 'ssrb' }, 3));
  });

  it('follows the naming and id conventions: centre n is C-nnn in district districtOfCentre(n), named "<District> <kind> <n>"', () => {
    const cs = generateCentres({ centres: 450 }, 3);
    expect(cs).toHaveLength(450);
    cs.forEach((c, i) => {
      const n = i + 1;
      expect(c.centreId).toBe(centreId(n));
      expect(c.district).toBe(districtOfCentre(n));
      const d = DISTRICTS.find((x) => x.code === c.district)!;
      expect(c.name.startsWith(`${d.name} `)).toBe(true);
      expect(c.name.endsWith(` ${n}`)).toBe(true);
      expect(c.address).toContain(d.name);
    });
    expect(new Set(cs.map((c) => c.district)).size).toBe(30);
    expect(new Set(cs.map((c) => c.name)).size).toBe(450);
  });

  it('seats per shift are within [min, max]; ground seats 4-8% and scribe slots 2-4% (at least 1 for seats >= 8)', () => {
    const cs = generateCentres({ centres: 450, minSeats: 200, maxSeats: 1200 }, 3);
    for (const c of cs) {
      expect(c.seatsPerShift).toBeGreaterThanOrEqual(200);
      expect(c.seatsPerShift).toBeLessThanOrEqual(1200);
      // percentages up to rounding to whole seats
      expect(c.groundSeats).toBeGreaterThanOrEqual(Math.floor(c.seatsPerShift * 0.04));
      expect(c.groundSeats).toBeLessThanOrEqual(Math.ceil(c.seatsPerShift * 0.08));
      expect(c.scribeSlots).toBeGreaterThanOrEqual(Math.floor(c.seatsPerShift * 0.02));
      expect(c.scribeSlots).toBeLessThanOrEqual(Math.ceil(c.seatsPerShift * 0.04));
    }
    const tiny = generateCentres({ centres: 40, minSeats: 8, maxSeats: 20 }, 3);
    for (const c of tiny) {
      expect(c.groundSeats).toBeGreaterThanOrEqual(1);
      expect(c.scribeSlots).toBeGreaterThanOrEqual(1);
      expect(c.groundSeats).toBeLessThanOrEqual(c.seatsPerShift);
    }
  });

  it('the districts parameter limits the districts used', () => {
    const cs = generateCentres({ centres: 20, districts: 4 }, 3);
    expect(new Set(cs.map((c) => c.district))).toEqual(new Set(['D01', 'D02', 'D03', 'D04']));
  });

  it('targetCandidates scales capacity to about 1.06 x the target (like 9 lakh candidates vs ~9.4 lakh seats)', () => {
    for (const target of [20_000, 100_000, 900_000]) {
      const cs = generateCentres({ centres: 450, targetCandidates: target, seed: 't' }, 3);
      const s = summariseCentres(cs, 3);
      expect(s.totalCapacity).toBeGreaterThanOrEqual(Math.ceil(1.06 * target) - 3);
      expect(s.totalCapacity).toBeLessThanOrEqual(Math.ceil(1.06 * target) + 3); // within one seat per shift
      expect(Math.min(...cs.map((c) => c.seatsPerShift))).toBeGreaterThanOrEqual(SEAT_FLOOR);
      expect(Math.max(...cs.map((c) => c.seatsPerShift))).toBeGreaterThanOrEqual(BIGGEST_MIN);
      for (const c of cs) {
        expect(c.groundSeats).toBeGreaterThanOrEqual(1);
        expect(c.scribeSlots).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('when the seat floor dominates (tiny demo on many centres) the floor wins and the biggest centre still has >= 40 seats', () => {
    const cs = generateCentres({ centres: 450, targetCandidates: 3000 }, 3);
    expect(Math.min(...cs.map((c) => c.seatsPerShift))).toBe(SEAT_FLOOR);
    expect(Math.max(...cs.map((c) => c.seatsPerShift))).toBe(BIGGEST_MIN);
  });
});

describe('route documentation', () => {
  it('every params / query / body schema converts to JSON Schema (docs/openapi.yaml is generated from them)', () => {
    const defs = routes({ pool: {}, clock: {} } as unknown as ServiceContext);
    expect(defs.length).toBe(14);
    for (const r of defs) {
      expect(r.summary.length, r.path).toBeGreaterThan(10);
      expect(r.tags?.length, r.path).toBeGreaterThan(0);
      for (const s of [r.params, r.query, r.body]) if (s) expect(() => z.toJSONSchema(s as z.ZodType, { io: 'input', unrepresentable: 'any' }), `${r.method} ${r.path}`).not.toThrow();
    }
    // the public paths documented in the brief
    const paths = defs.map((r) => `${r.method.toUpperCase()} ${r.path.replace('/api/v1/exams/:examId/allocation', '')}`);
    for (const p of ['PUT /centres', 'POST /centres/generate', 'GET /centres', 'GET /summary', 'POST /runs', 'GET /runs', 'GET /runs/:runId', 'POST /runs/:runId/verify', 'POST /centres/:centreId/cancel', 'GET /operations/:operationId', 'GET /assignments', 'GET /assignments/digest']) {
      expect(paths, p).toContain(p);
    }
    expect(defs.some((r) => r.path === '/internal/exams/:examId/invariants' && r.auth === 'service')).toBe(true);
  });
});
