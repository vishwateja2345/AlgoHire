const CARD_TOKEN = /^[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{14}$/;
const DEMO_TOKEN = /^(valid|replaced|withdrawn|unknown|wrongcentre|wrongshift)-demo-token$/;
const LEGACY_DEMO_TOKEN = /^[a-f0-9]{22}\.[a-f0-9]{14}$/;

/** Extract a token only. The scanner always opens the local verification route. */
export function tokenFrom(input: string, allowDemo = false): string | null {
  let code = input.trim();
  if (code.startsWith('/') || /^https?:\/\//i.test(code)) {
    try {
      const url = new URL(code, 'https://parikshahub.invalid');
      const path = /(?:^|\/)v\/([^/]+)\/?$/.exec(url.pathname);
      if (!path?.[1]) return null;
      code = decodeURIComponent(path[1]);
    } catch {
      return null;
    }
  } else {
    code = code.replace(/\s+/g, '');
  }
  return CARD_TOKEN.test(code) || (allowDemo && (DEMO_TOKEN.test(code) || LEGACY_DEMO_TOKEN.test(code))) ? code : null;
}
