import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { SMS_MAX, renderAlert, renderCardReady, renderCardReissued, renderRefund, renderResult, renderResultRevised } from '../../services/notifications/templates';

const ctx = { examShort: 'SGRB-2026', publicBaseUrl: 'http://localhost:8080' };
const text = fc.string({ maxLength: 120 });

describe('message templates', () => {
  it('result message: short, ASCII, carries the lookup URL', () => {
    const t = renderResult(ctx, { rollNo: 'SG26000123', rank: 1203, scoreX100: 8725, selected: true, revision: 1 });
    expect(t).toContain('SG26000123');
    expect(t).toContain('87.25');
    expect(t).toContain('rank 1203');
    expect(t).toContain('SELECTED');
    expect(t.endsWith('http://localhost:8080/results')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(SMS_MAX);
  });

  it('revised result mentions the revision and what changed', () => {
    const t = renderResultRevised(ctx, { rollNo: 'SG26000123', rank: 900, scoreX100: 9100, selected: true, revision: 2, prevRank: 1203, prevScoreX100: 8725, prevSelected: false });
    expect(t).toContain('REVISED');
    expect(t).toContain('rev 2');
    expect(t).toContain('was 87.25');
    expect(t).toContain('now SELECTED');
    expect(t.endsWith('/results')).toBe(true);
  });

  it('card reissue says the old card is invalid and carries centre, shift and seat', () => {
    const t = renderCardReissued(ctx, { rollNo: 'SG26000123', version: 2, centreName: 'Govt Degree College', district: 'Tirupati', shiftLabel: 'Shift 2', date: '2026-12-12', startTime: '14:30', seatNo: 57 });
    expect(t).toContain('New admit card');
    expect(t).toContain('Govt Degree College');
    expect(t).toContain('Shift 2');
    expect(t).toContain('seat 57');
    expect(t.toLowerCase()).toContain('earlier card is invalid');
    expect(t.length).toBeLessThanOrEqual(SMS_MAX);
  });

  it('every template fits one SMS whatever the inputs, and the URL is never the part that is cut (property)', () => {
    fc.assert(
      fc.property(
        text,
        text,
        fc.integer({ min: -100_000, max: 10_000_000 }),
        fc.integer({ min: 0, max: 99_999_999 }),
        fc.integer({ min: 1, max: 99 }),
        fc.boolean(),
        fc.string({ minLength: 1, maxLength: 20 }),
        (centre, label, score, rank, version, sel, roll) => {
          const results = [
            renderResult(ctx, { rollNo: roll, rank, scoreX100: score, selected: sel, revision: version }),
            renderResultRevised(ctx, { rollNo: roll, rank, scoreX100: score, selected: sel, revision: version, prevRank: rank + 1, prevScoreX100: score - 1, prevSelected: !sel }),
            renderResultRevised(ctx, { rollNo: roll, rank, scoreX100: score, selected: sel, revision: version, prevRank: null, prevScoreX100: null, prevSelected: null }),
          ];
          for (const t of results) {
            expect(t.length).toBeLessThanOrEqual(SMS_MAX);
            expect(t.endsWith('/results')).toBe(true);
            expect(/^[\x20-\x7e]*$/.test(t)).toBe(true);
          }
          const card = renderCardReissued(ctx, { rollNo: roll, version, centreName: centre, district: 'D', shiftLabel: label, date: '2026-12-12', startTime: '09:30', seatNo: rank });
          expect(card.length).toBeLessThanOrEqual(SMS_MAX);
          expect(card.endsWith('http://localhost:8080')).toBe(true);
          expect(card.toLowerCase()).toContain('earlier card is invalid');
          expect(/^[\x20-\x7e]*$/.test(card)).toBe(true);
          expect(renderCardReady(ctx, { rollNo: roll }).length).toBeLessThanOrEqual(SMS_MAX);
          expect(renderRefund(ctx, { rollNo: roll, amountPaise: rank, reason: 'DUPLICATE_CHARGE' }).length).toBeLessThanOrEqual(SMS_MAX);
          expect(renderAlert({ severity: 'critical', service: label, subject: centre, message: centre + label }).length).toBeLessThanOrEqual(SMS_MAX);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('a long centre name is shortened only as far as needed, other facts stay', () => {
    const t = renderCardReissued(ctx, { rollNo: 'SG26000123', version: 3, centreName: 'Government Polytechnic College for Women, Tirupati Urban', district: 'Tirupati', shiftLabel: 'Shift 3', date: '2026-12-13', startTime: '14:30', seatNo: 1011 });
    expect(t.length).toBeLessThanOrEqual(SMS_MAX);
    expect(t).toContain('Government Polytechnic');
    expect(t).toContain('seat 1011');
    expect(t).toContain('Shift 3');
  });

  it('refund text shows rupees from paise', () => {
    const t = renderRefund(ctx, { rollNo: 'SG26000001', amountPaise: 10_000, reason: 'OBJECTION_UPHELD' });
    expect(t).toContain('Rs 100.00');
    expect(t).toContain('objection was upheld');
  });
});
