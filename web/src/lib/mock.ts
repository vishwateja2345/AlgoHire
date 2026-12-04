/* Mock mode entry: `api()` calls land here when `?mock=1` (see mockflag.ts). Handlers register themselves in lib/mocks/*. */
import type { ApiOptions, ApiResult, BlobResult } from './api';
import { dispatch, err } from './mocks/core';
import './mocks/public';
import './mocks/portal';

export async function mockFull<T>(path: string, o: ApiOptions): Promise<ApiResult<T>> {
  const out = await dispatch(path, o);
  return { data: out.data as T, status: out.status, traceId: out.traceId, headers: new Headers({ 'x-trace-id': out.traceId }) };
}

export async function mockBlob(path: string, o: ApiOptions): Promise<BlobResult> {
  const out = await dispatch(path, o);
  if (!out.blob) throw err(500, 'NOT_A_BLOB', 'the mock endpoint did not return bytes');
  return { blob: out.blob, type: out.blob.type, filename: out.filename };
}
