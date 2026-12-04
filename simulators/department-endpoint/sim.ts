import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The "department endpoint" simulator: what a recruiting department's server does with a signed notification, plus switches
 * to make it misbehave. It verifies signatures with its OWN implementation of the documented procedure (not the platform's
 * code), so a bug on either side shows up as a signature failure instead of cancelling out.
 *
 *   POST /hook/:deptId        verify -> record -> reply per switches
 *   switches                  down (503) | failNext n (500 for the next n requests) | slowMs (delay the reply) |
 *                             badSignatureCheck (the department's verification is broken: it rejects everything with 401)
 *   ground truth              what was really received: events, duplicates, signature failures, gaps, ordering
 */

export interface Switches {
  down?: boolean;
  failNext?: number;
  slowMs?: number;
  badSignatureCheck?: boolean;
}

export interface ReceivedEvent {
  eventId: string;
  seq: number;
  revision: number | null;
  kind: string | null;
  examId: string;
  deptId: string;
  /** requests accepted for this event id (1 = exactly once; more = the platform re-sent it) */
  deliveries: number;
  firstReceivedAt: string;
  lastReceivedAt: string;
}

interface DeptLog {
  examId: string;
  deptId: string;
  events: Map<string, ReceivedEvent>;
  seenSeqs: Set<number>;
  maxSeq: number;
  arrivals: Array<{ eventId: string; seq: number; duplicate: boolean }>;
  outOfOrder: number;
  duplicates: number;
  signatureFailures: number;
  staleTimestamps: number;
  unverified: number;
  malformed: number;
  rejectedDown: number;
  injectedFailures: number;
}

export interface Clocklike {
  nowMs(examId?: string): number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MAX_SKEW_SECONDS = 300;

export class DepartmentSim {
  global: Switches = {};
  readonly perDept = new Map<string, Switches>();
  readonly secrets = new Map<string, string>();
  private readonly failCounters = new Map<string, number>();
  private globalFails = 0;
  private readonly logs = new Map<string, DeptLog>();
  private totals = { requests: 0, accepted: 0, rejected: 0 };

  constructor(private readonly clock: Clocklike) {}

  /* ------------------------------------------------------------ control */

  control(patch: Switches & { secrets?: Record<string, string> }): void {
    const { secrets, ...sw } = patch;
    if (secrets) for (const [d, s] of Object.entries(secrets)) this.secrets.set(d, s);
    this.global = { ...this.global, ...sw };
    if (sw.failNext !== undefined) this.globalFails = sw.failNext;
  }

  controlDept(deptId: string, patch: Switches & { secret?: string }): void {
    const { secret, ...sw } = patch;
    if (secret !== undefined) this.secrets.set(deptId, secret);
    this.perDept.set(deptId, { ...(this.perDept.get(deptId) ?? {}), ...sw });
    if (sw.failNext !== undefined) this.failCounters.set(deptId, sw.failNext);
  }

  snapshot() {
    return {
      global: { ...this.global, failNext: this.globalFails },
      perDept: Object.fromEntries([...this.perDept].map(([d, s]) => [d, { ...s, failNext: this.failCounters.get(d) ?? 0 }])),
      secretsConfigured: [...this.secrets.keys()].sort(),
    };
  }

  reset(o: { secrets?: boolean } = {}): void {
    this.global = {};
    this.perDept.clear();
    this.failCounters.clear();
    this.globalFails = 0;
    this.logs.clear();
    this.totals = { requests: 0, accepted: 0, rejected: 0 };
    if (o.secrets) this.secrets.clear();
  }

  private effective(deptId: string): Required<Switches> {
    const d = this.perDept.get(deptId) ?? {};
    return {
      down: d.down ?? this.global.down ?? false,
      failNext: 0,
      slowMs: d.slowMs ?? this.global.slowMs ?? 0,
      badSignatureCheck: d.badSignatureCheck ?? this.global.badSignatureCheck ?? false,
    };
  }

  private logFor(examId: string, deptId: string): DeptLog {
    const key = `${examId}|${deptId}`;
    let l = this.logs.get(key);
    if (!l) {
      l = { examId, deptId, events: new Map(), seenSeqs: new Set(), maxSeq: 0, arrivals: [], outOfOrder: 0, duplicates: 0, signatureFailures: 0, staleTimestamps: 0, unverified: 0, malformed: 0, rejectedDown: 0, injectedFailures: 0 };
      this.logs.set(key, l);
    }
    return l;
  }

  /* ------------------------------------------------------------ the webhook */

  async hook(deptId: string, raw: Buffer, headers: Record<string, string | undefined>): Promise<{ status: number; body: unknown }> {
    this.totals.requests++;
    let body: { eventId?: string; seq?: number; exam?: string; revision?: number; kind?: string } | null = null;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      body = null;
    }
    const examId = typeof body?.exam === 'string' ? body.exam : '';
    const log = this.logFor(examId, deptId);
    const sw = this.effective(deptId);

    // a dead server answers nothing useful and learns nothing
    if (sw.down) {
      log.rejectedDown++;
      this.totals.rejected++;
      return { status: 503, body: { error: 'DOWN' } };
    }
    const dept = this.failCounters.get(deptId) ?? 0;
    if (dept > 0) {
      this.failCounters.set(deptId, dept - 1);
      log.injectedFailures++;
      this.totals.rejected++;
      return { status: 500, body: { error: 'INJECTED_FAILURE' } };
    }
    if (this.globalFails > 0) {
      this.globalFails--;
      log.injectedFailures++;
      this.totals.rejected++;
      return { status: 500, body: { error: 'INJECTED_FAILURE' } };
    }

    if (!body || typeof body.eventId !== 'string' || typeof body.seq !== 'number') {
      log.malformed++;
      this.totals.rejected++;
      return { status: 400, body: { error: 'MALFORMED' } };
    }

    // signature + replay window, exactly as documented for departments
    const secret = this.secrets.get(deptId);
    let verified = false;
    if (sw.badSignatureCheck) {
      log.signatureFailures++;
      this.totals.rejected++;
      return { status: 401, body: { error: 'BAD_SIGNATURE' } };
    }
    if (secret) {
      const ts = headers['x-ph-timestamp'];
      const sig = headers['x-ph-signature'];
      if (!ts || !sig || !/^\d{1,12}$/.test(ts)) {
        log.signatureFailures++;
        this.totals.rejected++;
        return { status: 401, body: { error: 'MISSING_OR_MALFORMED_SIGNATURE_HEADERS' } };
      }
      const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${ts}.`), raw])).digest('hex')}`);
      const given = Buffer.from(sig);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
        log.signatureFailures++;
        this.totals.rejected++;
        return { status: 401, body: { error: 'BAD_SIGNATURE' } };
      }
      const nowSeconds = Math.floor(this.clock.nowMs(examId || undefined) / 1000);
      if (Math.abs(nowSeconds - Number(ts)) > MAX_SKEW_SECONDS) {
        log.staleTimestamps++;
        this.totals.rejected++;
        return { status: 401, body: { error: 'STALE_TIMESTAMP' } };
      }
      verified = true;
    } else {
      log.unverified++; // no secret configured: accepted, but flagged as never verified
    }
    if (headers['x-ph-event-id'] !== body.eventId || Number(headers['x-ph-seq']) !== body.seq) {
      log.malformed++;
      this.totals.rejected++;
      return { status: 400, body: { error: 'HEADERS_DO_NOT_MATCH_BODY' } };
    }

    // record: this is "the department stored it"
    const nowIso = new Date(this.clock.nowMs(examId || undefined)).toISOString();
    const known = log.events.get(body.eventId);
    if (known) {
      known.deliveries++;
      known.lastReceivedAt = nowIso;
      log.duplicates++;
    } else {
      if (body.seq < log.maxSeq) log.outOfOrder++;
      log.events.set(body.eventId, {
        eventId: body.eventId,
        seq: body.seq,
        revision: typeof body.revision === 'number' ? body.revision : null,
        kind: typeof body.kind === 'string' ? body.kind : null,
        examId,
        deptId,
        deliveries: 1,
        firstReceivedAt: nowIso,
        lastReceivedAt: nowIso,
      });
    }
    log.arrivals.push({ eventId: body.eventId, seq: body.seq, duplicate: !!known });
    log.seenSeqs.add(body.seq);
    log.maxSeq = Math.max(log.maxSeq, body.seq);
    this.totals.accepted++;
    void verified;

    // a slow department processed the notification and is slow to say so (the platform may time out and re-send)
    if (sw.slowMs > 0) await sleep(sw.slowMs);
    return { status: 200, body: { ok: true, duplicate: !!known } };
  }

  /* ------------------------------------------------------------ ground truth */

  received(q: { deptId?: string; examId?: string } = {}) {
    const logs = [...this.logs.values()].filter((l) => (!q.deptId || l.deptId === q.deptId) && (!q.examId || l.examId === q.examId));
    const shape = (l: DeptLog) => ({
      examId: l.examId,
      deptId: l.deptId,
      events: [...l.events.values()].sort((a, b) => a.seq - b.seq),
      received: l.events.size,
      deliveries: l.arrivals.length,
      duplicates: l.duplicates,
      signatureFailures: l.signatureFailures,
      staleTimestamps: l.staleTimestamps,
      unverified: l.unverified,
      malformed: l.malformed,
      outOfOrder: l.outOfOrder,
      /** seq numbers below the highest seen that never arrived: the department would call the pull API for these */
      gaps: Array.from({ length: l.maxSeq }, (_, i) => i + 1).filter((s) => !l.seenSeqs.has(s)),
      maxSeq: l.maxSeq,
      rejectedWhileDown: l.rejectedDown,
      injectedFailures: l.injectedFailures,
    });
    if (q.deptId) {
      const parts = logs.map(shape);
      if (parts.length === 1) return parts[0]!;
      // several exams for one department: aggregate
      return {
        examId: q.examId ?? null,
        deptId: q.deptId,
        events: parts.flatMap((p) => p.events),
        received: parts.reduce((a, p) => a + p.received, 0),
        deliveries: parts.reduce((a, p) => a + p.deliveries, 0),
        duplicates: parts.reduce((a, p) => a + p.duplicates, 0),
        signatureFailures: parts.reduce((a, p) => a + p.signatureFailures, 0),
        staleTimestamps: parts.reduce((a, p) => a + p.staleTimestamps, 0),
        unverified: parts.reduce((a, p) => a + p.unverified, 0),
        malformed: parts.reduce((a, p) => a + p.malformed, 0),
        outOfOrder: parts.reduce((a, p) => a + p.outOfOrder, 0),
        gaps: parts.flatMap((p) => p.gaps),
        maxSeq: Math.max(0, ...parts.map((p) => p.maxSeq)),
        rejectedWhileDown: parts.reduce((a, p) => a + p.rejectedWhileDown, 0),
        injectedFailures: parts.reduce((a, p) => a + p.injectedFailures, 0),
      };
    }
    return { departments: logs.map(shape) };
  }

  stats() {
    const logs = [...this.logs.values()];
    return {
      requests: this.totals.requests,
      accepted: this.totals.accepted,
      rejected: this.totals.rejected,
      events: logs.reduce((a, l) => a + l.events.size, 0),
      duplicates: logs.reduce((a, l) => a + l.duplicates, 0),
      signatureFailures: logs.reduce((a, l) => a + l.signatureFailures, 0),
      staleTimestamps: logs.reduce((a, l) => a + l.staleTimestamps, 0),
      outOfOrder: logs.reduce((a, l) => a + l.outOfOrder, 0),
      rejectedWhileDown: logs.reduce((a, l) => a + l.rejectedDown, 0),
      injectedFailures: logs.reduce((a, l) => a + l.injectedFailures, 0),
      departments: new Set(logs.map((l) => l.deptId)).size,
    };
  }
}
