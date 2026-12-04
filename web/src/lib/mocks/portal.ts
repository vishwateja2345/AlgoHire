/* Candidate-side endpoints: application, payments, admit card, key + objections, inbox, answer sheet. */
import { ANY, DAY, HOUR, MIN, accepted, blobReply, bad, conflict, created, err, hex, iso, mockNow, notFound, pickFrom, reg, rng, scn, uuidFrom } from './core';
import { sheetSvg, pdfBlob, photoSvg, svgBlob } from './assets';
import { verifyUrl } from '../../pages/portal/admit-helpers';
import { CARD, W, advance, atLeast, cardPosition, daysAgo, hoursAgo, newIntent, setStage } from './state';
import type { Intent, ObjectionRow, Profile } from './state';
import { ME, MY_CENTRE_ID, SHIFT_DEFS, T0, centres } from './world';
import { DISTRICTS } from '../reference';
import { cardToken, gate, resultDocFor } from './public';
import { DEFAULT_EXAM, rollNo as mkRoll } from './world';

const CAND = ['candidate'] as const;
const examOf = () => DEFAULT_EXAM;

/* Extra switches for the answer-key screens (kept for the browser session; `?name=` with nothing clears one):
     ?keywin=closed   keys=provisional, the objection deadline has passed
     ?keywin=soon     keys=provisional, the deadline is 40 minutes away
     ?obj=awaiting    keys=provisional, two objections are saved and not paid yet
     ?obj=filed       keys=provisional, two objections are paid and filed, not decided yet
   (keys=final already seeds one upheld and one rejected objection, with the refund.) */
function sw(name: string): string {
  const key = `ph.mock.${name}`;
  try {
    const q = new URLSearchParams(location.search).get(name);
    if (q !== null) {
      if (q) sessionStorage.setItem(key, q);
      else sessionStorage.removeItem(key);
      return q;
    }
    return sessionStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}
const KEYWIN = sw('keywin');
const OBJ = sw('obj');
// the key list is built by console-b's world, which reads this deadline when it makes the provisional key
if (KEYWIN === 'closed') W.keyDeadline = T0 - 2 * DAY;
else if (KEYWIN === 'soon') W.keyDeadline = T0 + 40 * MIN;

const seedRows = (status: ObjectionRow['status']): ObjectionRow[] => [
  { objectionId: 'o_seed2_17', batchId: 'b_seed2', shift: ME.shift, q: 17, claimed: 'C', reason: 'The 2019 amendment applies to this case, so C is correct.', status, filedAgainstVersion: 1, createdAt: hoursAgo(2) },
  { objectionId: 'o_seed2_88', batchId: 'b_seed2', shift: ME.shift, q: 88, claimed: 'A', reason: 'The passage supports A and B equally; the key accepts only D.', status, filedAgainstVersion: 1, createdAt: hoursAgo(2) },
];
/** Seeds live in the same store the candidate's own objections use, so paying for them works like paying for any batch. */
function ensureSeeds(): void {
  if (!OBJ || scn.keys !== 'provisional' || W.objections.length) return;
  W.objections.push(...seedRows(OBJ === 'filed' ? 'FILED' : 'AWAITING_PAYMENT'));
}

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

/** The first save of anything (a section or the photograph) creates the draft; someone who has only just started has no photograph yet. */
function startDraft(): void {
  if (W.stage !== 'new') return;
  const current = W.profile;
  setStage('draft', true);
  W.profile = current ?? ({ needs: { groundFloor: false, scribe: false }, waiverClaim: null } as Profile);
  W.photoVersion = 0;
}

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
  // like the real service: fields sent replace what is stored, fields left out keep their value, null clears
  startDraft();
  const before = W.profile;
  const next = { ...(before ?? ({} as Profile)), ...p } as Profile;
  next.needs = p.needs ? { groundFloor: !!p.needs.groundFloor, scribe: !!p.needs.scribe } : (before?.needs ?? { groundFloor: false, scribe: false });
  next.waiverClaim = p.waiverClaim === undefined ? (before?.waiverClaim ?? null) : p.waiverClaim;
  W.profile = next;
  return appView();
});

/** the photograph the candidate uploaded in this session, served back so the page shows the version it just sent */
let mine: { version: number; blob: Blob } | null = null;

reg('PUT', '/api/v1/exams/:examId/applications/me/photo', CAND, (c) => {
  advance();
  const raw = c.raw as Blob | ArrayBuffer | undefined;
  const size = raw instanceof Blob ? raw.size : (raw?.byteLength ?? 0);
  const type = (c.headers['content-type'] ?? (raw instanceof Blob ? raw.type : '')).toLowerCase();
  if (!size) throw bad('empty body');
  if (size > 1_048_576) throw err(413, 'PAYLOAD_TOO_LARGE', 'The photograph must be 1 MB or smaller.');
  if (!/image\/(png|jpeg)/.test(type)) throw err(415, 'UNSUPPORTED_MEDIA', 'The photograph must be a PNG or JPEG image.');
  startDraft();
  W.photoVersion += 1;
  W.photoSeed = `meghana-${W.photoVersion}`;
  if (raw instanceof Blob) mine = { version: W.photoVersion, blob: new Blob([raw], { type: raw.type || type }) };
  // a new photograph after a card exists: the card is replaced and regenerated
  if (atLeast('queued') && W.stage !== 'replaced') setStage('replaced', true);
  return { photo: { key: `photos/${examOf().id}/${ME.candidateId}/v${W.photoVersion}.png`, version: W.photoVersion, sha256: hex(rng(`p${W.photoVersion}`), 64) } };
});

reg('GET', '/api/v1/exams/:examId/applications/me/photo', CAND, () => {
  if (!W.photoVersion) throw notFound('no photograph yet');
  return blobReply(mine && mine.version === W.photoVersion ? mine.blob : svgBlob(photoSvg(W.photoSeed)));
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
  it.status = 'PENDING'; // as in the real service: PENDING as soon as the bank holds an order for it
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
  it.status = 'PENDING';
  W.intents.push(it);
  return created({ intent: intentView(it) });
});

/* the simulated bank (public in demo mode): its own record of each order, which the portal learns about only by asking */
const bank = new Map<string, 'CAPTURED' | 'FAILED'>();
const orderOf = (id: string) => W.intents.find((i) => i.orderId === id);
reg('GET', '/api/v1/demo/pay/:orderId', 'public', (c) => {
  const it = orderOf(c.params.orderId!);
  if (!it) throw notFound('The bank has no such order.');
  const st = bank.get(it.orderId!) ?? (it.status === 'CAPTURED' ? 'CAPTURED' : it.status === 'FAILED' ? 'FAILED' : 'CREATED');
  return { orderId: it.orderId, status: st, amountPaise: it.amountPaise, capturedAmountPaise: st === 'CAPTURED' ? it.amountPaise : 0, receipt: it.id, examId: examOf().id, captures: st === 'CAPTURED' ? 1 : 0 };
});
reg('POST', '/api/v1/demo/pay/:orderId', 'public', (c) => {
  const it = orderOf(c.params.orderId!);
  if (!it) throw notFound('The bank has no such order.');
  const outcome = (c.body as { outcome?: string }).outcome === 'fail' ? 'fail' : 'success';
  const had = bank.get(it.orderId!);
  if (had === 'CAPTURED' || it.status === 'CAPTURED') throw err(409, 'ORDER_ALREADY_CAPTURED', 'This order is already paid.');
  if (had === 'FAILED' || it.status === 'FAILED') throw err(409, 'ORDER_NOT_PAYABLE', 'This order is FAILED.');
  if (outcome === 'fail') {
    bank.set(it.orderId!, 'FAILED');
    // the Board's own status check notices a moment later
    window.setTimeout(() => {
      it.status = 'FAILED';
      it.updatedAt = iso();
    }, 2500);
    return { orderId: it.orderId, status: 'FAILED' };
  }
  bank.set(it.orderId!, 'CAPTURED');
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
  const token = cardToken(W.cardVersion);
  return blobReply(
    pdfBlob('ADMIT CARD  -  CRE 2026', [
      `Roll number: ${W.rollNo ?? ME.rollNo}`, `Candidate: ${ME.name}`, `Centre: ${s.centre.name}`,
      `Shift: ${s.shift.label}  ${s.shift.date}  ${s.shift.startTime}-${s.shift.endTime}`, `Seat: ${s.seatNo}`,
      `Card version: ${W.cardVersion}`, `Verification code: ${token}`, 'Demo admit card',
    ], verifyUrl(token)),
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
  const deadline = KEYWIN === 'closed' ? T0 - 2 * DAY : KEYWIN === 'soon' ? T0 + 40 * MIN : W.keyDeadline;
  const v: Array<Record<string, unknown>> = [
    { version: 1, status: 'PROVISIONAL', basedOn: null, reason: 'Provisional key published after the examination.', publishedAt: iso(T0 - 9 * DAY), finalisedAt: null, objectionDeadline: iso(scn.keys === 'provisional' ? deadline : T0 - 6 * DAY), changeCount: 0 },
  ];
  if (scn.keys === 'final') v.push({ version: 2, status: 'REVISED', basedOn: 1, reason: 'Revised after 12,406 objections: 3 answers changed and 1 question dropped.', publishedAt: iso(T0 - 6 * DAY), finalisedAt: iso(T0 - 5 * DAY), objectionDeadline: null, changeCount: 4 });
  if (scn.results === 'corrected') v.push({ version: 3, status: 'REVISED', basedOn: 2, reason: 'Correction after expert review of shift 2 (Q17, Q88, Q103).', publishedAt: iso(T0 - 3 * HOUR), finalisedAt: iso(T0 - 150 * MIN), objectionDeadline: null, changeCount: 3 });
  return v;
}
reg('GET', '/api/v1/exams/:examId/keys/versions', ANY, () => {
  const versions = keyVersions();
  const fin = versions.filter((x) => x.finalisedAt).map((x) => x.version as number);
  return { examId: examOf().id, latestVersion: versions.length ? (versions[versions.length - 1]!.version as number) : null, finalVersion: fin.length ? Math.max(...fin) : null, versions };
});
reg('GET', '/api/v1/exams/:examId/keys/versions/:v', ANY, (c) => {
  const n = Number(c.params.v);
  const meta = keyVersions().find((x) => x.version === n);
  if (!meta) throw notFound('no such key version');
  return { ...meta, shifts: Object.fromEntries([1, 2, 3].map((s) => [String(s), keyAnswers(n, s)])) };
});

reg('POST', '/api/v1/exams/:examId/objections', CAND, (c) => {
  advance();
  ensureSeeds();
  if (!atLeast('seated')) throw err(422, 'NO_SEAT_ASSIGNMENT', 'no seat is on record for you, so your question paper (shift) is unknown');
  const latest = keyVersions().at(-1);
  if (!latest) throw conflict('NO_KEY_PUBLISHED', 'no answer key has been published yet');
  const body = c.body as { expectedKeyVersion?: number; expectedShift?: number; questions?: Array<{ q: number; claimed: string; reason: string }> };
  if (body.expectedShift !== undefined && body.expectedShift !== ME.shift) throw conflict('OBJECTION_SHIFT_CHANGED', 'Your assigned shift changed. Review the answer key for your current shift.');
  if (body.expectedKeyVersion !== undefined && body.expectedKeyVersion !== latest.version) throw conflict('OBJECTION_KEY_CHANGED', 'The answer key has changed. Review the current key before filing your objection.', { latestVersion: latest.version });
  if (latest.finalisedAt) throw conflict('KEY_FINAL', `answer key version ${latest.version} is final; objections are closed`);
  const deadline = latest.objectionDeadline ? Date.parse(latest.objectionDeadline as string) : null;
  if (scn.keys !== 'provisional' || (deadline !== null && mockNow() >= deadline)) throw conflict('OBJECTION_WINDOW_CLOSED', `the objection window for key version ${latest.version} closed at ${latest.objectionDeadline}`, { deadline: latest.objectionDeadline });
  const qs = body.questions ?? [];
  if (!qs.length) throw bad('Pick at least one question.');
  const have = new Set(W.objections.map((o) => o.q));
  const problems: string[] = [];
  for (const q of qs) {
    if (!(q.q >= 1 && q.q <= 150)) problems.push(`Q${q.q}: question must be between 1 and 150`);
    if (!/^[A-D]$/.test(q.claimed)) problems.push(`Q${q.q}: claimed answer must be one of ABCD`);
    if (!q.reason || q.reason.trim().length < 1) problems.push(`Q${q.q}: give a reason`);
  }
  if (problems.length) throw err(400, 'INVALID_OBJECTION', 'invalid objection', problems);
  const dup = qs.filter((q) => have.has(q.q)).map((q) => q.q);
  if (dup.length) throw conflict('DUPLICATE_OBJECTION', `you have already objected to question(s) ${dup.join(', ')}; one objection per question`, { questions: dup });
  const batchId = `b_${hex(rng(`batch:${W.objections.length}:${qs.map((x) => x.q).join(',')}`), 10)}`;
  const sorted = [...qs].sort((a, b) => a.q - b.q);
  sorted.forEach((q) =>
    W.objections.push({ objectionId: `o_${hex(rng(`${batchId}:${q.q}`), 8)}`, batchId, shift: ME.shift, q: q.q, claimed: q.claimed, reason: q.reason.trim(), status: 'AWAITING_PAYMENT', filedAgainstVersion: latest.version as number, createdAt: iso() } as ObjectionRow),
  );
  return created({ batchId, amountPaise: qs.length * examOf().objectionFeePaise, shift: ME.shift, rollNo: W.rollNo ?? ME.rollNo, questions: sorted.map((x) => x.q), filedAgainstVersion: latest.version, status: 'AWAITING_PAYMENT', replayed: false, next: `pay via POST /api/v1/exams/${examOf().id}/payments/objection-fee {batchId}` });
});

function seededObjections(): ObjectionRow[] {
  if (scn.keys !== 'final') return [];
  return [
    { objectionId: 'o_seed_41', batchId: 'b_seed1', shift: 2, q: 41, claimed: 'D', reason: 'Option B is wrong: the 1996 amendment applies, so D.', status: 'UPHELD', filedAgainstVersion: 1, decidedInVersion: 2, note: 'Q41 key changed from B to D in version 2.', refundPaise: 10_000, createdAt: daysAgo(8), decidedAt: daysAgo(6) } as ObjectionRow,
    { objectionId: 'o_seed_64', batchId: 'b_seed1', shift: 2, q: 64, claimed: 'A', reason: 'The passage supports A.', status: 'REJECTED', filedAgainstVersion: 1, decidedInVersion: 2, note: 'Q64 key unchanged in version 2.', refundPaise: 0, createdAt: daysAgo(8), decidedAt: daysAgo(6) } as ObjectionRow,
  ];
}
reg('GET', '/api/v1/exams/:examId/objections/me', CAND, () => {
  advance();
  ensureSeeds();
  const all = [...W.objections, ...seededObjections()].sort((a, b) => a.q - b.q);
  const batchIds = [...new Set(all.map((o) => o.batchId))];
  return {
    examId: examOf().id,
    objections: all.map((o) => ({ ...o, decidedAt: (o as { decidedAt?: string }).decidedAt ?? null, decidedInVersion: o.decidedInVersion ?? null, note: o.note ?? null, refundPaise: o.refundPaise ?? 0 })),
    batches: batchIds.map((b) => {
      const rows = all.filter((o) => o.batchId === b);
      const paid = rows.every((r) => r.status !== 'AWAITING_PAYMENT');
      return { batchId: b, status: paid ? 'PAID' : 'AWAITING_PAYMENT', amountPaise: rows.length * examOf().objectionFeePaise, filedAgainstVersion: rows[0]!.filedAgainstVersion, questions: rows.map((r) => r.q), createdAt: rows[0]!.createdAt, paidAt: paid ? rows[0]!.createdAt : null };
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
