import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Client } from 'minio';
import { ObjectStore, loadConfig } from '@ph/kernel';
import { startRun } from '../../services/admitcards/planner';
import { cid, expectInvariants, makeHarness, one, runJobs, seedWorld } from './admitcards-helpers';
import type { Harness } from './admitcards-helpers';

/**
 * Against the real object store (SeaweedFS S3 on localhost:8333): 500 cards end to end, the measured render
 * throughput quoted in the operations doc, and the object-store failure modes that only a real store has.
 */
const s3 = loadConfig('admitcards', 0, { database: false }).s3;
const suffix = randomBytes(3).toString('hex');
const buckets = { cards: `cards-test-${suffix}`, photos: `photos-test-${suffix}` };
const store = new ObjectStore(s3);
const admin = new Client({ endPoint: s3.endPoint, port: s3.port, useSSL: s3.useSSL, accessKey: s3.accessKey, secretKey: s3.secretKey, region: s3.region, pathStyle: true });

async function emptyAndRemove(bucket: string): Promise<void> {
  try {
    const names: string[] = [];
    for await (const o of admin.listObjects(bucket, '', true)) if (o.name) names.push(o.name);
    if (names.length) await admin.removeObjects(bucket, names);
    await admin.removeBucket(bucket);
  } catch {
    /* best effort */
  }
}

describe('real S3: 500 admit cards, measured', () => {
  let h: Harness;
  beforeAll(async () => {
    await store.ensureBucket(buckets.cards);
    await store.ensureBucket(buckets.photos);
    h = await makeHarness({ chunkSize: 100, planBatch: 1000, renderConcurrency: 8 }, { store, buckets });
  });
  afterAll(async () => {
    await h.close();
    await emptyAndRemove(buckets.cards);
    await emptyAndRemove(buckets.photos);
  });

  it('plans, renders and issues 500 cards from real photos in real storage; reports cards/sec and PDF size', async () => {
    const tSeed = performance.now();
    await seedWorld(h, 500, { photoSize: 'passport' });
    const seedMs = performance.now() - tSeed;

    const t0 = performance.now();
    const { runId } = await startRun(h.deps, h.examId, 'RELEASE', 'bench');
    await runJobs(h, { queue: 'plan' });
    const planMs = performance.now() - t0;

    const t1 = performance.now();
    const { processed } = await runJobs(h, { queue: 'render' });
    const renderMs = performance.now() - t1;

    const stats = await one(h, `select count(*)::int as n, avg(size_bytes)::int as avg_bytes, min(size_bytes)::int as min_bytes, max(size_bytes)::int as max_bytes from cards where exam_id = $1 and status = 'ISSUED'`, [h.examId]);
    const rate = (500 * 1000) / renderMs;
    // eslint-disable-next-line no-console
    console.log(
      `[admitcards bench] 500 cards, passport-size PNG photos (${Math.round((await store.size(buckets.photos, `photos/${h.examId}/${cid(1)}/v1.png`))! / 1024)} KB each), real S3, 1 process, render concurrency 8, chunk 100:\n` +
        `  plan: ${planMs.toFixed(0)} ms (${((500 * 1000) / planMs).toFixed(0)} cards/s)   render+issue: ${renderMs.toFixed(0)} ms in ${processed} chunk jobs => ${rate.toFixed(1)} cards/s/process\n` +
        `  PDF size: avg ${(stats.avg_bytes / 1024).toFixed(1)} KB (min ${(stats.min_bytes / 1024).toFixed(1)}, max ${(stats.max_bytes / 1024).toFixed(1)});  seed 500 photos: ${seedMs.toFixed(0)} ms`,
    );

    expect(stats.n).toBe(500);
    expect(rate).toBeGreaterThan(15); // generous floor: protects against accidental serialisation, not a performance claim
    expect(await one(h, `select state, total, done, failed from card_runs where run_id = $1`, [runId])).toEqual({ state: 'COMPLETED', total: 500, done: 500, failed: 0 });
    await expectInvariants(h);
  });

  it('every card is really in the bucket under its documented key, and is a valid PDF', async () => {
    for (const n of [1, 250, 500]) {
      const key = `cards/${h.examId}/${cid(n)}/v1.pdf`;
      expect(await store.exists(buckets.cards, key)).toBe(true);
      const pdf = await store.get(buckets.cards, key);
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      expect(pdf.length).toBe((await one(h, `select size_bytes from cards where exam_id = $1 and candidate_id = $2`, [h.examId, cid(n)])).size_bytes);
    }
  });

  it('a missing key surfaces as a "not found" the download route can recognise', async () => {
    const err = await store.get(buckets.cards, 'cards/nope/nope/v1.pdf').catch((e) => e);
    expect((err as { code?: string }).code).toMatch(/NoSuchKey|NotFound/);
  });
});
