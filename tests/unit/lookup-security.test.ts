import { describe, expect, it } from 'vitest';
import { checkDob, dobHash, hashesEqual, isCalendarDate, maskName, normaliseRoll } from '../../services/lookup/security';
import { mintToken, verifyToken } from '../../services/lookup/tokens';
import { SECRET, cid } from './lookup-fixtures';

describe('lookup: date-of-birth proof', () => {
  it('dob_hash is HMAC-SHA256(secret, "<rollNo>:<dob>") in hex and never contains the date itself', () => {
    const h = dobHash(SECRET, 'SG26000001', '1999-04-17');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(dobHash(SECRET, 'SG26000001', '1999-04-17'));
    expect(h).not.toContain('1999');
    // bound to the roll number, the date AND the secret
    expect(dobHash(SECRET, 'SG26000002', '1999-04-17')).not.toBe(h);
    expect(dobHash(SECRET, 'SG26000001', '1999-04-18')).not.toBe(h);
    expect(dobHash('other-secret', 'SG26000001', '1999-04-17')).not.toBe(h);
  });

  it('checkDob accepts only the right date and treats an unknown roll number exactly like a wrong one', () => {
    const stored = dobHash(SECRET, 'SG26000001', '1999-04-17');
    expect(checkDob(SECRET, 'SG26000001', '1999-04-17', stored)).toBe(true);
    expect(checkDob(SECRET, 'SG26000001', '1999-04-18', stored)).toBe(false);
    expect(checkDob(SECRET, 'SG26000001', '1999-04-17', null)).toBe(false); // unknown roll: decoy comparison, always false
    expect(hashesEqual(stored, stored.slice(0, 63))).toBe(false); // length mismatch can never be equal
  });

  it('rejects dates that do not exist and normalises roll numbers', () => {
    expect(isCalendarDate('2000-02-29')).toBe(true);
    expect(isCalendarDate('2001-02-29')).toBe(false);
    expect(isCalendarDate('2000-13-01')).toBe(false);
    expect(isCalendarDate('17-04-1999')).toBe(false);
    expect(normaliseRoll('  sg26000001 ')).toBe('SG26000001');
  });

  it('masks names for the helpdesk: first letter of each word only', () => {
    expect(maskName('Venkata Teja')).toBe('V*** T***');
    expect(maskName('  ananya   rao  iyer ')).toBe('a*** r*** i***');
    expect(maskName('X')).toBe('X***');
    expect(maskName('')).toBe('');
  });
});

describe('lookup: QR token verification', () => {
  const id = cid(42);

  it('round-trips candidate id and version', () => {
    const t = mintToken(SECRET, id, 3);
    expect(verifyToken(SECRET, t)).toEqual({ candidateId: id, version: 3 });
    expect(t).toMatch(/^[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{14}$/);
  });

  it('rejects a token signed with another secret', () => {
    expect(verifyToken('wrong-secret', mintToken(SECRET, id, 1))).toBeNull();
  });

  it('rejects a tampered version (v1 token edited to claim v2) and a tampered candidate', () => {
    const [idPart, mac] = mintToken(SECRET, id, 1).split('.') as [string, string];
    const bytes = Buffer.from(idPart, 'base64url');
    bytes.writeUInt16BE(2, 16);
    expect(verifyToken(SECRET, `${bytes.toString('base64url')}.${mac}`)).toBeNull();
    const other = Buffer.from(idPart, 'base64url');
    other[0] = other[0]! ^ 0xff;
    expect(verifyToken(SECRET, `${other.toString('base64url')}.${mac}`)).toBeNull();
  });

  it('rejects a tampered signature, truncated tokens, extra parts and garbage', () => {
    const t = mintToken(SECRET, id, 1);
    const flipped = t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A');
    expect(verifyToken(SECRET, flipped)).toBeNull();
    expect(verifyToken(SECRET, t.slice(0, 30))).toBeNull();
    expect(verifyToken(SECRET, `${t}.x`)).toBeNull();
    expect(verifyToken(SECRET, '')).toBeNull();
    expect(verifyToken(SECRET, 'not a token at all, not even close to one!!')).toBeNull();
    expect(verifyToken(SECRET, 'A'.repeat(200))).toBeNull();
  });

  it('accepts only the canonical encoding (no alternative spelling of the same bytes)', () => {
    const t = mintToken(SECRET, id, 1);
    // the 14-char mac encodes 10 bytes with 4 unused trailing bits: a different last char decoding to the same bytes must not verify
    const [idPart, mac] = t.split('.') as [string, string];
    const alt = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let accepted = 0;
    for (const ch of alt) if (ch !== mac.at(-1) && verifyToken(SECRET, `${idPart}.${mac.slice(0, -1)}${ch}`)) accepted++;
    expect(accepted).toBe(0);
  });
});
