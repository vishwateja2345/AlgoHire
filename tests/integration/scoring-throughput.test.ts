import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Rng } from '@ph/kernel';
import { ingestSheetRead } from '../../services/scoring/sheets';
import { withTx } from '@ph/kernel';
import { EXAM, examCreatedPayload, genWorld, keyPublishedPayload, setupScoring, sheetReadPayload } from './scoring-harness';
import type { ScoringHarness } from './scoring-harness';

/**
 * Throughput of the real code paths against a real Postgres (single process, no broker): numbers for the operations
 * doc. BENCH_SHEETS=100000 gives the "re-score 100k sheets" figure; the default keeps the suite quick.
 */
const N = Number(process.env.BENCH_SHEETS ?? 20_000);

describe(`scoring throughput (${N.toLocaleString()} sheets)`, () => {
  let h: ScoringHarness;
  beforeAll(async () => {
    process.env.RESCORE_CHUNK_SIZE = '1000';
    h = await setupScoring();
    await h.deliver('exam.created', EXAM, examCreatedPayload());
  });
  afterAll(async () => {
    delete process.env.RESCORE_CHUNK_SIZE;
    await h.stop();
  });

  it('inline scoring of arriving sheets, re-score of every sheet for a revised key, and normalisation', async () => {
    const world = genWorld('bench', 3000);
    const key = world.key;
    // 1) sheet.read handler throughput (upsert + revision + score at known versions), 20 consumers in parallel like prefetch 20
    await h.deliver('key.version_published', EXAM, keyPublishedPayload(1, key));
    const inline = world.sheets.slice(0, 2000);
    const t0 = Date.now();
    for (let i = 0; i < inline.length; i += 20) {
      await Promise.all(inline.slice(i, i + 20).map((s) => withTx(h.pool, (tx) => ingestSheetRead(tx, h.deps, { id: s.sheetId, type: 'sheet.read', version: 1, examId: EXAM, occurredAt: new Date().toISOString(), producer: 't', traceId: 't', payload: sheetReadPayload(s) } as never))));
    }
    const inlineMs = Date.now() - t0;
    const inlineRate = Math.round(inline.length / (inlineMs / 1000));

    // 2) bulk-load the rest of the sheets set-based (this is test setup, not the code under test)
    const rng = new Rng('bulk');
    const opts = ['A', 'B', 'C', 'D', '-'];
    for (let from = 0; from < N - inline.length; from += 5000) {
      const n = Math.min(5000, N - inline.length - from);
      const ids = Array.from({ length: n }, (_, i) => `b-${String(from + i).padStart(7, '0')}`);
      const resp = ids.map(() => Array.from({ length: 150 }, () => opts[rng.int(0, 4)]).join(''));
      await h.pool.query(
        `with ins as (insert into sheets (exam_id, sheet_id, candidate_id, roll_no, shift, responses, image_key, image_sha256, read_by, read_at, content_rev)
           select $1, u.id, 'c-' || u.id, 'R' || u.id, 1 + (u.ord % 3)::int, u.r, 'img/' || u.id, repeat('a', 64), 'OMR', now(), 1 from unnest($2::text[], $3::text[]) with ordinality as u(id, r, ord) returning sheet_id, shift, responses)
         insert into sheet_revisions (exam_id, sheet_id, rev, shift, responses, image_key, image_sha256, read_by, read_at) select $1, sheet_id, 1, shift, responses, 'img/' || sheet_id, repeat('a', 64), 'OMR', now() from ins`,
        [EXAM, ids, resp],
      );
    }
    const total = (await h.pool.query(`select count(*)::int as n from sheets where exam_id = $1`, [EXAM])).rows[0].n;
    expect(total).toBe(N);

    // 3) the key revision: plan + all chunks (scoring every shift) + completion, one worker
    const k2 = JSON.parse(JSON.stringify(key));
    k2['1'][16] = k2['1'][16] === 'A' ? 'B' : 'A';
    k2['2'][4] = '!';
    const t1 = Date.now();
    await h.deliver('key.version_published', EXAM, keyPublishedPayload(2, k2));
    const planMs = Date.now() - t1;
    const t2 = Date.now();
    const pumped = await h.pump({ only: 'jobs.scoring.rescore' });
    const rescoreMs = Date.now() - t2;
    const scored = (await h.pool.query(`select count(*)::int as n from scores where exam_id = $1 and key_version = 2`, [EXAM])).rows[0].n;
    expect(scored).toBe(N);
    const rescoreRate = Math.round(N / (rescoreMs / 1000));

    // 4) normalisation of all sheets (snapshot transaction + marks.published batches with explanations)
    const t3 = Date.now();
    await h.pump();
    const normMs = Date.now() - t3;
    const pub = await h.pool.query(`select count(*)::int as n, coalesce(sum(jsonb_array_length(body->'payload'->'items')), 0)::int as items from outbox where body->>'type' = 'marks.published'`);
    expect(pub.rows[0].items).toBeGreaterThanOrEqual(N);

    console.info(
      [
        `scoring throughput on ${N.toLocaleString()} sheets (1 process, local Postgres):`,
        `  inline sheet.read handler (20 in parallel): ${inlineRate} sheets/s`,
        `  key revision: plan ${pumped.rescore} chunks in ${planMs} ms; scoring all shifts: ${rescoreMs} ms => ${rescoreRate} sheets/s per worker (re-score of ${N.toLocaleString()} sheets: ${(rescoreMs / 1000).toFixed(1)} s)`,
        `  normalisation of ${N.toLocaleString()} sheets incl. ${pub.rows[0].n} marks.published batches: ${normMs} ms (${Math.round(N / (normMs / 1000))} sheets/s)`,
      ].join('\n'),
    );
    // floors only catch pathological regressions (e.g. a plan that scans a whole key version per sheet was ~300/s):
    // the machine running this is often shared and busy, so real numbers are in the log line above
    expect(inlineRate).toBeGreaterThan(80);
    expect(rescoreRate).toBeGreaterThan(1500);
  }, 1_800_000);
});
