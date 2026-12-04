import { badRequest } from '@ph/kernel';

/**
 * Webhook endpoints are set by departments themselves, so the platform will POST to a URL a department chose: keep that
 * from becoming a way to poke at the cloud metadata service or to smuggle credentials. Loopback / private addresses stay
 * allowed in demo mode (the compose network and the local simulator live there) and are refused otherwise.
 */
export function validateWebhookUrl(raw: string, opts: { demoMode: boolean }): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw badRequest('webhook url is not a valid URL', undefined, 'INVALID_WEBHOOK_URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw badRequest('webhook url must be http(s)', undefined, 'INVALID_WEBHOOK_URL');
  if (u.username || u.password) throw badRequest('webhook url must not contain credentials', undefined, 'INVALID_WEBHOOK_URL');
  const host = u.hostname.toLowerCase();
  if (host === 'metadata.google.internal' || /^169\.254\./.test(host) || host === '[fd00:ec2::254]') throw badRequest('webhook url points at a link-local / metadata address', undefined, 'INVALID_WEBHOOK_URL');
  if (!opts.demoMode) {
    if (u.protocol !== 'https:') throw badRequest('webhook url must be https outside demo mode', undefined, 'INVALID_WEBHOOK_URL');
    if (host === 'localhost' || host.endsWith('.local') || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host) || host === '[::1]') {
      throw badRequest('webhook url points at a private address', undefined, 'INVALID_WEBHOOK_URL');
    }
  }
  return u.toString();
}
