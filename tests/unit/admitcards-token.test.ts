import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { cardUrl, isUuid, parseCardToken, signCardToken } from '../../services/admitcards/token';
import { mintToken, verifyToken } from '../../services/lookup/tokens';

const SECRET = 'dev-only-qr-secret';
const CAND = '5b2f6a10-aaaa-4bbb-8ccc-1234567890ab';

describe('admit card QR token', () => {
  it('round-trips candidate id and version', () => {
    const t = signCardToken(SECRET, CAND, 3);
    expect(t).toHaveLength(39);
    expect(parseCardToken(SECRET, t)).toEqual({ candidateId: CAND, version: 3 });
  });

  it('is exactly the documented format (what the lookup service re-implements)', () => {
    const b64u = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const id = Buffer.from(CAND.replace(/-/g, ''), 'hex');
    const ver = Buffer.alloc(2);
    ver.writeUInt16BE(300);
    const body = Buffer.concat([id, ver]);
    const mac = createHmac('sha256', SECRET).update(body).digest().subarray(0, 10);
    expect(signCardToken(SECRET, CAND, 300)).toBe(`${b64u(body)}.${b64u(mac)}`);
  });

  it('a different version or candidate is a different token', () => {
    const a = signCardToken(SECRET, CAND, 1);
    expect(signCardToken(SECRET, CAND, 2)).not.toBe(a);
    expect(signCardToken(SECRET, '5b2f6a10-aaaa-4bbb-8ccc-1234567890ac', 1)).not.toBe(a);
  });

  it('rejects another secret, tampering, truncation and garbage', () => {
    const t = signCardToken(SECRET, CAND, 7);
    expect(parseCardToken('other-secret', t)).toBeNull();
    expect(parseCardToken(SECRET, '')).toBeNull();
    expect(parseCardToken(SECRET, 'x')).toBeNull();
    expect(parseCardToken(SECRET, t.slice(0, -1))).toBeNull();
    expect(parseCardToken(SECRET, `${t}A`)).toBeNull();
    expect(parseCardToken(SECRET, t.replace('.', '-'))).toBeNull();
    expect(parseCardToken(SECRET, `${t.slice(0, 20)}..${t.slice(22)}`)).toBeNull();
    expect(parseCardToken(SECRET, 42 as unknown as string)).toBeNull();
  });

  it('binds the version: editing the version inside a genuine token is rejected', () => {
    const [left, right] = signCardToken(SECRET, CAND, 1).split('.') as [string, string];
    const bytes = Buffer.from(left.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    bytes.writeUInt16BE(2, 16); // pretend it is version 2 and keep the old MAC
    const forged = `${bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.${right}`;
    expect(parseCardToken(SECRET, forged)).toBeNull();
  });

  it('refuses to mint tokens for ids/versions that cannot be represented', () => {
    expect(() => signCardToken(SECRET, 'not-a-uuid', 1)).toThrow();
    expect(() => signCardToken(SECRET, CAND.toUpperCase(), 1)).toThrow();
    expect(() => signCardToken(SECRET, CAND, 0)).toThrow();
    expect(() => signCardToken(SECRET, CAND, 65536)).toThrow();
    expect(() => signCardToken(SECRET, CAND, 1.5)).toThrow();
    expect(signCardToken(SECRET, CAND, 65535)).toHaveLength(39);
    expect(isUuid(CAND)).toBe(true);
    expect(isUuid('c1')).toBe(false);
  });

  it('QR content is the public base URL + /v/ + token', () => {
    const t = signCardToken(SECRET, CAND, 3);
    expect(cardUrl('https://cards.example.in/', t)).toBe(`https://cards.example.in/v/${t}`);
    expect(cardUrl('http://localhost:8080', t)).toBe(`http://localhost:8080/v/${t}`);
  });

  it('property: every token verifies; changing any single character is always rejected', () => {
    fc.assert(
      fc.property(fc.uuid(), fc.integer({ min: 1, max: 65535 }), fc.nat(38), fc.nat(63), (uuid, version, pos, pick) => {
        const id = uuid.toLowerCase();
        const t = signCardToken(SECRET, id, version);
        expect(parseCardToken(SECRET, t)).toEqual({ candidateId: id, version });
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        const c = alphabet[pick]!;
        if (pos === t.indexOf('.') || c === t[pos]) return;
        const mutated = `${t.slice(0, pos)}${c}${t.slice(pos + 1)}`;
        expect(parseCardToken(SECRET, mutated)).toBeNull();
      }),
      { numRuns: 400 },
    );
  });
});

describe('the lookup service verifies QR tokens with its own implementation: both sides must agree', () => {
  it('lookup accepts what admitcards signs, and mints byte-identical tokens', () => {
    for (const version of [1, 2, 255, 256, 65535]) {
      const t = signCardToken(SECRET, CAND, version);
      expect(mintToken(SECRET, CAND, version)).toBe(t);
      expect(verifyToken(SECRET, t)).toEqual({ candidateId: CAND, version });
    }
  });

  it('property: any token, genuine or edited by one character, gets the same verdict from both implementations', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    fc.assert(
      fc.property(fc.uuid(), fc.integer({ min: 1, max: 65535 }), fc.nat(38), fc.nat(63), fc.string({ maxLength: 60 }), (uuid, version, pos, pick, junk) => {
        const id = uuid.toLowerCase();
        const t = signCardToken(SECRET, id, version);
        const edited = `${t.slice(0, pos)}${alphabet[pick]}${t.slice(pos + 1)}`;
        for (const candidate of [t, edited, junk, `${t}.`, t.toUpperCase()]) {
          expect(verifyToken(SECRET, candidate)).toEqual(parseCardToken(SECRET, candidate));
        }
        expect(verifyToken('another-secret', t)).toBeNull();
      }),
      { numRuns: 400 },
    );
  });
});
