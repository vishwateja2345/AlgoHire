import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TransientError } from '@ph/kernel';
import { corruptPng } from '@ph/domain';
import { applyAttendance } from '../../services/scanning/attendance';
import { invariants, coverage } from '../../services/scanning/coverage';
import { handleReadJob, readSheetJob } from '../../services/scanning/reader';
import { claimItem, resolveItem } from '../../services/scanning/review';
import { primaryImageKey, quarantineKey, sheetIdOf } from '../../services/scanning/domain';
import { assignSeats, count, createHarness, deliver, envelope, makeSheet, newBatch, openItems, outboxEvents, outboxJobs, rolls, runJobs, seatsFor, sheetRow, sha256, uniqueExam, uploadSheet } from './scanning-helpers';
import type { Harness, TestSheet } from './scanning-helpers';

describe('scanning: the OMR worker', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  const present = (examId: string, rollNos: string[], centreId = 'C-001') =>
    applyAttendance(h.deps, examId, { centreId, entries: rollNos.map((rollNo) => ({ rollNo, status: 'PRESENT' as const, recordedAt: '2026-12-05T04:00:00.000Z' })) });

  async function uploadAll(examId: string, sheets: TestSheet[], hub = 'D01', batch = 'B1') {
    await newBatch(h, examId, hub, batch, sheets.length);
    for (const s of sheets) await uploadSheet(h, { examId, hubId: hub, batchId: batch, sheet: s, chunk: 4096 });
  }

  it('scenario 16: a corrupt image in the middle of 50 does not block anything behind it; a review item, an event and an alert exist; nothing is retried', async () => {
    const examId = uniqueExam('s16');
    const rollNos = rolls(50);
    await assignSeats(h, examId, seatsFor(rollNos));
    const sheets = rollNos.map((r, i) => makeSheet(r, 1, i));
    const bad = sheets[24]!;
    const broken = { ...bad, png: corruptPng(bad.png, 'bad-crc', 9), sha: '' };
    broken.sha = sha256(broken.png);
    sheets[24] = broken;
    await uploadAll(examId, sheets);

    // the worker never throws for a bad image (a throw would mean retry -> back-off -> DLQ, blocking the queue behind it)
    const processed = await runJobs(h, { examId, redeliver: 1 });
    expect(processed).toBe(50);

    expect(await count(h, `select 1 from sheets where exam_id = $1 and status = 'READ'`, [examId])).toBe(49);
    const row = await sheetRow(h, examId, bad.rollNo);
    expect(row).toMatchObject({ status: 'CORRUPT', image_key: quarantineKey(examId, bad.rollNo, broken.sha) });
    expect(row.reason).toContain('BAD_CHUNK_CRC');
    expect(h.store.objects.get(`sheets/${row.image_key}`)!.equals(broken.png)).toBe(true); // bytes kept for the rescan conversation

    const items = await openItems(h, examId);
    expect(items.map((i) => i.kind)).toEqual(['CORRUPT']);
    expect(items[0]).toMatchObject({ roll_no: bad.rollNo, sheet_id: sheetIdOf(examId, bad.rollNo) });

    const corrupt = await outboxEvents(h, 'sheet.corrupt', examId);
    expect(corrupt).toHaveLength(1);
    expect(corrupt[0]!.payload).toMatchObject({ rollNo: bad.rollNo, hubId: 'D01', batchId: 'B1', imageKey: row.image_key });
    const alerts = await outboxEvents(h, 'ops.alert', examId);
    expect(alerts).toHaveLength(1); // someone is told - once, even though the job was delivered twice
    expect(alerts[0]!.payload).toMatchObject({ kind: 'CORRUPT_SHEET', severity: 'warning', service: 'scanning', subject: bad.rollNo });
    expect((alerts[0]!.payload as { message: string }).message).toContain('D01');
    expect((alerts[0]!.payload as { message: string }).message).toContain('B1');
    expect(await outboxEvents(h, 'sheet.read', examId)).toHaveLength(49);

    // a redelivered job for the corrupt image is a no-op
    expect(await readSheetJob(h.deps, { examId, rollNo: bad.rollNo, sheetId: sheetIdOf(examId, bad.rollNo), imageSha256: broken.sha })).toBe('STALE');
    expect(await outboxEvents(h, 'ops.alert', examId)).toHaveLength(1);

    const cov = await coverage(h.deps, examId);
    expect(cov).toMatchObject({ sheetsStored: 50, readPending: 0, corruptOpen: 1, unreadableOpen: 0, complete: false });
  });

  it('scenario 8: unreadable sheets go to people while scoring of the rest proceeds; transcribing them announces sheet.read; only then is the exam complete', async () => {
    const examId = uniqueExam('s8');
    const rollNos = rolls(100);
    await assignSeats(h, examId, seatsFor(rollNos));
    await present(examId, rollNos);
    const unreadableAt = new Set([7, 40, 91]);
    const modes = ['blur', 'noise', 'faint'] as const;
    const sheets = rollNos.map((r, i) => makeSheet(r, 1, i, unreadableAt.has(i) ? modes[[...unreadableAt].indexOf(i)] : 'none'));
    await uploadAll(examId, sheets);
    await runJobs(h, { examId });

    const reads = await outboxEvents<{ readBy: string }>(h, 'sheet.read', examId);
    expect(reads).toHaveLength(97); // raw scoring input is available immediately: no waiting for the review queue
    expect(reads.every((e) => e.payload.readBy === 'OMR')).toBe(true);
    expect(await outboxEvents(h, 'sheet.unreadable', examId)).toHaveLength(3);
    const items = await openItems(h, examId, 'UNREADABLE');
    expect(items).toHaveLength(3);
    let cov = await coverage(h.deps, examId);
    expect(cov).toMatchObject({ presentCount: 100, unreadableOpen: 3, readPending: 0, complete: false });
    expect(cov.reasons.join(' ')).toContain('unreadable');

    // a reviewer claims and transcribes each one
    for (const item of items) {
      const sheet = sheets[rollNos.indexOf(item.roll_no)]!;
      await claimItem(h.deps, examId, item.id, 'reviewer-1');
      const { item: done } = await resolveItem(h.deps, examId, item.id, 'reviewer-1', { answers: sheet.responses });
      expect(done.state).toBe('RESOLVED');
    }
    const after = await outboxEvents<{ readBy: string; reviewId: string | null; responses: string; rollNo: string }>(h, 'sheet.read', examId);
    expect(after).toHaveLength(100);
    const human = after.filter((e) => e.payload.readBy === 'HUMAN');
    expect(human).toHaveLength(3);
    for (const e of human) {
      expect(e.payload.reviewId).toBeTruthy();
      expect(e.payload.responses).toBe(sheets[rollNos.indexOf(e.payload.rollNo)]!.responses);
    }
    // the machine readings were all published before the first human one
    const firstHuman = after.findIndex((e) => e.payload.readBy === 'HUMAN');
    expect(firstHuman).toBe(97);

    cov = await coverage(h.deps, examId);
    expect(cov).toMatchObject({ unreadableOpen: 0, readPending: 0, presentWithoutSheet: 0, complete: true, reasons: [] });
    expect((await invariants(h.deps, examId)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('a sheet whose header names another roll number is unreadable (ROLL_MISMATCH), never silently stored under the wrong candidate', async () => {
    const examId = uniqueExam('rollmismatch');
    const [a, b] = rolls(2);
    await assignSeats(h, examId, seatsFor([a!, b!]));
    const foreign = makeSheet(b!, 1, 1); // header says b
    await newBatch(h, examId, 'D01', 'B1', 1);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: { ...foreign, rollNo: a! } }); // uploaded as a
    await runJobs(h, { examId });
    const row = await sheetRow(h, examId, a!);
    expect(row.status).toBe('UNREADABLE');
    expect(row.reason).toContain('ROLL_MISMATCH');
    expect(await outboxEvents(h, 'sheet.read', examId)).toHaveLength(0);
  });

  it('the shift printed on the sheet is what scoring is told; a disagreement with the allocation is recorded, not guessed away', async () => {
    const examId = uniqueExam('shift');
    const [roll] = rolls(1);
    await assignSeats(h, examId, seatsFor([roll!], 'C-001', () => 1)); // allocated to shift 1
    const s = makeSheet(roll!, 3, 5); // but the paper answered says shift 3
    await uploadAll(examId, [s]);
    await runJobs(h, { examId });
    const row = await sheetRow(h, examId, roll!);
    expect(row).toMatchObject({ status: 'READ', shift: 3, allocated_shift: 1 });
    expect((await outboxEvents<{ shift: number }>(h, 'sheet.read', examId))[0]!.payload.shift).toBe(3);
  });

  it('a sheet with a different number of answers than the exam has is refused for a human (QUESTION_COUNT_MISMATCH)', async () => {
    const examId = uniqueExam('qcount');
    const [roll] = rolls(1);
    await deliver(
      h,
      envelope('exam.created', examId, {
        name: 'Test', shortName: 'T', year: 2026, shifts: [{ id: 1, label: 'S1', date: '2026-12-05', startTime: '09:00', endTime: '12:00' }],
        applicationOpensAt: 'a', applicationClosesAt: 'b', feePaise: 50000, objectionFeePaise: 10000, questionsPerShift: 100, options: ['A', 'B', 'C', 'D'], marking: { correct: 100, wrong: -25, blank: 0 },
      }),
    );
    await assignSeats(h, examId, seatsFor([roll!]));
    await uploadAll(examId, [makeSheet(roll!, 1, 2)]); // 150 answers
    await runJobs(h, { examId });
    const row = await sheetRow(h, examId, roll!);
    expect(row.status).toBe('UNREADABLE');
    expect(row.reason).toContain('QUESTION_COUNT_MISMATCH');
  });

  it('the same job delivered concurrently or again produces exactly one reading', async () => {
    const examId = uniqueExam('idem');
    const [roll] = rolls(1);
    await assignSeats(h, examId, seatsFor([roll!]));
    const s = makeSheet(roll!, 1, 6);
    await uploadAll(examId, [s]);
    const job = (await outboxJobs(h, examId))[0]!.payload;
    const results = await Promise.all(Array.from({ length: 6 }, () => handleReadJob(h.deps, job)));
    expect(results.filter((r) => r === 'READ')).toHaveLength(1);
    expect(results.filter((r) => r === 'STALE')).toHaveLength(5);
    await handleReadJob(h.deps, job);
    expect(await outboxEvents(h, 'sheet.read', examId)).toHaveLength(1);
    expect((await sheetRow(h, examId, roll!)).rev).toBe(1);
  });

  it('a malformed job can never succeed (permanent error); a missing object is retried, not marked corrupt', async () => {
    const examId = uniqueExam('errors');
    const [roll] = rolls(1);
    await expect(handleReadJob(h.deps, { nonsense: true })).rejects.toMatchObject({ name: 'PermanentError' });
    const s = makeSheet(roll!, 1, 7);
    await uploadAll(examId, [s]);
    h.store.objects.delete(`sheets/${primaryImageKey(examId, roll!)}`);
    await expect(runJobs(h, { examId })).rejects.toBeInstanceOf(TransientError);
    expect((await sheetRow(h, examId, roll!)).status).toBe('RECEIVED'); // untouched: the object store is at fault, not the sheet
    expect(await openItems(h, examId)).toHaveLength(0);
  });

  it('bytes in storage that no longer match the accepted hash are never decoded: critical alert and a human', async () => {
    const examId = uniqueExam('tamper');
    const [roll] = rolls(1);
    const s = makeSheet(roll!, 1, 8);
    await uploadAll(examId, [s]);
    h.store.objects.set(`sheets/${primaryImageKey(examId, roll!)}`, makeSheet(roll!, 1, 9).png); // somebody replaced the object
    await runJobs(h, { examId });
    expect((await sheetRow(h, examId, roll!)).status).toBe('CORRUPT');
    const alert = (await outboxEvents<{ severity: string }>(h, 'ops.alert', examId))[0]!;
    expect(alert.payload.severity).toBe('critical');
    expect(await outboxEvents(h, 'sheet.read', examId)).toHaveLength(0);
  });

  it('a candidate marked ABSENT whose sheet arrives later: the sheet is read but flagged, not scored (read, then flagged, with increasing revisions)', async () => {
    const examId = uniqueExam('absent-late');
    const [roll] = rolls(1);
    await assignSeats(h, examId, seatsFor([roll!]));
    await applyAttendance(h.deps, examId, { centreId: 'C-001', entries: [{ rollNo: roll!, status: 'ABSENT', recordedAt: '2026-12-05T05:00:00.000Z' }] });
    await uploadAll(examId, [makeSheet(roll!, 1, 3)]);
    await runJobs(h, { examId });
    expect((await sheetRow(h, examId, roll!)).status).toBe('READ');
    const items = await openItems(h, examId);
    expect(items.map((i) => i.kind)).toEqual(['ABSENT_CONFLICT']);
    const read = (await outboxEvents<{ rev: number }>(h, 'sheet.read', examId))[0]!;
    const flagged = (await outboxEvents<{ rev: number; reason: string }>(h, 'sheet.flagged', examId))[0]!;
    expect(flagged.payload.reason).toBe('ABSENT_CONFLICT');
    expect(flagged.payload.rev).toBeGreaterThan(read.payload.rev);
    expect(read.payload.rev).toBeLessThan(flagged.payload.rev);
    expect(await outboxEvents(h, 'sheet.cleared', examId)).toHaveLength(0);
  });

  it('a sheet for a roll with no seat allocation is flagged NOT_ALLOCATED; when the allocation arrives late the flag clears and scoring hears the sheet again with its candidate', async () => {
    const examId = uniqueExam('late-seat');
    const [roll] = rolls(1);
    await uploadAll(examId, [makeSheet(roll!, 1, 4)]);
    await runJobs(h, { examId });
    expect((await openItems(h, examId)).map((i) => i.kind)).toEqual(['NOT_ALLOCATED']);
    const first = (await outboxEvents<{ candidateId: string }>(h, 'sheet.read', examId))[0]!;
    const seat = seatsFor([roll!])[0]!;
    expect(first.payload.candidateId).not.toBe(seat.candidateId); // placeholder, well-formed but not a real candidate

    await assignSeats(h, examId, [seat]);
    expect(await openItems(h, examId)).toHaveLength(0);
    const reads = await outboxEvents<{ candidateId: string; rev: number }>(h, 'sheet.read', examId);
    expect(reads).toHaveLength(2);
    expect(reads[1]!.payload.candidateId).toBe(seat.candidateId);
    const cleared = await outboxEvents<{ rev: number; candidateId: string }>(h, 'sheet.cleared', examId);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]!.payload.rev).toBeGreaterThan(reads[1]!.payload.rev);
    expect(cleared[0]!.payload.candidateId).toBe(seat.candidateId);
    expect(await sheetRow(h, examId, roll!)).toMatchObject({ candidate_id: seat.candidateId, flag_announced: false });
  });
});
