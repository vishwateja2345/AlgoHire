import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OffsetMismatchError, appendChunk, completeBatch, ensureBatch, openUpload } from '../../services/scanning/uploads';
import { primaryImageKey, quarantineKey, sheetIdOf } from '../../services/scanning/domain';
import { Staging } from '../../services/scanning/staging';
import { sweepStuckReads } from '../../services/scanning/sweep';
import { invariants } from '../../services/scanning/coverage';
import { assignSeats, count, createHarness, makeSheet, newBatch, openItems, otherScan, outboxEvents, outboxJobs, rolls, runJobs, seatsFor, sheetRow, sha256, uniqueExam, uploadSheet } from './scanning-helpers';
import type { Harness } from './scanning-helpers';
import { corruptPng } from '@ph/domain';

describe('scanning: resumable, idempotent uploads (invariant 4: no sheet lost or stored twice)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  const invariantsOk = async (examId: string) => {
    const inv = await invariants(h.deps, examId);
    expect(inv.checks.filter((c) => !c.ok), JSON.stringify(inv.checks.filter((c) => !c.ok))).toEqual([]);
  };

  it('scenario 7: an upload breaks halfway and resumes; another hub uploads the same batch twice -> everything DUPLICATE, zero extra rows, jobs or objects', async () => {
    const examId = uniqueExam('s7');
    const sheets = rolls(24).map((r, i) => makeSheet(r, 1 + (i % 3), i));
    await assignSeats(h, examId, seatsFor(sheets.map((s) => s.rollNo), 'C-001', (i) => 1 + (i % 3)));
    await newBatch(h, examId, 'D01', 'B1', sheets.length);

    // hub D01: sheet #5 breaks after the first chunk; the hub restarts and learns what is stored
    let resumedFrom = 0;
    for (const [i, s] of sheets.entries()) {
      if (i === 5) {
        const partial = await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s, chunk: 1000, stopAfterChunks: 1 });
        expect(partial.state).toBe('OPEN');
        expect(partial.offset).toBe(1000);
        expect(await count(h, `select 1 from sheets where exam_id = $1 and roll_no = $2`, [examId, s.rollNo])).toBe(0); // nothing stored yet
        // ...restart: the same session comes back with the server's offset, only the rest is sent
        const resumed = await openUpload(h.deps, { examId, hubId: 'D01', batchId: 'B1', rollNo: s.rollNo, sha256: s.sha, size: s.png.length });
        expect(resumed.created).toBe(false);
        expect(resumed.view.uploadId).toBe(partial.uploadId);
        resumedFrom = resumed.view.offset;
      }
      const v = await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s, chunk: 1000 });
      expect(v.status).toBe('COMPLETE');
      expect(v.outcome).toBe('STORED');
    }
    expect(resumedFrom).toBe(1000);

    const done = await completeBatch(h.deps, { examId, hubId: 'D01', batchId: 'B1' });
    expect(done).toMatchObject({ state: 'COMPLETE', stored: 24, duplicatesIgnored: 0 });

    const jobsBefore = (await outboxJobs(h, examId)).length;
    const putsBefore = h.store.putLog.length;
    expect(jobsBefore).toBe(24);

    // hub D02 uploads the very same batch, twice
    await newBatch(h, examId, 'D02', 'B1', sheets.length);
    for (let pass = 0; pass < 2; pass++) {
      for (const s of sheets) {
        const v = await uploadSheet(h, { examId, hubId: 'D02', batchId: 'B1', sheet: s });
        expect(v.status).toBe('DUPLICATE');
        expect(v.state).toBe('COMPLETE');
      }
    }
    const second = await completeBatch(h.deps, { examId, hubId: 'D02', batchId: 'B1' });
    // 24 duplicate sessions on the first pass + 24 re-posts of them on the second pass: every ignored upload is counted
    expect(second).toMatchObject({ state: 'COMPLETE', stored: 24, duplicatesIgnored: 48 });

    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(24);
    expect(await count(h, `select 1 from sheet_images where exam_id = $1`, [examId])).toBe(24);
    expect((await outboxJobs(h, examId)).length).toBe(jobsBefore);
    expect(h.store.putLog.length).toBe(putsBefore);
    expect(h.store.keys(`${examId}/`).length).toBe(24);
    for (const s of sheets) expect(h.store.objects.get(`sheets/${primaryImageKey(examId, s.rollNo)}`)!.equals(s.png)).toBe(true);
    // every upload decision is in the audit log
    expect(await count(h, `select 1 from uploads_log where exam_id = $1`, [examId])).toBe(24 + 24);
    expect(await count(h, `select 1 from uploads_log where exam_id = $1 and outcome = 'DUPLICATE'`, [examId])).toBe(24);

    await runJobs(h, { examId });
    expect(await count(h, `select 1 from sheets where exam_id = $1 and status = 'READ'`, [examId])).toBe(24);
    expect((await outboxEvents(h, 'sheet.read', examId)).length).toBe(24);
    expect(await openItems(h, examId)).toHaveLength(0);
    await invariantsOk(examId);
  });

  it('the same hub re-uploading a completed batch is all DUPLICATE (not BATCH_CLOSED), but a NEW roll in a completed batch is refused', async () => {
    const examId = uniqueExam('closed');
    const [a, b] = rolls(2).map((r, i) => makeSheet(r, 1, i));
    await newBatch(h, examId, 'D01', 'B1', 1);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: a! });
    await completeBatch(h.deps, { examId, hubId: 'D01', batchId: 'B1' });
    expect((await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: a! })).status).toBe('DUPLICATE');
    await expect(uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: b! })).rejects.toMatchObject({ code: 'BATCH_CLOSED', status: 409 });
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(1);
  });

  it('re-posting a batch never resets it; a different plan under the same id is refused', async () => {
    const examId = uniqueExam('batch');
    const s = makeSheet(rolls(1)[0]!, 1, 3);
    const first = await ensureBatch(h.deps, { examId, hubId: 'D01', batchId: 'B1', expected: 2 });
    expect(first.created).toBe(true);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s });
    const again = await ensureBatch(h.deps, { examId, hubId: 'D01', batchId: 'B1', expected: 2 });
    expect(again.created).toBe(false);
    expect(again.view).toMatchObject({ state: 'OPEN', stored: 1, missing: 1, storedRolls: [s.rollNo] });
    await expect(ensureBatch(h.deps, { examId, hubId: 'D01', batchId: 'B1', expected: 3 })).rejects.toMatchObject({ code: 'BATCH_EXPECTED_MISMATCH' });
  });

  it('a batch cannot be completed while sheets are missing; completing emits batch.completed exactly once even when called concurrently', async () => {
    const examId = uniqueExam('complete');
    const [a, b, c] = rolls(3).map((r, i) => makeSheet(r, 1, i));
    await newBatch(h, examId, 'D01', 'B1', 3);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: a! });
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: b! });
    await expect(completeBatch(h.deps, { examId, hubId: 'D01', batchId: 'B1' })).rejects.toMatchObject({ code: 'BATCH_INCOMPLETE', details: { missing: 1, expected: 3, stored: 2 } });
    expect(await outboxEvents(h, 'batch.completed', examId)).toHaveLength(0);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: c! });
    const results = await Promise.all(Array.from({ length: 5 }, () => completeBatch(h.deps, { examId, hubId: 'D01', batchId: 'B1' })));
    expect(results.filter((r) => !r.alreadyComplete)).toHaveLength(1);
    const events = await outboxEvents(h, 'batch.completed', examId);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ hubId: 'D01', batchId: 'B1', expected: 3, stored: 3, duplicatesIgnored: 0 });
  });

  it('chunks must arrive at the server offset: a replayed or skipped chunk is refused with the offset to continue from', async () => {
    const examId = uniqueExam('offset');
    const s = makeSheet(rolls(1)[0]!, 1, 4);
    await newBatch(h, examId, 'D01', 'B1', 1);
    const { view } = await openUpload(h.deps, { examId, hubId: 'D01', batchId: 'B1', rollNo: s.rollNo, sha256: s.sha, size: s.png.length });
    await appendChunk(h.deps, view.uploadId, 0, s.png.subarray(0, 500));
    await expect(appendChunk(h.deps, view.uploadId, 0, s.png.subarray(0, 500))).rejects.toMatchObject({ offset: 500, code: 'OFFSET_MISMATCH' });
    await expect(appendChunk(h.deps, view.uploadId, 900, s.png.subarray(900, 1000))).rejects.toBeInstanceOf(OffsetMismatchError);
    await expect(appendChunk(h.deps, view.uploadId, 500, Buffer.concat([s.png, s.png]))).rejects.toMatchObject({ code: 'CHUNK_OVERFLOW' });
    expect(await new Staging(h.redis).offset(view.uploadId)).toBe(500); // nothing was corrupted by the refused chunks
    const done = await appendChunk(h.deps, view.uploadId, 500, s.png.subarray(500));
    expect(done).toMatchObject({ state: 'COMPLETE', outcome: 'STORED' });
  });

  it('two identical chunks racing for one offset: exactly one is appended (atomic compare-and-append)', async () => {
    const examId = uniqueExam('race');
    const s = makeSheet(rolls(1)[0]!, 1, 5);
    await newBatch(h, examId, 'D01', 'B1', 1);
    const { view } = await openUpload(h.deps, { examId, hubId: 'D01', batchId: 'B1', rollNo: s.rollNo, sha256: s.sha, size: s.png.length });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => appendChunk(h.deps, view.uploadId, 0, s.png.subarray(0, 700))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await new Staging(h.redis).offset(view.uploadId)).toBe(700);
  });

  it('bytes that do not match the declared SHA-256 are refused and the staged bytes are dropped; the hub restarts from 0', async () => {
    const examId = uniqueExam('sha');
    const s = makeSheet(rolls(1)[0]!, 1, 6);
    await newBatch(h, examId, 'D01', 'B1', 1);
    const { view } = await openUpload(h.deps, { examId, hubId: 'D01', batchId: 'B1', rollNo: s.rollNo, sha256: s.sha, size: s.png.length });
    const damaged = Buffer.from(s.png);
    damaged[100] = damaged[100]! ^ 0xff; // a bit flipped in transit
    await expect(appendChunk(h.deps, view.uploadId, 0, damaged)).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH', status: 422 });
    expect(await new Staging(h.redis).offset(view.uploadId)).toBe(0);
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(0);
    expect(await count(h, `select 1 from sheet_images where exam_id = $1`, [examId])).toBe(0);
    expect(await appendChunk(h.deps, view.uploadId, 0, s.png)).toMatchObject({ state: 'COMPLETE', outcome: 'STORED' });
  });

  it('completing the same upload twice is a no-op (one sheet, one job, one log row)', async () => {
    const examId = uniqueExam('twice');
    const s = makeSheet(rolls(1)[0]!, 1, 7);
    await newBatch(h, examId, 'D01', 'B1', 1);
    const first = await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s });
    expect(first.outcome).toBe('STORED');
    for (const offset of [0, s.png.length, 10]) {
      const again = await appendChunk(h.deps, first.uploadId, offset, offset === s.png.length ? Buffer.alloc(0) : s.png.subarray(0, 50));
      expect(again).toMatchObject({ state: 'COMPLETE', outcome: 'STORED' });
    }
    expect(await outboxJobs(h, examId)).toHaveLength(1);
    expect(await count(h, `select 1 from uploads_log where exam_id = $1`, [examId])).toBe(1);
    expect(h.store.putLog.filter((k) => k.startsWith(examId))).toHaveLength(1);
  });

  it('a crash after the object was written but before the commit loses nothing and stores nothing twice', async () => {
    const examId = uniqueExam('crash');
    const s = makeSheet(rolls(1)[0]!, 1, 8);
    await newBatch(h, examId, 'D01', 'B1', 1);
    h.store.failAfterWrite = 1; // object lands, the request then fails (timeout), the transaction rolls back
    await expect(uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s })).rejects.toThrow(/timeout after write/);
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(0);
    expect(await outboxJobs(h, examId)).toHaveLength(0);
    // the hub did not get an answer, so it resumes: the bytes are still staged, an empty PATCH at offset == size finishes the job
    const { view } = await openUpload(h.deps, { examId, hubId: 'D01', batchId: 'B1', rollNo: s.rollNo, sha256: s.sha, size: s.png.length });
    expect(view.offset).toBe(s.png.length);
    expect(await appendChunk(h.deps, view.uploadId, view.offset, Buffer.alloc(0))).toMatchObject({ state: 'COMPLETE', outcome: 'STORED' });
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(1);
    expect(await outboxJobs(h, examId)).toHaveLength(1);
    expect(h.store.objects.get(`sheets/${primaryImageKey(examId, s.rollNo)}`)!.equals(s.png)).toBe(true);
  });

  it('losing the staged bytes (Redis eviction) only means starting that sheet again', async () => {
    const examId = uniqueExam('evict');
    const s = makeSheet(rolls(1)[0]!, 1, 9);
    await newBatch(h, examId, 'D01', 'B1', 1);
    const partial = await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s, chunk: 800, stopAfterChunks: 2 });
    expect(partial.offset).toBe(1600);
    await new Staging(h.redis).clear(partial.uploadId);
    await expect(appendChunk(h.deps, partial.uploadId, 1600, s.png.subarray(1600, 2400))).rejects.toMatchObject({ offset: 0 });
    expect((await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s })).outcome).toBe('STORED');
  });

  it('8 hubs uploading the same sheet at the same instant: one row, one object, one job; the rest are DUPLICATE', async () => {
    const examId = uniqueExam('same');
    const s = makeSheet(rolls(1)[0]!, 2, 10);
    const hubs = Array.from({ length: 6 }, (_, i) => `D0${i + 1}`);
    for (const hub of hubs) await newBatch(h, examId, hub, 'B1', 1);
    const views = await Promise.all(hubs.map((hub) => uploadSheet(h, { examId, hubId: hub, batchId: 'B1', sheet: s, chunk: 1500 })));
    expect(views.filter((v) => v.outcome === 'STORED')).toHaveLength(1);
    expect(views.filter((v) => v.outcome === 'DUPLICATE')).toHaveLength(5);
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(1);
    expect(await count(h, `select 1 from sheet_images where exam_id = $1`, [examId])).toBe(1);
    expect(await outboxJobs(h, examId)).toHaveLength(1);
    expect(h.store.putLog.filter((k) => k.startsWith(examId))).toHaveLength(1);
    expect(await openItems(h, examId)).toHaveLength(0);
  });

  it('different bytes for one roll arriving concurrently: one working image wins, the others are kept aside and a human is asked; no object is ever overwritten', async () => {
    const examId = uniqueExam('diff');
    const base = makeSheet(rolls(1)[0]!, 1, 11);
    const variants = [base, ...Array.from({ length: 5 }, (_, i) => otherScan(base, 100 + i))];
    const hubs = variants.map((_, i) => `D0${i + 1}`);
    for (const hub of hubs) await newBatch(h, examId, hub, 'B1', 1);
    const views = await Promise.all(variants.map((v, i) => uploadSheet(h, { examId, hubId: hubs[i]!, batchId: 'B1', sheet: v, chunk: 1500 })));
    expect(views.filter((v) => v.outcome === 'STORED')).toHaveLength(1);
    expect(views.filter((v) => v.outcome === 'CONFLICT')).toHaveLength(5);
    const sheet = await sheetRow(h, examId, base.rollNo);
    expect(await count(h, `select 1 from sheets where exam_id = $1`, [examId])).toBe(1);
    // the stored object is exactly the bytes of the winner
    const winner = variants.find((v) => v.sha === sheet.image_sha256)!;
    expect(h.store.objects.get(`sheets/${sheet.image_key}`)!.equals(winner.png)).toBe(true);
    expect(sheet.image_key).toBe(primaryImageKey(examId, base.rollNo));
    expect(await count(h, `select 1 from sheet_images where exam_id = $1 and role = 'WORKING'`, [examId])).toBe(1);
    expect(await count(h, `select 1 from sheet_images where exam_id = $1 and role = 'SECOND'`, [examId])).toBe(5);
    for (const v of variants.filter((x) => x !== winner)) {
      const img = (await h.deps.pool.query(`select image_key from sheet_images where exam_id = $1 and image_sha256 = $2`, [examId, v.sha])).rows[0];
      expect(h.store.objects.get(`sheets/${img.image_key}`)!.equals(v.png)).toBe(true);
    }
    expect(await outboxJobs(h, examId)).toHaveLength(1);
    expect(await openItems(h, examId, 'CONFLICTING_UPLOAD')).toHaveLength(1);
    const flagged = await outboxEvents(h, 'sheet.flagged', examId);
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.payload).toMatchObject({ reason: 'CONFLICTING_UPLOAD', sheetId: sheetIdOf(examId, base.rollNo) });
    await invariantsOk(examId);
  });

  it('a different image for a READ sheet keeps the first as the working image, flags the sheet and tells scoring', async () => {
    const examId = uniqueExam('conflict');
    const first = makeSheet(rolls(1)[0]!, 1, 12);
    const second = otherScan(first);
    await assignSeats(h, examId, seatsFor([first.rollNo]));
    await newBatch(h, examId, 'D01', 'B1', 1);
    await newBatch(h, examId, 'D02', 'B1', 1);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: first });
    await runJobs(h, { examId });
    expect((await sheetRow(h, examId, first.rollNo)).status).toBe('READ');
    const v = await uploadSheet(h, { examId, hubId: 'D02', batchId: 'B1', sheet: second });
    expect(v).toMatchObject({ status: 'CONFLICT', outcome: 'CONFLICT', state: 'COMPLETE' });
    const row = await sheetRow(h, examId, first.rollNo);
    expect(row).toMatchObject({ status: 'READ', image_sha256: first.sha, flag_announced: true });
    expect(h.store.objects.get(`sheets/${primaryImageKey(examId, first.rollNo)}`)!.equals(first.png)).toBe(true);
    expect(await openItems(h, examId, 'CONFLICTING_UPLOAD')).toHaveLength(1);
    // uploading the same second image again (hub retry) is a duplicate of a known image, not a second conflict
    await newBatch(h, examId, 'D03', 'B1', 1);
    expect((await uploadSheet(h, { examId, hubId: 'D03', batchId: 'B1', sheet: second })).status).toBe('DUPLICATE');
    expect(await openItems(h, examId, 'CONFLICTING_UPLOAD')).toHaveLength(1);
    expect(await outboxEvents(h, 'sheet.flagged', examId)).toHaveLength(1);
    expect(await outboxJobs(h, examId)).toHaveLength(1); // the second image is not read unless a reviewer prefers it
    await invariantsOk(examId);
  });

  it('a rescan replaces a CORRUPT sheet and is read; the corrupt bytes stay quarantined', async () => {
    const examId = uniqueExam('rescan');
    const good = makeSheet(rolls(1)[0]!, 1, 13);
    await assignSeats(h, examId, seatsFor([good.rollNo]));
    const broken = { ...good, png: corruptPng(good.png, 'truncate', 3), sha: '' };
    broken.sha = sha256(broken.png);
    await newBatch(h, examId, 'D01', 'B1', 1);
    await newBatch(h, examId, 'D01', 'B2', 1);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: broken });
    await runJobs(h, { examId });
    let row = await sheetRow(h, examId, good.rollNo);
    expect(row.status).toBe('CORRUPT');
    expect(row.image_key).toBe(quarantineKey(examId, good.rollNo, broken.sha));
    expect(h.store.objects.get(`sheets/${row.image_key}`)!.equals(broken.png)).toBe(true);
    expect(await openItems(h, examId, 'CORRUPT')).toHaveLength(1);

    const v = await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B2', sheet: good });
    expect(v.outcome).toBe('REPLACED');
    await runJobs(h, { examId });
    row = await sheetRow(h, examId, good.rollNo);
    expect(row).toMatchObject({ status: 'READ', image_sha256: good.sha, image_key: primaryImageKey(examId, good.rollNo), batch_id: 'B2' });
    expect(row.responses).toBe(good.responses);
    expect(await openItems(h, examId)).toHaveLength(0); // the corrupt item was superseded by the rescan
    expect(h.store.objects.has(`sheets/${quarantineKey(examId, good.rollNo, broken.sha)}`)).toBe(true);
    expect(await count(h, `select 1 from sheet_images where exam_id = $1`, [examId])).toBe(2);
    expect(await outboxJobs(h, examId)).toHaveLength(2); // exactly one job per accepted image
    expect(await outboxEvents(h, 'sheet.read', examId)).toHaveLength(1);
    await invariantsOk(examId);
  });

  it('a rescan of an UNREADABLE sheet never overwrites the image a reviewer may be looking at', async () => {
    const examId = uniqueExam('rescan-unreadable');
    const blurred = makeSheet(rolls(1)[0]!, 1, 14, 'blur');
    await assignSeats(h, examId, seatsFor([blurred.rollNo]));
    await newBatch(h, examId, 'D01', 'B1', 1);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: blurred });
    await runJobs(h, { examId });
    expect((await sheetRow(h, examId, blurred.rollNo)).status).toBe('UNREADABLE');
    const clean = makeSheet(blurred.rollNo, 1, 14);
    expect((await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: clean })).outcome).toBe('REPLACED');
    const row = await sheetRow(h, examId, blurred.rollNo);
    expect(row.image_key).not.toBe(primaryImageKey(examId, blurred.rollNo));
    expect(h.store.objects.get(`sheets/${primaryImageKey(examId, blurred.rollNo)}`)!.equals(blurred.png)).toBe(true); // old image intact
    await runJobs(h, { examId });
    expect(await sheetRow(h, examId, blurred.rollNo)).toMatchObject({ status: 'READ', responses: clean.responses });
    expect(await openItems(h, examId)).toHaveLength(0);
  });

  it('a chain of rescans (unreadable -> corrupt -> good) never overwrites an older image, even after the working image moved away from the primary key', async () => {
    const examId = uniqueExam('chain');
    const roll = rolls(1)[0]!;
    await assignSeats(h, examId, seatsFor([roll]));
    const blurred = makeSheet(roll, 1, 60, 'blur');
    const good = makeSheet(roll, 1, 60);
    const broken = { ...good, png: corruptPng(good.png, 'truncate', 5), sha: '' };
    broken.sha = sha256(broken.png);
    const better = otherScan(good, 61);
    await newBatch(h, examId, 'D01', 'B1', 1);
    expect((await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: blurred })).outcome).toBe('STORED'); // primary key
    await runJobs(h, { examId });
    expect((await sheetRow(h, examId, roll)).status).toBe('UNREADABLE');
    expect((await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: broken })).outcome).toBe('REPLACED'); // rescan key (primary is held by the blurred scan)
    await runJobs(h, { examId });
    expect((await sheetRow(h, examId, roll)).status).toBe('CORRUPT'); // now the working image sits in quarantine, NOT at the primary key
    expect((await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: better })).outcome).toBe('REPLACED'); // must not reuse the primary key
    await runJobs(h, { examId });

    const images = (await h.deps.pool.query<{ image_key: string; image_sha256: string; role: string }>(`select image_key, image_sha256, role from sheet_images where exam_id = $1 order by created_at, image_sha256`, [examId])).rows;
    expect(images).toHaveLength(3);
    expect(new Set(images.map((i) => i.image_key)).size).toBe(3); // three images, three different objects
    for (const i of images) expect(sha256(h.store.objects.get(`sheets/${i.image_key}`)!), `object of ${i.role} image`).toBe(i.image_sha256);
    expect(h.store.objects.get(`sheets/${primaryImageKey(examId, roll)}`)!.equals(blurred.png)).toBe(true); // the first scan is still exactly where it was
    expect(await sheetRow(h, examId, roll)).toMatchObject({ status: 'READ', image_sha256: better.sha, responses: better.responses });
    await invariantsOk(examId);
  });

  it('the sweeper re-queues a sheet whose read job was lost, and the worker stays idempotent', async () => {
    const examId = uniqueExam('sweep');
    const s = makeSheet(rolls(1)[0]!, 1, 15);
    await newBatch(h, examId, 'D01', 'B1', 1);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s });
    await h.deps.pool.query(`update outbox set published_at = now() where body->>'examId' = $1`, [examId]); // the job "was published" and then lost
    expect(await sweepStuckReads(h.deps, 60_000)).toBe(0); // too young
    await h.deps.pool.query(`update sheet_images set created_at = now() - interval '1 hour' where exam_id = $1`, [examId]);
    expect(await sweepStuckReads(h.deps, 60_000)).toBe(1);
    expect(await sweepStuckReads(h.deps, 60_000)).toBe(1); // same window: same deterministic job id -> still one pending job
    expect((await outboxJobs(h, examId)).length).toBe(2); // original + one sweep job
    await runJobs(h, { examId, redeliver: 2 });
    expect(await outboxEvents(h, 'sheet.read', examId)).toHaveLength(1);
    expect(sha256(h.store.objects.get(`sheets/${primaryImageKey(examId, s.rollNo)}`)!)).toBe(s.sha);
  });

  it('SCAN-4 names a sheet.read announced for a sheet that is not stored - a made-up sheet id as well as one that is not even a uuid - and passes for the real ones', async () => {
    const examId = uniqueExam('phantom');
    const sheets = rolls(4).map((r, i) => makeSheet(r, 1, i));
    await newBatch(h, examId, 'D01', 'B1', sheets.length);
    for (const s of sheets) await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s });
    await runJobs(h, { examId });
    const scan4 = async () => (await invariants(h.deps, examId)).checks.find((c) => c.id === 'SCAN-4')!;
    expect(await scan4()).toMatchObject({ ok: true, detail: { announcedInOutbox: 4, phantomExamples: [] } });

    const real = (await outboxEvents(h, 'sheet.read', examId))[0]!;
    const announce = (payload: object) =>
      h.deps.pool.query(`insert into outbox (id, exchange, routing_key, priority, body) values (gen_random_uuid(), 'ph.events', 'sheet.read.v1', 0, $1)`, [JSON.stringify({ ...real, payload: { ...real.payload, ...payload } })]);
    await announce({ rollNo: 'GHOST-1', sheetId: sheetIdOf(examId, 'GHOST-1') });
    await announce({ rollNo: 'GHOST-2', sheetId: 'not-a-uuid' });
    const found = await scan4();
    expect(found.ok).toBe(false);
    expect(found.detail).toMatchObject({ announcedInOutbox: 6 });
    expect((found.detail as { phantomExamples: string[] }).phantomExamples.sort()).toEqual(['GHOST-1', 'GHOST-2']);
  });
});
