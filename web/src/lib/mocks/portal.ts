/* Candidate-side endpoints: application, payments, admit card, key + objections, inbox, answer sheet. */
import { ANY, DAY, HOUR, MIN, accepted, blobReply, bad, conflict, created, err, hex, iso, mockNow, notFound, pickFrom, reg, rng, scn, uuidFrom } from './core';
import { sheetSvg, pdfBlob, photoSvg, svgBlob } from './assets';
import { CARD, W, advance, atLeast, cardPosition, daysAgo, hoursAgo, newIntent, setStage } from './state';
import type { Intent, ObjectionRow, Profile } from './state';
import { ME, MY_CENTRE_ID, SHIFT_DEFS, T0, centres } from './world';
import { DISTRICTS } from '../reference';
import { cardToken, gate, resultDocFor } from './public';
import { DEFAULT_EXAM, rollNo as mkRoll } from './world';

const CAND = ['candidate'] as const;
const examOf = () => DEFAULT_EXAM;

/* ------------------------------------------------------------------ application */
function appView() {
  advance();
  if (W.stage === 'new') throw notFound('you have not started an application for this exam');
  const submitted = atLeast('submitted');
  const complete = atLeast('paid');
  return {
    examId: examOf().id,
    candidateId: ME.candidateId,
    rollNo: submitted ? W.rollNo : null,
    status: !submitted ? 'DRAFT' : complete ? 'COMPLETE' : 'SUBMITTED',
    profile: W.profile,
    feeStatus: complete ? (W.profile?.waiverClaim ? 'WAIVED' : 'PAID') : 'PENDING',
    submittedAt: submitted ? new Date(W.submittedAt ?? T0).toISOString() : null,
    completedAt: complete ? daysAgo(20) : null,
    photo: W.photoVersion ? { version: W.photoVersion, key: `photos/${examOf().id}/${ME.candidateId}/v${W.photoVersion}.png` } : null,
    applicationClosesAt: examOf().applicationClosesAt,
  };
}
reg('GET', '/api/v1/exams/:examId/applications/me', CAND, () => appView());

function validateProfile(p: Partial<Profile>): Array<{ path: string; message: string }> {
  const e: Array<{ path: string; message: string }> = [];
  if (!p.name || p.name.trim().length < 3) e.push({ path: 'name', message: 'name is required' });
  if (!p.dob || !/^\d{4}-\d{2}-\d{2}$/.test(p.dob)) e.push({ path: 'dob', message: 'date of birth is required (YYYY-MM-DD)' });
  if (!p.phone || !/^\+91\d{10}$/.test(p.phone)) e.push({ path: 'phone', message: 'phone must be +91 followed by 10 digits' });
  if (!p.email || !/^\S+@\S+\.\S+$/.test(p.email)) e.push({ path: 'email', message: 'email is not valid' });
  if (!p.category) e.push({ path: 'category', message: 'category is required' });
  const prefs = p.districtPrefs ?? [];
  if (prefs.length < 1 || prefs.length > 3 || new Set(prefs).size !== prefs.length) e.push({ path: 'districtPrefs', message: '1 to 3 distinct districts' });
  return e;
}

reg('PUT', '/api/v1/exams/:examId/applications/me', CAND, (c) => {
  advance();
  if (atLeast('submitted')) throw conflict('ALREADY_SUBMITTED', 'This application was submitted; only the photograph can be changed now.');
  if (Date.parse(examOf().applicationClosesAt) < mockNow()) throw conflict('WINDOW_CLOSED', 'The application window has closed.');
  const p = c.body as Profile;
  const issues = validateProfile({ ...p, name: p.name || undefined });
  const hard = issues.filter((i) => i.path !== 'name' || p.name);
  if (hard.some((i) => ['dob', 'phone', 'email'].includes(i.path) && (p as any)[i.path])) throw bad('The profile has errors', hard);
  W.profile = { ...(W.profile ?? ({} as Profile)), ...p, needs: { groundFloor: !!p.needs?.groundFloor, scribe: !!p.needs?.scribe }, waiverClaim: p.waiverClaim ?? null };
  if (W.stage === 'new') setStage('draft', true);
  return appView();
});

reg('PUT', '/api/v1/exams/:examId/applications/me/photo', CAND, (c) => {
  advance();
  const raw = c.raw as Blob | ArrayBuffer | undefined;
  const size = raw instanceof Blob ? raw.size : (raw?.byteLength ?? 0);
  const type = (c.headers['content-type'] ?? (raw instanceof Blob ? raw.type : '')).toLowerCase();
  if (!size) throw bad('empty body');
  if (size > 1_048_576) throw err(413, 'PAYLOAD_TOO_LARGE', 'The photograph must be 1 MB or smaller.');
  if (!/image\/(png|jpeg)/.test(type)) throw err(415, 'UNSUPPORTED_MEDIA', 'The photograph must be a PNG or JPEG image.');
  W.photoVersion += 1;
  W.photoSeed = `meghana-${W.photoVersion}`;
  // a new photograph after a card exists: the card is replaced and regenerated
  if (atLeast('queued') && W.stage !== 'replaced') setStage('replaced', true);
  return { photo: { key: `photos/${examOf().id}/${ME.candidateId}/v${W.photoVersion}.png`, version: W.photoVersion, sha256: hex(rng(`p${W.photoVersion}`), 64) } };
});

reg('GET', '/api/v1/exams/:examId/applications/me/photo', CAND, () => {
  if (!W.photoVersion) throw notFound('no photograph yet');
  return blobReply(svgBlob(photoSvg(W.photoSeed)));
});

reg('POST', '/api/v1/exams/:examId/applications/me/submit', CAND, () => {
  advance();
  if (!atLeast('submitted')) {
    if (!W.profile) throw bad('Save your application first.');
    const issues = validateProfile(W.profile);
    if (issues.length) throw bad('The application is incomplete', issues);
    if (!W.photoVersion) throw bad('A photograph is required before you can submit.', [{ path: 'photo', message: 'upload a photograph' }]);
    W.rollNo = W.signedUpAs ? mkRoll(900_001 + (W.orderSeq % 50)) : ME.rollNo;
    setStage('submitted', true);
    W.rollNo = W.signedUpAs ? mkRoll(900_001 + (W.orderSeq % 50)) : ME.rollNo;
  }
  return { rollNo: W.rollNo, status: atLeast('paid') ? 'COMPLETE' : 'SUBMITTED', feeDue: { amountPaise: W.profile?.waiverClaim ? 0 : examOf().feePaise } };
});

/* ------------------------------------------------------------------ payments */
const intentView = (i: Intent) => ({ id: i.id, purpose: i.purpose, refId: i.refId, status: i.status, amountPaise: i.amountPaise, orderId: i.orderId, checkoutUrl: i.orderId ? `https://bank.sim.invalid/checkout/${i.orderId}` : null, createdAt: i.createdAt, updatedAt: i.updatedAt });

function paymentsView() {
  advance();
  const intents = [...W.intents];
  const ledger = [...W.ledger];
  if (scn.keys === 'final' && atLeast('ready')) {
    intents.push({ id: 'int_obj_seed', purpose: 'OBJECTION_FEE', refId: 'b_seed1', status: 'CAPTURED', amountPaise: 20_000, orderId: null, createdAt: daysAgo(8), updatedAt: daysAgo(8) });
    ledger.push({ id: 'led_obj_c', kind: 'CHARGE', amountPaise: 20_000, ref: 'charge:int_obj_seed', intentId: 'int_obj_seed', createdAt: daysAgo(8) });
    ledger.push({ id: 'led_obj_r', kind: 'REFUND', amountPaise: -10_000, ref: 'refund:objection:o_seed_41', intentId: 'int_obj_seed', createdAt: daysAgo(5) });
  }
  const due = atLeast('submitted') && !W.intents.some((i) => ['CAPTURED', 'WAIVED'].includes(i.status) && i.purpose === 'EXAM_FEE');
  return {
    intents: intents.map(intentView),
    ledger: ledger.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    obligations: due ? [{ purpose: 'EXAM_FEE', amountPaise: W.profile?.waiverClaim ? 0 : examOf().feePaise, status: 'DUE' }] : [],
  };
}
reg('GET', '/api/v1/exams/:examId/payments/me', CAND, () => paymentsView());

function needKey(c: { headers: Record<string, string> }): void {
  const k = Object.entries(c.headers).find(([n]) => n.toLowerCase() === 'idempotency-key')?.[1];
  if (!k) throw err(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required for this endpoint');
}

reg('POST', '/api/v1/exams/:examId/payments/fee', CAND, (c) => {
  needKey(c);
  advance();
  if (!atLeast('submitted')) throw err(404, 'NO_OBLIGATION', 'There is nothing to pay yet: submit your application first.');
  const cur = W.intents.find((i) => i.purpose === 'EXAM_FEE' && ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED'].includes(i.status));
  if (cur) return { intent: intentView(cur) };
  if (W.profile?.waiverClaim) {
    const it = newIntent({ purpose: 'EXAM_FEE', amountPaise: 0, status: 'WAIVED' });
    W.intents.push(it);
    W.ledger.push({ id: `led_${it.id}`, kind: 'WAIVER', amountPaise: 0, ref: `waiver:${ME.candidateId.slice(0, 8)}`, intentId: it.id, createdAt: iso() });
    setStage('paid', true);
    return { intent: intentView(it) };
  }
  if (scn.slowBank) {
    const it = newIntent({ purpose: 'EXAM_FEE', amountPaise: examOf().feePaise, status: 'PENDING', resolveAt: Date.now() + 14_000 });
    W.intents.push(it);
    return accepted({ intent: intentView(it), message: 'payment pending verification' });
  }
  const it = newIntent({ purpose: 'EXAM_FEE', amountPaise: examOf().feePaise, status: 'CREATED' });
  W.intents.push(it);
  return created({ intent: intentView(it) });
});

reg('POST', '/api/v1/exams/:examId/payments/objection-fee', CAND, (c) => {
  needKey(c);
  const batchId = String((c.body as { batchId?: string }).batchId ?? '');
  const rows = W.objections.filter((o) => o.batchId === batchId);
  if (!rows.length) throw err(404, 'NO_OBLIGATION', 'No objection batch with that id.');
  const cur = W.intents.find((i) => i.purpose === 'OBJECTION_FEE' && i.refId === batchId && ['CREATED', 'PENDING', 'CAPTURED'].includes(i.status));
  if (cur) return { intent: intentView(cur) };
  const it = newIntent({ purpose: 'OBJECTION_FEE', refId: batchId, amountPaise: rows.length * examOf().objectionFeePaise, status: 'CREATED' });
  W.intents.push(it);
  return created({ intent: intentView(it) });
});

/* the simulated bank (public in demo mode) */
const orderOf = (id: string) => W.intents.find((i) => i.orderId === id);
reg('GET', '/api/v1/demo/pay/:orderId', 'public', (c) => {
  const it = orderOf(c.params.orderId!);
  if (!it) throw notFound('The bank has no such order.');
  return { orderId: it.orderId, status: it.status === 'CAPTURED' ? 'CAPTURED' : it.status === 'FAILED' ? 'FAILED' : 'CREATED', amountPaise: it.amountPaise, capturedAmountPaise: it.status === 'CAPTURED' ? it.amountPaise : 0, receipt: it.id, examId: examOf().id, captures: it.status === 'CAPTURED' ? 1 : 0 };
});
reg('POST', '/api/v1/demo/pay/:orderId', 'public', (c) => {
  const it = orderOf(c.params.orderId!);
  if (!it) throw notFound('The bank has no such order.');
  const outcome = (c.body as { outcome?: string }).outcome === 'fail' ? 'fail' : 'success';
  if (it.status === 'CAPTURED') return { orderId: it.orderId, status: 'CAPTURED' };
  if (outcome === 'fail') {
    it.status = 'FAILED';
    it.updatedAt = iso();
    return { orderId: it.orderId, status: 'FAILED' };
  }
  // the bank captures; our side confirms by status query a moment later
  window.setTimeout(() => {
    it.status = 'CAPTURED';
    it.updatedAt = iso();
    W.ledger.push({ id: `led_${it.id}`, kind: 'CHARGE', amountPaise: it.amountPaise, ref: `charge:${it.id}`, intentId: it.id, createdAt: it.updatedAt });
    if (it.purpose === 'EXAM_FEE') setStage('paid', true);
    else
      W.objections.filter((o) => o.batchId === it.refId).forEach((o) => {
        o.status = 'FILED';
      });
  }, 2500);
  return { orderId: it.orderId, status: 'CAPTURED' };
});

/* ------------------------------------------------------------------ admit card (status comes from the read model) */
export function mySeat() {
  const ce = centres()[W.centreIdx % 3 === 0 ? 0 : (W.centreIdx % 3) + 1]!;
  const sh = SHIFT_DEFS[ME.shift - 1]!;
  return { centre: { id: ce.centreId, name: ce.name, district: ce.district, address: ce.address }, shift: { ...sh }, seatNo: 214 + W.centreIdx * 17, accommodations: { groundFloor: !!W.profile?.needs.groundFloor, scribe: !!W.profile?.needs.scribe } };
}

reg('GET', '/api/v1/exams/:examId/cards/me/status', CAND, () => {
  advance();
  const s = W.stage;
  if (!atLeast('seated') || s === 'seated') return { state: 'NOT_RELEASED' };
  if (s === 'queued' || s === 'generating') {
    const p = cardPosition();
    return { state: s === 'queued' ? 'QUEUED' : 'GENERATING', position: { ordinal: CARD.ordinal, aheadOfYou: p.ahead, runDone: p.runDone, runTotal: CARD.total, etaSeconds: p.eta, ratePerSec: p.rate } };
  }
  if (s === 'replaced') return { state: 'REPLACED', version: W.cardVersion };
  return { state: 'READY', version: W.cardVersion, token: cardToken(W.cardVersion), downloadUrl: `/api/v1/exams/${examOf().id}/cards/me/download`, ...mySeat(), issuedAt: hoursAgo(W.cardVersion > 1 ? 5 : 52) };
});

reg('GET', '/api/v1/exams/:examId/cards/me/download', CAND, () => {
  advance();
  if (W.stage !== 'ready') throw conflict('CARD_NOT_READY', 'Your admit card is not ready yet.', { state: 'QUEUED' });
  const s = mySeat();
  return blobReply(
    pdfBlob('ADMIT CARD  -  CRE 2026', [`Roll number: ${W.rollNo ?? ME.rollNo}`, `Candidate: ${ME.name}`, `Centre: ${s.centre.name}`, `Shift: ${s.shift.label}  ${s.shift.date}  ${s.shift.startTime}-${s.shift.endTime}`, `Seat: ${s.seatNo}`, `Card version: ${W.cardVersion}`, 'Verify: scan the QR on the printed card.', '(mock data, generated in the browser)']),
    `admit-card-${W.rollNo ?? ME.rollNo}-v${W.cardVersion}.pdf`,
  );
});

/* ------------------------------------------------------------------ answer keys & objections */
export function keyAnswers(version: number, shift: number): string[] {
  const r = rng(`key:${shift}`);
  const out = Array.from({ length: 150 }, () => (r() < 0.035 ? pickFrom(r, ['AB', 'AC', 'BD']) : pickFrom(r, ['A', 'B', 'C', 'D'])));
  if (shift === 2) {
    out[16] = 'B';
    out[40] = 'B';
    out[87] = 'D';
    out[102] = 'A';
  }
  if (version >= 2) {
    if (shift === 1) out[8] = 'C';
    if (shift === 2) out[40] = 'D';
    if (shift === 3) out[119] = '!';
  }
  if (version >= 3 && shift === 2) {
    out[16] = 'C';
    out[87] = '!';
    out[102] = 'AC';
  }
  return out;
}

function keyVersions() {
  if (scn.keys === 'none') return [];
  const v: Array<Record<string, unknown>> = [
    { version: 1, status: 'PROVISIONAL', basedOn: null, reason: 'Provisional key published after the examination.', publishedAt: iso(T0 - 9 * DAY), finalisedAt: null, objectionDeadline: iso(scn.keys === 'provisional' ? W.keyDeadline : T0 - 6 * DAY) },
  ];
  if (scn.keys === 'final') v.push({ version: 2, status: 'REVISED', basedOn: 1, reason: 'Revised after 12,406 objections: 3 answers changed and 1 question dropped.', publishedAt: iso(T0 - 6 * DAY), finalisedAt: iso(T0 - 5 * DAY), objectionDeadline: null });
  if (scn.results === 'corrected') v.push({ version: 3, status: 'REVISED', basedOn: 2, reason: 'Correction after expert review of shift 2 (Q17, Q88, Q103).', publishedAt: iso(T0 - 3 * HOUR), finalisedAt: iso(T0 - 150 * MIN), objectionDeadline: null });
  return v;
}
reg('GET', '/api/v1/exams/:examId/keys/versions', ANY, () => ({ versions: keyVersions() }));
reg('GET', '/api/v1/exams/:examId/keys/versions/:v', ANY, (c) => {
  const n = Number(c.params.v);
  const meta = keyVersions().find((x) => x.version === n);
  if (!meta) throw notFound('no such key version');
  return { ...meta, shifts: Object.fromEntries([1, 2, 3].map((s) => [String(s), keyAnswers(n, s)])) };
});

reg('POST', '/api/v1/exams/:examId/objections', CAND, (c) => {
  advance();
  if (!atLeast('seated')) throw conflict('NO_SEAT', 'Your shift is known once a seat is allotted; objections are filed against your own paper.');
  if (scn.keys !== 'provisional') throw conflict('OBJECTION_WINDOW_CLOSED', scn.keys === 'none' ? 'No provisional key has been published yet.' : 'The objection window has closed.');
  const qs = (c.body as { questions?: Array<{ q: number; claimed: string; reason: string }> }).questions ?? [];
  if (!qs.length) throw bad('Pick at least one question.');
  const have = new Set(W.objections.map((o) => o.q));
  for (const q of qs) {
    if (!(q.q >= 1 && q.q <= 150)) throw bad(`Question ${q.q} is outside 1–150.`);
    if (!/^[A-D]$/.test(q.claimed)) throw bad(`Q${q.q}: claimed answer must be A, B, C or D.`);
    if (!q.reason || q.reason.trim().length < 5) throw bad(`Q${q.q}: give a reason.`);
    if (have.has(q.q)) throw conflict('ALREADY_OBJECTED', `You have already objected to Q${q.q}.`, { q: q.q });
  }
  const batchId = `b_${hex(rng(`batch:${W.objections.length}:${qs.map((x) => x.q).join(',')}`), 10)}`;
  qs.forEach((q) =>
    W.objections.push({ objectionId: `o_${hex(rng(`${batchId}:${q.q}`), 8)}`, batchId, shift: ME.shift, q: q.q, claimed: q.claimed, reason: q.reason.trim(), status: 'AWAITING_PAYMENT', filedAgainstVersion: 1, createdAt: iso() } as ObjectionRow),
  );
  return created({ batchId, amountPaise: qs.length * examOf().objectionFeePaise, next: `pay via POST /api/v1/exams/${examOf().id}/payments/objection-fee {batchId}` });
});

function seededObjections(): ObjectionRow[] {
  if (scn.keys !== 'final') return [];
  return [
    { objectionId: 'o_seed_41', batchId: 'b_seed1', shift: 2, q: 41, claimed: 'D', reason: 'Option B is wrong: the 1996 amendment applies, so D.', status: 'UPHELD', filedAgainstVersion: 1, decidedInVersion: 2, note: 'Q41 key changed from B to D in version 2.', refundPaise: 10_000, createdAt: daysAgo(8) },
    { objectionId: 'o_seed_64', batchId: 'b_seed1', shift: 2, q: 64, claimed: 'A', reason: 'The passage supports A.', status: 'REJECTED', filedAgainstVersion: 1, decidedInVersion: 2, note: 'Q64 key unchanged in version 2.', refundPaise: 0, createdAt: daysAgo(8) },
  ];
}
reg('GET', '/api/v1/exams/:examId/objections/me', CAND, () => {
  advance();
  const all = [...W.objections, ...seededObjections()].sort((a, b) => a.q - b.q);
  const batchIds = [...new Set(all.map((o) => o.batchId))];
  return {
    objections: all,
    batches: batchIds.map((b) => {
      const rows = all.filter((o) => o.batchId === b);
      const paid = rows.every((r) => r.status !== 'AWAITING_PAYMENT');
      return { batchId: b, status: paid ? 'PAID' : 'AWAITING_PAYMENT', amountPaise: rows.length * examOf().objectionFeePaise, questions: rows.map((r) => r.q), createdAt: rows[0]!.createdAt };
    }),
  };
});

/* ------------------------------------------------------------------ inbox, sheet image, marks trace */
reg('GET', '/api/v1/exams/:examId/notifications/me', CAND, () => {
  advance();
  const out: Array<Record<string, unknown>> = [];
  const g = gate();
  if (g.state === 'LIVE') {
    const d = resultDocFor(ME.rollNo, ME.name, true);
    out.push({ id: 'n_res', kind: g.revision === 2 ? 'RESULT_REVISED' : 'RESULT', title: g.revision === 2 ? 'Your result was revised' : 'Your result is published', text: g.revision === 2 ? `Revision 2 is live: normalised marks ${(d.marks.normalisedX100 / 100).toFixed(2)}, rank ${d.rank.toLocaleString('en-IN')}. Reason: key correction. Details: /results` : `Normalised marks ${(d.marks.normalisedX100 / 100).toFixed(2)}, rank ${d.rank.toLocaleString('en-IN')}. Details: /results`, createdAt: g.publishedAt, channels: [{ channel: 'SMS', state: 'NO_RECEIPT' }, { channel: 'WHATSAPP', state: 'DELIVERED' }] });
  }
  if (scn.keys === 'final' && atLeast('ready')) out.push({ id: 'n_ref', kind: 'REFUND_ISSUED', title: 'Refund issued', text: '₹100 was refunded to your payment method: your objection to Q41 was upheld.', createdAt: daysAgo(5), channels: [{ channel: 'SMS', state: 'DELIVERED' }] });
  if (W.cardVersion > 1 && atLeast('ready')) out.push({ id: 'n_card', kind: 'CARD_REISSUED', title: 'Your admit card was reissued', text: 'Your seat or photograph changed, so version 2 of your admit card replaces the earlier one. The earlier card no longer verifies. Download the new card from your account.', createdAt: hoursAgo(5), channels: [{ channel: 'SMS', state: 'DELIVERED' }] });
  return { notifications: out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))) };
});

export function myAnswers(): string {
  const r = rng('myanswers');
  const key = keyAnswers(2, 2);
  return key.map((k) => (r() < 0.12 ? '-' : r() < 0.2 ? pickFrom(r, ['A', 'B', 'C', 'D']) : k[0]!)).join('');
}
reg('GET', '/api/v1/exams/:examId/sheets/:rollNo/image', ANY, (c) => {
  const roll = c.params.rollNo!;
  const s = c.session!;
  if (s.role === 'candidate' && roll !== (W.rollNo ?? ME.rollNo)) throw notFound('no sheet');
  const shift = roll === ME.rollNo ? ME.shift : 1 + (Number(roll.slice(-2)) % 3);
  const r = rng(`sheet:${roll}`);
  const answers = roll === ME.rollNo ? myAnswers() : Array.from({ length: 150 }, () => pickFrom(r, ['A', 'B', 'C', 'D', 'A', 'B', 'C', '-'])).join('');
  return blobReply(svgBlob(sheetSvg({ rollNo: roll, shift, answers })), `sheet-${roll}.svg`);
});

reg('GET', '/api/v1/exams/:examId/scoring/marks/me', CAND, () => {
  const g = gate();
  if (g.state !== 'LIVE') throw err(425, 'NOT_YET_PUBLISHED', 'Marks are not published yet.');
  const trace = (kv: number, sv: number, run: string) => ({ sheetId: uuidFrom(`sheet:${ME.rollNo}`), imageKey: `${DEFAULT_EXAM.id}/${ME.rollNo}.png`, imageSha256: hex(rng('sha:' + ME.rollNo), 64), keyVersion: kv, specVersion: sv, normRunId: run });
  const rev1 = { keyVersion: 2, specVersion: 1, rawX100: 11750, normalisedX100: 11920, trace: trace(2, 1, 'nr_0f3a91c2'), explain: null };
  const d = resultDocFor(ME.rollNo, ME.name, true);
  const rev2 = { keyVersion: 3, specVersion: 2, rawX100: 12100, normalisedX100: 12317, trace: trace(3, 2, 'nr_7be204d1'), explain: d.explain };
  return { rollNo: ME.rollNo, marks: g.revision === 2 ? [rev2, rev1] : [rev1] };
});

export { DISTRICTS, MY_CENTRE_ID };
