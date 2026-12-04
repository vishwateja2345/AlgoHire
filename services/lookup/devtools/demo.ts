import { randomUUID } from 'node:crypto';
import { QUEUES, registry } from '@ph/contracts';
import type { Envelope } from '@ph/contracts';
import { Broker, createLogger, hmacHex, sleep } from '@ph/kernel';
import { mintToken } from '../tokens';

/**
 * Developer tool: publishes a complete demo history of one exam (candidates, cards, results) DIRECTLY into the three lookup queues
 * (default exchange, routing key = queue name), so no other service ever sees it. Used for smoke tests and the benchmark.
 *
 *   npx tsx services/lookup/devtools/demo.ts --exam demo-1 --candidates 3000 --publish-in-seconds 20
 */
export const demoCandidateId = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
export const demoRoll = (n: number): string => `SG26${String(n).padStart(6, '0')}`;
export const demoDob = (n: number): string => `${1985 + (n % 20)}-${String((n % 12) + 1).padStart(2, '0')}-${String((n % 27) + 1).padStart(2, '0')}`;

const env = (type: string, examId: string, payload: unknown, occurredAt: string): Envelope => ({
  id: randomUUID(),
  type,
  version: registry.get(type).current,
  examId,
  occurredAt,
  producer: 'demo',
  traceId: randomUUID().slice(0, 16),
  causationId: null,
  key: null,
  payload,
});

const pages = <T>(xs: T[], size: number): T[][] => Array.from({ length: Math.ceil(xs.length / size) }, (_, i) => xs.slice(i * size, (i + 1) * size));

export interface DemoOptions {
  examId: string;
  candidates: number;
  publishAtIso: string;
  qrSecret: string;
  /** also stage a correction revision announced at this instant */
  correctionAtIso?: string;
  /** timestamp used inside the events; fixing it makes two demo exams byte-for-byte comparable */
  nowIso?: string;
}

export function demoHistory(o: DemoOptions): Envelope[] {
  const now = o.nowIso ?? new Date().toISOString();
  const ns = Array.from({ length: o.candidates }, (_, i) => i + 1);
  const out: Envelope[] = [];
  out.push(
    env('exam.created', o.examId, { name: 'Saptagiri Recruitment 2026 (demo)', shortName: 'SRB26', year: 2026, shifts: [{ id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' }], applicationOpensAt: now, applicationClosesAt: now, feePaise: 50_000, objectionFeePaise: 10_000, questionsPerShift: 150, options: ['A', 'B', 'C', 'D'], marking: { correct: 100, wrong: -25, blank: 0 } }, now),
  );
  for (const part of pages(ns, 500)) {
    out.push(
      env(
        'application.completed',
        o.examId,
        {
          items: part.map((n) => ({ candidateId: demoCandidateId(n), rollNo: demoRoll(n), name: `Demo Candidate ${n}`, dob: demoDob(n), phone: '9999999999', email: `c${n}@example.org`, category: 'GEN', needs: { groundFloor: false, scribe: false }, districtPrefs: ['D01'], postPrefs: [], submittedAt: now, photo: { key: `photos/${n}`, version: 1, sha256: 'x' }, waived: false })),
        },
        now,
      ),
    );
  }
  out.push(env('card.queued', o.examId, { runId: 'run-1', items: ns.slice(0, 500).map((n) => ({ candidateId: demoCandidateId(n), rollNo: demoRoll(n), ordinal: n })) }, now));
  out.push(env('cards.run_progress', o.examId, { runId: 'run-1', total: o.candidates, done: Math.min(200, o.candidates), failed: 0, ratePerSec: 50, state: 'RUNNING' }, now));
  const issued = (n: number, version: number) => ({
    candidateId: demoCandidateId(n),
    rollNo: demoRoll(n),
    version,
    token: mintToken(o.qrSecret, demoCandidateId(n), version),
    objectKey: `cards/${n}/v${version}.pdf`,
    runId: 'run-1',
    centre: { id: `C-${String((n % 40) + 1).padStart(3, '0')}`, name: `Govt College ${(n % 40) + 1}`, district: 'Tirupati', address: 'Main Rd' },
    shift: { id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' },
    seatNo: n + version,
    accommodations: { groundFloor: false, scribe: false },
    photoVersion: 1,
    urgent: false,
    issuedAt: now,
  });
  for (const part of pages(ns, 500)) out.push(env('card.issued', o.examId, { items: part.map((n) => issued(n, 1)) }, now));
  const moved = ns.filter((n) => n % 10 === 0);
  for (const part of pages(moved, 500)) {
    out.push(env('card.invalidated', o.examId, { items: part.map((n) => ({ candidateId: demoCandidateId(n), rollNo: demoRoll(n), version: 1, token: mintToken(o.qrSecret, demoCandidateId(n), 1), reason: 'SEAT_CHANGED', invalidatedAt: now })) }, now));
    out.push(env('card.issued', o.examId, { items: part.map((n) => issued(n, 2)) }, now));
  }
  out.push(env('cards.run_completed', o.examId, { runId: 'run-1', total: o.candidates, done: o.candidates, failed: 0, durationMs: 1000 }, now));

  const row = (n: number, revision: number) => ({
    candidateId: demoCandidateId(n),
    rollNo: demoRoll(n),
    name: `Demo Candidate ${n}`,
    shift: 1,
    rank: n,
    position: n,
    normalisedX100: 15_000 - n,
    rawX100: 14_800 - n,
    correct: 130,
    wrong: 8,
    blank: 12,
    sheetId: `sheet-${n}`,
    imageKey: `sheets/${n}.png`,
    keyVersion: revision,
    specVersion: 1,
    selection: n % 4 === 0 ? { deptId: 'dept-01', postId: 'dept-01-P1', postTitle: 'Junior Assistant' } : null,
    change: revision > 1 ? { prevRevision: 1, prevRank: n, prevNormalisedX100: 15_000 - n - 25, prevSelection: null } : null,
    explain:
      revision > 1 && n % 50 === 0
        ? { prev: { keyVersion: 1, specVersion: 1, rawX100: 14_775 - n, normalisedX100: 14_975 - n }, rawDeltaX100: 25, normalisedDeltaX100: 25, reasons: [{ q: 12, kind: 'ANSWER_CHANGED', before: 'B', after: 'C', yourAnswer: 'C', deltaX100: 125 }], normalisation: null }
        : null,
  });
  const revision = (r: number, at: string) => {
    out.push(
      env(
        'result.revision_staged',
        o.examId,
        { revision: r, previousRevision: r > 1 ? r - 1 : null, kind: r > 1 ? 'CORRECTION' : 'INITIAL', publishAt: at, normRunId: `norm-${r}`, keyVersion: r, specVersion: 1, count: o.candidates, digest: hmacHex('demo', `revision-${r}`), reason: r > 1 ? 'Answer key revised' : 'Initial publication', changedCount: r > 1 ? Math.floor(o.candidates / 50) : 0 },
        now,
      ),
    );
    pages(ns, 500).forEach((part, page) => out.push(env('result.rows', o.examId, { revision: r, page, items: part.map((n) => row(n, r)) }, now)));
  };
  revision(1, o.publishAtIso);
  if (o.correctionAtIso) revision(2, o.correctionAtIso);
  return out;
}

const QUEUE_LIST = [QUEUES.lookupCards, QUEUES.lookupResults, QUEUES.lookupTimeline];

/** Publishes straight into the lookup queues that bind each event type (never into the shared topic exchange). */
export async function publishDemo(amqpUrl: string, events: Envelope[]): Promise<number> {
  const broker = new Broker(amqpUrl, createLogger('lookup-demo', 'demo', 'warn'));
  await broker.start();
  let n = 0;
  try {
    for (const e of events) {
      for (const q of QUEUE_LIST) {
        if (!(q.bindings as string[]).includes(e.type)) continue;
        await broker.publish({ exchange: '', routingKey: q.name, body: e, options: { messageId: e.id } });
        n++;
      }
    }
    await sleep(100);
  } finally {
    await broker.close();
  }
  return n;
}

function flag(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

async function main(): Promise<void> {
  const examId = flag('exam') ?? `demo-${randomUUID().slice(0, 6)}`;
  const candidates = Number(flag('candidates', '3000'));
  const inSeconds = Number(flag('publish-in-seconds', '20'));
  const correctionIn = flag('correction-in-seconds');
  const qrSecret = process.env.QR_SECRET ?? 'dev-only-qr-secret';
  const publishAtIso = flag('publish-at') ?? new Date(Date.now() + inSeconds * 1000).toISOString();
  const events = demoHistory({ examId, candidates, publishAtIso, qrSecret, nowIso: flag('now'), correctionAtIso: correctionIn ? new Date(Date.now() + Number(correctionIn) * 1000).toISOString() : undefined });
  const sent = await publishDemo(process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672', events);
  console.log(JSON.stringify({ examId, candidates, events: events.length, messages: sent, publishAt: publishAtIso, sampleRoll: demoRoll(1), sampleDob: demoDob(1) }));
}

if (process.argv[1]?.endsWith('demo.ts') || process.argv[1]?.endsWith('demo.js')) void main();
