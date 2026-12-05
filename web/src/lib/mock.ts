/* Mock mode entry: `api()` calls land here when `?mock=1` (see mockflag.ts). Handlers register themselves in lib/mocks/*. */
import type { ApiOptions, ApiResult, BlobResult } from './api';
import { dispatch, err } from './mocks/core';
import './mocks/portal2'; // first on purpose: the first handler that matches answers, so portal2 refines portal.ts without editing it
import './mocks/console-b'; // before dept and portal.ts on purpose: dept.ts imports portal.ts, and the key list/version endpoints are shared with the candidate portal
import './mocks/public';
import './mocks/results';
import './mocks/dept'; // answers the department feed/delivery routes itself (console-b registers none of them): a department's delivery history must match its feed
import './mocks/portal';
import './mocks/console-a';
import './mocks/ops';
import './mocks/checkin';

export async function mockFull<T>(path: string, o: ApiOptions): Promise<ApiResult<T>> {
  const out = await dispatch(path, o);
  return { data: out.data as T, status: out.status, traceId: out.traceId, headers: new Headers({ 'x-trace-id': out.traceId }) };
}

export async function mockBlob(path: string, o: ApiOptions): Promise<BlobResult> {
  const out = await dispatch(path, o);
  if (!out.blob) throw err(500, 'NOT_A_BLOB', 'the mock endpoint did not return bytes');
  return { blob: out.blob, type: out.blob.type, filename: out.filename };
}
