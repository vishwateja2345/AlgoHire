/**
 * Scenario 22 - exam-day check-in: a card is checked at the centre door, the candidate is marked present, and a desk that was offline converges.
 *
 * Purpose
 *   On the day an invigilator scans the QR code of an admit card (or types the roll number). The platform must say whether to admit the holder
 *   (the card is genuine AND current - invariant 8 - for THIS centre and THIS shift), must reveal nothing about the holder beyond what the
 *   printed card shows (invariant 10), and the candidate is then recorded present through the attendance API (last write wins by device time,
 *   scenario 15). Decision D21: a refusal is an answer (always 200 with a decision), never an error; the answer is never cached.
 *
 * Cast (all at ONE busiest desk = a centre and a shift; the rest of the exam is the background)
 *   A  presented by card and admitted         B  typed roll number, admitted         Z  a second, offline device sends its entries late
 *   E  uploads a new photo: the OLD card is REPLACED, the NEW one is admitted        F  withdraws: the card is WITHDRAWN, the seat leaves the roll
 *   W  never arrives while the shift runs: recorded absent when the shift is closed; one arrives late and flips to present
 *
 * Checked
 *   - every decision (ADMIT / WRONG_SHIFT / WRONG_CENTRE / REPLACED / WITHDRAWN / NOT_RECOGNISED) with exactly the fields the card shows: roll number
 *     and seat only for a candidate seated at THIS centre, never a name, photo, date of birth, phone, e-mail, accommodation or internal id;
 *   - a card and the same candidate's roll number get the same answer; a forged, cut or unknown code, an unknown roll, a roll of another centre and a
 *     withdrawn card's roll all get ONE identical answer each (nothing to enumerate); checking has no side effect on the roll;
 *   - the replaced card turns invalid as soon as the replacement is seen and never admits again; the new card admits; a withdrawn card is refused and
 *     its seat leaves the roll;
 *   - every attendance verdict equals an independent last-write-wins model fed with the same arrival order (late, duplicated, stale and rejected
 *     entries included) and the roll of the centre ends exactly where the model says; closing the shift records the rest absent, once; a
 *     later arrival with a later time flips back to present, one with an older time does not;
 *   - authorisation: a centre acts for its own centre only, a candidate, an anonymous caller and the roles that do not run a door are refused,
 *     malformed requests are 400.
 *   Then the runner checks the service invariants (every card, seat and attendance invariant of the services involved).
 *
 * Invariants covered: 8 (a replaced or withdrawn card is invalid at once, at the door too), 10 (nothing about the holder leaves the platform).
 * Scale (applicants): tiny 90 | small 300 | medium 1,500 | large 6,000 | full 20,000.
 */
import type { Scenario } from '../lib/runner';
import { candidateTokensOf, centreToken, createWorld, examNow, isoOf, patient, postAttendance, sortedRolls, tryReq } from '../lib/scanworld';
import type { AttendanceEntry, AttendanceOutcome, Cand, World } from '../lib/scanworld';
import { anonymous, cardHistory, makePhoto, mapPool, releaseCards, waitForCardInputs, waitForCards } from '../lib/world';
import { until } from '../lib/http';
import type { Http } from '../lib/http';

interface Answer {
  examId: string;
  decision: 'ADMIT' | 'WRONG_CENTRE' | 'WRONG_SHIFT' | 'REPLACED' | 'WITHDRAWN' | 'NOT_RECOGNISED';
  admit: boolean;
  message: string;
  rollNo?: string;
  seatNo?: number;
  cardVersion?: number;
  centre?: { id?: string; name: string; district: string };
  shift?: { id: number; label: string; date: string; startTime: string; endTime: string };
  reason?: string;
  invalidatedAt?: string;
}
interface Ask {
  centreId: string;
  shift?: number;
  token?: string;
  rollNo?: string;
}
interface RollCall {
  centreId: string;
  shifts: Array<{ shift: number; seats: number; present: number; absent: number; notMarked: number }>;
  rows: Array<{ rollNo: string; seatNo: number; shift: number; status: 'PRESENT' | 'ABSENT' | null; recordedAt: string | null }>;
}

/** What an answer may say. Anything else (a name, a photo, a birth date, a phone number, an id of a person) is a leak. */
const ANSWER_KEYS = new Set(['examId', 'decision', 'admit', 'message', 'rollNo', 'seatNo', 'cardVersion', 'centre', 'shift', 'reason', 'invalidatedAt']);
const CENTRE_KEYS = new Set(['id', 'name', 'district']);
const SHIFT_KEYS = new Set(['id', 'label', 'date', 'startTime', 'endTime']);

/** Last write wins by device time, ties by arrival: the documented semantics as a tiny model. */
class Model {
  private seq = 0;
  readonly state = new Map<string, { status: 'PRESENT' | 'ABSENT'; at: number; seq: number }>();
  apply(e: AttendanceEntry): 'APPLIED' | 'UPDATED' | 'STALE' {
    const next = { status: e.status, at: Date.parse(e.recordedAt), seq: ++this.seq };
    const cur = this.state.get(e.rollNo);
    if (!cur) return void this.state.set(e.rollNo, next), 'APPLIED';
    if (next.at > cur.at || (next.at === cur.at && next.seq > cur.seq)) return void this.state.set(e.rollNo, next), cur.status !== next.status ? 'APPLIED' : 'UPDATED';
    return 'STALE';
  }
}

const sample = <T>(xs: readonly T[], k: number): T[] => (xs.length <= k ? [...xs] : Array.from({ length: k }, (_, i) => xs[Math.floor((i * xs.length) / k)]!));

export const scenario22: Scenario = {
  id: 22,
  slug: 'exam-day-checkin',
  title: 'Exam-day check-in: a card is checked at the door, the candidate is marked present, and a desk that was offline converges',
  invariants: [8, 10],
  level: 'outstanding',
  async run(ctx) {
    const n = ctx.pick({ tiny: 90, small: 300, medium: 1500, large: 6000, full: 20000 });
    const w: World = await createWorld(ctx, { candidates: n });
    const exam = `/api/v1/exams/${w.examId}`;

    await ctx.step(`release the admit cards and wait until all ${n} are issued`, async () => {
      await waitForCardInputs(ctx, { expectSeated: n });
      const { runId } = await releaseCards(ctx);
      await waitForCards(ctx, { runId, expected: n });
    });

    /* ------------------------------------------------------------ the cast */
    const deskOf = new Map<string, Cand[]>();
    for (const c of w.cands) (deskOf.get(`${c.centreId}|${c.shift}`) ?? deskOf.set(`${c.centreId}|${c.shift}`, []).get(`${c.centreId}|${c.shift}`)!).push(c);
    const [deskKey, deskAll] = [...deskOf].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))[0]!;
    const [centreId, shiftText] = deskKey.split('|') as [string, string];
    const shift = Number(shiftText);
    ctx.check('the busiest desk (a centre and a shift) is big enough to play every part', deskAll.length >= 8, { centreId, shift, seated: deskAll.length });
    const people = ctx.rng.shuffle([...deskAll]);
    const E = people.shift()!;
    const F = people.shift()!;
    const q = Math.max(1, Math.floor(people.length / 5));
    const A = people.splice(0, 2 * q);
    const B = people.splice(0, q);
    const Z = people.splice(0, 2);
    const W = people; // never arrive until the shift is closed
    const elsewhere = ctx.rng.shuffle(w.cands.filter((c) => c.centreId !== centreId));
    const abroad = elsewhere.slice(0, 3);
    const otherCentre = abroad[0]!.centreId;
    ctx.log(`desk ${centreId} shift ${shift}: ${deskAll.length} seated = A ${A.length} (card), B ${B.length} (typed), Z ${Z.length} (offline device), E, F, W ${W.length}; other centre ${otherCentre}`);

    const tokens = new Map<string, { token: string; version: number }>();
    await ctx.step('read the live card of everybody who plays a part', async () => {
      await mapPool([...deskAll, ...abroad], 8, async (c) => {
        const h = await patient(() => cardHistory(ctx, c.candidateId));
        const live = h.versions.find((v) => v.status === 'ISSUED');
        if (live) tokens.set(c.rollNo, { token: live.token, version: live.version });
      });
      ctx.eq('every one of them holds exactly one issued card', tokens.size, deskAll.length + abroad.length);
    });
    const tok = (c: Cand): string => tokens.get(c.rollNo)!.token;

    const door = await centreToken(w, centreId);
    const otherDoor = await centreToken(w, otherCentre);
    const ops = w.staff.scanningOps;
    const anon = anonymous(ctx);
    const owners = await candidateTokensOf(w, [E.candidateId, F.candidateId]);

    const asked: Array<{ label: string; body: Answer; of?: Cand }> = [];
    const verify = async (who: Http, ask: Ask, label = 'check', of?: Cand): Promise<{ status: number; body: Answer }> => {
      const r = await tryReq<Answer>(() => who.post(`${exam}/checkin/verify`, ask));
      if (r.status === 200) asked.push({ label, body: r.body, of });
      return r;
    };
    const rollCall = async (who: Http = door, shiftOnly: number | undefined = shift): Promise<RollCall> =>
      (await patient(() => who.get(`${exam}/attendance/roll-call`, { query: { centreId, shift: shiftOnly } }))).body as RollCall;
    const totals = (rc: RollCall) => rc.shifts.find((s) => s.shift === shift) ?? { shift, seats: 0, present: 0, absent: 0, notMarked: 0 };
    const stripped = (a: Answer): Omit<Answer, 'examId'> => {
      const { examId: _e, ...rest } = a;
      return rest;
    };

    /* ------------------------------------------------------------ the decisions at the door */
    await ctx.step('a genuine card, by QR code and by typed roll number, is admitted with what the printed card shows', async () => {
      const both = sample([...A, ...B], 40);
      const results = await mapPool(both, 6, async (c) => {
        const byCard = await verify(door, { centreId, shift, token: tok(c) }, 'ADMIT by card', c);
        const byRoll = await verify(door, { centreId, shift, rollNo: ` ${c.rollNo.toLowerCase()} ` }, 'ADMIT by roll', c);
        return { c, byCard, byRoll };
      });
      const bad = results.filter(({ c, byCard, byRoll }) => {
        const a = byCard.body;
        return !(byCard.status === 200 && a.decision === 'ADMIT' && a.admit === true && a.rollNo === c.rollNo && a.seatNo === c.seatNo && a.cardVersion === 1 && a.centre?.id === centreId && a.shift?.id === shift && JSON.stringify(stripped(a)) === JSON.stringify(stripped(byRoll.body)));
      });
      ctx.check(`${results.length} candidates: the card and the roll number give the same ADMIT, with their own roll number, seat, centre and shift`, bad.length === 0, bad.slice(0, 3).map((r) => ({ roll: r.c.rollNo, card: r.byCard.body, typed: r.byRoll.body })));
      const side = await rollCall();
      ctx.eq('checking is not recording: nobody is marked after checking', [totals(side).present, totals(side).absent], [0, 0]);
    });

    await ctx.step('the right card at the wrong shift, and a card of another centre, are refused with no more than the card shows', async () => {
      const otherShift = shift === 1 ? 2 : 1;
      const wrongShift = await mapPool(sample([...A, ...Z], 6), 4, async (c) => ({ c, r: await verify(door, { centreId, shift: otherShift, token: tok(c) }, 'WRONG_SHIFT', c) }));
      ctx.check(
        'WRONG_SHIFT names the card’s own shift and the holder’s seat (the holder is seated here)',
        wrongShift.every(({ c, r }) => r.body.decision === 'WRONG_SHIFT' && !r.body.admit && r.body.rollNo === c.rollNo && r.body.seatNo === c.seatNo && r.body.shift?.id === shift),
        wrongShift.slice(0, 2).map((x) => x.r.body),
      );
      const wrongCentre = await mapPool(abroad, 3, async (c) => ({ c, r: await verify(door, { centreId, shift, token: tok(c) }, 'WRONG_CENTRE', c) }));
      ctx.check(
        'WRONG_CENTRE shows the centre printed on that card and NOTHING of the holder: no roll number, no seat, no card version',
        wrongCentre.every(({ r }) => r.body.decision === 'WRONG_CENTRE' && !r.body.admit && !!r.body.centre?.name && r.body.rollNo === undefined && r.body.seatNo === undefined && r.body.cardVersion === undefined),
        wrongCentre.map((x) => x.r.body),
      );
    });

    await ctx.step('a code nobody issued, a roll nobody holds, a roll of another centre: each gets one identical answer (nothing to enumerate)', async () => {
      const real = tok(A[0]!);
      const [part, sig] = real.split('.') as [string, string];
      const flip = (s: string) => s.slice(0, -1) + (s.endsWith('A') ? 'B' : 'A');
      const randomPart = (len: number) => Array.from({ length: len }, () => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'[ctx.rng.int(0, 63)]).join('');
      const codes = [`${part}.${flip(sig)}`, real.slice(0, 20), `${randomPart(part.length)}.${randomPart(sig.length)}`, 'valid-demo-token', `${flip(part)}.${sig}`];
      const code = await mapPool(codes, 3, (t) => verify(door, { centreId, shift, token: t }, 'NOT_RECOGNISED code'));
      const sameCode = code.every((r) => r.status === 200 && JSON.stringify(r.body) === JSON.stringify(code[0]!.body));
      ctx.check('a forged, cut, random, fixture or tampered code: the same NOT_RECOGNISED, no other field', sameCode && code[0]!.body.decision === 'NOT_RECOGNISED' && !code[0]!.body.admit && Object.keys(code[0]!.body).sort().join() === 'admit,decision,examId,message', code.map((r) => r.body));
      const rolls = ['SG26999999', `  ${abroad[0]!.rollNo}`, abroad[1]!.rollNo.toLowerCase(), 'NOT-A-ROLL'];
      const typed = await mapPool(rolls, 3, (r) => verify(door, { centreId, shift, rollNo: r }, 'NOT_RECOGNISED roll'));
      ctx.check(
        'an unknown roll and the roll of another centre are told apart by nobody: one NOT_RECOGNISED answer',
        typed.every((r) => r.status === 200 && JSON.stringify(r.body) === JSON.stringify(typed[0]!.body)) && typed[0]!.body.decision === 'NOT_RECOGNISED' && Object.keys(typed[0]!.body).sort().join() === 'admit,decision,examId,message',
        typed.map((r) => r.body),
      );
    });

    /* ------------------------------------------------------------ recording the candidates */
    const base = (await examNow(w)) - 6 * 3_600_000;
    const at = (min: number): string => isoOf(base + min * 60_000);
    const model = new Model();
    const verdicts: Array<{ batch: string; rollNo: string; expected: string; reason?: string; got?: { result: string; reason?: string } }> = [];
    /** one attendance request from a device of the centre, every verdict checked against the model in arrival order */
    const send = async (label: string, entries: AttendanceEntry[], from: string = centreId): Promise<AttendanceOutcome> => {
      const expected = entries.map((e): { expected: string; reason?: string } => {
        const seat = w.byRoll.get(e.rollNo);
        if (!seat) return { expected: 'REJECTED', reason: 'UNKNOWN_ROLL' };
        if (seat.centreId !== from) return { expected: 'REJECTED', reason: 'NOT_SEATED_AT_THIS_CENTRE' };
        return { expected: model.apply(e) };
      });
      const res = await postAttendance(w, from, entries);
      entries.forEach((e, i) => verdicts.push({ batch: label, rollNo: e.rollNo, ...expected[i]!, got: res.results[i] }));
      return res;
    };
    const mark = (cs: Cand[], status: 'PRESENT' | 'ABSENT', min: number): AttendanceEntry[] => cs.map((c) => ({ rollNo: c.rollNo, status, recordedAt: at(min) }));

    await ctx.step('the admitted candidates are recorded present; a second scan of the same card only refreshes the time', async () => {
      const first = await send('A at the door', mark(A, 'PRESENT', 1));
      const second = await send('B typed', mark(B, 'PRESENT', 2));
      ctx.eq('everybody admitted is a new present record', [first.applied, second.applied, first.rejected + second.rejected], [A.length, B.length, 0]);
      const again = await verify(door, { centreId, shift, token: tok(A[0]!) }, 'ADMIT by card', A[0]);
      ctx.eq('the same card scanned again is admitted again', again.body.decision, 'ADMIT');
      const twice = await send('A[0] scanned again', mark([A[0]!], 'PRESENT', 4));
      ctx.eq('... and recording it again changes nothing but the time (UPDATED)', [twice.applied, twice.updated], [0, 1]);
      const rc = await rollCall();
      ctx.eq('the roll of the desk: seats / present / absent / not marked', [totals(rc).seats, totals(rc).present, totals(rc).absent, totals(rc).notMarked], [deskAll.length, A.length + B.length, 0, deskAll.length - A.length - B.length]);
      ctx.check('the roll shows the device time of the latest record of each', rc.rows.find((r) => r.rollNo === A[0]!.rollNo)?.recordedAt === at(4) && rc.rows.find((r) => r.rollNo === A[1]!.rollNo)?.recordedAt === at(1), rc.rows.slice(0, 3));
    });

    /* ------------------------------------------------------------ invariant 8: a card that is replaced or withdrawn is invalid at once */
    const oldE = tok(E);
    const oldF = tok(F);
    await ctx.step('E uploads a new photo: the OLD card is refused as REPLACED, the NEW card is admitted, the old one never again', async () => {
      const cE = owners.get(E.candidateId)!;
      const up = await patient(() => cE.put(`${exam}/applications/me/photo`, undefined, { raw: makePhoto(`${w.examId}:E:new`), headers: { 'content-type': 'image/png' } }));
      ctx.eq('the new photo is accepted as version 2', up.body.photo?.version, 2);
      const replaced = await until('the old card is refused as REPLACED', async () => {
        const r = await verify(door, { centreId, shift, token: oldE }, 'REPLACED', E);
        return r.body?.decision === 'REPLACED' ? r.body : undefined;
      }, { timeoutMs: 120_000, everyMs: 400 });
      ctx.check('REPLACED says why, when, and (at E’s own centre) whose seat it was', replaced.reason === 'PHOTO_UPDATED' && !!replaced.invalidatedAt && replaced.admit === false && replaced.rollNo === E.rollNo && replaced.seatNo === E.seatNo, replaced);
      const away = await verify(otherDoor, { centreId: otherCentre, token: oldE }, 'REPLACED elsewhere', E);
      ctx.check('... but at ANOTHER centre the same old card shows no roll number and no seat', away.body.decision === 'WRONG_CENTRE' || (away.body.decision === 'REPLACED' && away.body.rollNo === undefined && away.body.seatNo === undefined), away.body);
      const fresh = await until('the new card is issued and admitted', async () => {
        const live = (await cardHistory(ctx, E.candidateId)).versions.find((v) => v.status === 'ISSUED');
        if (!live || live.version < 2) return undefined;
        const r = await verify(door, { centreId, shift, token: live.token }, 'ADMIT new card', E);
        return r.body.decision === 'ADMIT' ? { live, body: r.body } : undefined;
      }, { timeoutMs: 120_000, everyMs: 500 });
      ctx.check('the new card admits with its own version', fresh.body.cardVersion === fresh.live.version && fresh.body.rollNo === E.rollNo, fresh.body);
      const roll = await verify(door, { centreId, shift, rollNo: E.rollNo }, 'ADMIT by roll after replacement', E);
      ctx.eq('the roll number reaches the CURRENT card', [roll.body.decision, roll.body.cardVersion], ['ADMIT', fresh.live.version]);
      const old = await verify(door, { centreId, shift, token: oldE }, 'REPLACED again', E);
      ctx.eq('the old card is still refused after the new one was admitted', old.body.decision, 'REPLACED');
      await send('E at the door', mark([E], 'PRESENT', 7));
    });

    await ctx.step('F withdraws: the card is refused as WITHDRAWN and the seat leaves the roll', async () => {
      const cF = owners.get(F.candidateId)!;
      const r = await patient(() => cF.post(`${exam}/applications/me/withdraw`, {}));
      ctx.eq('the withdrawal is accepted', r.body.status, 'WITHDRAWN');
      const gone = await until('the card is refused as WITHDRAWN', async () => {
        const a = await verify(door, { centreId, shift, token: oldF }, 'WITHDRAWN', F);
        return a.body?.decision === 'WITHDRAWN' ? a.body : undefined;
      }, { timeoutMs: 120_000, everyMs: 400 });
      ctx.check('WITHDRAWN is not admitted and names the holder only by roll number and seat', gone.admit === false && gone.rollNo === F.rollNo && gone.seatNo === F.seatNo, gone);
      const typed = await verify(door, { centreId, shift, rollNo: F.rollNo }, 'NOT_RECOGNISED roll (withdrawn)', F);
      const unknown = await verify(door, { centreId, shift, rollNo: 'SG26999999' });
      ctx.check('the roll number of a withdrawn candidate is answered exactly like an unknown roll', JSON.stringify(typed.body) === JSON.stringify(unknown.body), { typed: typed.body, unknown: unknown.body });
      const rc = await until('the seat has left the roll', async () => {
        const c = await rollCall();
        return c.rows.some((x) => x.rollNo === F.rollNo) ? undefined : c;
      }, { timeoutMs: 120_000, everyMs: 500 });
      ctx.eq('the roll lost one seat', totals(rc).seats, deskAll.length - 1);
    });

    /* ------------------------------------------------------------ a second device of the centre was offline: its entries arrive late, duplicated, stale */
    await ctx.step('an offline device sends its entries late, out of order, duplicated, for a roll of another centre and for a roll nobody holds', async () => {
      const [z0, z1] = [Z[0]!, Z[1]!];
      const batches: Array<[string, AttendanceEntry[]]> = [
        [
          'late 1',
          [
            { rollNo: z0.rollNo, status: 'ABSENT', recordedAt: at(2) }, // the device first thought z0 absent
            { rollNo: z1.rollNo, status: 'PRESENT', recordedAt: at(9) },
            { rollNo: A[1]!.rollNo, status: 'ABSENT', recordedAt: at(0) }, // older than the PRESENT@1 recorded at the door: stale
            { rollNo: abroad[0]!.rollNo, status: 'PRESENT', recordedAt: at(5) }, // not this centre's roll
            { rollNo: 'SG26999999', status: 'PRESENT', recordedAt: at(5) }, // nobody's roll
          ],
        ],
        [
          'late 2',
          [
            { rollNo: z0.rollNo, status: 'PRESENT', recordedAt: at(8) }, // later device time: flips
            { rollNo: z1.rollNo, status: 'ABSENT', recordedAt: at(3) }, // older than PRESENT@9: stale
            { rollNo: A[0]!.rollNo, status: 'PRESENT', recordedAt: at(4) }, // the same entry the door already sent: refreshes the time
          ],
        ],
        ['late 3 (re-sent)', [{ rollNo: z1.rollNo, status: 'PRESENT', recordedAt: at(9) }]],
      ];
      for (const [label, entries] of batches) await send(label, entries);
      const bad = verdicts.filter((v) => !v.got || v.got.result !== v.expected || (v.reason !== undefined && v.got.reason !== v.reason));
      ctx.check(`${verdicts.length} attendance verdicts so far equal the last-write-wins model`, bad.length === 0, bad.slice(0, 5));
      const count = (r: string) => verdicts.filter((v) => v.got?.result === r).length;
      ctx.check('the faults really were injected: stale, refreshed and rejected entries', count('STALE') >= 2 && count('UPDATED') >= 2 && count('REJECTED') >= 2, { stale: count('STALE'), updated: count('UPDATED'), rejected: count('REJECTED') });
      const rc = await rollCall();
      const byRoll = new Map(rc.rows.map((r) => [r.rollNo, r]));
      const wrong = deskAll.filter((c) => c !== F).filter((c) => {
        const m = model.state.get(c.rollNo);
        const row = byRoll.get(c.rollNo);
        return (row?.status ?? null) !== (m?.status ?? null) || (m ? row?.recordedAt !== new Date(m.at).toISOString() : row?.recordedAt !== null);
      });
      ctx.check('every seat of the roll is where the model says (status and device time)', wrong.length === 0 && byRoll.size === deskAll.length - 1, wrong.slice(0, 4).map((c) => ({ roll: c.rollNo, row: byRoll.get(c.rollNo), model: model.state.get(c.rollNo) })));
    });

    /* ------------------------------------------------------------ the shift is over */
    const closeAt = 40;
    await ctx.step('closing the shift records everyone not checked in as absent, once; a later arrival flips to present, an older one does not', async () => {
      const before = await rollCall();
      const waiting = before.rows.filter((r) => r.status === null).map((r) => r.rollNo);
      ctx.eq('exactly W is still waiting', sortedRolls(waiting), sortedRolls(W.map((c) => c.rollNo)));
      const closing: AttendanceEntry[] = waiting.map((rollNo) => ({ rollNo, status: 'ABSENT', recordedAt: at(closeAt) }));
      const done = await send('close the shift', closing);
      ctx.eq('every waiting seat became an absent record', [done.applied, done.rejected], [closing.length, 0]);
      const again = await send('close the shift again', closing);
      ctx.eq('closing it again changes nothing (UPDATED, never a second record)', [again.applied, again.updated, again.stale], [0, closing.length, 0]);
      const after = await rollCall();
      ctx.eq('nobody is waiting; the present stay present', [totals(after).notMarked, totals(after).absent, totals(after).present], [0, W.length, totals(before).present]);

      const late = W[0]!;
      const admitted = await verify(door, { centreId, shift, token: tok(late) }, 'ADMIT late', late);
      ctx.eq('a latecomer’s card is still admitted after the shift was closed', admitted.body.decision, 'ADMIT');
      const flip = await send('latecomer', mark([late], 'PRESENT', closeAt + 12));
      ctx.eq('... and the later device time flips ABSENT to PRESENT', flip.applied, 1);
      if (W.length > 1) {
        const slow = await send('slow device', mark([W[1]!], 'PRESENT', closeAt - 5));
        ctx.eq('an arrival timed BEFORE the close does not undo it (STALE)', slow.stale, 1);
      }
      const last = await rollCall();
      ctx.eq('the closing roll: present / absent / not marked', [totals(last).present, totals(last).absent, totals(last).notMarked], [totals(before).present + 1, W.length - 1, 0]);
      const bad = verdicts.filter((v) => !v.got || v.got.result !== v.expected || (v.reason !== undefined && v.got.reason !== v.reason));
      ctx.check(`all ${verdicts.length} attendance verdicts of the day equal the model`, bad.length === 0, bad.slice(0, 5));
      const byRoll = new Map(last.rows.map((r) => [r.rollNo, r]));
      const off = deskAll.filter((c) => c !== F).filter((c) => (byRoll.get(c.rollNo)?.status ?? null) !== (model.state.get(c.rollNo)?.status ?? null));
      ctx.check('the final roll equals the model, seat by seat', off.length === 0, off.slice(0, 4).map((c) => c.rollNo));
    });

    /* ------------------------------------------------------------ privacy and authorisation */
    await ctx.step('every answer carries only what the card shows; checking never changed the roll', async () => {
      const leaks: unknown[] = [];
      for (const a of asked) {
        const { message: _m, reason: _r, ...rest } = a.body; // the sentence and the reason code are ours to word; everything else is data
        const text = JSON.stringify(rest);
        const centreOk = !a.body.centre || Object.keys(a.body.centre).every((k) => CENTRE_KEYS.has(k));
        const shiftOk = !a.body.shift || Object.keys(a.body.shift).every((k) => SHIFT_KEYS.has(k));
        const holder = !!a.of && JSON.stringify(a.body).includes(a.of.candidateId);
        if (!Object.keys(a.body).every((k) => ANSWER_KEYS.has(k)) || !centreOk || !shiftOk || holder || /dob|birth|phone|e-?mail|photo|accommodation|scribe|wheelchair|@/i.test(text)) leaks.push({ label: a.label, body: a.body });
      }
      ctx.check(`${asked.length} answers: only the fields of the card (roll number and seat only for a candidate seated here), no person data`, leaks.length === 0, leaks.slice(0, 3));
      const noRoll = asked.filter((a) => a.body.decision === 'NOT_RECOGNISED' || a.body.decision === 'WRONG_CENTRE');
      ctx.check('NOT_RECOGNISED and WRONG_CENTRE never carry a roll number or a seat', noRoll.every((a) => a.body.rollNo === undefined && a.body.seatNo === undefined), noRoll.slice(0, 2).map((a) => a.body));
      const before = totals(await rollCall());
      await mapPool(sample(deskAll, 30), 6, (c) => verify(door, { centreId, shift, rollNo: c.rollNo }, 'again'));
      ctx.eq('thirty more checks changed nothing on the roll', totals(await rollCall()), before);
    });

    await ctx.step('who may use the door: a centre its own, staff who run it, nobody else; malformed requests are refused', async () => {
      const cE = owners.get(E.candidateId)!;
      const ok = { centreId, shift, rollNo: A[0]!.rollNo };
      const status = async (r: Promise<{ status: number; body: any }>): Promise<number> => (await r).status;
      const table: Array<[string, number, number]> = [
        ['own centre: verify', 200, await status(tryReq(() => door.post(`${exam}/checkin/verify`, ok)))],
        ['own centre: centre facts', 200, await status(tryReq(() => door.get(`${exam}/checkin/centre/${centreId}`)))],
        ['own centre: roll call', 200, await status(tryReq(() => door.get(`${exam}/attendance/roll-call`, { query: { centreId } })))],
        ['another centre: verify', 403, await status(tryReq(() => otherDoor.post(`${exam}/checkin/verify`, ok)))],
        ['another centre: centre facts', 403, await status(tryReq(() => otherDoor.get(`${exam}/checkin/centre/${centreId}`)))],
        ['another centre: roll call', 403, await status(tryReq(() => otherDoor.get(`${exam}/attendance/roll-call`, { query: { centreId } })))],
        ['another centre: attendance for this one', 403, await status(tryReq(() => otherDoor.post(`${exam}/attendance`, { centreId, entries: mark([A[0]!], 'ABSENT', 99) })))],
        ['scanning operations: verify', 200, await status(tryReq(() => ops.post(`${exam}/checkin/verify`, ok)))],
        ['scanning operations: roll call', 200, await status(tryReq(() => ops.get(`${exam}/attendance/roll-call`, { query: { centreId } })))],
        ['administrator: verify', 200, await status(tryReq(() => w.staff.admin.post(`${exam}/checkin/verify`, ok)))],
        ['reviewer: roll call', 200, await status(tryReq(() => w.staff.reviewer.get(`${exam}/attendance/roll-call`, { query: { centreId } })))],
        ['reviewer: verify', 403, await status(tryReq(() => w.staff.reviewer.post(`${exam}/checkin/verify`, ok)))],
        ['helpdesk: verify', 403, await status(tryReq(() => w.staff.helpdesk.post(`${exam}/checkin/verify`, ok)))],
        ['helpdesk: roll call', 403, await status(tryReq(() => w.staff.helpdesk.get(`${exam}/attendance/roll-call`, { query: { centreId } })))],
        ['a candidate: verify', 403, await status(tryReq(() => cE.post(`${exam}/checkin/verify`, ok)))],
        ['a candidate: roll call', 403, await status(tryReq(() => cE.get(`${exam}/attendance/roll-call`, { query: { centreId } })))],
        ['nobody signed in: verify', 401, await status(tryReq(() => anon.post(`${exam}/checkin/verify`, ok)))],
        ['nobody signed in: roll call', 401, await status(tryReq(() => anon.get(`${exam}/attendance/roll-call`, { query: { centreId } })))],
        ['a centre nobody knows', 404, await status(tryReq(() => ops.get(`${exam}/checkin/centre/C-99999`)))],
      ];
      const off = table.filter(([, want, got]) => want !== got);
      ctx.check(`${table.length} calls: each role gets the answer its role is due`, off.length === 0, off.map(([what, want, got]) => ({ what, want, got })));
      const malformed: Array<[string, unknown]> = [
        ['neither a card nor a roll number', { centreId }],
        ['both a card and a roll number', { centreId, token: tok(A[0]!), rollNo: A[0]!.rollNo }],
        ['an unknown field', { centreId, rollNo: A[0]!.rollNo, candidateId: A[0]!.candidateId }],
        ['a shift that does not exist', { centreId, shift: 0, rollNo: A[0]!.rollNo }],
        ['a code far too long', { centreId, token: 'x'.repeat(500) }],
        ['no centre', { rollNo: A[0]!.rollNo }],
      ];
      const refused = await mapPool(malformed, 3, async ([what, body]) => ({ what, status: (await tryReq(() => ops.post(`${exam}/checkin/verify`, body))).status }));
      ctx.check('malformed requests are 400', refused.every((r) => r.status === 400), refused);
    });
  },
};
