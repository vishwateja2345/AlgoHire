import { DISTRICTS, centreId, districtOfCentre } from '@ph/contracts';
import { Rng } from '@ph/kernel';
import type { CentreInput } from './centres';

export interface GenerateParams {
  seed?: string;
  centres?: number;
  districts?: number;
  minSeats?: number;
  maxSeats?: number;
  /** scale seats so that total capacity is about 1.06 x targetCandidates (tight demo runs, like 9 lakh vs ~9.4 lakh) */
  targetCandidates?: number;
}

const KINDS = ['Government Degree College', 'Engineering College', 'Zilla Parishad High School', 'Government Polytechnic', 'Junior College', 'Model School', 'Municipal Auditorium', 'University Campus'];
const ROADS = ['Station Road', 'College Road', 'Main Road', 'Temple Street', 'Market Road', 'Bypass Road', 'Canal Road', 'Collectorate Road'];

export const SEAT_FLOOR = 6; // a slot below this is not worth opening
export const BIGGEST_MIN = 40;
export const TIGHTNESS = 1.06;

/**
 * Deterministic centres for demos and scenarios: centre n gets id `centreId(n)` (C-001..) in district
 * `districtOfCentre(n)` (or the n-th of the first `districts` districts), named `<District> <kind> <n>`.
 * Seats per shift are random in [minSeats, maxSeats]; ground-floor seats are 4-8% and scribe units 2-4% of the
 * seats. With `targetCandidates` the seats are scaled so the total capacity over `shifts` shifts is about
 * 1.06 x target (never below SEAT_FLOOR seats per slot, at least one ground seat and one scribe unit, and the
 * biggest centre keeps at least BIGGEST_MIN seats). Same parameters => the same centres, byte for byte.
 */
export function generateCentres(p: GenerateParams, shifts: number): CentreInput[] {
  const n = p.centres ?? 450;
  const nd = Math.min(Math.max(1, p.districts ?? DISTRICTS.length), DISTRICTS.length);
  const min = p.minSeats ?? 200;
  const max = Math.max(min, p.maxSeats ?? 1200);
  const rng = new Rng(`${p.seed ?? 'ssrb'}|centres`);

  const seats = Array.from({ length: n }, () => rng.int(min, max));
  if (p.targetCandidates && p.targetCandidates > 0 && n > 0) {
    const want = Math.ceil(TIGHTNESS * p.targetCandidates);
    const raw = seats.reduce((a, b) => a + b, 0) * shifts;
    const scale = want / raw;
    for (let i = 0; i < n; i++) seats[i] = Math.max(SEAT_FLOOR, Math.round(seats[i]! * scale));
    // fine tune by whole seats per shift (each moves the capacity by `shifts`), rotating over the centres
    const nudge = (steps: number, skip = -1): void => {
      for (let i = 0, guard = 0; steps !== 0 && guard < n * 8; i = (i + 1) % n, guard++) {
        if (i === skip) continue;
        if (steps > 0) {
          seats[i]!++;
          steps--;
        } else if (seats[i]! > SEAT_FLOOR) {
          seats[i]!--;
          steps++;
        }
      }
    };
    nudge(Math.trunc((want - seats.reduce((a, b) => a + b, 0) * shifts) / shifts));
    // the biggest centre keeps a realistic size; what that adds is taken back from the others (the seat floor may still win)
    const big = seats.indexOf(Math.max(...seats));
    if (seats[big]! < BIGGEST_MIN) {
      const extra = BIGGEST_MIN - seats[big]!;
      seats[big] = BIGGEST_MIN;
      nudge(-extra, big);
    }
  }

  return seats.map((s, i) => {
    const no = i + 1;
    const district = nd === DISTRICTS.length ? DISTRICTS.find((d) => d.code === districtOfCentre(no))! : DISTRICTS[i % nd]!;
    const groundPct = 0.04 + rng.next() * 0.04;
    const scribePct = 0.02 + rng.next() * 0.02;
    let ground = Math.round(s * groundPct);
    let scribe = Math.round(s * scribePct);
    if (s >= 8 || p.targetCandidates) {
      ground = Math.max(1, ground);
      scribe = Math.max(1, scribe);
    }
    return {
      centreId: centreId(no),
      name: `${district.name} ${rng.pick(KINDS)} ${no}`,
      district: district.code,
      address: `${rng.int(1, 240)}, ${rng.pick(ROADS)}, ${district.name}`,
      seatsPerShift: s,
      groundSeats: Math.min(ground, s),
      scribeSlots: Math.min(scribe, s),
    };
  });
}

export function summariseCentres(centres: readonly CentreInput[], shifts: number) {
  const seats = centres.map((c) => c.seatsPerShift);
  return {
    centres: centres.length,
    districts: new Set(centres.map((c) => c.district)).size,
    seatsPerShift: { min: Math.min(...seats), max: Math.max(...seats) },
    totalSeatsPerShift: seats.reduce((a, b) => a + b, 0),
    totalCapacity: seats.reduce((a, b) => a + b, 0) * shifts,
    groundSeatsPerShift: centres.reduce((a, c) => a + c.groundSeats, 0),
    scribeSlotsPerShift: centres.reduce((a, c) => a + c.scribeSlots, 0),
  };
}
