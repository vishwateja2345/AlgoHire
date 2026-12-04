import { counter } from '@ph/kernel';

/** Delivery health, scraped from /metrics next to the kernel's queue counters. */
export const sendOutcomes = counter('ph_notify_sends_total', 'Vendor send attempts by lane and outcome', ['lane', 'outcome']);
export const receiptResults = counter('ph_notify_receipts_total', 'Vendor delivery receipts by lane and result', ['lane', 'result']);
export const escalations = counter('ph_notify_escalations_total', 'Notifications moved down the ladder, by the channel they moved to', ['to']);
export const campaignsCompleted = counter('ph_notify_campaigns_completed_total', 'Campaigns completed (every target reached)');
