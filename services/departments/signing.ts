import { hmacHex, safeEqual } from '@ph/kernel';

/**
 * ============================================================================================================
 *  HOW A DEPARTMENT VERIFIES A NOTIFICATION  (this is the contract; the simulator implements exactly this)
 * ============================================================================================================
 *  Every notification is an HTTP POST of a JSON document to the department's webhook with these headers:
 *
 *    x-ph-event-id    id of the notification (unique; stable across retries of the same notification)
 *    x-ph-seq         per-department sequence number, 1, 2, 3 ... without gaps
 *    x-ph-timestamp   unix SECONDS when this attempt was signed (platform exam clock)
 *    x-ph-signature   "v1=" + hex( HMAC-SHA256( secret, timestamp + "." + rawBody ) )
 *
 *  A receiver MUST, in this order:
 *    1. Take the RAW request bytes (do not re-serialise the JSON: the signature covers the exact bytes).
 *    2. Recompute  v1=hex(HMAC-SHA256(secret, `${x-ph-timestamp}.${rawBody}`))  with the secret it was given.
 *    3. Compare with x-ph-signature in CONSTANT TIME (crypto.timingSafeEqual); reject 401 on any difference.
 *    4. Reject (401) a timestamp more than 5 minutes away from its own clock: a captured request cannot be replayed later.
 *    5. De-duplicate on x-ph-event-id: the platform delivers AT LEAST once, so the same notification can arrive again
 *       (after a timeout, after a crash). Answer 2xx to a repeat without applying it twice.
 *    6. Order by x-ph-seq. Apply a notification only if its `revision` is newer than the last one applied.
 *    7. If seq jumps (you have seq 4 and receive 6), do not guess: call the pull API
 *         GET /api/v1/exams/:examId/departments/:deptId/feed?afterSeq=4
 *       which returns every notification in order, each with the same signature fields, so a department whose server
 *       was down for a day catches up and verifies the history with the very same code.
 *  Answer 2xx only after the notification is durably stored; any other answer (or a timeout) is retried by the platform
 *  with exam-clock back-off 5 s, 30 s, 2 min, 10 min, 1 h, then every 6 h for 3 days.
 *
 *  The body is `{eventId, seq, kind, exam, revision, reason, publishedAt, department:{id,name},
 *  posts:[{postId,title,vacancies,selected:[{rollNo,name,rank,normalisedX100}],added:[rollNo],removed:[rollNo]}], digest}`.
 *  `selected` always lists the FULL current selection of each post (never only the delta): a department that missed
 *  earlier notices still ends up with the right list. `digest` = sha256( JSON of [[postId, [[rollNo, rank, normalisedX100]...]]...] )
 *  with posts sorted by postId and candidates by (rank, rollNo): recompute it to prove the list was not altered.
 * ============================================================================================================
 */

export const SIGNATURE_VERSION = 'v1';
export const HEADER_EVENT_ID = 'x-ph-event-id';
export const HEADER_SEQ = 'x-ph-seq';
export const HEADER_TIMESTAMP = 'x-ph-timestamp';
export const HEADER_SIGNATURE = 'x-ph-signature';
/** how far a timestamp may be from the receiver's clock (replay window) */
export const MAX_SKEW_SECONDS = 300;

export const signature = (secret: string, timestamp: number | string, rawBody: string): string => `${SIGNATURE_VERSION}=${hmacHex(secret, `${timestamp}.${rawBody}`)}`;

export type VerifyFailure = 'MISSING' | 'MALFORMED_TIMESTAMP' | 'STALE_TIMESTAMP' | 'BAD_SIGNATURE';
export type VerifyResult = { ok: true } | { ok: false; reason: VerifyFailure };

/** The receiver-side check (steps 2-4 above). `nowSeconds` is the receiver's clock. */
export function verifySignature(o: {
  secret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  nowSeconds: number;
  maxSkewSeconds?: number;
}): VerifyResult {
  if (!o.timestamp || !o.signature) return { ok: false, reason: 'MISSING' };
  if (!/^\d{1,12}$/.test(o.timestamp)) return { ok: false, reason: 'MALFORMED_TIMESTAMP' };
  // the signature is checked first and in constant time; only then is the timestamp judged
  if (!safeEqual(o.signature, signature(o.secret, o.timestamp, o.rawBody))) return { ok: false, reason: 'BAD_SIGNATURE' };
  if (Math.abs(o.nowSeconds - Number(o.timestamp)) > (o.maxSkewSeconds ?? MAX_SKEW_SECONDS)) return { ok: false, reason: 'STALE_TIMESTAMP' };
  return { ok: true };
}
