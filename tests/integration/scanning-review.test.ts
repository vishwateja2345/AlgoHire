import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { corruptPng } from '@ph/domain';
import { applyAttendance } from '../../services/scanning/attendance';
import { coverage, invariants } from '../../services/scanning/coverage';
import { claimItem, getItem, listItems, resolveItem } from '../../services/scanning/review';
import { primaryImageKey, sheetIdOf } from '../../services/scanning/domain';
import { assignSeats, count, createHarness, makeSheet, newBatch, openItems, otherScan, outboxEvents, outboxJobs, rolls, runJobs, seatsFor, sha256, sheetRow, uniqueExam, uploadSheet } from './scanning-helpers';
import type { Harness, TestSheet } from './scanning-helpers';

const at = (hhmm: string) => `2026-12-05T${hhmm}:00.000Z`;

describe('scanning: the human review queue', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  async function setup(examId: string, sheets: TestSheet[], opts: { seats?: boolean; present?: boolean } = {}) {
    if (opts.seats !== false) await assignSeats(h, examId, seatsFor(sheets.map((s) => s.rollNo)));
    await newBatch(h, examId, 'D01', 'B1', sheets.length);
    for (const s of sheets) await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: s, chunk: 8192 });
    if (opts.present) await applyAttendance(h.deps, examId, { centreId: 'C-001', entries: sheets.map((s) => ({ rollNo: s.rollNo, status: 'PRESENT' as const, recordedAt: at('08:00') })) });
    await runJobs(h, { examId });
  }
  const item = async (examId: string, kind: string, roll?: string) => (await openItems(h, examId, kind)).find((i) => !roll || i.roll_no === roll)!;

  it('claims expire after 10 minutes of EXAM-clock time; a live claim blocks others, the holder may renew', async () => {
    const examId = uniqueExam('claim');
    const [r] = rolls(1);
    await setup(examId, [makeSheet(r!, 1, 1, 'blur')]);
    const it1 = await item(examId, 'UNREADABLE');
    expect(await claimItem(h.deps, examId, it1.id, 'alice')).toMatchObject({ state: 'CLAIMED', claimedBy: 'alice' });
    await expect(claimItem(h.deps, examId, it1.id, 'bob')).rejects.toMatchObject({ status: 409, code: 'CLAIMED_BY_OTHER' });
    h.clock.advance(9 * 60_000, examId);
    expect((await claimItem(h.deps, examId, it1.id, 'alice')).state).toBe('CLAIMED'); // renewed
    h.clock.advance(9 * 60_000, examId); // 18 min since the first claim, 9 since the renewal: still alice's
    await expect(claimItem(h.deps, examId, it1.id, 'bob')).rejects.toMatchObject({ code: 'CLAIMED_BY_OTHER' });
    expect((await listItems(h.deps, examId, { state: 'CLAIMED', limit: 10 })).items).toHaveLength(1);
    h.clock.advance(2 * 60_000, examId); // 11 min since the renewal: expired
    expect((await listItems(h.deps, examId, { state: 'CLAIMED', limit: 10 })).items).toHaveLength(0);
    expect((await listItems(h.deps, examId, { state: 'OPEN', limit: 10 })).items).toMatchObject([{ id: it1.id, state: 'OPEN', claimedBy: null }]);
    expect(await claimItem(h.deps, examId, it1.id, 'bob')).toMatchObject({ state: 'CLAIMED', claimedBy: 'bob' });
    await expect(resolveItem(h.deps, examId, it1.id, 'alice', { answers: 'A'.repeat(150) })).rejects.toMatchObject({ code: 'CLAIMED_BY_OTHER' });
    await resolveItem(h.deps, examId, it1.id, 'bob', { answers: 'A'.repeat(150) });
    await expect(claimItem(h.deps, examId, it1.id, 'carol')).rejects.toMatchObject({ code: 'ALREADY_RESOLVED' });
  });

  it('pages through the queue with a cursor, filtered by kind and state', async () => {
    const examId = uniqueExam('page');
    const rs = rolls(7);
    await setup(examId, rs.map((r, i) => makeSheet(r, 1, i, i === 6 ? 'none' : 'blur')).map((s, i) => (i === 5 ? { ...s, png: corruptPng(s.png, 'truncate', 4), sha: sha256(corruptPng(s.png, 'truncate', 4)) } : s)));
    const page1 = await listItems(h.deps, examId, { limit: 3 });
    expect(page1.items).toHaveLength(3);
    const page2 = await listItems(h.deps, examId, { limit: 3, cursor: Number(page1.nextCursor) });
    const page3 = await listItems(h.deps, examId, { limit: 3, cursor: Number(page2.nextCursor) });
    expect([...page1.items, ...page2.items, ...page3.items].map((i) => i.rollNo)).toEqual(rs.slice(0, 6));
    expect(page3.nextCursor).toBeNull();
    expect((await listItems(h.deps, examId, { kind: 'CORRUPT', limit: 10 })).items.map((i) => i.rollNo)).toEqual([rs[5]]);
    expect((await listItems(h.deps, examId, { kind: 'UNREADABLE', state: 'RESOLVED', limit: 10 })).items).toHaveLength(0);
  });

  it('UNREADABLE: the transcription is validated, bound to the image the reviewer saw, and resolving twice is idempotent', async () => {
    const examId = uniqueExam('unreadable');
    const [r] = rolls(1);
    const sheet = makeSheet(r!, 2, 3, 'noise');
    await setup(examId, [sheet]);
    const it1 = await item(examId, 'UNREADABLE');
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { answers: 'ABC' })).rejects.toMatchObject({ code: 'WRONG_ANSWER_COUNT', status: 422 });
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { answers: 'X'.repeat(150) })).rejects.toBeInstanceOf(ZodError);
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { decision: 'VOID' })).rejects.toBeInstanceOf(ZodError); // another kind's body
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { answers: 'A'.repeat(150), imageSha256: 'f'.repeat(64) })).rejects.toMatchObject({ code: 'IMAGE_CHANGED' });
    expect((await sheetRow(h, examId, r!)).status).toBe('UNREADABLE'); // every refusal left the sheet alone

    const body = { answers: sheet.responses, shift: 2, imageSha256: sheet.sha, note: 'smudged top-right' };
    const first = await resolveItem(h.deps, examId, it1.id, 'rev', body);
    expect(first.replayed).toBe(false);
    expect(first.item).toMatchObject({ state: 'RESOLVED', resolvedBy: 'rev' });
    const again = await resolveItem(h.deps, examId, it1.id, 'someone-else', body);
    expect(again.replayed).toBe(true);
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { answers: 'B'.repeat(150) })).rejects.toMatchObject({ status: 409, code: 'ALREADY_RESOLVED' });

    const reads = await outboxEvents<{ readBy: string; reviewId: string; responses: string; shift: number; hubId: string }>(h, 'sheet.read', examId);
    expect(reads).toHaveLength(1);
    expect(reads[0]!.payload).toMatchObject({ readBy: 'HUMAN', reviewId: it1.id, responses: sheet.responses, shift: 2, hubId: 'D01' });
    expect(await sheetRow(h, examId, r!)).toMatchObject({ status: 'READ', read_by: 'HUMAN', review_id: it1.id });
  });

  it('UNREADABLE with no shift known anywhere asks for one instead of guessing', async () => {
    const examId = uniqueExam('shift-req');
    const [r] = rolls(1);
    await setup(examId, [makeSheet(r!, 1, 4, 'faint')], { seats: false }); // no allocation, header unreadable
    const it1 = await item(examId, 'UNREADABLE');
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { answers: 'A'.repeat(150) })).rejects.toMatchObject({ code: 'SHIFT_REQUIRED' });
    await resolveItem(h.deps, examId, it1.id, 'rev', { answers: 'A'.repeat(150), shift: 3 });
    expect(await sheetRow(h, examId, r!)).toMatchObject({ status: 'READ', shift: 3 });
    expect((await openItems(h, examId)).map((i) => i.kind)).toEqual(['NOT_ALLOCATED']); // and the missing allocation is flagged for a human, too
  });

  it('ABSENT_CONFLICT accept: attendance becomes PRESENT by a manual record that wins over the device record, the flag clears, scoring is told', async () => {
    const examId = uniqueExam('absent-accept');
    const [r] = rolls(1);
    await setup(examId, [makeSheet(r!, 1, 5)]);
    // the device clock of the centre runs ahead of the exam clock: its ABSENT record is "in the future"
    await applyAttendance(h.deps, examId, { centreId: 'C-001', entries: [{ rollNo: r!, status: 'ABSENT', recordedAt: '2030-01-01T00:00:00.000Z' }] });
    const it1 = await item(examId, 'ABSENT_CONFLICT');
    await resolveItem(h.deps, examId, it1.id, 'rev', { decision: 'ACCEPT_SHEET', note: 'he sat the exam, register was wrong' });

    const a = (await h.deps.pool.query(`select status, source, recorded_at from attendance where exam_id = $1 and roll_no = $2`, [examId, r!])).rows[0];
    expect(a).toMatchObject({ status: 'PRESENT', source: 'MANUAL' });
    expect(a.recorded_at.toISOString()).toBe('2030-01-01T00:00:00.001Z'); // pushed just past the device record so the correction cannot lose
    const att = await outboxEvents<{ items: Array<{ status: string }> }>(h, 'attendance.recorded', examId);
    expect(att.map((e) => e.payload.items[0]!.status)).toEqual(['ABSENT', 'PRESENT']);
    expect(await outboxEvents(h, 'sheet.cleared', examId)).toHaveLength(1);
    expect(await openItems(h, examId)).toHaveLength(0);
    // an older device record arriving later cannot undo the decision
    await applyAttendance(h.deps, examId, { centreId: 'C-001', entries: [{ rollNo: r!, status: 'ABSENT', recordedAt: at('09:00') }] });
    expect((await h.deps.pool.query(`select status from attendance where exam_id = $1`, [examId])).rows[0].status).toBe('PRESENT');
    expect((await invariants(h.deps, examId)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('ABSENT_CONFLICT reject: the sheet is voided for good, scoring is told, and the exam can still complete', async () => {
    const examId = uniqueExam('absent-reject');
    const [r] = rolls(1);
    await setup(examId, [makeSheet(r!, 1, 6)]);
    await applyAttendance(h.deps, examId, { centreId: 'C-001', entries: [{ rollNo: r!, status: 'ABSENT', recordedAt: at('09:00') }] });
    const it1 = await item(examId, 'ABSENT_CONFLICT');
    await resolveItem(h.deps, examId, it1.id, 'rev', { decision: 'REJECT_SHEET' });
    expect(await sheetRow(h, examId, r!)).toMatchObject({ voided: true, void_reason: 'ABSENT_CANDIDATE' });
    const v = await outboxEvents<{ reason: string; rev: number }>(h, 'sheet.voided', examId);
    expect(v).toHaveLength(1);
    expect(v[0]!.payload.reason).toBe('ABSENT_CANDIDATE');
    expect(await openItems(h, examId)).toHaveLength(0);
    expect(await coverage(h.deps, examId)).toMatchObject({ absentCount: 1, voided: 1, complete: true });
  });

  it('CORRUPT: "await rescan" keeps the exam incomplete until the rescan arrives and is read; "void" closes it for good', async () => {
    const examId = uniqueExam('corrupt');
    const [a, b] = rolls(2);
    const good = [makeSheet(a!, 1, 7), makeSheet(b!, 1, 8)];
    const broken = good.map((s, i) => ({ ...s, png: corruptPng(s.png, 'truncate', 10 + i), sha: sha256(corruptPng(s.png, 'truncate', 10 + i)) }));
    await setup(examId, broken, { present: true });
    expect(await coverage(h.deps, examId)).toMatchObject({ corruptOpen: 2, complete: false });

    const ia = await item(examId, 'CORRUPT', a);
    await resolveItem(h.deps, examId, ia.id, 'rev', { decision: 'AWAIT_RESCAN', note: 'hub D01 will rescan' });
    let cov = await coverage(h.deps, examId);
    expect(cov).toMatchObject({ corruptOpen: 1, presentAwaitingRescan: 1, complete: false });
    expect(cov.reasons.join(' ')).toContain('awaiting a rescan');

    const ib = await item(examId, 'CORRUPT', b);
    await resolveItem(h.deps, examId, ib.id, 'rev', { decision: 'VOID' });
    expect(await outboxEvents(h, 'sheet.voided', examId)).toHaveLength(1);

    await newBatch(h, examId, 'D01', 'B2', 1);
    expect((await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B2', sheet: good[0]! })).outcome).toBe('REPLACED'); // the rescan
    cov = await coverage(h.deps, examId);
    expect(cov).toMatchObject({ readPending: 1, complete: false });
    await runJobs(h, { examId });
    cov = await coverage(h.deps, examId);
    expect(cov).toMatchObject({ readPending: 0, corruptOpen: 0, presentAwaitingRescan: 0, voided: 1, complete: true });
    expect((await invariants(h.deps, examId)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('CONFLICTING_UPLOAD "keep first": the second image is set aside, the flag clears; "keep second": the working image is swapped, read again, and only then is scoring told it is clear', async () => {
    const examId = uniqueExam('conflict');
    const [a, b] = rolls(2);
    const firstA = makeSheet(a!, 1, 20);
    const firstB = makeSheet(b!, 1, 21);
    await setup(examId, [firstA, firstB]);
    const secondA = otherScan(firstA, 30);
    const secondB = otherScan(firstB, 31);
    await newBatch(h, examId, 'D02', 'B1', 2);
    await uploadSheet(h, { examId, hubId: 'D02', batchId: 'B1', sheet: secondA });
    await uploadSheet(h, { examId, hubId: 'D02', batchId: 'B1', sheet: secondB });
    expect((await openItems(h, examId, 'CONFLICTING_UPLOAD')).length).toBe(2);
    expect(await outboxEvents(h, 'sheet.flagged', examId)).toHaveLength(2);

    // A: keep the first
    await resolveItem(h.deps, examId, (await item(examId, 'CONFLICTING_UPLOAD', a)).id, 'rev', { keep: 'FIRST' });
    expect(await sheetRow(h, examId, a!)).toMatchObject({ image_sha256: firstA.sha, status: 'READ', flag_announced: false });
    expect(await count(h, `select 1 from sheet_images where exam_id = $1 and roll_no = $2 and role = 'REJECTED'`, [examId, a!])).toBe(1);
    expect(await outboxEvents(h, 'sheet.cleared', examId)).toHaveLength(1);

    // B: keep the second
    const jobsBefore = (await outboxJobs(h, examId)).length;
    await resolveItem(h.deps, examId, (await item(examId, 'CONFLICTING_UPLOAD', b)).id, 'rev', { keep: 'SECOND', note: 'the rescan is cleaner' });
    let rowB = await sheetRow(h, examId, b!);
    expect(rowB).toMatchObject({ status: 'RECEIVED', image_sha256: secondB.sha, flag_announced: true, hub_id: 'D02' });
    expect((await outboxJobs(h, examId)).length).toBe(jobsBefore + 1);
    expect(await outboxEvents(h, 'sheet.cleared', examId)).toHaveLength(1); // not yet: there is no reading of the new image
    await runJobs(h, { examId });
    rowB = await sheetRow(h, examId, b!);
    expect(rowB).toMatchObject({ status: 'READ', responses: secondB.responses, flag_announced: false });
    const reads = await outboxEvents<{ rollNo: string; imageSha256: string; rev: number }>(h, 'sheet.read', examId);
    const readsB = reads.filter((e) => e.payload.rollNo === b);
    expect(readsB.map((e) => e.payload.imageSha256)).toEqual([firstB.sha, secondB.sha]);
    const cleared = (await outboxEvents<{ rollNo: string; rev: number }>(h, 'sheet.cleared', examId)).filter((e) => e.payload.rollNo === b);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]!.payload.rev).toBeGreaterThan(readsB[1]!.payload.rev); // cleared strictly after the new reading
    expect(await count(h, `select 1 from sheet_images where exam_id = $1 and roll_no = $2 and role = 'WORKING' and image_sha256 = $3`, [examId, b!, secondB.sha])).toBe(1);
    expect(await count(h, `select 1 from sheet_images where exam_id = $1 and roll_no = $2 and role = 'SUPERSEDED'`, [examId, b!])).toBe(1);
    expect(await openItems(h, examId)).toHaveLength(0);
    expect((await invariants(h.deps, examId)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('NOT_ALLOCATED: void, or re-home the sheet onto the roll it really belongs to (the old sheet is voided, the target gets the answers)', async () => {
    const examId = uniqueExam('notalloc');
    const [wrong, right, taken] = rolls(3);
    const stray = makeSheet(wrong!, 1, 40);
    await assignSeats(h, examId, seatsFor([right!, taken!]));
    await newBatch(h, examId, 'D01', 'B1', 2);
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: stray });
    await uploadSheet(h, { examId, hubId: 'D01', batchId: 'B1', sheet: makeSheet(taken!, 1, 41) });
    await runJobs(h, { examId });
    const it1 = await item(examId, 'NOT_ALLOCATED', wrong);
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { decision: 'ASSIGN' })).rejects.toMatchObject({ code: 'ROLL_STILL_UNALLOCATED' });
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { decision: 'ASSIGN', rollNo: 'SG26777777' })).rejects.toMatchObject({ code: 'TARGET_ROLL_NOT_ALLOCATED' });
    await expect(resolveItem(h.deps, examId, it1.id, 'rev', { decision: 'ASSIGN', rollNo: taken })).rejects.toMatchObject({ code: 'TARGET_ROLL_HAS_SHEET' });

    await resolveItem(h.deps, examId, it1.id, 'rev', { decision: 'ASSIGN', rollNo: right });
    expect(await sheetRow(h, examId, wrong!)).toMatchObject({ voided: true, void_reason: `REASSIGNED_TO:${right}` });
    const moved = await sheetRow(h, examId, right!);
    expect(moved).toMatchObject({ status: 'READ', responses: stray.responses, image_sha256: stray.sha, sheet_id: sheetIdOf(examId, right!) });
    const reads = await outboxEvents<{ rollNo: string; sheetId: string; candidateId: string; reviewId: string }>(h, 'sheet.read', examId);
    expect(reads.find((e) => e.payload.rollNo === right)!.payload).toMatchObject({ reviewId: it1.id, candidateId: moved.candidate_id });
    expect(await outboxEvents(h, 'sheet.voided', examId)).toHaveLength(1);
    expect(h.store.objects.get(`sheets/${primaryImageKey(examId, wrong!)}`)!.equals(stray.png)).toBe(true); // the image stays where it was stored
    expect((await invariants(h.deps, examId)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('NOT_ALLOCATED void', async () => {
    const examId = uniqueExam('notalloc-void');
    const [r] = rolls(1);
    await setup(examId, [makeSheet(r!, 1, 43)], { seats: false });
    const it1 = await item(examId, 'NOT_ALLOCATED');
    await resolveItem(h.deps, examId, it1.id, 'rev', { decision: 'VOID' });
    expect(await sheetRow(h, examId, r!)).toMatchObject({ voided: true, void_reason: 'NOT_ALLOCATED' });
    expect((await getItem(h.deps, examId, it1.id))!.resolution).toMatchObject({ decision: 'VOID', by: 'rev' });
  });
});
