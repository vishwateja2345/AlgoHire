import { z } from 'zod';

/**
 * Fault switches of the payment-gateway simulator (GET|PUT /_control). All of them are stored in
 * Redis, so every replica of the simulator (and a restarted one) behaves the same way.
 */
export const ControlSchema = z
  .object({
    /** next N `POST /v1/orders` calls CREATE the order but answer only after createTimeoutMs (the client times out) */
    createTimeoutCount: z.number().int().min(0).max(100_000).describe('next N order creations create the order but answer too late'),
    createTimeoutMs: z.number().int().min(0).max(120_000).describe('how late the timed-out answers are (ms)'),
    /** next N `POST /v1/orders` calls answer 503 WITHOUT creating anything */
    createFailCount: z.number().int().min(0).max(100_000),
    /** every payment/refund event is sent this many times with the SAME eventId (0 = never send) */
    callbacksPerCapture: z.number().int().min(0).max(10),
    /** the k-th copy (k>=1) is delayed by k * duplicateDelaySec seconds of EXAM time */
    duplicateDelaySec: z.number().int().min(0).max(31_536_000),
    /** the first copy of every callback is lost on the way */
    dropFirstCallback: z.boolean(),
    /** the status query says PENDING for this many exam-seconds after a capture */
    statusLagSec: z.number().int().min(0).max(31_536_000),
    /**
     * callback_success_status_failed: callback claims success, the order is in truth FAILED (no money).
     * callback_failed_status_success: callback claims failure, the money really was captured.
     */
    statusDisagree: z.enum(['none', 'callback_success_status_failed', 'callback_failed_status_success']),
    /** a second /pay on a captured order captures AGAIN under a NEW order of the same receipt */
    doubleCapture: z.boolean(),
    /** next N refund calls refund (idempotently) but answer only after createTimeoutMs */
    refundTimeoutCount: z.number().int().min(0).max(100_000),
    /** next N refund calls answer 503 without refunding */
    refundFailCount: z.number().int().min(0).max(100_000),
    /** refunds stay PENDING for this many exam-seconds (the refund.processed callback fires when they complete) */
    refundPendingSec: z.number().int().min(0).max(31_536_000),
    /** artificial latency on every gateway API call */
    latencyMs: z.number().int().min(0).max(60_000),
    /** unpaid orders expire after this many exam-seconds */
    orderTtlSec: z.number().int().min(1).max(31_536_000),
  })
  .strict();

export type Control = z.infer<typeof ControlSchema>;
export const ControlPatchSchema = ControlSchema.partial();
export type ControlPatch = z.infer<typeof ControlPatchSchema>;

export const CONTROL_DEFAULTS: Control = {
  createTimeoutCount: 0,
  createTimeoutMs: 8_000,
  createFailCount: 0,
  callbacksPerCapture: 1,
  duplicateDelaySec: 3_600,
  dropFirstCallback: false,
  statusLagSec: 0,
  statusDisagree: 'none',
  doubleCapture: false,
  refundTimeoutCount: 0,
  refundFailCount: 0,
  refundPendingSec: 0,
  latencyMs: 0,
  orderTtlSec: 86_400,
};

/** Counters that are consumed one call at a time ("the next N calls"). */
export const COUNTER_KEYS = ['createTimeoutCount', 'createFailCount', 'refundTimeoutCount', 'refundFailCount'] as const;
export type CounterKey = (typeof COUNTER_KEYS)[number];
