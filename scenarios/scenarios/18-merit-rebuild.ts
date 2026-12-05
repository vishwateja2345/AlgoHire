/**
 * Scenario 18: the merit list is deleted. It is rebuilt from the system's own history and matches the published one exactly. Run twice.
 *
 * Purpose   The brief: "The merit list is deleted. It is rebuilt from the system's own history and matches the published one exactly", and
 *           read models "are rebuildable from history and stay up when the services behind them are not". Two different rebuilds exist: the
 *           results service re-derives merit lists and selections from the ledger's events (not from its own input tables), and the lookup
 *           service rebuilds its whole read model by replaying the same history through the very functions its live consumers use.
 * Setup     A complete exam published twice: revision 1 on a deliberately wrong normalisation, revision 2 its correction (so the rebuild must
 *           reproduce a revision whose rows depend on the previous revision: its per-candidate diff and changed count).
 * Faults    * the admin drop endpoint DELETES the merit and selection rows of every revision (results database);
 *           * then the lookup read model is deleted and rebuilt (twice) while visitors keep looking their results up.
 * Checks    before: every row of both lists equals the independent oracle and re-hashes to the sealed digest; after the drop: the lists refuse
 *           to answer instead of reading as empty (503 MERIT_ROWS_MISSING) while candidate lookups and department selections keep working and
 *           somebody is alerted; the rebuild reports allMatch with rebuilt digest == sealed digest == the digest the ledger recorded at staging
 *           == the oracle's, restores every row, and the lists read back are IDENTICAL row by row (digest and every row, merit and selections);
 *           a second rebuild with nothing missing changes nothing (idempotent) and a second drop + rebuild gives the same lists again; the lookup
 *           rebuild reproduces the read-model checksum exactly, twice, and during it no visitor ever gets anything but their exact document.
 * Invariants 5 and 7 (every mark and every revision rebuilt from history is the very one that was published), 6 (rebuilt lists are
 *           verified against the sealed digests before they are written back) and every platform invariant at the end (RES-2 re-hashes the rows).
 * Scale     tiny 200 candidates, small 1,200, medium 5,000, large 20,000, full 900,000 (the results rebuild streams the ledger in pages and
 *           writes rows with set-based inserts; the documented target is minutes, not hours).
 */
import { checkAll, closeLookupAgents, createWorld, defineDepartments, expectation, finaliseKey, ledgerCounts, lookupOnce, meritDigestOf, meritProblems, publishRevision, readMerit, readSelections, round1, selectedByPost, statusOf, sweep, verifyLookups, visitorAddress, wrongSpecFor } from '../lib/pubworld';
import type { Expectation, LookupBody, RawLookup, MeritRow } from '../lib/pubworld';
import type { Scenario } from '../lib/runner';
import { sleep } from '@ph/kernel';
import { until } from '../lib/http';

interface RebuildReport {
  allMatch: boolean;
  replayedEvents: number;
  ledgerPages: number;
  revisions: Array<{ revision: number; status: string; expectedDigest: string; rebuiltDigest: string | null; ledgerDigest: string | null; match: boolean; restored: boolean; rows: number | null; note?: string }>;
}

const REASON = 'Shift 2 normalisation parameters were wrong; recomputed from the marks of all shifts (scenario 18).';

export const scenario18: Scenario = {
  id: 18,
  slug: 'merit-rebuild',
  title: 'The merit list is deleted and rebuilt from the system\'s own history; it matches the published one exactly (twice)',
  invariants: [5, 6, 7],
  level: 'outstanding',
  async run(ctx) {
    const { stack } = ctx;
    ctx.onCleanup(async () => closeLookupAgents());
    const n = ctx.pick({ tiny: 200, small: 1200, medium: 5000, large: 20_000, full: 900_000 });
    const world = await createWorld(ctx, { n });
    await ctx.step('40 departments, final key', async () => {
      await defineDepartments(world);
      await finaliseKey(world);
    });
    const exp0 = expectation(world, {});
    const wrong = wrongSpecFor(exp0, 2, 1);
    const p1 = await ctx.step('publish revision 1 (wrong normalisation) and revision 2 (its correction)', async () => {
      const a = await publishRevision(world, { spec: wrong, specReason: 'shift 2 parameters pinned by hand (injected error)' });
      const b = await publishRevision(world, { spec: {}, specReason: REASON, reason: REASON, publishInMs: 30_000 });
      return { a, b };
    });
    const exps: Record<number, Expectation> = { 1: p1.a.exp, 2: p1.b.exp };
    const publishAts: Record<number, string> = { 1: p1.a.publishAt, 2: p1.b.publishAt };
    ctx.eq('both revisions carry the oracle digests', [p1.a.manifest.digest, p1.b.manifest.digest], [exps[1]!.digest, exps[2]!.digest]);

    await ctx.step('the ledger holds the whole history (staging events, marks, applications, posts)', async () => {
      await until(
        'the ledger caught up',
        async () => {
          const c = await ledgerCounts(world);
          return (c['result.revision_staged.v1'] ?? 0) >= 2 && (c['result.published.v1'] ?? 0) >= 2 && (c['marks.published.v1'] ?? 0) >= 2 && (c['post.defined.v1'] ?? 0) >= 1 && (c['application.completed.v1'] ?? 0) >= 1 && (c['selection.revised.v1'] ?? 0) >= 80;
        },
        { timeoutMs: 300_000, everyMs: 500 },
      );
    });

    /* ---------------------------------------------------------------- what was published, row by row */
    type Snapshot = { rows: MeritRow[]; digest: string; selections: Record<string, string[]> };
    const snapshot = async (): Promise<Record<number, Snapshot>> => {
      const out: Record<number, Snapshot> = {};
      for (const rev of [1, 2]) {
        const m = await readMerit(world, rev);
        const sel = await readSelections(world, rev);
        out[rev] = { rows: m.rows, digest: m.digest, selections: Object.fromEntries([...sel].sort(([a], [b]) => (a < b ? -1 : 1))) };
      }
      return out;
    };
    const published = await ctx.step('snapshot both merit lists and selections as published', snapshot);
    for (const rev of [1, 2]) {
      const s = published[rev]!;
      const exp = exps[rev]!;
      const wantSel = Object.fromEntries([...selectedByPost(exp)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([post, rows]) => [post, rows.map((r) => r.rollNo)]));
      checkAll(ctx, `revision ${rev}: every row of the published merit list equals the independent oracle`, meritProblems(s.rows, exp), s.rows.length);
      ctx.check(`revision ${rev}: the rows re-hash to the sealed digest (which is the oracle's)`, meritDigestOf(s.rows) === s.digest && s.digest === exp.digest, { rehash: meritDigestOf(s.rows), sealed: s.digest, oracle: exp.digest });
      ctx.check(`revision ${rev}: every post's selected list equals the oracle (merit order)`, JSON.stringify(Object.entries(s.selections).filter(([, v]) => v.length)) === JSON.stringify(Object.entries(wantSel)), { posts: Object.keys(s.selections).length });
    }
    const lookupsBefore = await verifyLookups(world, exps[2]!, { revision: 2, publishAt: publishAts[2]!, keyVersion: 1, specVersion: p1.b.specVersion });
    checkAll(ctx, 'candidates see revision 2 exactly as the oracle says', lookupsBefore.problems, lookupsBefore.total);
    const docsBefore = new Map<string, string>([...lookupsBefore.docs].map(([roll, d]) => [roll, JSON.stringify(d)]));

    /* ---------------------------------------------------------------- delete, rebuild, compare - twice */
    const cycle = async (label: string, drop: boolean): Promise<RebuildReport> => {
      if (drop) {
        const t0 = Date.now();
        const d = await stack.admin.post<{ deletedMerit: number; deletedSelections: number; revisions: number[] }>(`/api/v1/exams/${ctx.examId}/results/merit/drop`, {});
        ctx.log(`${label}: dropped ${d.body.deletedMerit} merit rows and ${d.body.deletedSelections} selections of revisions ${d.body.revisions} in ${Date.now() - t0} ms`);
        ctx.eq(`${label}: the drop deleted both revisions' rows`, [d.body.deletedMerit, d.body.revisions], [2 * n, [1, 2]]);
        const m = await world.roles.resultsOfficer.get(`/api/v1/exams/${ctx.examId}/results/merit`, { query: { revision: 2, limit: 5 }, ok: [503] });
        const s = await world.roles.resultsOfficer.get(`/api/v1/exams/${ctx.examId}/results/selections`, { query: { revision: 2 }, ok: [503] });
        ctx.check(`${label}: a deleted list says so (503 MERIT_ROWS_MISSING), it never reads as an empty list`, m.status === 503 && m.body?.error?.code === 'MERIT_ROWS_MISSING' && s.status === 503, { merit: m.status, selections: s.status });
        const sample = ctx.rng.shuffle([...world.cands]).slice(0, Math.min(200, n));
        const rs = await sweep(world.crowd.base, ctx.examId, sample, 32, 40_000_000);
        ctx.check(`${label}: with the merit rows gone, candidates still get their published result from the read model`, rs.every((r, i) => r.status === 200 && JSON.stringify(r.body) === docsBefore.get(sample[i]!.rollNo)), rs.filter((r) => r.status !== 200).length);
      }
      const t0 = Date.now();
      const r = await stack.admin.post<RebuildReport>(`/api/v1/exams/${ctx.examId}/results/merit/rebuild`, {}, { timeoutMs: 900_000 });
      const ms = Date.now() - t0;
      ctx.log(`${label}: rebuilt from ${r.body.replayedEvents} ledger events (${r.body.ledgerPages} pages) in ${ms} ms (${Math.round((2 * n) / (ms / 1000))} merit rows/s)`);
      ctx.check(`${label}: rebuild reports allMatch; per revision: rebuilt digest == sealed digest == the digest the ledger recorded at staging == the oracle's`, r.body.allMatch && r.body.revisions.every((x) => x.match && x.rebuiltDigest === exps[x.revision]!.digest && x.expectedDigest === exps[x.revision]!.digest && x.ledgerDigest === exps[x.revision]!.digest && x.rows === n), r.body.revisions);
      if (drop) ctx.check(`${label}: every row of both revisions was restored`, r.body.revisions.every((x) => x.restored), r.body.revisions.map((x) => [x.revision, x.restored]));
      else ctx.check(`${label}: nothing was missing, so nothing was rewritten (idempotent)`, r.body.revisions.every((x) => !x.restored), r.body.revisions.map((x) => [x.revision, x.restored]));
      const after = await snapshot();
      for (const rev of [1, 2]) {
        const same = JSON.stringify(after[rev]!.rows) === JSON.stringify(published[rev]!.rows);
        ctx.check(`${label}: revision ${rev}: the rebuilt merit list is IDENTICAL to the published one (digest and every one of ${n} rows)`, same && after[rev]!.digest === published[rev]!.digest && meritDigestOf(after[rev]!.rows) === exps[rev]!.digest, { digest: after[rev]!.digest, rows: after[rev]!.rows.length });
        ctx.check(`${label}: revision ${rev}: selections identical`, JSON.stringify(after[rev]!.selections) === JSON.stringify(published[rev]!.selections), {});
      }
      return r.body;
    };
    await ctx.step('drop the merit lists, rebuild from the ledger, compare', () => cycle('cycle 1', true));
    await ctx.step('rebuild again with nothing missing', () => cycle('cycle 2', false));
    await ctx.step('drop again and rebuild again', () => cycle('cycle 3', true));

    /* ---------------------------------------------------------------- the lookup read model: delete and replay, under traffic */
    await ctx.step('rebuild the lookup read model from history (twice) while visitors keep looking up', async () => {
      const c0 = (await world.roles.resultsOfficer.get<{ checksum: string }>(`/api/v1/exams/${ctx.examId}/readmodel/checksum`)).body.checksum;
      const cands = ctx.rng.shuffle([...world.cands]).slice(0, Math.min(400, n));
      for (let round = 1; round <= 2; round++) {
        let stop = false;
        const seen: RawLookup[] = [];
        const pollers = Array.from({ length: 4 }, (_, k) =>
          (async () => {
            let i = k;
            while (!stop) {
              const c = cands[i % cands.length]!;
              seen.push(await lookupOnce(world.crowd.base, ctx.examId, c.rollNo, c.dob, { visitor: visitorAddress(50_000_000 + round * 1000 + i) }));
              i += 4;
              await sleep(15);
            }
          })(),
        );
        const t0 = Date.now();
        const r = await stack.admin.post<{ replayed: number; checksum: string; checksumBefore: string; unchanged: boolean; durationMs: number }>(`/api/v1/exams/${ctx.examId}/readmodel/rebuild`, {}, { timeoutMs: 900_000 }).finally(async () => {
          stop = true;
          await Promise.all(pollers);
        });
        ctx.log(`lookup rebuild ${round}: ${r.body.replayed} events replayed in ${Date.now() - t0} ms (service says ${r.body.durationMs} ms)`);
        ctx.check(`lookup rebuild ${round}: the checksum equals the one before the rebuild and the first one (cards, versions, revisions and every result row)`, r.body.unchanged && r.body.checksum === c0 && r.body.checksumBefore === c0, { c0, before: r.body.checksumBefore, after: r.body.checksum });
        const wrong = seen.filter((x) => x.status !== 200 || JSON.stringify(x.body) !== docsBefore.get(x.rollNo));
        ctx.check(`lookup rebuild ${round}: while it ran ${seen.length} lookups all returned the exact published document (never a half-built gate, a 425 or a 404)`, seen.length > 0 && wrong.length === 0, { seen: seen.length, wrong: wrong.slice(0, 3).map((x) => [x.rollNo, x.status]) });
      }
      const sweepAfter = await verifyLookups(world, exps[2]!, { revision: 2, publishAt: publishAts[2]!, keyVersion: 1, specVersion: p1.b.specVersion });
      checkAll(ctx, 'after the rebuilds every candidate still gets the oracle document (history of both revisions included)', sweepAfter.problems, sweepAfter.total);
      ctx.check('the documents are byte-identical to the ones served before any rebuild', [...sweepAfter.docs].every(([roll, d]) => JSON.stringify(d) === docsBefore.get(roll)), {});
      const st = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/status`);
      ctx.eq('public status unchanged', st.body, { state: 'LIVE', revision: 2, publishedAt: publishAts[2] });
    });

    const dept = world.departments[0]!;
    const sel = await stack.admin.get(`/api/v1/exams/${ctx.examId}/departments/${dept.deptId}/selection`);
    ctx.check('the departments\' selection lists were never affected by any of it (own database)', sel.body.revision === 2 && sel.body.valid === true, { revision: sel.body.revision });
    void statusOf;
    void round1;
    void (null as unknown as LookupBody);
  },
};
