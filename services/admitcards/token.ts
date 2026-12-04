import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Admit-card QR token. THE FORMAT (the lookup service re-implements verification with the same QR_SECRET):
 *
 *   token        = b64u(idBytes ‖ versionBytes) "." b64u( HMAC-SHA256(qrSecret, idBytes ‖ versionBytes)[0..10) )
 *   idBytes      = the 16 raw bytes of the candidate UUID (lower-case canonical form)
 *   versionBytes = card version, uint16 big-endian (1..65535)
 *   b64u         = base64url, no padding            (so the token is 24 + 1 + 14 = 39 characters)
 *   QR content   = `${PUBLIC_BASE_URL}/v/${token}`
 *
 * The version is covered by the MAC, so a token cannot be edited to point at another version of the same
 * candidate. Verification only proves the token was minted by the board; whether that card is still VALID
 * (not replaced, not withdrawn) is a database question answered by the lookup read model.
 */

const MAC_BYTES = 10;
const ID_BYTES = 16;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isUuid = (s: string): boolean => UUID_RE.test(s);

const b64u = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s: string): Buffer => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function body(candidateId: string, version: number): Buffer {
  if (!isUuid(candidateId)) throw new Error(`candidate id must be a lower-case UUID to be put in a card token: ${candidateId}`);
  if (!Number.isInteger(version) || version < 1 || version > 0xffff) throw new Error(`card version out of range (1..65535): ${version}`);
  const b = Buffer.alloc(ID_BYTES + 2);
  Buffer.from(candidateId.replace(/-/g, ''), 'hex').copy(b, 0);
  b.writeUInt16BE(version, ID_BYTES);
  return b;
}

const mac = (secret: string, data: Buffer): Buffer => createHmac('sha256', secret).update(data).digest().subarray(0, MAC_BYTES);

export function signCardToken(secret: string, candidateId: string, version: number): string {
  const b = body(candidateId, version);
  return `${b64u(b)}.${b64u(mac(secret, b))}`;
}

export interface ParsedCardToken {
  candidateId: string;
  version: number;
}

/** Returns the claims of a genuine token, or null for anything else (malformed, tampered, other secret). Never throws. */
export function parseCardToken(secret: string, token: string): ParsedCardToken | null {
  if (typeof token !== 'string' || token.length !== 39) return null;
  const dot = token.indexOf('.');
  if (dot < 0 || dot !== token.lastIndexOf('.')) return null;
  const left = token.slice(0, dot);
  const right = token.slice(dot + 1);
  const data = fromB64u(left);
  const sig = fromB64u(right);
  // strict canonical encoding: one string per card, no malleable variants
  if (data.length !== ID_BYTES + 2 || sig.length !== MAC_BYTES || b64u(data) !== left || b64u(sig) !== right) return null;
  const expected = mac(secret, data);
  if (!timingSafeEqual(expected, sig)) return null;
  const version = data.readUInt16BE(ID_BYTES);
  if (version < 1) return null;
  const h = data.subarray(0, ID_BYTES).toString('hex');
  return { candidateId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`, version };
}

export const cardUrl = (publicBaseUrl: string, token: string): string => `${publicBaseUrl.replace(/\/$/, '')}/v/${token}`;
