import { describe, expect, it, vi } from 'vitest';
import { startRun } from '../../services/admitcards/planner';
import { renderCardPdf } from '../../services/admitcards/pdf';
import { buildCardPdf, loadRenderContext } from '../../services/admitcards/render';
import type { RenderableCard } from '../../services/admitcards/render';
import { BUCKETS, allJobs, candidateRecord, cardsOf, cid, deliver, events, expectInvariants, makeHarness, q, roll, runJobs, seedExam, seedWorld } from './admitcards-helpers';
import type { Harness } from './admitcards-helpers';

// pdf.ts has another owner: wrap its entry point to see exactly what the pipeline hands it, the real renderer still runs
vi.mock('../../services/admitcards/pdf', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/admitcards/pdf')>();
  return { ...real, renderCardPdf: vi.fn(real.renderCardPdf) };
});

const withCategory = (h: Harness, n: number, category: string) => ({ ...candidateRecord(h, n), category });
const categories = async (h: Harness) =>
  Object.fromEntries((await q(h, `select roll_no, category from candidates where exam_id = $1 order by roll_no`, [h.examId])).map((r) => [r.roll_no as string, r.category as string | null]));

/** plan a release and render everything */
async function releaseAndRender(h: Harness): Promise<void> {
  await startRun(h.deps, h.examId, 'RELEASE', 'controller-1');
  await runJobs(h, { queue: 'plan' });
  await runJobs(h);
}

describe('category printed on the admit card', () => {
  it('is stored from application.completed; an empty one is "not given"; a later value wins and an empty one never erases', async () => {
    const h = await makeHarness();
    try {
      await seedExam(h);
      await deliver(h, 'application.completed', { items: [withCategory(h, 1, 'OBC'), withCategory(h, 2, '  '), withCategory(h, 3, 'SC')] });
      expect(await categories(h)).toEqual({ [roll(1)]: 'OBC', [roll(2)]: null, [roll(3)]: 'SC' });

      await deliver(h, 'application.completed', { items: [withCategory(h, 1, 'ST'), withCategory(h, 2, 'GEN'), withCategory(h, 3, '')] });
      expect(await categories(h)).toEqual({ [roll(1)]: 'ST', [roll(2)]: 'GEN', [roll(3)]: 'SC' });
    } finally {
      await h.close();
    }
  });

  it('never reissues a card: not when a candidate stored before the column gets a category, not when the value changes', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 3);
      await releaseAndRender(h);
      await q(h, `update candidates set category = null where exam_id = $1`, [h.examId]); // as every row was when the column was added
      const snapshot = async () => ({
        cards: await q(h, `select candidate_id, version, status, token from cards where exam_id = $1 order by candidate_id, version`, [h.examId]),
        jobs: (await allJobs(h)).length,
        events: (await events(h)).length,
      });
      const before = await snapshot();
      expect(before.cards.map((c) => [c.version, c.status])).toEqual([[1, 'ISSUED'], [1, 'ISSUED'], [1, 'ISSUED']]);

      await deliver(h, 'application.completed', { items: [1, 2, 3].map((n) => withCategory(h, n, 'OBC')) }); // null -> OBC
      await deliver(h, 'application.completed', { items: [1, 2, 3].map((n) => withCategory(h, n, 'ST')) }); // OBC -> ST
      expect(Object.values(await categories(h))).toEqual(['ST', 'ST', 'ST']);
      expect(await snapshot()).toEqual(before);
      await expectInvariants(h);
    } finally {
      await h.close();
    }
  });

  it('reaches the PDF input; a candidate with none (stored before the column) still gets a card, with the cell left out', async () => {
    const h = await makeHarness();
    try {
      await seedWorld(h, 2);
      await q(h, `update candidates set category = 'OBC' where exam_id = $1 and candidate_id = $2`, [h.examId, cid(1)]);
      await q(h, `update candidates set category = null where exam_id = $1 and candidate_id = $2`, [h.examId, cid(2)]);
      vi.mocked(renderCardPdf).mockClear();
      await releaseAndRender(h);

      const given = new Map(vi.mocked(renderCardPdf).mock.calls.map(([input]) => [input.candidate.rollNo, input.candidate]));
      expect(given.get(roll(1))).toEqual({ rollNo: roll(1), name: 'Candidate Number 1', dob: '1999-04-17', category: 'OBC' });
      expect(given.get(roll(2))).toEqual({ rollNo: roll(2), name: 'Candidate Number 2', dob: '1999-04-17' });
      expect(given.get(roll(2))).not.toHaveProperty('category'); // none at all, not an empty one
      for (const n of [1, 2]) {
        const [card] = await cardsOf(h, n);
        expect(card).toMatchObject({ status: 'ISSUED', version: 1 });
        expect((await h.store.get(BUCKETS.cards, card!.object_key)).subarray(0, 5).toString()).toBe('%PDF-');
      }

      // and it really changes the document: the same card built with and without the category differs
      const card = (await cardsOf(h, 1))[0] as unknown as RenderableCard;
      const ctx = await loadRenderContext(h.db.pool, h.examId, [card]);
      const printed = await buildCardPdf(h.deps, ctx, card);
      ctx.cands.set(cid(1), { ...ctx.cands.get(cid(1))!, category: null });
      const left = await buildCardPdf(h.deps, ctx, card);
      expect(left.subarray(0, 5).toString()).toBe('%PDF-');
      expect(printed.equals(left)).toBe(false);
    } finally {
      await h.close();
    }
  });
});
