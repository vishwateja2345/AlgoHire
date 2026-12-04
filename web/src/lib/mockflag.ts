/**
 * Mock mode: `?mock=1` (or VITE_MOCK=1) makes every `api()` call answer from `lib/mock.ts`
 * instead of the network, so each screen can be built and reviewed without the backend.
 * The choice is remembered for the browser session; `?mock=0` switches it off again.
 */
const KEY = 'ph.mock';

function decide(): boolean {
  const env = String(import.meta.env.VITE_MOCK ?? '');
  try {
    const q = new URLSearchParams(location.search).get('mock');
    if (q === '1' || q === 'true') sessionStorage.setItem(KEY, '1');
    if (q === '0' || q === 'false') {
      sessionStorage.removeItem(KEY);
      return false;
    }
    if (sessionStorage.getItem(KEY) === '1') return true;
  } catch {
    /* storage can be blocked; fall through to the build-time switch */
  }
  return env === '1' || env === 'true';
}

export const MOCK: boolean = decide();
