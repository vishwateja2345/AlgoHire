import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { AppError, TransientError } from '@ph/kernel';
import { corruptPng } from '@ph/domain';
import { OffsetMismatchError, appendChunk, completeBatch, ensureBatch, getUploadView, openUpload } from '../../services/scanning/uploads';
import { invariants } from '../../services/scanning/coverage';
import { Staging } from '../../services/scanning/staging';
import { assignSeats, createHarness, makeSheet, otherScan, outboxEvents, rolls, runJobs, seatsFor, sha256, uniqueExam } from '../integration/scanning-helpers';
import type { Harness, TestSheet } from '../integration/scanning-helpers';

/**
 * Model-based property test of invariant 4: "no answer sheet is lost, or stored twice, however many times it
 * is uploaded". A random program of hub behaviour (partial uploads, breaks, resumes, re-uploads of the same
 * batch by the same and by other hubs, conflicting bytes, rescans of corrupt/unreadable scans, concurrent
 * identical uploads, store failures, Redis eviction, worker runs with redelivery) is executed against the REAL
 * database logic, then the end state is checked against what the hubs were told.
 */

const ROLLS = rolls(4);
const HUBS = ['D01', 'D02', 'D03'];
const BATCHES = ['B1', 'B2'];
const EXPECTED = [0, 3, 1000];

type Act =
  | { t: 'full'; hub: number; batch: number; roll: number; v: number; chunk: number }
  | { t: 'partial'; hub: number; batch: number; roll: number; v: number; chunk: number; sent: number }
  | { t: 'rescan'; hub: number; batch: number; roll: number; good: number; pre: boolean }
  | { t: 'dupBatch'; from: number; to: number; batch: number }
  | { t: 'concSame'; roll: number; v: number; n: number }
  | { t: 'concDiff'; roll: number; vs: number[] }
  | { t: 'complete'; hub: number; batch: number }
  | { t: 'worker'; redeliver: number; concurrently: boolean }
  | { t: 'failStore'; n: number }
  | { t: 'failAfter' }
  | { t: 'evict'; hub: number; batch: number; roll: number; v: number };

const act: fc.Arbitrary<Act> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant('full' as const), hub: fc.nat(2), batch: fc.nat(1), roll: fc.nat(3), v: fc.nat(4), chunk: fc.constantFrom(700, 2048, 100_000) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('partial' as const), hub: fc.nat(2), batch: fc.nat(1), roll: fc.nat(3), v: fc.nat(4), chunk: fc.constantFrom(500, 1500), sent: fc.nat(3) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('rescan' as const), hub: fc.nat(2), batch: fc.nat(1), roll: fc.nat(3), good: fc.nat(2), pre: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('dupBatch' as const), from: fc.nat(2), to: fc.nat(2), batch: fc.nat(1) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('concSame' as const), roll: fc.nat(3), v: fc.nat(4), n: fc.integer({ min: 2, max: 4 }) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('concDiff' as const), roll: fc.nat(3), vs: fc.uniqueArray(fc.nat(4), { minLength: 2, maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('complete' as const), hub: fc.nat(2), batch: fc.nat(1) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('worker' as const), redeliver: fc.nat(2), concurrently: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('failStore' as const), n: fc.integer({ min: 1, max: 2 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('failAfter' as const) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('evict' as const), hub: fc.nat(2), batch: fc.nat(1), roll: fc.nat(3), v: fc.nat(4) }) },
);

/** Failures a hub is expected to see (and retry): everything else is a bug and fails the property. */
function benign(e: unknown): boolean {
  if (e instanceof OffsetMismatchError || e instanceof TransientError) return true;
  if (e instanceof AppError) return ['BATCH_CLOSED', 'BATCH_INCOMPLETE', 'CHECKSUM_MISMATCH', 'CHUNK_OVERFLOW'].includes(e.code);
  return e instanceof Error && /injected/.test(e.message);
}

describe('scanning upload: property test of invariant 4 on the real database logic', () => {
  let h: Harness;
  let variants: TestSheet[][];
  /** how often each path was exercised across all generated programs (proves the property explores the interesting cases) */
  const seen: Record<string, number> = {};
  beforeAll(async () => {
    h = await createHarness();
    variants = ROLLS.map((r, i) => {
      const clean = makeSheet(r, 1, 50 + i);
      const broken = corruptPng(clean.png, 'truncate', 3 + i);
      return [clean, otherScan(clean, 300 + i), otherScan(clean, 400 + i), { ...clean, png: broken, sha: sha256(broken) }, makeSheet(r, 1, 50 + i, 'blur')];
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it('every roll ever fully uploaded has exactly one sheet row, one object per stored image, one read job per accepted image; nothing lost, nothing overwritten, nothing duplicated', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(act, { minLength: 3, maxLength: 24 }), fc.constantFrom(...EXPECTED), async (program, expected) => {
        const examId = uniqueExam('prop');
        await assignSeats(h, examId, seatsFor(ROLLS)); // allocation is known, so READ sheets are not NOT_ALLOCATED noise
        h.store.failPuts = 0;
        h.store.failAfterWrite = 0;
        for (const hub of HUBS) for (const b of BATCHES) await ensureBatch(h.deps, { examId, hubId: hub, batchId: b, expected });

        const acked = new Map<string, Set<string>>(); // roll -> shas the hubs were told are stored
        const attempted = new Map<string, Set<string>>(); // roll -> shas whose bytes were ever sent completely
        const ackedBy = new Map<string, Array<{ roll: number; v: number }>>(); // hub/batch -> sheets it was told are stored
        const add = (m: Map<string, Set<string>>, k: string, v: string) => m.set(k, (m.get(k) ?? new Set()).add(v));

        /** one hub, one sheet: a hub that retries until the server says COMPLETE, resyncing on offset errors */
        async function drive(hub: number, batch: number, roll: number, v: number, opts: { chunk: number; maxChunks?: number }): Promise<void> {
          const sheet = variants[roll]![v]!;
          try {
            let { view } = await openUpload(h.deps, { examId, hubId: HUBS[hub]!, batchId: BATCHES[batch]!, rollNo: sheet.rollNo, sha256: sheet.sha, size: sheet.png.length });
            let sent = 0;
            while (view.state === 'OPEN') {
              if (opts.maxChunks !== undefined && sent >= opts.maxChunks) return; // the connection broke here
              const data = sheet.png.subarray(view.offset, Math.min(view.offset + opts.chunk, sheet.png.length));
              if (view.offset + data.length >= sheet.png.length) add(attempted, sheet.rollNo, sheet.sha);
              try {
                view = await appendChunk(h.deps, view.uploadId, view.offset, data);
                sent++;
              } catch (e) {
                if (e instanceof OffsetMismatchError) {
                  view = (await getUploadView(h.deps, view.uploadId))!; // resync from the server's offset
                  if (++sent > 40) return;
                  continue;
                }
                throw e;
              }
            }
            if (view.state === 'COMPLETE') {
              seen[view.outcome ?? 'NONE'] = (seen[view.outcome ?? 'NONE'] ?? 0) + 1;
              add(acked, sheet.rollNo, sheet.sha);
              const k = `${hub}/${batch}`;
              ackedBy.set(k, [...(ackedBy.get(k) ?? []), { roll, v }]);
            }
          } catch (e) {
            if (!benign(e)) throw e;
            seen[`failed:${(e as { code?: string }).code ?? 'injected'}`] = (seen[`failed:${(e as { code?: string }).code ?? 'injected'}`] ?? 0) + 1;
          }
        }

        for (const a of program) {
          switch (a.t) {
            case 'full':
              await drive(a.hub, a.batch, a.roll, a.v, { chunk: a.chunk });
              break;
            case 'partial':
              await drive(a.hub, a.batch, a.roll, a.v, { chunk: a.chunk, maxChunks: a.sent });
              break;
            case 'rescan': // (a blurred scan arrives and is rejected by the machine,) a corrupt scan arrives and is rejected, then the hub rescans
              if (a.pre) {
                await drive(a.hub, a.batch, a.roll, 4, { chunk: 100_000 });
                await runJobs(h, { examId }).catch((e) => {
                  if (!benign(e)) throw e;
                });
              }
              await drive(a.hub, a.batch, a.roll, 3, { chunk: 100_000 });
              await runJobs(h, { examId }).catch((e) => {
                if (!benign(e)) throw e;
              });
              await drive(a.hub, a.batch, a.roll, a.good, { chunk: 100_000 });
              break;
            case 'dupBatch':
              for (const s of [...(ackedBy.get(`${a.from}/${a.batch}`) ?? [])]) await drive(a.to, a.batch, s.roll, s.v, { chunk: 100_000 });
              break;
            case 'concSame':
              await Promise.all(Array.from({ length: a.n }, (_, i) => drive(i % HUBS.length, i % BATCHES.length, a.roll, a.v, { chunk: 1200 })));
              break;
            case 'concDiff':
              await Promise.all(a.vs.map((v, i) => drive(i % HUBS.length, 0, a.roll, v, { chunk: 1200 })));
              break;
            case 'complete':
              await completeBatch(h.deps, { examId, hubId: HUBS[a.hub]!, batchId: BATCHES[a.batch]! }).catch((e) => {
                if (!benign(e)) throw e;
              });
              break;
            case 'worker':
              // a worker that hits an object-store failure retries later (the kernel redelivers); here the final drain below plays that role
              await runJobs(h, { examId, redeliver: a.redeliver, concurrently: a.concurrently }).catch((e) => {
                if (!benign(e)) throw e;
              });
              break;
            case 'failStore':
              h.store.failPuts = a.n;
              break;
            case 'failAfter':
              h.store.failAfterWrite = 1;
              break;
            case 'evict': {
              const s = variants[a.roll]![a.v]!;
              const row = await h.deps.pool.query<{ upload_id: string }>(`select upload_id from uploads where exam_id = $1 and hub_id = $2 and batch_id = $3 and roll_no = $4 and sha256 = $5`, [examId, HUBS[a.hub], BATCHES[a.batch], s.rollNo, s.sha]);
              if (row.rows[0]) await new Staging(h.redis).clear(row.rows[0].upload_id);
              break;
            }
          }
        }
        h.store.failPuts = 0;
        h.store.failAfterWrite = 0;
        await runJobs(h, { examId, redeliver: 1 }); // the worker catches up

        const q = async <T extends Record<string, unknown>>(sql: string, p: unknown[] = [examId]) => (await h.deps.pool.query<T>(sql, p)).rows;
        const sheets = await q<{ roll_no: string; image_sha256: string; image_key: string; status: string; sheet_id: string }>(`select roll_no, image_sha256, image_key, status, sheet_id from sheets where exam_id = $1`);
        const images = await q<{ roll_no: string; image_sha256: string; image_key: string; role: string; upload_id: string | null; working_since: Date | null }>(`select roll_no, image_sha256, image_key, role, upload_id, working_since from sheet_images where exam_id = $1`);
        const shaOf = (b: Buffer) => sha256(b);

        // (1) one sheet per roll, and nothing the hubs were told is stored is missing
        expect(new Set(sheets.map((s) => s.roll_no)).size).toBe(sheets.length);
        for (const roll of acked.keys()) expect(sheets.some((s) => s.roll_no === roll), `acked roll ${roll} has no sheet`).toBe(true);
        for (const s of sheets) expect(attempted.get(s.roll_no)?.has(s.image_sha256) ?? false, `sheet of ${s.roll_no} holds bytes nobody finished sending`).toBe(true);

        // (2) every image a hub was told about is stored exactly once, exactly as sent, and its object exists untouched
        for (const [roll, shas] of acked) {
          for (const sha of shas) {
            const rows = images.filter((i) => i.roll_no === roll && i.image_sha256 === sha);
            expect(rows, `image ${sha.slice(0, 8)} of ${roll} stored ${rows.length} times`).toHaveLength(1);
            const bytes = h.store.objects.get(`sheets/${rows[0]!.image_key}`);
            expect(bytes && shaOf(bytes), `object of ${roll}/${sha.slice(0, 8)}`).toBe(sha);
          }
        }
        for (const i of images) {
          const bytes = h.store.objects.get(`sheets/${i.image_key}`);
          expect(bytes && shaOf(bytes), `registered image ${i.roll_no}/${i.image_sha256.slice(0, 8)} must exist with its own bytes`).toBe(i.image_sha256);
        }
        // a sheet always points at its own working image
        for (const s of sheets) expect(images.filter((i) => i.roll_no === s.roll_no && i.role === 'WORKING' && i.image_sha256 === s.image_sha256 && i.image_key === s.image_key)).toHaveLength(1);

        // (3) exactly one read job per image that became the working image (outbox ids are unique, so duplicates are impossible)
        const jobs = await q<{ n: number }>(`select count(*)::int as n from outbox where routing_key = 'jobs.scan.read' and body->>'examId' = $1`);
        const becameWorking = images.filter((i) => i.upload_id !== null && i.working_since !== null).length;
        expect(jobs[0]!.n).toBe(becameWorking);
        const distinctJobs = await q<{ n: number }>(`select count(distinct body->'payload'->>'imageSha256' || (body->'payload'->>'rollNo'))::int as n from outbox where routing_key = 'jobs.scan.read' and body->>'examId' = $1`);
        expect(distinctJobs[0]!.n).toBe(jobs[0]!.n);

        // (4) the read side: every READ sheet was announced exactly once for its working image; nothing is announced for anything else
        const reads = await outboxEvents<{ sheetId: string; imageSha256: string }>(h, 'sheet.read', examId);
        for (const s of sheets.filter((x) => x.status === 'READ')) {
          expect(reads.filter((e) => e.payload.sheetId === s.sheet_id && e.payload.imageSha256 === s.image_sha256)).toHaveLength(1);
        }
        for (const e of reads) expect(sheets.some((s) => s.sheet_id === e.payload.sheetId), 'phantom sheet.read').toBe(true);

        // (5) the service's own invariants agree
        const bad = (await invariants(h.deps, examId)).checks.filter((c) => !c.ok);
        expect(bad, JSON.stringify(bad)).toEqual([]);

        // (6) uploading everything again changes nothing
        const before = { sheets: sheets.length, images: images.length, jobs: jobs[0]!.n, objects: h.store.keys(`${examId}/`).length };
        for (const [roll, shas] of acked) {
          for (const sha of shas) {
            const v = variants[ROLLS.indexOf(roll)]!.findIndex((x) => x.sha === sha);
            await drive(0, 0, ROLLS.indexOf(roll), v, { chunk: 100_000 });
          }
        }
        const after = {
          sheets: (await q<{ n: number }>(`select count(*)::int as n from sheets where exam_id = $1`))[0]!.n,
          images: (await q<{ n: number }>(`select count(*)::int as n from sheet_images where exam_id = $1`))[0]!.n,
          jobs: (await q<{ n: number }>(`select count(*)::int as n from outbox where routing_key = 'jobs.scan.read' and body->>'examId' = $1`))[0]!.n,
          objects: h.store.keys(`${examId}/`).length,
        };
        expect(after).toEqual(before);
      }),
      { numRuns: 40, endOnFailure: true },
    );
    console.log('upload outcomes across the generated programs:', JSON.stringify(seen));
    for (const outcome of ['STORED', 'DUPLICATE', 'CONFLICT', 'REPLACED']) expect(seen[outcome] ?? 0, `${outcome} was never exercised`).toBeGreaterThan(0);
  });
});
