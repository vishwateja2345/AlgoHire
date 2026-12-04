import client from 'prom-client';
import { counter, metricsRegistry } from '@ph/kernel';

/** Scanning metrics, exposed on /metrics next to the kernel's queue and HTTP metrics. */
export const scanReads = counter('ph_scan_reads_total', 'Sheet images processed by the OMR worker, by outcome (READ, UNREADABLE, CORRUPT, STALE = duplicate/outdated job)', ['outcome']);
export const scanUploads = counter('ph_scan_uploads_total', 'Upload sessions completed, by outcome (STORED, REPLACED, DUPLICATE, CONFLICT)', ['outcome']);
export const scanUploadBytes = counter('ph_scan_upload_bytes_total', 'Bytes of sheet images accepted from hubs (chunks staged)');
export const scanDecodeSeconds = new client.Histogram({
  name: 'ph_scan_decode_seconds',
  help: 'Time to decode one sheet image (OMR only, without object store or database)',
  buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25],
  registers: [metricsRegistry],
});
