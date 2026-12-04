import { describe, expect, it } from 'vitest';
import { decodeSheet, encodeSheet } from '@ph/domain';
import { rollNoOf } from '@ph/contracts';
import { buildSheetBatch, defaultShiftOf, renderSheet, rescanOf, sha256Hex } from '../../simulators/scan-hub/generate';

const rolls = (n: number, from = 1) => Array.from({ length: n }, (_, i) => rollNoOf(from + i));

describe('scan-hub generator: deterministic sheets and ground truth', () => {
  it('the same inputs always give the same batch (and a different seed gives different answers)', () => {
    const a = buildSheetBatch({ examId: 'e1', rollNos: rolls(200), seed: 's', unreadableRate: 0.03, corruptRate: 0.01, absentRate: 0.05 });
    const b = buildSheetBatch({ examId: 'e1', rollNos: rolls(200), seed: 's', unreadableRate: 0.03, corruptRate: 0.01, absentRate: 0.05 });
    expect(b).toEqual(a);
    const c = buildSheetBatch({ examId: 'e1', rollNos: rolls(200), seed: 'other', unreadableRate: 0.03, corruptRate: 0.01, absentRate: 0.05 });
    expect(c.sheets[0]!.responses).not.toBe(a.sheets[0]!.responses);
    expect(buildSheetBatch({ examId: 'e2', rollNos: rolls(5), seed: 's' }).sheets[0]!.responses).not.toBe(buildSheetBatch({ examId: 'e1', rollNos: rolls(5), seed: 's' }).sheets[0]!.responses);
  });

  it('a roll\'s sheet does not depend on which other rolls are in the list or in what order (subsets and shuffles agree)', () => {
    const all = buildSheetBatch({ examId: 'e1', rollNos: rolls(100), seed: 's' });
    const subset = buildSheetBatch({ examId: 'e1', rollNos: rolls(100).filter((_, i) => i % 3 === 0).reverse(), seed: 's' });
    for (const s of subset.sheets) expect(s).toEqual(all.sheets.find((x) => x.rollNo === s.rollNo));
  });

  it('rates give exact, disjoint counts; absent candidates have no sheet unless asked for; the oracle knows everybody', () => {
    const plan = buildSheetBatch({ examId: 'e1', rollNos: rolls(1000), seed: 's', unreadableRate: 0.03, corruptRate: 0.01, absentRate: 0.05 });
    expect(plan.rolls.unreadable).toHaveLength(30);
    expect(plan.rolls.corrupt).toHaveLength(10);
    expect(plan.rolls.absent).toHaveLength(50);
    expect(plan.rolls.ok).toHaveLength(910);
    const all = new Set([...plan.rolls.ok, ...plan.rolls.unreadable, ...plan.rolls.corrupt, ...plan.rolls.absent]);
    expect(all.size).toBe(1000);
    expect(plan.sheets).toHaveLength(950);
    expect(plan.sheets.some((s) => plan.rolls.absent.includes(s.rollNo))).toBe(false);
    expect(Object.keys(plan.expected)).toHaveLength(1000);
    const withAbsent = buildSheetBatch({ examId: 'e1', rollNos: rolls(1000), seed: 's', absentRate: 0.05, includeAbsentSheets: true });
    expect(withAbsent.sheets).toHaveLength(1000);
    const exact = buildSheetBatch({ examId: 'e1', rollNos: rolls(100), seed: 's', unreadableCount: 7, corruptCount: 2, absentRolls: [rolls(1)[0]!] });
    expect(exact.rolls).toMatchObject({ unreadable: expect.any(Array), absent: [rolls(1)[0]] });
    expect(exact.rolls.unreadable).toHaveLength(7);
    expect(exact.rolls.corrupt).toHaveLength(2);
  });

  it('what is rendered behaves as labelled: OK sheets decode to the expected answers, unreadable ones are UNREADABLE, corrupt ones are CORRUPT', () => {
    const plan = buildSheetBatch({ examId: 'e1', rollNos: rolls(300), seed: 's', unreadableRate: 0.1, corruptRate: 0.1 });
    const byKind = { OK: 0, UNREADABLE: 0, CORRUPT: 0 };
    for (const spec of plan.sheets) {
      const exp = plan.expected[spec.rollNo]!;
      const out = decodeSheet(renderSheet(spec, 's'));
      if (exp.kind === 'OK') expect(out).toMatchObject({ ok: true, rollNo: spec.rollNo, shift: exp.shift, responses: exp.responses });
      if (exp.kind === 'UNREADABLE') expect(out).toMatchObject({ ok: false, kind: 'UNREADABLE' });
      if (exp.kind === 'CORRUPT') expect(out).toMatchObject({ ok: false, kind: 'CORRUPT' });
      byKind[exp.kind as keyof typeof byKind]++;
    }
    expect(byKind).toEqual({ OK: 240, UNREADABLE: 30, CORRUPT: 30 });
    // the rescan of a damaged sheet is the clean sheet with the very same answers
    const damaged = plan.sheets.find((s) => s.corrupt)!;
    expect(decodeSheet(renderSheet(rescanOf(damaged), 's'))).toMatchObject({ ok: true, responses: damaged.responses });
    expect(sha256Hex(renderSheet(damaged, 's'))).toBe(sha256Hex(renderSheet(damaged, 's'))); // stable bytes: a re-upload is recognised as the same image
  }, 60_000);

  it('shifts: given explicitly they are kept; otherwise a deterministic default from the roll number is used', () => {
    const plan = buildSheetBatch({ examId: 'e1', rollNos: [{ rollNo: rollNoOf(1), shift: 3 }, { rollNo: rollNoOf(2), shift: 2 }, rollNoOf(4)], seed: 's' });
    expect(plan.expected[rollNoOf(1)]!.shift).toBe(3);
    expect(plan.expected[rollNoOf(2)]!.shift).toBe(2);
    expect(plan.expected[rollNoOf(4)]!.shift).toBe(defaultShiftOf(rollNoOf(4)));
    expect(buildSheetBatch({ examId: 'e1', rollNos: rolls(3), shiftOf: () => 2 }).sheets.map((s) => s.shift)).toEqual([2, 2, 2]);
  });

  it('answers include blanks and multi-marks and survive the codec', () => {
    const plan = buildSheetBatch({ examId: 'e1', rollNos: rolls(20), seed: 's', blankRate: 0.2, multiMarkRate: 0.1 });
    const joined = plan.sheets.map((s) => s.responses).join('');
    expect(joined).toMatch(/-/);
    expect(joined).toMatch(/\*/);
    for (const s of plan.sheets.slice(0, 5)) expect(decodeSheet(encodeSheet({ rollNo: s.rollNo, shift: s.shift, responses: s.responses }))).toMatchObject({ ok: true, responses: s.responses });
  });
});
