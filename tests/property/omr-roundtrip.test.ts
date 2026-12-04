import { describe, it } from 'vitest';
import fc from 'fast-check';
import { DEGRADES, decodeSheet, encodeSheet } from '@ph/domain';

const rollNo = fc.stringMatching(/^[0-9A-Z-]{1,16}$/);
const shift = fc.integer({ min: 1, max: 9 });
const responses = fc.integer({ min: 1, max: 150 }).chain((n) => fc.array(fc.constantFrom('A', 'B', 'C', 'D', '-', '*'), { minLength: n, maxLength: n }).map((a) => a.join('')));

describe('omr properties', () => {
  it('decode(encode(sheet)) == sheet for every clean sheet (incl. blanks and multi-marks)', () => {
    fc.assert(
      fc.property(rollNo, shift, responses, (r, s, a) => {
        const out = decodeSheet(encodeSheet({ rollNo: r, shift: s, responses: a }));
        return out.ok && out.rollNo === r && out.shift === s && out.responses === a && out.confidence === 1;
      }),
      { numRuns: 200 },
    );
  });

  it('a degraded sheet is never decoded: always UNREADABLE (a wrong confident decode is the worst failure)', () => {
    fc.assert(
      fc.property(rollNo, shift, responses, fc.constantFrom(...DEGRADES.filter((d) => d !== 'none')), (r, s, a, degrade) => {
        const out = decodeSheet(encodeSheet({ rollNo: r, shift: s, responses: a, degrade }));
        return !out.ok && out.kind === 'UNREADABLE';
      }),
      { numRuns: 60 },
    );
  });

  it('encoding is a pure function of its input', () => {
    fc.assert(
      fc.property(rollNo, shift, responses, (r, s, a) => encodeSheet({ rollNo: r, shift: s, responses: a }).equals(encodeSheet({ rollNo: r, shift: s, responses: a }))),
      { numRuns: 30 },
    );
  });
});
