import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { inputDigest } from '@ph/domain';
import { withTx } from '@ph/kernel';
import { faults } from '../../services/scoring/faults';
import { scoringInvariants } from '../../services/scoring/invariants';
import { startNormRun } from '../../services/scoring/specs';
import { OPTIONS, oracleRaw, setupScoring } from '../integration/scoring-harness';
import type { ScoringHarness } from '../integration/scoring-harness';
import { refNormalise } from '../unit/normalisation-reference';

/*
 * Invariant 4 under random sequences. The generator produces a set of EVENTS (sheet reads with several contents,
 * flags, clears, voids, key versions) with logical event times, and a DELIVERY PLAN that interleaves
 *  - delivery of those events in any order, any number of times (same message id and fresh ids),
 *  - job steps: a chunk processed normally, twice, abandoned mid-way (simulated crash) and left for redelivery,
 *  - truly concurrent pairs (an event and a job at the same time).
 * Whatever the plan, once every event was delivered and the queues are drained:
 *  every eligible sheet has EXACTLY ONE score at EVERY key version, computed from its final content, never more;
 *  the totals equal a naive reference; a normalisation run over the result equals the exact reference.
 */
const Q = 12; // questions per paper in this test (keeps sequences fast, the code paths are the same)
const SHEETS = 6;
const VERSIONS = [1, 2, 3];
const BASE = Date.parse('2026-12-05T00:00:00Z');
const at = (t: number) => new Date(BASE + t * 1000).toISOString();

type Ev =
  | { kind: 'read'; sheet: number; content: number; t: number }
  | { kind: 'flag'; sheet: number; t: number }
  | { kind: 'clear'; sheet: number; t: number }
  | { kind: 'void'; sheet: number; t: number }
  | { kind: 'key'; version: number; t: number };
type Step = { kind: 'deliver'; ev: number; fresh: boolean } | { kind: 'job'; mode: 'normal' | 'twice' | 'crash'; pick: number } | { kind: 'parallel'; ev: number; pick: number };

const keyEntry = fc.constantFrom('A', 'B', 'C', 'D', 'AB', 'CD', 'AC', '!');
const respChar = fc.constantFrom('A', 'B', 'C', 'D', '-', '*');
const scenario = fc.record({
  chunk: fc.integer({ min: 1, max: 4 }),
  keys: fc.array(fc.array(fc.array(keyEntry, { minLength: Q, maxLength: Q }), { minLength: 3, maxLength: 3 }), { minLength: 3, maxLength: 3 }), // [version][shift-1][q]
  contents: fc.array(fc.array(fc.array(respChar, { minLength: Q, maxLength: Q }).map((a) => a.join('')), { minLength: 3, maxLength: 3 }), { minLength: SHEETS, maxLength: SHEETS }), // [sheet][variant]
  events: fc
    .array(
      fc.oneof(
        { weight: 6, arbitrary: fc.record({ kind: fc.constant('read' as const), sheet: fc.integer({ min: 0, max: SHEETS - 1 }), content: fc.integer({ min: 0, max: 2 }) }) },
        { weight: 2, arbitrary: fc.record({ kind: fc.constant('flag' as const), sheet: fc.integer({ min: 0, max: SHEETS - 1 }) }) },
        { weight: 2, arbitrary: fc.record({ kind: fc.constant('clear' as const), sheet: fc.integer({ min: 0, max: SHEETS - 1 }) }) },
        { weight: 1, arbitrary: fc.record({ kind: fc.constant('void' as const), sheet: fc.integer({ min: 0, max: SHEETS - 1 }) }) },
        { weight: 3, arbitrary: fc.record({ kind: fc.constant('key' as const), version: fc.constantFrom(...VERSIONS) }) },
      ),
      { minLength: 4, maxLength: 22 },
    )
    .map((evs) => evs.map((e, i) => ({ ...e, t: i + 1 }) as Ev)),
  plan: fc.array(
    fc.oneof(
      { weight: 5, arbitrary: fc.record({ kind: fc.constant('deliver' as const), ev: fc.nat(1000), fresh: fc.boolean() }) },
      { weight: 4, arbitrary: fc.record({ kind: fc.constant('job' as const), mode: fc.constantFrom('normal' as const, 'twice' as const, 'crash' as const), pick: fc.nat(1000) }) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant('parallel' as const), ev: fc.nat(1000), pick: fc.nat(1000) }) },
    ),
    { minLength: 0, maxLength: 30 },
  ),
});

describe('scoring: a sheet is scored exactly once per key version under random sequences (invariant 4)', () => {
  let h: ScoringHarness;
  beforeAll(async () => {
    h = await setupScoring();
  });
  afterAll(async () => {
    await h.stop();
  });

  it(
    'any interleaving of duplicated / reordered events, out-of-order key versions, double-processed and crashed chunks converges to one correct score per (eligible sheet, key version)',
    async () => {
      let runs = 0;
      await fc.assert(
        fc.asyncProperty(scenario, async (sc) => {
          const examId = `prop-${++runs}-${randomUUID().slice(0, 6)}`;
          process.env.RESCORE_CHUNK_SIZE = String(sc.chunk);
          const sheetId = (i: number) => `sh-${examId}-${i}`;
          const shiftOf = (i: number) => (i % 3) + 1;
          const payloadOf = (e: Ev): [string, unknown] => {
            if (e.kind === 'read') {
              const i = e.sheet;
              return [
                'sheet.read',
                { sheetId: sheetId(i), candidateId: `cand-${i}`, rollNo: `SG26${String(i + 1).padStart(6, '0')}`, shift: shiftOf(i), responses: sc.contents[i]![e.content]!, imageKey: `img/${examId}/${i}/${e.content}.png`, imageSha256: `${i}-${e.content}`.padEnd(64, '0'), readBy: 'OMR', hubId: 'h', reviewId: null },
              ];
            }
            if (e.kind === 'key') {
              const shifts = Object.fromEntries([1, 2, 3].map((s) => [String(s), sc.keys[e.version - 1]![s - 1]!]));
              return ['key.version_published', { version: e.version, status: e.version === 1 ? 'PROVISIONAL' : 'REVISED', basedOn: e.version === 1 ? null : e.version - 1, shifts, changes: [], reason: `v${e.version}`, publishedAt: at(e.t) }];
            }
            const base = { sheetId: sheetId(e.sheet), candidateId: `cand-${e.sheet}`, rollNo: `SG26${String(e.sheet + 1).padStart(6, '0')}` };
            if (e.kind === 'flag') return ['sheet.flagged', { ...base, reason: 'ABSENT_CONFLICT', detail: 'x' }];
            if (e.kind === 'clear') return ['sheet.cleared', base];
            return ['sheet.voided', { ...base, reason: 'void' }];
          };
          const ids = sc.events.map(() => randomUUID());
          const send = (idx: number, fresh: boolean) => {
            const e = sc.events[idx % sc.events.length]!;
            const [type, payload] = payloadOf(e);
            return h.deliver(type, examId, payload, { id: fresh ? randomUUID() : ids[idx % sc.events.length]!, occurredAt: at(e.t) });
          };
          const jobStep = async (pick: number, mode: 'normal' | 'twice' | 'crash') => {
            const jobs = await h.pendingJobs('jobs.scoring.rescore');
            const mine = jobs.filter((j) => j.env.examId === examId);
            if (mine.length === 0) return;
            const job = mine[pick % mine.length]!;
            if (mode === 'crash') {
              faults.midChunk = () => {
                throw new Error('simulated crash');
              };
              await expect(h.deliverJob(job)).rejects.toThrow(/simulated crash/);
              delete faults.midChunk;
              return; // the message stays pending: the broker redelivers it later
            }
            await h.deliverJob(job);
            if (mode === 'twice') {
              await h.deliverJob(job); // same message id: inbox no-op
              await h.deliverJob({ ...job, env: { ...job.env, id: randomUUID() } }); // a different message for the same chunk: claimed once
            }
            await h.markConsumed(job);
          };

          await h.deliver('exam.created', examId, {
            name: 'P', shortName: 'P', year: 2026,
            shifts: [1, 2, 3].map((id) => ({ id, label: `S${id}`, date: '2026-12-12', startTime: '09:00', endTime: '12:00' })),
            applicationOpensAt: at(0), applicationClosesAt: at(0), feePaise: 1, objectionFeePaise: 1, questionsPerShift: Q, options: OPTIONS, marking: { correct: 100, wrong: -25, blank: 0 },
          });
          const delivered = new Set<number>();
          for (const step of sc.plan) {
            if (step.kind === 'deliver') {
              await send(step.ev, step.fresh);
              delivered.add(step.ev % sc.events.length);
            } else if (step.kind === 'job') {
              await jobStep(step.pick, step.mode);
            } else {
              // an event and a chunk at the very same time: the locks decide, the outcome must not
              await Promise.all([send(step.ev, false), jobStep(step.pick, 'normal')]);
              delivered.add(step.ev % sc.events.length);
            }
          }
          for (let i = 0; i < sc.events.length; i++) if (!delivered.has(i)) await send(i, false); // everything is delivered at least once
          await h.pump({ maxJobs: 5_000 }); // drain: redeliver whatever is left (abandoned chunks, normalisation jobs)

          // ------------------------------------------------------------ the naive model of the final state
          const content = new Map<number, { t: number; c: number }>();
          const elig = new Map<number, { t: number; eligible: boolean }>();
          const voided = new Set<number>();
          const versions = new Set<number>();
          for (const e of sc.events) {
            if (e.kind === 'read' && (!content.has(e.sheet) || content.get(e.sheet)!.t < e.t)) content.set(e.sheet, { t: e.t, c: e.content });
            if ((e.kind === 'flag' || e.kind === 'clear') && (!elig.has(e.sheet) || elig.get(e.sheet)!.t < e.t)) elig.set(e.sheet, { t: e.t, eligible: e.kind === 'clear' });
            if (e.kind === 'void') voided.add(e.sheet);
            if (e.kind === 'key') versions.add(e.version);
          }
          const scorable = [...content.keys()].filter((i) => (elig.get(i)?.eligible ?? true) && !voided.has(i)).sort((a, b) => a - b);
          const finalResponses = (i: number) => sc.contents[i]![content.get(i)!.c]!;

          // ------------------------------------------------------------ assertions
          const scoreRows = (await h.pool.query(`select sheet_id, key_version, raw_x100, sheet_rev from scores where exam_id = $1`, [examId])).rows;
          // never more than one score per (sheet, version)
          const seen = new Set<string>();
          for (const r of scoreRows) {
            const k = `${r.sheet_id}:${r.key_version}`;
            expect(seen.has(k), `duplicate score ${k}`).toBe(false);
            seen.add(k);
          }
          for (const v of versions) {
            const run = (await h.pool.query(`select state, chunks_done, chunks_total from rescore_runs where exam_id = $1 and key_version = $2`, [examId, v])).rows[0];
            expect(run, `run for v${v}`).toBeTruthy();
            expect(['SCORED', 'DONE']).toContain(run.state);
            expect(run.chunks_done).toBe(run.chunks_total);
            let total = 0;
            let expectedTotal = 0;
            for (const i of scorable) {
              const row = scoreRows.find((r) => r.sheet_id === sheetId(i) && r.key_version === v);
              expect(row, `sheet ${i} has a score at v${v}`).toBeTruthy();
              const expected = oracleRaw(finalResponses(i), sc.keys[v - 1]![shiftOf(i) - 1]!);
              expect(row!.raw_x100, `sheet ${i} v${v}`).toBe(expected);
              total += row!.raw_x100;
              expectedTotal += expected;
            }
            expect(total).toBe(expectedTotal);
          }
          expect(scoreRows.every((r) => versions.has(r.key_version))).toBe(true);
          expect((await h.events('rescore.completed', examId)).length).toBeLessThanOrEqual(versions.size);

          const inv = await scoringInvariants(h.pool, examId);
          expect(inv.checks.filter((c) => !c.ok), JSON.stringify(inv.checks.filter((c) => !c.ok))).toEqual([]);

          // a normalisation over the converged state equals the exact reference, and its digest is the domain's digest
          if (versions.size > 0 && scorable.length > 0) {
            const latest = Math.max(...versions);
            const run = await withTx(h.pool, (tx) => startNormRun(tx, h.deps, { examId, keyVersion: latest, final: false, trigger: 'MANUAL', createdBy: 'prop' }));
            await h.pump({ maxJobs: 5_000 });
            const marks = new Map<string, number>((await h.pool.query(`select sheet_id, normalised_x100 from norm_marks where norm_run_id = $1`, [run.normRunId])).rows.map((r) => [r.sheet_id, r.normalised_x100]));
            expect(marks.size).toBe(scorable.length);
            const pop = scorable.map((i) => ({ shift: shiftOf(i), raw: oracleRaw(finalResponses(i), sc.keys[latest - 1]![shiftOf(i) - 1]!) }));
            const expected = refNormalise(pop, { sd: 'population', rounding: 2, overrides: {} });
            scorable.forEach((i, k) => expect(marks.get(sheetId(i)), `norm ${i}`).toBe(expected.values[k]));
            const digest = (await h.pool.query(`select input_digest from norm_runs where norm_run_id = $1`, [run.normRunId])).rows[0].input_digest;
            expect(digest).toBe(inputDigest(scorable.map((i, k) => ({ sheetId: sheetId(i), shift: shiftOf(i), rawX100: pop[k]!.raw }))));
          }
        }),
        { numRuns: Number(process.env.PROP_RUNS ?? 40), endOnFailure: true },
      );
      for (const k of Object.keys(faults)) delete (faults as Record<string, unknown>)[k];
      delete process.env.RESCORE_CHUNK_SIZE;
      expect(runs).toBeGreaterThan(10);
    },
    600_000,
  );
});
