import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Admit-card QR token, produced by the admitcards service:
 *   base64url(candidateId 16 bytes || version uint16 BE) + '.' + base64url(HMAC-SHA256(qrSecret, idBytes).slice(0, 10))
 * The exam id is not in the token, so the token is looked up in card_versions (token = primary key).
 */
export interface TokenClaims {
  candidateId: string;
  version: number;
}

const B64URL = /^[A-Za-z0-9_-]+$/;
const base64url = (b: Buffer): string => b.toString('base64url');
const fromBase64url = (s: string): Buffer => Buffer.from(s, 'base64url');

function uuidToBytes(id: string): Buffer | null {
  const hex = id.replace(/-/g, '');
  return /^[0-9a-fA-F]{32}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
}

function bytesToUuid(b: Buffer): string {
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const mac = (secret: string, idBytes: Buffer): Buffer => createHmac('sha256', secret).update(idBytes).digest().subarray(0, 10);

/** Mints a token exactly like admitcards does (used by tests and the benchmark; lookup itself only verifies). */
export function mintToken(secret: string, candidateId: string, version: number): string {
  const id = uuidToBytes(candidateId);
  if (!id) throw new Error('candidateId must be a uuid');
  const idBytes = Buffer.alloc(18);
  id.copy(idBytes, 0);
  idBytes.writeUInt16BE(version, 16);
  return `${base64url(idBytes)}.${base64url(mac(secret, idBytes))}`;
}

/** Returns the claims of a genuine token, or null for anything else (bad shape, bad signature, non-canonical encoding). */
export function verifyToken(secret: string, token: string): TokenClaims | null {
  if (token.length < 30 || token.length > 64) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [idPart, macPart] = parts as [string, string];
  if (!B64URL.test(idPart) || !B64URL.test(macPart)) return null;
  const idBytes = fromBase64url(idPart);
  const given = fromBase64url(macPart);
  // canonical encoding only: one token string per (candidate, version, mac)
  if (idBytes.length !== 18 || given.length !== 10 || base64url(idBytes) !== idPart || base64url(given) !== macPart) return null;
  const expected = mac(secret, idBytes);
  if (!timingSafeEqual(given, expected)) return null;
  return { candidateId: bytesToUuid(idBytes.subarray(0, 16)), version: idBytes.readUInt16BE(16) };
}
