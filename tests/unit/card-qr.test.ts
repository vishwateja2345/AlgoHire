import { describe, expect, it } from 'vitest';
import { tokenFrom } from '../../web/src/pages/public/card-token';

const code = 'AbCdEfGhIjKlMnOpQrStUvwx.Yz0123456789-A';

describe('admit card QR input', () => {
  it('accepts a printed code and extracts the same code from a verification link', () => {
    expect(tokenFrom(`  ${code.slice(0, 24)}\n${code.slice(24)}  `)).toBe(code);
    expect(tokenFrom(`https://example.test/v/${code.replace('.', '%2E')}?source=print#result`)).toBe(code);
    expect(tokenFrom(`/v/${code}`)).toBe(code);
  });

  it('rejects other QR payloads and permits fixture codes only in mock mode', () => {
    expect(tokenFrom('https://example.test/other')).toBeNull();
    expect(tokenFrom(`https://example.test/?redirect=/v/${code}`)).toBeNull();
    expect(tokenFrom(`https://example.test/v/${code}/other`)).toBeNull();
    expect(tokenFrom('https://example.test/v/%ZZ')).toBeNull();
    expect(tokenFrom('valid-demo-token')).toBeNull();
    expect(tokenFrom('/v/valid-demo-token', true)).toBe('valid-demo-token');
    const legacy = `${'a'.repeat(22)}.${'b'.repeat(14)}`;
    expect(tokenFrom(legacy)).toBeNull();
    expect(tokenFrom(`/v/${legacy}`, true)).toBe(legacy);
  });
});
