import http from 'node:http';
import https from 'node:https';
import { Rng, sleep } from '@ph/kernel';
import { serviceUrl } from '@ph/contracts';
import { renderSheet, sha256Hex } from './generate';
import type { SheetSpec } from './generate';

export interface HubJobSpec {
  examId: string;
  hubId: string;
  /** base URL of the platform (the gateway); default env PLATFORM_URL, else the gateway service URL */
  platformUrl?: string;
  /** bearer token for role `hub` with the hubId claim (an operator token may be used to act for another hub) */
  token: string;
  batchId: string;
  expectedSheets?: number;
  sheets: SheetSpec[];
  chunkBytes?: number;
  /** drop the connection (destroy the socket in the middle of a request) once this many bytes were sent in total */
  breakAfterBytes?: number;
  /** drop the connection in the middle of every k-th sheet's upload (after about half of its bytes) */
  breakEverySheets?: number;
  /** after a drop, behave like a restarted hub: re-learn the batch and carry on. Without it the job stops at the drop. */
  autoResume?: boolean;
  /** upload the whole batch a second time afterwards (to learn that everything is a duplicate) */
  duplicateBatch?: boolean;
  /** hub id the second pass pretends to be (another hub uploading the same batch) */
  asHubId?: string;
  asToken?: string;
  asBatchId?: string;
  shuffle?: boolean;
  seed?: string;
  /** POST .../complete when a pass finished (default true) */
  complete?: boolean;
  /** sheets in flight at once (default 1: fully reproducible request order) */
  concurrency?: number;
  maxRetries?: number;
}

export interface PassReport {
  label: string;
  hubId: string;
  batchId: string;
  uploaded: number;
  duplicates: number;
  conflicts: number;
  skippedAlreadyStored: number;
  completed: boolean | null;
  completeError?: string;
  batch?: Record<string, unknown>;
}

export interface HubReport {
  jobId: string;
  state: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'CANCELLED';
  /** true once the job is over, whatever the outcome */
  done: boolean;
  sheetsPlanned: number;
  /** sheets the platform stored as the sheet of their roll (first image or rescan) */
  uploaded: number;
  /** sheets the platform already had (same image, from this or another hub): nothing to send */
  duplicates: number;
  /** a different image than the one stored: kept as a second image, a human decides */
  conflicts: number;
  replaced: number;
  retries: number;
  /** uploads that continued from a server offset > 0 after a drop */
  resumed: number;
  bytesSent: number;
  /** times the simulated hub restarted (lost its state and re-learned the batch) */
  restarts: number;
  drops: number;
  errors: string[];
  passes: PassReport[];
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  sheetsPerSecond: number | null;
}

export const newReport = (jobId: string, sheetsPlanned: number): HubReport => ({
  jobId,
  state: 'QUEUED',
  done: false,
  sheetsPlanned,
  uploaded: 0,
  duplicates: 0,
  conflicts: 0,
  replaced: 0,
  retries: 0,
  resumed: 0,
  bytesSent: 0,
  restarts: 0,
  drops: 0,
  errors: [],
  passes: [],
  startedAt: null,
  finishedAt: null,
  durationMs: null,
  sheetsPerSecond: null,
});

class ConnectionDropped extends Error {}
class Cancelled extends Error {}

interface Res {
  status: number;
  body: any;
  headers: Headers;
}

/**
 * Runs one hub's job against the platform exactly like a real hub: batch -> per sheet a session -> chunks
 * -> complete, over HTTP with a bearer token. Mutates `report` as it goes (progress is visible while running).
 */
export async function runHubJob(spec: HubJobSpec, report: HubReport, opts: { now?: () => string; signal?: AbortSignal } = {}): Promise<void> {
  const now = opts.now ?? (() => new Date().toISOString());
  const base = (spec.platformUrl ?? process.env.PLATFORM_URL ?? serviceUrl('gateway')).replace(/\/$/, '');
  const chunk = Math.max(1, spec.chunkBytes ?? 1024);
  const maxRetries = spec.maxRetries ?? 12;
  const rng = new Rng(spec.seed ?? 'scan-hub');
  const autoResume = spec.autoResume ?? true;
  const t0 = Date.now();
  report.state = 'RUNNING';
  report.startedAt = now();

  let sheets = [...spec.sheets];
  if (spec.shuffle) sheets = rng.shuffle(sheets);
  const faults = { breakPending: spec.breakAfterBytes !== undefined, ordinal: 0 };

  const cancelled = () => {
    if (opts.signal?.aborted) throw new Cancelled('job cancelled');
  };

  async function call(method: string, path: string, token: string, o: { body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}): Promise<Res> {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(o.headers ?? {}) };
    let body: Buffer | string | undefined;
    if (o.raw) body = o.raw;
    else if (o.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(o.body);
    }
    const res = await fetch(base + path, { method, headers, body: body as RequestInit['body'], signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    let json: unknown = text;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: json, headers: res.headers };
  }

  /** a request that survives a flaky network / a restarting platform: retries 5xx and connection errors with back-off */
  async function reliable(method: string, path: string, token: string, o: { body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}): Promise<Res> {
    for (let attempt = 0; ; attempt++) {
      cancelled();
      try {
        const r = await call(method, path, token, o);
        if (r.status < 500 && r.status !== 429) return r;
        if (attempt >= maxRetries) throw new Error(`${method} ${path} kept failing with ${r.status}`);
      } catch (e) {
        if (e instanceof Cancelled || attempt >= maxRetries) throw e;
      }
      report.retries++;
      await sleep(Math.min(1500, 40 * 2 ** attempt) + rng.int(0, 30));
    }
  }

  /** PATCH that may be cut off after `sendBytes` bytes: the socket is destroyed in the middle of the body */
  function patchWithDrop(path: string, token: string, offset: number, piece: Buffer, sendBytes: number): Promise<never> {
    const url = new URL(base + path);
    const mod = url.protocol === 'https:' ? https : http;
    return new Promise<never>((_, reject) => {
      const fail = () => reject(new ConnectionDropped(`connection dropped after ${sendBytes} of ${piece.length} bytes`));
      const req = mod.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'upload-offset': String(offset), 'content-length': String(piece.length) } });
      req.on('error', fail);
      req.on('close', fail);
      req.flushHeaders();
      if (sendBytes > 0) req.write(piece.subarray(0, sendBytes));
      setTimeout(() => req.destroy(), 15);
    });
  }

  async function pass(label: string, p: { hubId: string; token: string; batchId: string; skipStored: boolean }): Promise<void> {
    const pr: PassReport = { label, hubId: p.hubId, batchId: p.batchId, uploaded: 0, duplicates: 0, conflicts: 0, skippedAlreadyStored: 0, completed: null };
    report.passes.push(pr);
    const post = { examId: spec.examId, batchId: p.batchId, expectedSheets: spec.expectedSheets ?? spec.sheets.length };
    let stored = new Set<string>();

    /** (re)learn the batch: creates it the first time, afterwards tells which rolls the platform already holds */
    async function learnBatch(): Promise<void> {
      const r = await reliable('POST', `/api/v1/hubs/${p.hubId}/batches`, p.token, { body: post });
      if (r.status >= 400) throw new Error(`create batch failed: ${r.status} ${JSON.stringify(r.body)}`);
      stored = new Set((r.body.storedRolls as string[] | undefined) ?? []);
      pr.batch = r.body;
    }
    await learnBatch();

    const outcome = (view: { status?: string; outcome?: string | null }) => {
      if (view.status === 'DUPLICATE' || view.outcome === 'DUPLICATE') {
        report.duplicates++;
        pr.duplicates++;
      } else if (view.outcome === 'CONFLICT') {
        report.conflicts++;
        pr.conflicts++;
      } else {
        report.uploaded++;
        pr.uploaded++;
        if (view.outcome === 'REPLACED') report.replaced++;
      }
    };

    async function uploadOne(sheet: SheetSpec, ordinal: number): Promise<void> {
      const bytes = renderSheet(sheet, spec.seed ?? 'scan-hub');
      const sha = sha256Hex(bytes);
      const sheetBreak = spec.breakEverySheets !== undefined && ordinal % spec.breakEverySheets === 0;
      let brokeThisSheet = false;
      for (let attempt = 0; attempt <= maxRetries + 20; attempt++) {
        cancelled();
        const s = await reliable('POST', `/api/v1/hubs/${p.hubId}/batches/${p.batchId}/sheets`, p.token, { body: { examId: spec.examId, rollNo: sheet.rollNo, sha256: sha, size: bytes.length } });
        if (s.status >= 400) throw new Error(`session for ${sheet.rollNo} refused: ${s.status} ${JSON.stringify(s.body?.error ?? s.body)}`);
        const session = s.body as { uploadId: string; offset: number; state: string; status: string; outcome: string | null };
        if (session.state === 'COMPLETE') return outcome(session);
        if (session.offset > 0) report.resumed++; // continuing a session the platform already holds bytes for
        let offset = session.offset;
        try {
          for (;;) {
            cancelled();
            const piece = bytes.subarray(offset, Math.min(offset + chunk, bytes.length));
            // deliberate faults: cut the connection in the middle of this request
            let cut: number | undefined;
            if (faults.breakPending && report.bytesSent + piece.length > spec.breakAfterBytes!) {
              faults.breakPending = false;
              cut = Math.max(0, spec.breakAfterBytes! - report.bytesSent);
            } else if (sheetBreak && !brokeThisSheet && offset + piece.length >= bytes.length / 2) {
              brokeThisSheet = true;
              cut = Math.floor(piece.length / 2);
            }
            if (cut !== undefined) {
              report.bytesSent += cut;
              report.drops++;
              await patchWithDrop(`/api/v1/uploads/${session.uploadId}`, p.token, offset, piece, cut);
            }
            const r = await reliable('PATCH', `/api/v1/uploads/${session.uploadId}`, p.token, { raw: piece, headers: { 'upload-offset': String(offset) } });
            report.bytesSent += piece.length;
            if (r.status === 200) {
              if (r.body.state === 'COMPLETE') return outcome(r.body);
              offset = r.body.offset;
              if (piece.length === 0) throw new Error(`upload ${session.uploadId} has all bytes but is not complete`);
            } else if (r.status === 409 && r.body?.error?.code === 'OFFSET_MISMATCH') {
              offset = r.body.offset; // the server knows better
              report.retries++;
            } else if (r.status === 422 && r.body?.error?.code === 'CHECKSUM_MISMATCH') {
              offset = 0; // the staged bytes were dropped; send the sheet again
              report.retries++;
            } else throw new Error(`upload of ${sheet.rollNo} failed: ${r.status} ${JSON.stringify(r.body?.error ?? r.body)}`);
          }
        } catch (e) {
          if (!(e instanceof ConnectionDropped)) throw e;
          if (!autoResume) throw e;
          // the hub process "restarts": it has lost its sessions and asks the platform what it holds
          report.restarts++;
          await sleep(20);
          await learnBatch();
        }
      }
      throw new Error(`gave up on ${sheet.rollNo}`);
    }

    const todo = sheets.filter((s) => {
      if (p.skipStored && stored.has(s.rollNo)) {
        pr.skippedAlreadyStored++;
        return false;
      }
      return true;
    });
    let next = 0;
    const lanes = Math.max(1, Math.min(spec.concurrency ?? 1, todo.length));
    await Promise.all(
      Array.from({ length: lanes }, async () => {
        for (;;) {
          const i = next++;
          if (i >= todo.length) return;
          await uploadOne(todo[i]!, ++faults.ordinal);
        }
      }),
    );

    if (spec.complete !== false) {
      const c = await reliable('POST', `/api/v1/hubs/${p.hubId}/batches/${p.batchId}/complete`, p.token, { body: { examId: spec.examId } });
      pr.completed = c.status === 200;
      if (c.status !== 200) {
        pr.completeError = `${c.status} ${c.body?.error?.code ?? ''} ${JSON.stringify(c.body?.error?.details ?? '')}`;
        report.errors.push(`complete ${p.hubId}/${p.batchId}: ${pr.completeError}`);
      } else pr.batch = c.body;
    }
  }

  try {
    await pass('first', { hubId: spec.hubId, token: spec.token, batchId: spec.batchId, skipStored: true });
    if (spec.duplicateBatch) await pass('duplicate', { hubId: spec.asHubId ?? spec.hubId, token: spec.asToken ?? spec.token, batchId: spec.asBatchId ?? spec.batchId, skipStored: false });
    report.state = 'DONE';
  } catch (e) {
    report.state = e instanceof Cancelled ? 'CANCELLED' : 'FAILED';
    report.errors.push((e as Error).message);
  } finally {
    report.done = true;
    report.finishedAt = now();
    report.durationMs = Date.now() - t0;
    report.sheetsPerSecond = report.durationMs > 0 ? Math.round(((report.uploaded + report.duplicates + report.conflicts) / report.durationMs) * 1000 * 10) / 10 : null;
  }
}
