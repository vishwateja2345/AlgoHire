/* Mock endpoints of the Scanning, Answer keys and Results desks. Shapes follow the real services (services/<scanning|keys|scoring|results|departments>/routes.ts);
   the behaviour lives in console-b-world.ts. IMPORTANT: lib/mock.ts imports this file BEFORE ./mocks/portal, because the key list/version endpoints are shared with the
   candidate portal and the first registration wins: the candidate sees the same versions staff publish. */
import { ANY, DAY, HOUR, MIN, Reply, accepted, blobReply, bad, conflict, created, err, iso, mockNow, notFound, reg, scn, setScenario, uuidFrom } from './core';
import { W } from './state';
import { ME, person } from './world';
import { garbageBlob, sheetBlob } from './console-b-sheets';
import {
  CHUNK_MS, DROPPED, FEE_PAISE, FLAG_KINDS, QN, SHIFTS, TOTAL_VAC, POSTS_PER_DEPT,
  canonEntry, centreSummary, coverage, decideFiled, decisionNote, deltaKind, deptList, diffRow, diffSnaps, digestFor, eligibleNow, finalKey, finalNormReasons, latestKey, liveRevision, manifestOf, meritRow, missingSheets, positionOf,
  normStats, normView, postIdOf, preflight, rescoreView, scoredAt, selectedPostOf, startNorm, startRescore, tick, tickRevisions, unresolved, vacanciesOf, worldOf, baseKey,
} from './console-b-world';
import type { Kind, MItem, MKey, MObj, MRev, World } from './console-b-world';
import { DEPARTMENT_NAMES } from '../reference';

const EX = '/api/v1/exams/:examId';
const STAFF_SCAN = ['scanning_ops'] as const;
const REVIEWERS = ['reviewer', 'scanning_ops'] as const;
const OFFICER = ['results_officer'] as const;
const wall = (): number => Date.now();
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

function wo(examId: string): World {
  const w = worldOf(examId);
  tick(w);
  tickRevisions(w);
  return w;
}

/* ================================================================== scanning */
const view = (w: World, it: MItem) => {
  const now = mockNow();
  const lapsed = it.state === 'CLAIMED' && !!it.claimExpiresAtMs && it.claimExpiresAtMs <= now;
  return {
    id: it.id,
    examId: w.examId,
    kind: it.kind,
    state: lapsed ? 'OPEN' : it.state,
    rollNo: it.rollNo,
    sheetId: it.sheetId,
    claimedBy: lapsed ? null : it.claimedBy,
    claimedByName: lapsed ? undefined : it.claimedByName,
    claimExpiresAt: lapsed || !it.claimExpiresAtMs ? null : iso(it.claimExpiresAtMs),
    detail: it.detail,
    resolution: it.resolution,
    createdAt: iso(it.createdAtMs),
    resolvedAt: it.resolvedAtMs ? iso(it.resolvedAtMs) : null,
    resolvedBy: it.resolvedBy,
    imageUrl: `/api/v1/exams/${w.examId}/review/items/${it.id}/image`,
  };
};
const itemOf = (w: World, id: string): MItem => w.items.find((i) => i.id === id) ?? ((): never => { throw notFound('review item not found'); })();

reg('GET', `${EX}/scanning/summary`, ['scanning_ops', 'results_officer'], (c) => {
  const w = wo(c.examId);
  const cov = coverage(w);
  const k = w.counters;
  const byStatus: Record<string, number> = { READ: k.read, UNREADABLE: k.unreadable, CORRUPT: k.corrupt, RECEIVED: k.received };
  for (const s of Object.keys(byStatus)) if (!byStatus[s]) delete byStatus[s];
  const reviewByKind: Record<string, { open: number; claimed: number; resolved: number }> = {};
  const now = mockNow();
  for (const it of w.items) {
    const r = (reviewByKind[it.kind] ??= { open: 0, claimed: 0, resolved: 0 });
    if (it.state === 'RESOLVED') r.resolved++;
    else if (it.state === 'CLAIMED' && (it.claimExpiresAtMs ?? 0) > now) r.claimed++;
    else r.open++;
  }
  const batches: Record<string, number> = {};
  for (const h of w.hubs) for (const b of h.batches) batches[b.state] = (batches[b.state] ?? 0) + 1;
  return {
    examId: w.examId,
    asOf: iso(),
    attendance: { present: k.present, absent: k.absent, byStatus: w.populated ? { PRESENT: k.present, ABSENT: k.absent } : {}, ...(w.populated ? { centres: centreSummary(w) } : {}) },
    sheets: { total: k.stored, byStatus, voided: k.voided },
    review: { openByKind: Object.fromEntries(Object.entries(reviewByKind).map(([kind, v]) => [kind, v.open + v.claimed])), byKind: reviewByKind },
    batches,
    hubs: w.hubs.map((h) => ({ hubId: h.hubId, batches: h.batches.length, sheetsStored: h.batches.reduce((s, b) => s + b.stored, 0), duplicatesIgnored: h.batches.reduce((s, b) => s + b.duplicates, 0) })),
    coverage: cov,
  };
});

reg('GET', `${EX}/review/items`, [...REVIEWERS], (c) => {
  const w = wo(c.examId);
  const kind = c.query.get('kind') as Kind | null;
  const state = c.query.get('state');
  const limit = Math.min(500, Math.max(1, Number(c.query.get('limit') ?? 50) || 50));
  const cursor = c.query.get('cursor') ? Number(c.query.get('cursor')) : 0;
  const now = mockNow();
  const live = (i: MItem) => i.state === 'CLAIMED' && (i.claimExpiresAtMs ?? 0) > now;
  const match = (i: MItem): boolean => {
    if (kind && i.kind !== kind) return false;
    if (i.seq <= cursor) return false;
    if (!state) return true;
    if (state === 'RESOLVED') return i.state === 'RESOLVED';
    if (state === 'UNRESOLVED') return i.state !== 'RESOLVED';
    if (state === 'CLAIMED') return live(i);
    return i.state === 'OPEN' || (i.state === 'CLAIMED' && !live(i));
  };
  const rows = w.items.filter(match).slice(0, limit);
  return { items: rows.map((i) => view(w, i)), nextCursor: rows.length === limit ? String(rows[rows.length - 1]!.seq) : null };
});

reg('GET', `${EX}/review/items/:id`, [...REVIEWERS], (c) => view(wo(c.examId), itemOf(wo(c.examId), c.params.id!)));

reg('POST', `${EX}/review/items/:id/claim`, [...REVIEWERS], (c) => {
  const w = wo(c.examId);
  const it = itemOf(w, c.params.id!);
  const me = c.session!.sub;
  const now = mockNow();
  if (it.state === 'RESOLVED') throw conflict('ALREADY_RESOLVED', 'review item is already resolved', { resolution: it.resolution });
  if (it.state === 'CLAIMED' && it.claimedBy !== me && (it.claimExpiresAtMs ?? 0) > now) {
    throw conflict('CLAIMED_BY_OTHER', `review item is claimed by ${it.claimedBy} until ${iso(it.claimExpiresAtMs!)}`, { claimedBy: it.claimedBy, claimExpiresAt: iso(it.claimExpiresAtMs!) });
  }
  it.state = 'CLAIMED';
  it.claimedBy = me;
  it.claimedByName = c.session!.name;
  it.claimExpiresAtMs = now + 10 * MIN;
  return view(w, it);
});

const RESPONSE_RE = /^[A-D*-]+$/;
reg('POST', `${EX}/review/items/:id/resolve`, [...REVIEWERS], (c) => {
  const w = wo(c.examId);
  const it = itemOf(w, c.params.id!);
  const me = c.session!.sub;
  const body = (c.body ?? {}) as Record<string, unknown>;
  const same = it.resolution && JSON.stringify((it.resolution as { request?: unknown }).request) === JSON.stringify(body);
  if (it.state === 'RESOLVED') {
    if (same) return view(w, it);
    throw conflict('ALREADY_RESOLVED', 'review item is already resolved', { resolution: it.resolution });
  }
  const now = mockNow();
  if (it.state === 'CLAIMED' && it.claimedBy !== me && (it.claimExpiresAtMs ?? 0) > now) throw conflict('CLAIMED_BY_OTHER', `review item is claimed by ${it.claimedBy}`, { claimedBy: it.claimedBy });
  const k = w.counters;
  const note = typeof body.note === 'string' ? body.note : null;
  let extra: Record<string, unknown> = {};
  if (it.kind === 'UNREADABLE') {
    const a = String(body.answers ?? '');
    if (!RESPONSE_RE.test(a)) throw bad('answers: A-D, "-" (blank) or "*" (multi-marked) per question');
    if (a.length !== QN) throw err(422, 'WRONG_ANSWER_COUNT', `expected ${QN} answers, got ${a.length}`, { expected: QN });
    if (body.imageSha256 && body.imageSha256 !== it.detail.imageSha256) throw conflict('IMAGE_CHANGED', 'the working image changed after you opened it; reload the item', { imageSha256: it.detail.imageSha256 });
    const shiftKnown = !String(it.detail.reason ?? '').startsWith('ROLL_MISMATCH');
    if (!shiftKnown && !body.shift) throw err(422, 'SHIFT_REQUIRED', 'the shift printed on the sheet is not known; supply "shift"');
    k.unreadable = Math.max(0, k.unreadable - 1);
    k.read += 1;
    extra = { answers: a, shift: body.shift ?? it.shift };
  } else if (it.kind === 'ABSENT_CONFLICT') {
    const d = body.decision;
    if (d !== 'ACCEPT_SHEET' && d !== 'REJECT_SHEET') throw bad('decision must be ACCEPT_SHEET or REJECT_SHEET');
    if (d === 'ACCEPT_SHEET') {
      k.absent = Math.max(0, k.absent - 1);
      k.present += 1;
      extra = { attendance: 'PRESENT' };
    } else k.voided += 1;
  } else if (it.kind === 'CORRUPT') {
    const d = body.decision;
    if (d !== 'AWAIT_RESCAN' && d !== 'VOID') throw bad('decision must be AWAIT_RESCAN or VOID');
    if (d === 'VOID') {
      k.corrupt = Math.max(0, k.corrupt - 1);
      k.voided += 1;
    } else k.awaitingRescan.push({ at: wall() + 22_000, roll: it.rollNo });
  } else if (it.kind === 'CONFLICTING_UPLOAD') {
    const keep = body.keep;
    if (keep !== 'FIRST' && keep !== 'SECOND') throw bad('keep must be FIRST or SECOND');
    if (keep === 'SECOND') {
      k.read = Math.max(0, k.read - 1);
      k.received += 1;
      w.readPendingAtStart = Math.max(w.readPendingAtStart, 0);
      window.setTimeout(() => {
        k.received = Math.max(0, k.received - 1);
        k.read += 1;
      }, 6000);
    }
  } else {
    const d = body.decision;
    if (d !== 'VOID' && d !== 'ASSIGN') throw bad('decision must be VOID or ASSIGN');
    if (d === 'VOID') k.voided += 1;
  }
  it.state = 'RESOLVED';
  it.resolvedAtMs = now;
  it.resolvedBy = me;
  it.claimedBy = it.claimedBy ?? me;
  it.resolution = { request: body, by: me, at: iso(now), note, ...extra };
  return view(w, it);
});

reg('GET', `${EX}/review/items/:id/image`, [...REVIEWERS], (c) => {
  const w = wo(c.examId);
  const it = itemOf(w, c.params.id!);
  if (it.kind === 'CORRUPT') return blobReply(garbageBlob(it.rollNo));
  const second = c.query.get('sha256');
  if (it.kind === 'CONFLICTING_UPLOAD' && second && second === it.secondSha) return blobReply(sheetBlob({ rollNo: it.secondRoll!, shift: it.shift, answers: it.secondTruth!, degrade: 'none' }));
  return blobReply(sheetBlob({ rollNo: it.rollNo, shift: it.shift, answers: it.truth, degrade: it.degrade }));
});

reg('GET', `${EX}/sheets/:rollNo`, ['candidate', ...REVIEWERS], (c) => {
  const w = wo(c.examId);
  const roll = c.params.rollNo!;
  if (c.session!.role === 'candidate' && roll !== (W.rollNo ?? ME.rollNo)) throw notFound('sheet not found');
  const it = w.items.find((i) => i.rollNo === roll);
  const status = it?.kind === 'UNREADABLE' ? (it.state === 'RESOLVED' ? 'READ' : 'UNREADABLE') : it?.kind === 'CORRUPT' ? 'CORRUPT' : 'READ';
  return {
    sheetId: it?.sheetId ?? uuidFrom(`sheet:${roll}`),
    rollNo: roll,
    shift: it?.shift ?? 1 + (Number(roll.slice(-2)) % 3),
    status,
    readBy: status === 'READ' ? (it?.kind === 'UNREADABLE' ? 'HUMAN' : 'OMR') : null,
    imageSha256: (it?.detail.imageSha256 as string | undefined) ?? it?.secondSha ?? '',
    receivedAt: iso((it?.createdAtMs ?? mockNow() - 5 * HOUR) - 20 * MIN),
    readAt: status === 'READ' ? iso((it?.createdAtMs ?? mockNow() - 5 * HOUR) - 10 * MIN) : null,
    ...(c.session!.role === 'candidate' ? {} : { hubId: it?.hubId ?? 'hub-01', batchId: it?.batchId ?? 'B-12DEC-S1-01', reason: (it?.detail.reason as string | undefined) ?? null, voided: false, voidReason: null, openReviewItems: it && it.state !== 'RESOLVED' ? 1 : 0 }),
  };
});

/* ------------------------------------------------------------------ hubs, batches, upload sessions */
function batchView(w: World, hubId: string, batchId: string, withRolls: boolean) {
  const b = w.hubs.find((h) => h.hubId === hubId)?.batches.find((x) => x.batchId === batchId);
  if (!b) return null;
  const base = {
    examId: w.examId,
    hubId,
    batchId,
    state: b.state,
    expected: b.expected,
    stored: b.stored,
    missing: Math.max(0, b.expected - b.stored),
    duplicatesIgnored: b.duplicates,
    conflicts: b.conflicts,
    createdAt: iso(b.createdAtMs),
    completedAt: b.completedAtMs ? iso(b.completedAtMs) : null,
  };
  if (!withRolls) return base;
  const start = 1000 + (Number(hubId.slice(-2)) * 25_000 + Number(batchId.slice(-2)) * 3_700);
  const n = Math.min(b.stored, 2400);
  return { ...base, storedRolls: Array.from({ length: n }, (_, i) => `SG26${pad(start + i, 6)}`), storedRollsTruncated: b.stored > n };
}
reg('GET', '/api/v1/hubs/:hubId/batches', ['hub', ...STAFF_SCAN], (c) => {
  const w = wo(c.examId);
  const hub = w.hubs.find((h) => h.hubId === c.params.hubId);
  return { examId: w.examId, hubId: c.params.hubId, batches: (hub?.batches ?? []).map((b) => batchView(w, b.hubId, b.batchId, false)) };
});
reg('GET', '/api/v1/hubs/:hubId/batches/:batchId', ['hub', ...STAFF_SCAN], (c) => {
  const v = batchView(wo(c.examId), c.params.hubId!, c.params.batchId!, true);
  if (!v) throw notFound('batch not found');
  return v;
});
reg('GET', '/api/v1/uploads/:uploadId', ['hub', ...STAFF_SCAN], (c) => {
  const id = c.params.uploadId!;
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw err(404, 'UPLOAD_NOT_FOUND', 'upload not found');
  let h = 7;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const size = 380_000 + (h % 340_000);
  const offset = Math.min(size, Math.floor(((h >>> 5) % 1000) / 1000 * (size / 65_536)) * 65_536);
  return { uploadId: id, examId: c.examId, hubId: `hub-${pad(1 + (h % 30))}`, batchId: `B-12DEC-S${1 + (h % 3)}-0${1 + (h % 6)}`, rollNo: `SG26${pad(1000 + (h % 800_000), 6)}`, sheetId: uuidFrom(`up:${id}`), sha256: id.replace(/-/g, '').repeat(2), size, state: 'OPEN', status: 'OPEN', outcome: null, offset };
});

/* ------------------------------------------------------------------ attendance: last write wins by device time */
reg('POST', `${EX}/attendance`, ['centre', ...STAFF_SCAN], (c) => {
  const w = wo(c.examId);
  const b = c.body as { centreId?: string; entries?: Array<{ rollNo: string; status: 'PRESENT' | 'ABSENT'; recordedAt: string }> };
  if (!b.centreId || !Array.isArray(b.entries) || b.entries.length === 0) throw bad('centreId and at least one entry are required');
  const results: Array<{ rollNo: string; result: 'APPLIED' | 'UPDATED' | 'STALE' | 'REJECTED'; reason?: string }> = [];
  let reconciled = 0;
  const centreN = Number(/^C-(\d+)$/.exec(b.centreId)?.[1] ?? 0);
  const best = new Map<string, number>();
  b.entries.forEach((e, i) => {
    const t = Date.parse(e.recordedAt);
    if (!Number.isNaN(t) && t >= (best.get(e.rollNo) ?? -Infinity)) best.set(e.rollNo, i);
  });
  b.entries.forEach((e, i) => {
    const t = Date.parse(e.recordedAt);
    const n = Number(/^SG26(\d{6})$/.exec(e.rollNo)?.[1] ?? 0);
    if (Number.isNaN(t)) return void results.push({ rollNo: e.rollNo, result: 'REJECTED', reason: 'INVALID_RECORDED_AT' });
    if (best.get(e.rollNo) !== i) return void results.push({ rollNo: e.rollNo, result: 'STALE', reason: 'SUPERSEDED_IN_BATCH' });
    if (!n || n > 872_000) return void results.push({ rollNo: e.rollNo, result: 'REJECTED', reason: 'UNKNOWN_ROLL' });
    if (!centreN || ((n - 1) % 450) + 1 !== centreN) return void results.push({ rollNo: e.rollNo, result: 'REJECTED', reason: 'NOT_SEATED_AT_THIS_CENTRE' });
    const cur = w.attendance.get(e.rollNo);
    if (cur && cur.at >= t) return void results.push({ rollNo: e.rollNo, result: 'STALE', reason: 'OLDER_THAN_STORED' });
    const was = cur?.status ?? 'PRESENT'; // everybody counts as present until marked absent: the counters below follow that
    w.attendance.set(e.rollNo, { status: e.status, at: t, seq: ++w.attSeq });
    if (!cur && was === e.status) results.push({ rollNo: e.rollNo, result: 'APPLIED' }); // the first record of a roll is a change, as on the server
    else if (was !== e.status) {
      const k = w.counters;
      if (e.status === 'ABSENT') (k.present = Math.max(0, k.present - 1)), (k.absent += 1);
      else (k.absent = Math.max(0, k.absent - 1)), (k.present += 1);
      if (w.items.some((it) => it.rollNo === e.rollNo)) reconciled++;
      results.push({ rollNo: e.rollNo, result: 'APPLIED' });
    } else results.push({ rollNo: e.rollNo, result: 'UPDATED' });
  });
  const n = (r: string) => results.filter((x) => x.result === r).length;
  // the centre's own report: when the device recorded it, when it arrived, and whether it came after something newer
  const times = b.entries.map((e) => Date.parse(e.recordedAt)).filter((t) => !Number.isNaN(t));
  if (times.length && b.centreId) {
    const cur = w.centres.get(b.centreId);
    const first = Math.min(...times);
    const lastRec = Math.max(...times);
    w.centres.set(b.centreId, {
      centreId: b.centreId,
      entries: (cur?.entries ?? 0) + b.entries.length,
      absent: (cur?.absent ?? 0) + b.entries.filter((e) => e.status === 'ABSENT').length,
      batches: (cur?.batches ?? 0) + 1,
      firstRecordedAtMs: Math.min(cur?.firstRecordedAtMs ?? first, first),
      lastRecordedAtMs: Math.max(cur?.lastRecordedAtMs ?? lastRec, lastRec),
      lastReceivedAtMs: mockNow(),
      outOfOrder: (cur?.outOfOrder ?? false) || (!!cur && first < cur.lastRecordedAtMs),
    });
  }
  return { centreId: b.centreId, received: b.entries.length, applied: n('APPLIED'), updated: n('UPDATED'), stale: n('STALE'), rejected: n('REJECTED'), sheetsReconciled: reconciled, results };
});

/* ================================================================== answer keys */
const keyMeta = (w: World, v: MKey) => ({
  examId: w.examId,
  version: v.version,
  status: v.status,
  basedOn: v.basedOn,
  reason: v.reason,
  createdBy: v.createdBy,
  publishedAt: iso(v.publishedAtMs),
  finalisedAt: v.finalisedAtMs ? iso(v.finalisedAtMs) : null,
  objectionDeadline: v.objectionDeadlineMs ? iso(v.objectionDeadlineMs) : null,
  shiftCount: SHIFTS.length,
  questionCount: QN,
  forced: v.forced,
  final: v.finalisedAtMs !== null,
});
const keyOf = (w: World, n: number): MKey => w.versions.find((v) => v.version === n) ?? ((): never => { throw err(404, 'NO_SUCH_VERSION', `key version ${n} does not exist`); })();
const record = (v: MKey): Record<string, string[]> => Object.fromEntries(SHIFTS.map((s) => [String(s), v.shifts[s]!]));

reg('GET', `${EX}/keys/versions`, ANY, (c) => {
  const w = wo(c.examId);
  if (scn.keys === 'none' && w.versions.length === 0) return { examId: w.examId, latestVersion: null, finalVersion: null, versions: [] };
  const cand = c.session?.role === 'candidate';
  return {
    examId: w.examId,
    latestVersion: latestKey(w)?.version ?? null,
    finalVersion: finalKey(w)?.version ?? null,
    versions: w.versions.map((v) => {
      const m = keyMeta(w, v);
      const { createdBy: _hidden, ...open } = m;
      return { ...(cand ? open : m), changeCount: v.changes.length };
    }),
  };
});
reg('GET', `${EX}/keys/versions/:v`, ANY, (c) => {
  const w = wo(c.examId);
  const v = keyOf(w, Number(c.params.v));
  const cand = c.session?.role === 'candidate';
  const m = keyMeta(w, v);
  const { createdBy: _hidden, ...open } = m;
  return { ...(cand ? open : m), shifts: record(v), changes: v.changes };
});
reg('GET', `${EX}/keys/versions/:v/diff`, ANY, (c) => {
  const w = wo(c.examId);
  const to = keyOf(w, Number(c.params.v));
  const from = c.query.get('from') ? Number(c.query.get('from')) : to.basedOn;
  if (from === null || from === undefined) throw bad('version 1 has no base; pass ?from=');
  const base = keyOf(w, from);
  return { examId: w.examId, from, to: to.version, changes: diffSnaps(base.shifts, to.shifts).map((d) => ({ ...d, kind: deltaKind(d.before, d.after) })) };
});

reg('POST', `${EX}/keys/versions/generate-demo`, ['admin'], (c) => {
  const w = wo(c.examId);
  if (w.versions.length) throw conflict('KEY_EXISTS', 'a key version already exists for this exam');
  const v: MKey = { version: 1, status: 'PROVISIONAL', basedOn: null, reason: `demo provisional key (seed ${(c.body as { seed?: string }).seed ?? 'demo'})`, createdBy: c.session!.sub, publishedAtMs: mockNow(), finalisedAtMs: null, objectionDeadlineMs: mockNow() + 3 * DAY, forced: false, shifts: Object.fromEntries(SHIFTS.map((s) => [s, baseKey(s)])), changes: [] };
  w.versions.push(v);
  startRescore(w, 1, 'first key version');
  setScenario({ keys: 'provisional' });
  return created({ examId: w.examId, version: 1, status: v.status, basedOn: null, publishedAt: iso(v.publishedAtMs), changes: [], forced: false, decisions: null });
});

reg('POST', `${EX}/keys/versions`, ['key_expert'], (c) => {
  const w = wo(c.examId);
  const b = c.body as { basedOn?: number; changes?: Array<{ shift: number; q: number; answers?: string; drop?: boolean }>; status?: 'PROVISIONAL' | 'REVISED'; reason?: string; objectionDeadline?: string; force?: boolean };
  if (!b.reason || b.reason.trim().length < 3) throw bad('reason: at least 3 characters are required');
  const latest = latestKey(w);
  if (!latest) throw err(400, 'FULL_SET_REQUIRED', 'the first version needs "shifts": the full key of every shift');
  if (b.basedOn !== undefined && b.basedOn !== latest.version) throw conflict('STALE_BASE', `version ${b.basedOn} is not the latest (${latest.version}); rebase your change on the latest version`, { latestVersion: latest.version });
  if (latest.finalisedAtMs && !b.force) throw conflict('KEY_FINAL', `key version ${latest.version} is final; pass {"force": true} with a reason to publish a newer version (the finalisation stays on record)`, { finalVersion: latest.version });
  if (!b.changes?.length) throw err(400, 'NOTHING_TO_PUBLISH', 'give "changes" or a full "shifts" set');
  const problems: string[] = [];
  const seen = new Set<string>();
  const next: Record<number, string[]> = Object.fromEntries(SHIFTS.map((s) => [s, [...latest.shifts[s]!]]));
  for (const ch of b.changes) {
    const where = `change shift ${ch.shift} Q${ch.q}`;
    if (!SHIFTS.includes(ch.shift)) problems.push(`${where}: unknown shift`);
    else if (!Number.isInteger(ch.q) || ch.q < 1 || ch.q > QN) problems.push(`${where}: question out of range 1..${QN}`);
    else if ((ch.answers === undefined) === (ch.drop !== true)) problems.push(`${where}: give exactly one of "answers" or "drop": true`);
    else if (seen.has(`${ch.shift}:${ch.q}`)) problems.push(`${where}: listed twice`);
    else {
      seen.add(`${ch.shift}:${ch.q}`);
      if (ch.drop) next[ch.shift]![ch.q - 1] = DROPPED;
      else if (!/^[A-Da-d]{1,4}$/.test(ch.answers!)) problems.push(`${where}: answers must be one to four of A, B, C, D`);
      else next[ch.shift]![ch.q - 1] = canonEntry(ch.answers!);
    }
  }
  if (problems.length) throw err(400, 'INVALID_KEY', problems.slice(0, 3).join('; '), problems);
  const deltas = diffSnaps(latest.shifts, next);
  if (!deltas.length) throw err(422, 'NO_EFFECTIVE_CHANGES', 'no entry differs from the latest version; there is nothing to publish');
  const deadline = b.objectionDeadline ? Date.parse(b.objectionDeadline) : null;
  if (deadline !== null && (Number.isNaN(deadline) || deadline <= mockNow())) throw err(400, 'DEADLINE_IN_PAST', 'objectionDeadline must be in the future (exam clock)');
  const status = b.status ?? 'REVISED';
  const v: MKey = { version: latest.version + 1, status, basedOn: latest.version, reason: b.reason.trim(), createdBy: c.session!.sub, publishedAtMs: mockNow(), finalisedAtMs: null, objectionDeadlineMs: deadline, forced: !!latest.finalisedAtMs, shifts: next, changes: deltas };
  w.versions.push(v);
  startRescore(w, v.version, b.reason.trim());
  // a staged revision built on an older key cannot go out: it is withdrawn at once
  for (const r of w.revisions) if (r.status === 'STAGING' || r.status === 'STAGED') (r.status = 'WITHDRAWN'), (r.withdrawnAtMs = mockNow()), (r.withdrawReason = `key version ${v.version} was published after it was staged`);
  const decisions = status === 'REVISED' ? { keyVersion: v.version, ...decideFiled(w, v.version) } : null;
  return created({ examId: w.examId, version: v.version, status, basedOn: latest.version, publishedAt: iso(v.publishedAtMs), changes: deltas, forced: v.forced, decisions });
});

reg('POST', `${EX}/keys/versions/:v/finalise`, ['key_expert'], (c) => {
  const w = wo(c.examId);
  const n = Number(c.params.v);
  const v = keyOf(w, n);
  const latest = latestKey(w)!;
  if (latest.version !== n) throw conflict('NOT_LATEST_VERSION', `only the latest version (${latest.version}) can be finalised`, { latestVersion: latest.version });
  if (v.finalisedAtMs) return { examId: w.examId, version: n, finalisedAt: iso(v.finalisedAtMs), alreadyFinal: true, decisions: null };
  v.finalisedAtMs = mockNow();
  v.objectionDeadlineMs = null;
  const decisions = { keyVersion: n, ...decideFiled(w, n) };
  return { examId: w.examId, version: n, finalisedAt: iso(v.finalisedAtMs), alreadyFinal: false, decisions };
});

/* ------------------------------------------------------------------ objections (staff) */
function allObjections(w: World): MObj[] {
  const mine: MObj[] = W.objections.map((o, i) => ({
    seq: 1_000_000 + i,
    objectionId: o.objectionId,
    batchId: o.batchId,
    candidateId: ME.candidateId,
    rollNo: W.rollNo ?? ME.rollNo,
    shift: o.shift,
    q: o.q,
    claimed: o.claimed,
    reason: o.reason,
    status: o.status,
    filedAgainstVersion: o.filedAgainstVersion,
    decidedInVersion: o.decidedInVersion ?? null,
    decidedAtMs: o.decidedInVersion ? mockNow() : null,
    note: o.note ?? null,
    createdAtMs: Date.parse(o.createdAt),
  }));
  return [...w.objections, ...mine];
}
const objView = (o: MObj) => ({
  objectionId: o.objectionId,
  batchId: o.batchId,
  candidateId: o.candidateId,
  rollNo: o.rollNo,
  shift: o.shift,
  q: o.q,
  claimed: o.claimed,
  reason: o.reason,
  status: o.status,
  filedAgainstVersion: o.filedAgainstVersion,
  decidedInVersion: o.decidedInVersion,
  decidedAt: o.decidedAtMs ? iso(o.decidedAtMs) : null,
  note: o.note,
  createdAt: iso(o.createdAtMs),
});

reg('GET', `${EX}/objections/summary`, ['key_expert'], (c) => {
  const w = wo(c.examId);
  const all = allObjections(w);
  const byStatus: Record<string, number> = { AWAITING_PAYMENT: 0, FILED: 0, UPHELD: 0, REJECTED: 0 };
  const byShift: Record<string, Record<string, number>> = {};
  const byQ = new Map<string, { shift: number; q: number; total: number; awaitingPayment: number; filed: number; upheld: number; rejected: number }>();
  const people = new Set<string>();
  for (const o of all) {
    byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
    ((byShift[String(o.shift)] ??= {})[o.status] = (byShift[String(o.shift)]?.[o.status] ?? 0) + 1);
    people.add(o.candidateId);
    const k = `${o.shift}:${o.q}`;
    const r = byQ.get(k) ?? { shift: o.shift, q: o.q, total: 0, awaitingPayment: 0, filed: 0, upheld: 0, rejected: 0 };
    r.total++;
    if (o.status === 'AWAITING_PAYMENT') r.awaitingPayment++;
    else if (o.status === 'FILED') r.filed++;
    else if (o.status === 'UPHELD') r.upheld++;
    else r.rejected++;
    byQ.set(k, r);
  }
  const paid = all.filter((o) => o.status !== 'AWAITING_PAYMENT').length;
  const waiting = all.length - paid;
  return {
    examId: w.examId,
    total: all.length,
    candidates: people.size,
    byStatus,
    byShift,
    mostContested: [...byQ.values()].sort((a, b) => b.total - a.total || a.shift - b.shift || a.q - b.q).slice(0, 50),
    batches: [
      { status: 'PAID', batches: Math.ceil(paid / 2.4), amountPaise: paid * FEE_PAISE },
      { status: 'AWAITING_PAYMENT', batches: Math.ceil(waiting / 2.4), amountPaise: waiting * FEE_PAISE },
    ].filter((b) => b.batches > 0),
  };
});

reg('GET', `${EX}/objections`, ['key_expert'], (c) => {
  const w = wo(c.examId);
  const status = c.query.get('status');
  const shift = c.query.get('shift') ? Number(c.query.get('shift')) : null;
  const q = c.query.get('q') ? Number(c.query.get('q')) : null;
  const limit = Math.min(500, Math.max(1, Number(c.query.get('limit') ?? 100) || 100));
  const cur = c.query.get('cursor');
  const after = cur ? Number(atob(cur.replace(/-/g, '+').replace(/_/g, '/'))) || 0 : 0;
  const rows = allObjections(w).filter((o) => o.seq > after && (!status || o.status === status) && (shift === null || o.shift === shift) && (q === null || o.q === q));
  const page = rows.slice(0, limit);
  const enc = (n: number) => btoa(String(n)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return { examId: w.examId, items: page.map(objView), nextCursor: rows.length > limit ? enc(page[page.length - 1]!.seq) : null };
});

reg('POST', `${EX}/objections/decide`, ['key_expert'], (c) => {
  const w = wo(c.examId);
  const latest = latestKey(w);
  if (!latest) throw conflict('NO_KEY_PUBLISHED', 'no answer key has been published yet');
  const kv = (c.body as { keyVersion?: number }).keyVersion ?? latest.version;
  keyOf(w, kv);
  return { examId: w.examId, keyVersion: kv, ...decideFiled(w, kv) };
});

/* ================================================================== scoring */
const specView = (s: World['specs'][number]) => ({ version: s.version, spec: s.spec, reason: s.reason, createdBy: s.createdBy, createdAt: iso(s.createdAtMs) });

reg('GET', `${EX}/scoring/summary`, ['results_officer', 'key_expert'], (c) => {
  const w = wo(c.examId);
  const k = w.counters;
  const flagged = unresolved(w).filter((i) => FLAG_KINDS.includes(i.kind)).length;
  const eligible = eligibleNow(w);
  const latest = latestKey(w);
  const scored = (v: number) => scoredAt(w, v);
  return {
    examId: w.examId,
    sheets: { known: k.stored, read: k.read, eligible, ineligible: flagged + k.voided, flagged, voided: k.voided, unscorableResponses: 0 },
    keyVersions: w.versions.map((v) => ({ version: v.version, status: v.status, final: v.finalisedAtMs !== null, scored: scored(v.version), pending: Math.max(0, eligible - scored(v.version)) })),
    latestKeyVersion: latest?.version ?? null,
    finalKeyVersion: finalKey(w)?.version ?? null,
    pendingScoring: latest ? Math.max(0, eligible - scored(latest.version)) : 0,
    rescoreRuns: [...w.rescores].reverse().slice(0, 10).map((r) => {
      const v = rescoreView(w, r);
      return { runId: v.runId, keyVersion: v.keyVersion, state: v.state, total: v.total, chunksTotal: v.chunksTotal, chunksDone: v.chunksDone };
    }),
    normalisationRuns: [...w.norms].reverse().slice(0, 10).map((n) => {
      const v = normView(w, n);
      return { normRunId: v.normRunId, keyVersion: v.keyVersion, specVersion: v.specVersion, final: v.final, state: v.state, eligible: v.eligible, inputDigest: v.inputDigest };
    }),
  };
});

reg('GET', `${EX}/scoring/runs`, ['results_officer', 'key_expert'], (c) => {
  const w = wo(c.examId);
  return { examId: w.examId, runs: w.rescores.map((r) => rescoreView(w, r)) };
});

reg('POST', `${EX}/scoring/rescore`, OFFICER, (c) => {
  const w = wo(c.examId);
  const latest = latestKey(w);
  if (!latest) throw conflict('NO_KEY_PUBLISHED', 'no key version has been published yet');
  const kv = (c.body as { keyVersion?: number }).keyVersion ?? latest.version;
  const run = w.rescores.filter((r) => r.keyVersion === kv).pop();
  if (!run) throw err(404, 'NO_SUCH_VERSION', `key version ${kv} is not known to scoring`);
  const v = rescoreView(w, run);
  return { examId: w.examId, runId: run.runId, keyVersion: kv, state: v.state, requeuedChunks: v.state === 'RUNNING' ? v.chunksTotal - v.chunksDone : 0, audited: v.state !== 'RUNNING', missingScores: 0 };
});

reg('GET', `${EX}/scoring/normalisation/specs`, OFFICER, (c) => {
  const w = wo(c.examId);
  return { examId: w.examId, latestVersion: w.specs[w.specs.length - 1]!.version, specs: w.specs.map(specView) };
});

reg('POST', `${EX}/scoring/normalisation/specs`, OFFICER, (c) => {
  const w = wo(c.examId);
  const b = c.body as { spec?: Record<string, unknown>; reason?: string };
  if (!b.reason || b.reason.trim().length < 3) throw bad('reason: at least 3 characters are required');
  const s = b.spec ?? {};
  const problems: string[] = [];
  const sd = (s.sd ?? 'population') as string;
  if (sd !== 'population' && sd !== 'sample') problems.push('sd must be "population" or "sample"');
  const rounding = Number(s.rounding ?? 2);
  if (![0, 1, 2].includes(rounding)) problems.push('rounding must be 0, 1 or 2');
  const overrides: Record<string, { mean?: number; sd?: number }> = {};
  for (const [k, v] of Object.entries((s.overrides ?? {}) as Record<string, { mean?: number; sd?: number }>)) {
    if (!SHIFTS.includes(Number(k))) problems.push(`overrides: "${k}" is not a shift of this exam`);
    else if ((v.mean !== undefined && !(v.mean >= 0 && v.mean <= 150)) || (v.sd !== undefined && !(v.sd > 0 && v.sd <= 150))) problems.push(`overrides[${k}]: mean must be 0..150 and sd greater than 0`);
    else overrides[k] = { ...(v.mean !== undefined ? { mean: v.mean } : {}), ...(v.sd !== undefined ? { sd: v.sd } : {}) };
  }
  if (problems.length) throw err(400, 'INVALID_SPEC', 'invalid normalisation spec', problems);
  const next = { version: w.specs.length + 1, spec: { method: 'zscore-v1', sd: sd as 'population' | 'sample', rounding, overrides }, reason: b.reason.trim(), createdBy: c.session!.sub, createdAtMs: mockNow() };
  w.specs.push(next);
  return new Reply(201, { examId: w.examId, version: next.version, spec: next.spec });
});

reg('GET', `${EX}/scoring/normalisation/runs`, OFFICER, (c) => {
  const w = wo(c.examId);
  return { examId: w.examId, runs: [...w.norms].reverse().map((n) => normView(w, n)) };
});
reg('GET', `${EX}/scoring/normalisation/runs/:id`, OFFICER, (c) => {
  const w = wo(c.examId);
  const n = w.norms.find((x) => x.normRunId === c.params.id);
  if (!n) throw err(404, 'NO_SUCH_RUN', 'no such normalisation run');
  const v = normView(w, n);
  return { ...v, spec: w.specs.find((s) => s.version === n.specVersion)!.spec, statistics: v.state === 'DONE' ? normStats(w, n) : null };
});
reg('POST', `${EX}/scoring/normalisation/runs`, OFFICER, (c) => {
  const w = wo(c.examId);
  const b = c.body as { keyVersion?: number; specVersion?: number; final?: boolean };
  const latest = latestKey(w);
  if (!latest) throw conflict('NO_KEY_PUBLISHED', 'no key version has been published yet');
  const kv = b.keyVersion ?? latest.version;
  keyOf(w, kv);
  const sv = b.specVersion ?? w.specs[w.specs.length - 1]!.version;
  if (!w.specs.some((s) => s.version === sv)) throw err(404, 'NO_SUCH_SPEC', `normalisation spec version ${sv} does not exist`);
  const final = b.final === true;
  const reasons: string[] = [];
  if (final) reasons.push(...finalNormReasons(w, kv));
  else {
    const rs = w.rescores.filter((r) => r.keyVersion === kv).pop();
    if (!rs) reasons.push(`key version ${kv} has no re-score run`);
    else {
      const v = rescoreView(w, rs);
      if (v.state === 'RUNNING') reasons.push(`key version ${kv} is still being scored (${v.chunksDone}/${v.chunksTotal} chunks): a normalisation over some shifts only would be wrong`);
    }
  }
  if (reasons.length) throw err(409, final ? 'FINAL_NORMALISATION_REFUSED' : 'NORMALISATION_REFUSED', final ? 'final normalisation refused' : 'normalisation refused', { reasons });
  const running = w.norms.find((n) => n.keyVersion === kv && n.specVersion === sv && n.final === final && normView(w, n).state === 'RUNNING');
  const run = running ?? startNorm(w, { keyVersion: kv, specVersion: sv, final, by: c.session!.sub });
  return accepted({ examId: w.examId, normRunId: run.normRunId, keyVersion: kv, specVersion: sv, final, alreadyRunning: !!running });
});

/* ================================================================== results */
const normRunOf = (w: World, id: string | null) => (id ? w.norms.find((n) => n.normRunId === id) : undefined);

reg('GET', `${EX}/results/pipeline`, ['results_officer', 'helpdesk'], (c) => {
  const w = wo(c.examId);
  const pf = preflight(w, null);
  const runs = [...w.norms].reverse().slice(0, 5).map((n) => {
    const v = normView(w, n);
    const marks = n.normRunId === pf.normRunId ? pf.marksReceived : v.state === 'DONE' ? n.eligible : 0;
    return { normRunId: n.normRunId, keyVersion: n.keyVersion, specVersion: n.specVersion, final: n.final, eligible: n.eligible, marksReceived: marks, inputDigest: n.inputDigest, completedAt: v.completedAt };
  });
  const live = liveRevision(w);
  return {
    examId: w.examId,
    now: iso(),
    keys: { latest: latestKey(w)?.version ?? null, final: finalKey(w)?.version ?? null },
    normRuns: runs,
    inputs: { marks: runs[0]?.marksReceived ?? 0, candidates: w.populated ? eligibleNow(w) : 0, posts: w.populated ? 40 * POSTS_PER_DEPT : 0, vacancies: w.populated ? TOTAL_VAC : 0 },
    preflight: { ok: pf.ok, normRunId: pf.normRunId, blockers: pf.blockers, blockerDetails: pf.blockerDetails, warnings: pf.warnings },
    liveRevision: live?.revision ?? null,
    revisions: w.revisions.map((r) => manifestOf(w, r)),
  };
});

reg('GET', `${EX}/results/revisions`, ['results_officer', 'helpdesk'], (c) => {
  const w = wo(c.examId);
  return { examId: w.examId, now: iso(), liveRevision: liveRevision(w)?.revision ?? null, revisions: w.revisions.map((r) => manifestOf(w, r)) };
});
const revOf = (w: World, n: number): MRev => w.revisions.find((r) => r.revision === n) ?? ((): never => { throw notFound(`revision ${n} does not exist`); })();
reg('GET', `${EX}/results/revisions/:revision`, ['results_officer', 'helpdesk'], (c) => {
  const w = wo(c.examId);
  return manifestOf(w, revOf(w, Number(c.params.revision)));
});

function readable(w: World, n?: number): MRev {
  const now = mockNow();
  const r = n === undefined ? w.revisions.find((x) => x.status === 'PUBLISHED') : revOf(w, n);
  if (!r || !((r.status === 'PUBLISHED' || r.status === 'SUPERSEDED') && r.publishAtMs <= now)) {
    const pending = w.revisions.filter((x) => ['STAGING', 'STAGED', 'PUBLISHED'].includes(x.status)).pop();
    throw err(403, 'NOT_PUBLISHED', `${n === undefined ? 'the result' : `revision ${n}`} is not published yet; results are only readable from the announced minute`, { pending: pending ? { revision: pending.revision, status: pending.status, publishAt: iso(pending.publishAtMs) } : null });
  }
  if (w.meritDropped) throw err(503, 'MERIT_ROWS_MISSING', `the merit rows of revision ${r.revision} are missing; an administrator must run POST /api/v1/exams/${w.examId}/results/merit/rebuild`);
  return r;
}

reg('GET', `${EX}/results/revisions/:revision/diff`, OFFICER, (c) => {
  const w = wo(c.examId);
  const r = readable(w, Number(c.params.revision));
  if (!r.previousRevision) throw err(422, 'NO_PREVIOUS_REVISION', `revision ${r.revision} is the first publication: there is nothing to compare it with`);
  const limit = Math.min(1000, Math.max(1, Number(c.query.get('limit') ?? 200) || 200));
  const start = c.query.get('cursor') ? Number(c.query.get('cursor')) : 0;
  const end = Math.min(r.changedCount, start + limit);
  const items = Array.from({ length: Math.max(0, end - start) }, (_, i) => diffRow(w, r, start + i));
  return { revision: r.revision, previousRevision: r.previousRevision, reason: r.reason, changedCount: r.changedCount, items, nextCursor: end < r.changedCount ? String(end) : null };
});

reg('POST', `${EX}/results/revisions`, OFFICER, (c) => {
  const w = wo(c.examId);
  const b = c.body as { normRunId?: string; publishAt?: string; reason?: string };
  const publishAt = Date.parse(b.publishAt ?? '');
  if (Number.isNaN(publishAt)) throw err(422, 'INVALID_PUBLISH_AT', 'publishAt must be an ISO-8601 timestamp');
  const pf = preflight(w, b.normRunId ?? null);
  if (!pf.ok) throw err(409, 'PREFLIGHT_FAILED', 'the publication gate is closed: nothing was staged', { blockers: pf.blockers });
  const busy = w.revisions.find((r) => r.status === 'STAGING' || r.status === 'STAGED');
  if (busy) throw conflict('REVISION_IN_PROGRESS', `revision ${busy.revision} is still ${busy.status}: publish or withdraw it before staging another`, { revision: busy.revision, status: busy.status });
  const live = w.revisions.find((r) => r.status === 'PUBLISHED');
  const next = Math.max(0, ...w.revisions.map((r) => r.revision)) + 1;
  const reason = b.reason?.trim() || null;
  if (next >= 2 && !reason) throw err(422, 'REASON_REQUIRED', 'a reason is required for every revision after the first');
  const now = mockNow();
  const kind = live ? 'CORRECTION' : 'INITIAL';
  let at = publishAt;
  if (kind === 'INITIAL' && at < now) throw err(422, 'PUBLISH_AT_IN_PAST', `publishAt ${iso(at)} is already past (exam clock ${iso(now)})`);
  if (kind === 'CORRECTION' && at < now) at = now;
  const run = normRunOf(w, pf.normRunId)!;
  const prev = live ?? w.revisions.filter((r) => r.status === 'SUPERSEDED').pop();
  const rev: MRev = {
    revision: next,
    kind,
    status: 'STAGING',
    publishAtMs: at,
    publishedAtMs: null,
    normRunId: run.normRunId,
    keyVersion: run.keyVersion,
    specVersion: run.specVersion,
    count: run.eligible,
    digest: [...uuidFrom(`rev:${next}:${run.normRunId}`).replace(/-/g, ''), ...uuidFrom(`rev2:${next}:${run.normRunId}`).replace(/-/g, '')].join(''),
    reason,
    previousRevision: live?.revision ?? null,
    changedCount: kind === 'CORRECTION' ? 3_000 + (run.specVersion * 977 + run.keyVersion * 541) % 4_000 : 0,
    tieGroups: 2_114,
    tieCandidates: 4_388,
    lookupReady: false,
    createdBy: c.session!.sub,
    createdAtMs: now,
    stagedAtMs: null,
    withdrawnAtMs: null,
    withdrawReason: null,
    startWall: wall(),
    settled: false,
  };
  void prev;
  w.revisions.push(rev);
  if (kind === 'INITIAL') {
    // the public countdown on the home page and the result lookup follow the officer's minute
    W.publishAt = at;
    setScenario({ results: 'announced' });
  }
  return accepted({ ...manifestOf(w, rev), warnings: pf.warnings, replayed: false });
});

reg('POST', `${EX}/results/revisions/:revision/withdraw`, OFFICER, (c) => {
  const w = wo(c.examId);
  const r = revOf(w, Number(c.params.revision));
  const reason = String((c.body as { reason?: string }).reason ?? '').trim();
  if (reason.length < 3) throw bad('reason: at least 3 characters are required');
  if (r.status === 'WITHDRAWN') return { ...manifestOf(w, r), alreadyWithdrawn: true };
  if (r.status !== 'STAGING' && r.status !== 'STAGED') throw conflict('NOT_WITHDRAWABLE', `revision ${r.revision} is ${r.status}: a published revision is never withdrawn, stage a numbered correction instead`);
  if (r.status === 'STAGED' && r.lookupReady && r.publishAtMs <= mockNow()) throw conflict('ALREADY_LIVE', `revision ${r.revision}'s announced minute has passed and lookup serves it: stage a correction instead`);
  r.status = 'WITHDRAWN';
  r.withdrawnAtMs = mockNow();
  r.withdrawReason = reason;
  if (r.kind === 'INITIAL') setScenario({ results: 'not' });
  return { ...manifestOf(w, r), alreadyWithdrawn: false };
});

reg('GET', `${EX}/results/merit`, OFFICER, (c) => {
  const w = wo(c.examId);
  const r = readable(w, c.query.get('revision') ? Number(c.query.get('revision')) : undefined);
  const limit = Math.min(1000, Math.max(1, Number(c.query.get('limit') ?? 100) || 100));
  const cursor = Number(c.query.get('cursor') ?? 0) || 0;
  const end = Math.min(r.count, cursor + limit);
  const items = Array.from({ length: Math.max(0, end - cursor) }, (_, i) => {
    const m = meritRow(w, r, cursor + i + 1);
    const sel = selectedPostOf(m.position);
    return { position: m.position, rank: m.rank, rollNo: m.rollNo, name: m.name, normalisedX100: m.normalisedX100, rawX100: m.rawX100, wrong: m.wrong, shift: m.shift, selection: sel };
  });
  const next = w.revisions.find((x) => x.previousRevision === r.revision && (x.status === 'PUBLISHED' || x.status === 'SUPERSEDED'));
  return { revision: r.revision, status: r.status, valid: r.status === 'PUBLISHED', supersededBy: next?.revision ?? null, count: r.count, digest: r.digest, items, nextCursor: end < r.count ? end : null };
});

reg('GET', `${EX}/results/merit/:rollNo`, [...OFFICER, 'helpdesk'], (c) => {
  const w = wo(c.examId);
  const live = readable(w);
  const roll = c.params.rollNo!;
  const idx = Number(/^SG26(\d{6})$/.exec(roll)?.[1] ?? 0);
  const now = mockNow();
  const rows = w.revisions
    .filter((r) => (r.status === 'PUBLISHED' || r.status === 'SUPERSEDED') && r.publishAtMs <= now)
    .sort((a, b) => b.revision - a.revision)
    .map((r) => {
      const p = idx ? positionOf(r, idx) : null;
      if (p === null) return null;
      const m = meritRow(w, r, p);
      return {
        revision: r.revision,
        valid: r.status === 'PUBLISHED',
        reason: r.reason,
        publishedAt: iso(r.publishedAtMs ?? r.publishAtMs),
        rank: m.rank,
        position: m.position,
        normalisedX100: m.normalisedX100,
        rawX100: m.rawX100,
        wrong: m.wrong,
        shift: m.shift,
        selection: selectedPostOf(m.position),
        name: m.name,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  if (!rows.length) throw notFound(`no published result for roll number ${roll}`);
  const masked = c.session?.role === 'helpdesk';
  const name = masked ? rows[0]!.name.split(' ').map((s) => `${s[0]}***`).join(' ') : rows[0]!.name;
  const strip = ({ name: _n, ...rest }: (typeof rows)[number]) => rest;
  return { rollNo: roll, name, liveRevision: live.revision, current: rows[0]!.revision === live.revision ? strip(rows[0]!) : null, history: rows.map(strip) };
});

reg('GET', `${EX}/results/selections`, OFFICER, (c) => {
  const w = wo(c.examId);
  const r = readable(w, c.query.get('revision') ? Number(c.query.get('revision')) : undefined);
  const only = c.query.get('deptId');
  const next = w.revisions.find((x) => x.previousRevision === r.revision && (x.status === 'PUBLISHED' || x.status === 'SUPERSEDED'));
  const departments = [];
  for (let d = 1; d <= 40; d++) {
    if (only && only !== `dept-${pad(d)}`) continue;
    const posts = [];
    for (let k = 1; k <= POSTS_PER_DEPT; k++) {
      const slot = (d - 1) * POSTS_PER_DEPT + k;
      const vac = vacanciesOf(d, k);
      const selected = Array.from({ length: vac }, (_, i) => meritRow(w, r, slot + 80 * i)).map((m) => ({ rollNo: m.rollNo, name: m.name, rank: m.rank, position: m.position, normalisedX100: m.normalisedX100 }));
      posts.push({ postId: postIdOf(d, k), title: `${DEPARTMENT_NAMES[d - 1]} · Post ${k}`, vacancies: vac, selected });
    }
    departments.push({ deptId: `dept-${pad(d)}`, deptName: DEPARTMENT_NAMES[d - 1]!, posts });
  }
  return { revision: r.revision, status: r.status, valid: r.status === 'PUBLISHED', supersededBy: next?.revision ?? null, departments };
});

reg('POST', `${EX}/results/merit/drop`, ['admin'], (c) => {
  const w = wo(c.examId);
  const busy = w.revisions.find((r) => r.status === 'STAGING');
  if (busy) throw conflict('STAGING_IN_PROGRESS', `revision ${busy.revision} is still being staged; its rows are in use`);
  const revs = w.revisions.filter((r) => ['STAGED', 'PUBLISHED', 'SUPERSEDED'].includes(r.status));
  w.meritDropped = true;
  return { examId: w.examId, deletedMerit: revs.reduce((s, r) => s + r.count, 0), deletedSelections: revs.length * TOTAL_VAC, revisions: revs.map((r) => r.revision) };
});

reg('POST', `${EX}/results/merit/rebuild`, ['admin'], (c) => {
  const w = wo(c.examId);
  const revs = w.revisions.filter((r) => ['STAGED', 'PUBLISHED', 'SUPERSEDED'].includes(r.status));
  const wasDropped = w.meritDropped;
  const bad1 = scn.violation && revs.length ? revs[revs.length - 1]!.revision : null;
  const items = revs.map((r) => {
    const miss = r.revision === bad1;
    const rebuilt = miss ? `${r.digest.slice(0, 40)}${'0'.repeat(24)}` : r.digest;
    return {
      revision: r.revision,
      status: r.status,
      expectedDigest: r.digest,
      rebuiltDigest: rebuilt,
      ledgerDigest: r.digest,
      match: !miss,
      restored: !miss && wasDropped,
      rows: r.count,
      ...(miss ? { note: 'recomputed digest differs from the sealed digest' } : {}),
    };
  });
  const ok = items.every((i) => i.match);
  if (ok || items.some((i) => i.restored)) w.meritDropped = items.some((i) => !i.match) ? w.meritDropped : false;
  w.rebuilds++;
  return { examId: w.examId, revisions: items, allMatch: ok, replayedEvents: 1_880 + revs.length * 3, ledgerPages: 2 + revs.length };
});

/* ------------------------------------------------------------------ departments */
reg('GET', `${EX}/departments`, ['results_officer', 'helpdesk'], (c) => {
  const w = wo(c.examId);
  return { examId: w.examId, departments: w.populated ? deptList(w) : [] };
});
// per-department delivery history is answered by dept.ts, whose feed it has to match

export { CHUNK_MS, digestFor, missingSheets, decisionNote, person, HOUR };
