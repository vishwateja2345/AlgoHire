/**
 * Mock mode: `?mock=1` (or VITE_MOCK=1) makes every `api()` call answer from `lib/mock.ts`
 * instead of the network, so each screen can be built and reviewed without the backend.
 * Only development and explicit fixture builds accept this option. Release builds always call the gateway.
 */
const KEY = 'ph.mock';

function decide(): boolean {
  const env = String(import.meta.env.VITE_MOCK ?? '');
  const fixtureBuild = env === '1' || env === 'true';
  if (!import.meta.env.DEV && !fixtureBuild) return false;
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
  return fixtureBuild;
}

export const MOCK: boolean = decide();
