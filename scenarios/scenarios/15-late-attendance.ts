/**
 * Scenario 15 - attendance from a centre arrives hours late and out of order (the centre was offline); a sheet uploaded for a candidate
 * marked ABSENT is flagged, not scored; when late attendance flips them to present (or a reviewer clears it) it is scored exactly once.
 *
 * Purpose
 *   "Attendance from a centre arrives hours late and out of order, because the centre was offline. A sheet uploaded for a candidate marked
 *   absent is flagged, not scored." Decision (D15): attendance is last-write-wins by the DEVICE time (`recordedAt`), ties by arrival, never by
 *   arrival order alone, so any arrival order converges to the same state; a sheet of an ABSENT candidate is read but flagged and excluded
 *   from scoring and normalisation; a flip to PRESENT clears the flag by itself; a late ABSENT after scoring excludes the score again.
 *
 * Injected faults
 *   The exam clock is moved 3 hours between the sheets and the late batches. The device times of every entry are hours before that.
 *   Ten groups of candidates (g each) live through different histories, as early / late / duplicated / stale / tied attendance entries:
 *     P  never recorded early; PRESENT arrives late.               sheet scored on arrival, stays scored
 *     L  ABSENT early (device error); PRESENT (later device time) arrives late          flagged, then cleared by the late batch -> scored once
 *     A  ABSENT early, an older duplicate arrives late (stale)      flagged; a reviewer ACCEPTs the sheet -> attendance corrected, scored once
 *     R  ABSENT early, resent late                                  flagged; a reviewer REJECTs the sheet -> voided, never scored
 *     G  ABSENT early, no sheet at all                              nothing to flag
 *     S  PRESENT early, an older ABSENT arrives late (stale)        ignored: stays scored
 *     T  ABSENT early and PRESENT with the SAME device time late    tie -> later arrival wins -> cleared, scored once
 *     Z  no attendance known when the sheet is scored; ABSENT arrives late   flagged AFTER scoring: excluded again (the input digest changes)
 *     Y  PRESENT (device time 60) arrives BEFORE the older ABSENT (device time 15)   the late older entry is stale: never flagged
 *     Y2 ABSENT (15) arrives, then PRESENT (60)                     flagged, then cleared: same final state as Y whatever the arrival order
 *   Late batches are shuffled, one is re-sent in full, one entry is for a roll of another centre and one for an unknown roll.
 *   M  one more PRESENT candidate whose sheet is missing from the night's upload (lost in transit): coverage must name it, nothing final may happen
 *      until the hub finds and uploads it.
 *
 * Checked
 *   per entry verdicts (APPLIED / UPDATED / STALE / REJECTED + reason) equal an independent last-write-wins model fed with the same arrival
 *   order; the final attendance of every cast member (read from the `attendance.recorded` history) equals the model; flags before and after the
 *   late batches are exactly the model's; the flagged sheets are out of scoring (eligibility, normalisation, and no marks shown to anybody, the candidate
 *   included); each cleared sheet has exactly one score, equal to the oracle; `sheet.flagged` / `sheet.cleared` were announced once per transition;
 *   two normalisation runs (before / after) cover exactly the eligible sheets, differ in input digest and equal the oracle; invariant 6: while a
 *   sheet is missing and the sheet of a candidate marked absent waits for a decision, the FINAL normalisation and the publication gate are refused
 *   (naming both), once the sheet arrives and the person decides both follow, and the final marks equal the oracle.
 *
 * Invariants covered: 4 (scored once; a lost sheet is noticed), 6 (a flagged sheet is not part of any result input, and sheets must be accounted for before anything final).
 * Scale (g per group / sheets): tiny 2/60 | small 8/300 | medium 40/1,500 | large 150/6,000 | full 800/20,000.
 */
import type { Scenario } from '../lib/runner';
import {
  GATE_CODES_OF_THE_MARKS,
  createWorld,
  diffMarks,
  examNow,
  finaliseKey,
  hubBatches,
  isoOf,
  ledgerEvents,
  markPresent,
  marksOfRun,
  oracleNormalise,
  oracleRaw,
  oracleSheets,
  candidateTokensOf,
  mintToken,
  patient,
  planSheets,
  postAttendance,
  publishFirstKey,
  randomKey,
  requestNormRun,
  reviewItems,
  runHubJobs,
  scanSummary,
  settleGate,
  settleScoring,
  sortedRolls,
  stageRevision,
  tryReq,
  waitNormRun,
  waitScored,
  waitSheetsProcessed,
} from '../lib/scanworld';
import type { AttendanceEntry, Cand, GateAnswer } from '../lib/scanworld';
import { advanceExamClock, mapPool } from '../lib/world';
import { until } from '../lib/http';

const GROUPS = ['P', 'L', 'A', 'R', 'G', 'S', 'T', 'Z', 'Y', 'Y2'] as const;
type Group = (typeof GROUPS)[number];

/** minutes after the base device time -> ISO */
type At = (min: number) => string;

interface Planned {
  /** the centre whose device sends this entry */
  centreId: string;
  entry: AttendanceEntry;
}

/** The documented semantics as a tiny model: last write wins by (recordedAt, arrival order); the verdict of one entry. */
class AttendanceModel {
  private seq = 0;
  readonly state = new Map<string, { status: 'PRESENT' | 'ABSENT'; at: number; seq: number }>();

  apply(e: AttendanceEntry): { result: 'APPLIED' | 'UPDATED' | 'STALE'; } {
    const at = Date.parse(e.recordedAt);
    const next = { status: e.status, at, seq: ++this.seq };
    const cur = this.state.get(e.rollNo);
    if (!cur) {
      this.state.set(e.rollNo, next);
      return { result: 'APPLIED' };
    }
    if (next.at > cur.at || (next.at === cur.at && next.seq > cur.seq)) {
      this.state.set(e.rollNo, next);
      return { result: cur.status !== next.status ? 'APPLIED' : 'UPDATED' };
    }
    return { result: 'STALE' };
  }
}

export const scenario15: Scenario = {
  id: 15,
  slug: 'late-out-of-order-attendance',
  title: 'Attendance arrives hours late and out of order; a sheet for an absent candidate is flagged, not scored',
  invariants: [4, 6],
  level: 'outstanding',
  async run(ctx) {
    const g = ctx.pick({ tiny: 2, small: 8, medium: 40, large: 150, full: 800 });
    const n = ctx.pick({ tiny: 60, small: 300, medium: 1500, large: 6000, full: 20000 });
    const w = await createWorld(ctx, { candidates: n });
    const key = randomKey(ctx.rng, w.shifts);
    const exam = `/api/v1/exams/${w.examId}`;

    // who plays which part (a seeded shuffle of the seated candidates)
    const order = ctx.rng.shuffle([...w.cands]);
    const cast = Object.fromEntries(GROUPS.map((name, i) => [name, order.slice(i * g, (i + 1) * g)])) as Record<Group, Cand[]>;
    const normal = order.slice(GROUPS.length * g);
    const group = new Map<string, Group>();
    for (const name of GROUPS) for (const c of cast[name]) group.set(c.rollNo, name);
    const rollsOf = (...names: Group[]) => names.flatMap((nm) => cast[nm].map((c) => c.rollNo));

    const base = (await examNow(w)) - 6 * 3_600_000;
    const at: At = (min) => isoOf(base + min * 60_000);
    const model = new AttendanceModel();
    const verdicts: Array<{ batch: string; rollNo: string; expected: { result: string; reason?: string }; got?: { result: string; reason?: string } }> = [];

    /** one batch of attendance entries: grouped by centre (each centre's own device), verdicts checked against the model in arrival order */
    const sendBatch = async (label: string, planned: Planned[]) => {
      const byCentre = new Map<string, Planned[]>();
      for (const p of ctx.rng.shuffle([...planned])) (byCentre.get(p.centreId) ?? byCentre.set(p.centreId, []).get(p.centreId)!).push(p);
      // a roll lives at exactly one centre, so only the arrival order of the entries of one roll matters, and those never share a batch
      const expectedOf = new Map<Planned, { result: string; reason?: string }>();
      for (const [centreId, list] of byCentre) {
        for (const p of list) {
          const seat = w.byRoll.get(p.entry.rollNo);
          if (!seat) expectedOf.set(p, { result: 'REJECTED', reason: 'UNKNOWN_ROLL' });
          else if (seat.centreId !== centreId) expectedOf.set(p, { result: 'REJECTED', reason: 'NOT_SEATED_AT_THIS_CENTRE' });
          else expectedOf.set(p, model.apply(p.entry));
        }
      }
      await mapPool([...byCentre], 6, async ([centreId, list]) => {
        const res = await postAttendance(w, centreId, list.map((p) => p.entry));
        list.forEach((p, i) => verdicts.push({ batch: label, rollNo: p.entry.rollNo, expected: expectedOf.get(p)!, got: res.results[i] }));
      });
    };
    const anyCentre = w.cands[0]!.centreId;
    const P = (rollNo: string, status: 'PRESENT' | 'ABSENT', min: number, centreId?: string): Planned => ({ centreId: centreId ?? w.byRoll.get(rollNo)?.centreId ?? anyCentre, entry: { rollNo, status, recordedAt: at(min) } });

    /* ------------------------------------------------------------ the day: early attendance, then the sheets */
    await ctx.step('publish the provisional key; everybody else is marked present on time', async () => {
      await publishFirstKey(w, key);
      const r = await markPresent(w, normal, at(5));
      ctx.eq('every seat accepted its attendance entry', r.rejected, 0);
    });

    await ctx.step('the centre is online for a moment: its first attendance batch arrives (before the sheets)', async () => {
      const early: Planned[] = [
        ...rollsOf('L', 'A', 'R', 'G').map((r) => P(r, 'ABSENT', 10)),
        ...rollsOf('S').map((r) => P(r, 'PRESENT', 40)),
        ...rollsOf('T').map((r) => P(r, 'ABSENT', 30)),
      ];
      await sendBatch('1', early);
    });

    // one more present candidate whose sheet never comes with the night's upload (lost in transit): the platform must notice, and it arrives late
    const lost = normal[0]!;
    const uploaders = w.cands.filter((c) => group.get(c.rollNo) !== 'G' && c !== lost);
    const plan = planSheets(w, uploaders);
    await ctx.step(`the hubs upload ${uploaders.length} sheets (the centre's own attendance is still missing for some)`, async () => {
      const reports = await runHubJobs(w, hubBatches(w, plan.sheets, { prefix: 'night' }).map((b) => ({ ...b, concurrency: 8, chunkBytes: 8192 })));
      ctx.check('every hub stored all its sheets', reports.every((r) => r.state === 'DONE' && r.errors.length === 0 && r.uploaded === r.sheetsPlanned), reports.map((r) => ({ state: r.state, errors: r.errors })));
      await waitSheetsProcessed(w, uploaders.length);
    });

    const flaggedNow = rollsOf('L', 'A', 'R', 'T');
    await ctx.step('sheets of candidates marked ABSENT are flagged, not scored', async () => {
      const items = await until('the ABSENT_CONFLICT items exist', async () => {
        const list = await reviewItems(w, { kind: 'ABSENT_CONFLICT', state: 'UNRESOLVED' });
        return list.length >= flaggedNow.length ? list : undefined;
      }, { timeoutMs: 120_000, everyMs: 600 });
      ctx.eq('exactly the sheets of the candidates the device marked ABSENT are flagged', sortedRolls(items.map((i) => i.rollNo)), sortedRolls(flaggedNow));
      const sc = await settleScoring(w, (s) => s.sheets.flagged === flaggedNow.length && s.sheets.eligible === uploaders.length - flaggedNow.length);
      ctx.eq('scoring excludes them: flagged / eligible', [sc.sheets.flagged, sc.sheets.eligible], [flaggedNow.length, uploaders.length - flaggedNow.length]);
      ctx.eq('every eligible sheet is scored, flagged sheets do not count as scored', [sc.keyVersions[0]!.scored, sc.pendingScoring], [uploaders.length - flaggedNow.length, 0]);
      const sample = flaggedNow.slice(0, Math.min(8, flaggedNow.length));
      const views = await mapPool(sample, 8, async (r) => (await patient(() => w.staff.results.get(`${exam}/scoring/marks/${r}`))).body);
      ctx.check(
        'a flagged sheet is NOT scored as far as anybody can tell: not eligible, flagged ABSENT_CONFLICT, no raw marks, no normalised mark in any run',
        views.every((v) => v.sheet.eligible === false && v.sheet.flagReason === 'ABSENT_CONFLICT' && v.marks.length === 0 && v.rawHistory.length === 0),
        views.map((v) => ({ roll: v.rollNo, eligible: v.sheet.eligible, flag: v.sheet.flagReason, raw: v.rawHistory.length, marks: v.marks.length })),
      );
      const owners = await candidateTokensOf(w, sample.map((r) => w.byRoll.get(r)!.candidateId));
      const own = await mapPool(sample, 8, async (r) => tryReq(() => owners.get(w.byRoll.get(r)!.candidateId)!.get(`${exam}/scoring/marks/me`)));
      ctx.check('... and the candidate whose sheet is flagged is shown no marks either (404 NO_MARKS)', own.every((r) => r.status === 404 && r.body?.error?.code === 'NO_MARKS'), own.map((r) => ({ status: r.status, code: r.body?.error?.code })));
    });

    // normalisation over what is eligible NOW (flagged sheets are not part of the input)
    const e1 = uploaders.map((c) => c.rollNo).filter((r) => !flaggedNow.includes(r));
    const run1 = await ctx.step('a normalisation run over the eligible sheets (before the late attendance)', async () => {
      const req = await requestNormRun(w, { keyVersion: 1, final: false });
      const run = await waitNormRun(w, 1, { final: false, normRunId: req.body.normRunId });
      ctx.eq('it covers exactly the eligible sheets', run.eligible, e1.length);
      return run;
    });

    /* ------------------------------------------------------------ hours later: the offline centre comes back */
    await ctx.step('3 hours later the centre is back online: attendance arrives late, shuffled, duplicated and out of order', async () => {
      await advanceExamClock(ctx, 3 * 3600);
      const L = cast.L.map((c) => c.rollNo);
      const other = normal.find((c) => c.centreId !== cast.P[0]!.centreId);
      const batches: Array<[string, Planned[]]> = [
        [
          '2a',
          [
            ...rollsOf('P').map((r) => P(r, 'PRESENT', 20)),
            ...rollsOf('S').map((r) => P(r, 'ABSENT', 20)), // older than the PRESENT@40 of batch 1: stale
            ...L.map((r) => P(r, 'PRESENT', 50)), // later device time than the ABSENT@10: flips
            ...rollsOf('Y').map((r) => P(r, 'PRESENT', 60)), // arrives before the older ABSENT@15 below
            ...rollsOf('Y2').map((r) => P(r, 'ABSENT', 15)),
            P('SG26999999', 'PRESENT', 20), // a roll nobody was ever allocated
          ],
        ],
        [
          '2b',
          [
            ...rollsOf('A').map((r) => P(r, 'ABSENT', 5)), // older duplicate: stale
            ...rollsOf('R').map((r) => P(r, 'ABSENT', 10)), // the same entry again
            ...rollsOf('T').map((r) => P(r, 'PRESENT', 30)), // same device time as the ABSENT of batch 1: later arrival wins
            ...rollsOf('Z').map((r) => P(r, 'ABSENT', 15)),
            ...rollsOf('Y').map((r) => P(r, 'ABSENT', 15)), // arrives after PRESENT@60: stale
            ...rollsOf('Y2').map((r) => P(r, 'PRESENT', 60)),
            ...(other ? [P(other.rollNo, 'PRESENT', 20, cast.P[0]!.centreId)] : []), // a roll of another centre in this centre's batch
          ],
        ],
      ];
      for (const [label, planned] of batches) await sendBatch(label, planned);
      // the centre's device re-sends its whole first late batch (the upload was not acknowledged in time)
      await sendBatch('2c (re-sent 2a)', batches[0]![1].filter((p) => w.byRoll.has(p.entry.rollNo)));
    });

    await ctx.step('every entry got the verdict of the last-write-wins model', async () => {
      const bad = verdicts.filter((v) => !v.got || v.got.result !== v.expected.result || (v.expected.reason !== undefined && v.got.reason !== v.expected.reason));
      ctx.check(`${verdicts.length} verdicts (APPLIED / UPDATED / STALE / REJECTED) equal the model`, bad.length === 0, bad.slice(0, 5));
      const count = (r: string) => verdicts.filter((v) => v.got?.result === r).length;
      ctx.log(`verdicts: applied ${count('APPLIED')}, updated ${count('UPDATED')}, stale ${count('STALE')}, rejected ${count('REJECTED')}`);
      ctx.check('the late batches really contained stale, duplicate and rejected entries (the faults were injected)', count('STALE') > 0 && count('UPDATED') > 0 && count('REJECTED') >= 2, { stale: count('STALE'), updated: count('UPDATED'), rejected: count('REJECTED') });
    });

    /* ------------------------------------------------------------ the state converged */
    const flaggedAfter = rollsOf('A', 'R', 'Z');
    await ctx.step('the state converged: late PRESENT cleared the flags, late ABSENT raised one', async () => {
      const items = await until('the flags settle', async () => {
        const list = await reviewItems(w, { kind: 'ABSENT_CONFLICT', state: 'UNRESOLVED' });
        return list.length === flaggedAfter.length && sortedRolls(list.map((i) => i.rollNo)).join() === sortedRolls(flaggedAfter).join() ? list : undefined;
      }, { timeoutMs: 120_000, everyMs: 600 });
      ctx.eq('open flags: exactly A, R and Z (L, T and Y2 cleared by themselves, Y was never flagged)', sortedRolls(items.map((i) => i.rollNo)), sortedRolls(flaggedAfter));
      const cleared = (await reviewItems(w, { kind: 'ABSENT_CONFLICT', state: 'RESOLVED' })).filter((i) => (i.resolution as { auto?: boolean } | null)?.auto === true);
      ctx.eq('the cleared flags closed themselves (system), for L, T and Y2', sortedRolls(cleared.map((i) => i.rollNo)), sortedRolls(rollsOf('L', 'T', 'Y2')));

      // final attendance of every cast member, from the history of effective changes, equals the model
      const evs = await ledgerEvents<{ items: Array<{ rollNo: string; status: string }> }>(w, ['attendance.recorded']);
      const finalByRoll = new Map<string, string>();
      for (const e of evs) for (const it of e.payload.items) finalByRoll.set(it.rollNo, it.status);
      const wrong: Array<{ rollNo: string; platform?: string; model?: string }> = [];
      for (const [rollNo, m] of model.state) if (finalByRoll.get(rollNo) !== m.status) wrong.push({ rollNo, platform: finalByRoll.get(rollNo), model: m.status });
      ctx.check(`the final attendance of the ${model.state.size} recorded rolls equals last-write-wins by device time`, wrong.length === 0, wrong.slice(0, 5));

      const sc = await settleScoring(w, (s) => s.sheets.flagged === flaggedAfter.length && s.sheets.eligible === uploaders.length - flaggedAfter.length);
      ctx.eq('scoring: flagged now A, R and Z; everything else eligible and scored', [sc.sheets.flagged, sc.sheets.eligible, sc.keyVersions[0]!.scored, sc.pendingScoring], [flaggedAfter.length, uploaders.length - flaggedAfter.length, uploaders.length - flaggedAfter.length, 0]);
    });

    /* ------------------------------------------------------------ reviewers decide the two sheets that stay flagged */
    await ctx.step('a reviewer accepts the sheet of A (attendance corrected) and rejects the sheet of R (voided)', async () => {
      const reviewer = await mintToken(w, { role: 'reviewer', sub: 'reviewer-15', name: 'Reviewer 15' });
      const items = await reviewItems(w, { kind: 'ABSENT_CONFLICT', state: 'UNRESOLVED' });
      const itemOf = new Map(items.map((i) => [i.rollNo, i.id]));
      await mapPool(rollsOf('A'), 8, (r) => patient(() => reviewer.post(`${exam}/review/items/${itemOf.get(r)}/resolve`, { decision: 'ACCEPT_SHEET', note: 'candidate sat the exam (invigilator confirmed)' })));
      await mapPool(rollsOf('R'), 8, (r) => patient(() => reviewer.post(`${exam}/review/items/${itemOf.get(r)}/resolve`, { decision: 'REJECT_SHEET', note: 'no such candidate at this desk' })));
      const sc = await settleScoring(w, (s) => s.sheets.flagged === g && s.sheets.voided === g && s.sheets.eligible === uploaders.length - 2 * g);
      ctx.eq('scoring: Z is still flagged, R is voided, A joined the eligible sheets', [sc.sheets.flagged, sc.sheets.voided, sc.sheets.eligible], [g, g, uploaders.length - 2 * g]);
    });

    /* ------------------------------------------------------------ scored exactly once; flags announced once per transition */
    const e2 = uploaders.map((c) => c.rollNo).filter((r) => !rollsOf('Z', 'R').includes(r));
    await ctx.step('every eligible sheet is scored exactly once, equal to the oracle; flags were announced once per transition', async () => {
      await waitScored(w, 1, e2.length);
      const sheets = oracleSheets(w, plan, e2);
      const raw = oracleRaw(sheets, key);
      const castEligible = rollsOf('P', 'L', 'A', 'S', 'T', 'Y', 'Y2');
      const views = await mapPool(castEligible, 12, async (r) => ({ r, v: (await patient(() => w.staff.results.get(`${exam}/scoring/marks/${r}`))).body }));
      const bad = views.filter(({ r, v }) => !(v.sheet.eligible === true && v.rawHistory.length === 1 && v.rawHistory[0].keyVersion === 1 && v.rawHistory[0].rawX100 === raw.get(r)!.rawX100));
      ctx.check(`each of the ${castEligible.length} cast sheets that ended up eligible has exactly one score (key v1), equal to the oracle`, bad.length === 0, bad.slice(0, 3).map(({ r, v }) => ({ r, eligible: v.sheet.eligible, history: v.rawHistory.length })));
      const z = await patient(() => w.staff.results.get(`${exam}/scoring/marks/${cast.Z[0]!.rollNo}`));
      ctx.check(
        'Z (flagged after being scored) is out of the marks now: not eligible, flagged ABSENT_CONFLICT, no raw marks shown, and only the run from before the flag ever carried a mark of it',
        z.body.sheet.eligible === false && z.body.sheet.flagReason === 'ABSENT_CONFLICT' && z.body.rawHistory.length === 0 && z.body.marks.every((m: { normRunId: string }) => m.normRunId === run1.normRunId),
        z.body,
      );
      const rr = await patient(() => w.staff.results.get(`${exam}/scoring/marks/${cast.R[0]!.rollNo}`));
      ctx.check('R (rejected by the reviewer) is voided and has no marks, raw or normalised', rr.body.sheet.voided === true && rr.body.marks.length === 0 && rr.body.rawHistory.length === 0, rr.body.sheet);

      const flagged = await ledgerEvents<{ rollNo: string }>(w, ['sheet.flagged']);
      const clearedEv = await ledgerEvents<{ rollNo: string }>(w, ['sheet.cleared']);
      const countBy = (evs: Array<{ payload: { rollNo: string } }>) => {
        const m = new Map<string, number>();
        for (const e of evs) m.set(e.payload.rollNo, (m.get(e.payload.rollNo) ?? 0) + 1);
        return m;
      };
      const f = countBy(flagged);
      const c = countBy(clearedEv);
      const once = (rolls: string[], m: Map<string, number>) => rolls.every((r) => m.get(r) === 1);
      ctx.check('flagged was announced exactly once for L, A, R, T, Z and Y2, never for the others', once(rollsOf('L', 'A', 'R', 'T', 'Z', 'Y2'), f) && f.size === 6 * g, { distinctFlagged: f.size, expected: 6 * g });
      ctx.check('cleared was announced exactly once for L, T, Y2 and A (the reviewer), never for the others', once(rollsOf('L', 'T', 'Y2', 'A'), c) && c.size === 4 * g, { distinctCleared: c.size, expected: 4 * g });

      const reads = await ledgerEvents<{ sheetId: string }>(w, ['sheet.read']);
      ctx.eq('every sheet was announced as read exactly once', [reads.length, new Set(reads.map((x) => x.payload.sheetId)).size], [uploaders.length, uploaders.length]);

      const run2 = await (async () => {
        const req = await requestNormRun(w, { keyVersion: 1, final: false });
        return waitNormRun(w, 1, { final: false, normRunId: req.body.normRunId });
      })();
      ctx.eq('the second normalisation covers exactly the eligible sheets now', run2.eligible, e2.length);
      ctx.check('the two runs consumed different inputs (digests differ: a stale run cannot be mistaken for the current one)', !!run1.inputDigest && !!run2.inputDigest && run1.inputDigest !== run2.inputDigest, { first: run1.inputDigest, second: run2.inputDigest });
      const m2 = await marksOfRun(w, run2.normRunId);
      ctx.eq('one mark per eligible sheet, none for Z or R, none twice', [m2.marks.length, m2.duplicates, m2.marks.some((m) => rollsOf('Z', 'R').includes(m.rollNo))], [e2.length, 0, false]);
      const bad2 = diffMarks(m2.marks, raw, oracleNormalise(sheets, raw));
      ctx.check('every mark of the second run equals the oracle', bad2.length === 0, bad2.slice(0, 5));
      const m1 = await marksOfRun(w, run1.normRunId);
      const sheets1 = oracleSheets(w, plan, e1);
      const raw1 = oracleRaw(sheets1, key);
      ctx.eq('the first run covered exactly the sheets that were eligible then', [m1.marks.length, m1.marks.some((m) => flaggedNow.includes(m.rollNo))], [e1.length, false]);
      const bad1 = diffMarks(m1.marks, raw1, oracleNormalise(sheets1, raw1));
      ctx.check('... and equals the oracle for that input', bad1.length === 0, bad1.slice(0, 5));

      const s = await scanSummary(w);
      const normalPresent = normal.length + (g * 7); // P L S T Y Y2 present + A corrected by the reviewer
      ctx.eq('the attendance counts: everybody else and P, L, S, T, Y, Y2, A present; G, R, Z absent', [s.attendance.present, s.attendance.absent], [normalPresent, 3 * g]);
    });

    /* ------------------------------------------------------------ invariant 6: a flagged sheet has to be decided before anything final */
    await ctx.step('a sheet is missing and the sheet of Z is still flagged: the final key cannot be normalised for good, nor a result staged, until the sheet arrives and a person decides; then both follow', async () => {
      await finaliseKey(w, 1);
      const cov = (await scanSummary(w)).coverage;
      ctx.check('a present candidate whose sheet never arrived is noticed (nothing is lost silently)', cov.presentWithoutSheet === 1 && cov.reasons.some((r) => r.includes('have no sheet')), cov);
      const refused = await requestNormRun(w, { keyVersion: 1, final: true });
      ctx.check(
        'a FINAL normalisation is refused while a sheet is missing and sheets of absent candidates wait for a decision, and says so',
        refused.status === 409 &&
          refused.body?.error?.code === 'FINAL_NORMALISATION_REFUSED' &&
          (refused.body.reasons as string[]).some((r) => r.includes('absent')) &&
          (refused.body.reasons as string[]).some((r) => r.includes('have no sheet')),
        refused,
      );
      const closed = await stageRevision(w);
      ctx.check(
        'the publication gate is shut for the same reasons (SCANNING_INCOMPLETE: a missing sheet, the sheets of absent candidates)',
        closed.status === 409 && closed.codes.includes('SCANNING_INCOMPLETE') && closed.blockers.some((b) => b.includes('absent')) && closed.blockers.some((b) => b.includes('have no sheet')),
        closed,
      );

      // the missing sheet turns up (the hub found it): scored like any other
      const planLost = planSheets(w, [lost]);
      const [late] = await runHubJobs(w, hubBatches(w, planLost.sheets, { prefix: 'found' }).map((b) => ({ ...b, concurrency: 1 })));
      ctx.check('the hub uploads the missing sheet', late!.state === 'DONE' && late!.errors.length === 0 && late!.uploaded === 1, late);
      await waitSheetsProcessed(w, uploaders.length + 1);

      const reviewer = await mintToken(w, { role: 'reviewer', sub: 'reviewer-15z', name: 'Reviewer 15' });
      const open = await reviewItems(w, { kind: 'ABSENT_CONFLICT', state: 'UNRESOLVED' });
      ctx.eq('only the sheets of Z are waiting', sortedRolls(open.map((i) => i.rollNo)), sortedRolls(rollsOf('Z')));
      await mapPool(open, 8, (it) => patient(() => reviewer.post(`${exam}/review/items/${it.id}/resolve`, { decision: 'REJECT_SHEET', note: 'the desk confirms the candidate was absent' })));

      const sheetsF = [...oracleSheets(w, plan, e2), ...oracleSheets(w, planLost, [lost.rollNo])];
      const rawF = oracleRaw(sheetsF, key);
      const req = await until('the FINAL normalisation is accepted once scanning is complete', async () => {
        const r = await requestNormRun(w, { keyVersion: 1, final: true });
        return r.status === 202 ? r : undefined;
      }, { timeoutMs: 120_000, everyMs: 1000 });
      const fin = await waitNormRun(w, 1, { final: true, normRunId: req.body.normRunId });
      ctx.eq('it covers exactly the sheets that are eligible (Z and R are out, the found sheet is in)', fin.eligible, sheetsF.length);
      const mf = await marksOfRun(w, fin.normRunId);
      const badF = diffMarks(mf.marks, rawF, oracleNormalise(sheetsF, rawF));
      ctx.check('every final mark equals the oracle', mf.duplicates === 0 && badF.length === 0, { duplicates: mf.duplicates, bad: badF.slice(0, 5) });
      const settled = (a: GateAnswer) => a.status === 202 || !a.codes.some((c) => GATE_CODES_OF_THE_MARKS.has(c));
      const opened = await settleGate(w, settled);
      ctx.check('the gate no longer names the marks or scanning (a revision is staged for a minute nobody can see yet, and taken back)', settled(opened), opened);
    });
  },
};
