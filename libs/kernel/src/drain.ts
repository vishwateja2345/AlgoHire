import type { Server } from 'node:http';

/**
 * Stop taking connections, let the requests already in flight finish (an upload half-way is not cut), and close idle
 * keep-alive connections as they go idle. After `timeoutMs` whatever is still open is closed so a stuck request cannot
 * block a restart. Resolves once the server is closed.
 */
export function drainServer(server: Server, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!server.listening) return resolve();
    const sweep = setInterval(() => server.closeIdleConnections(), 100);
    const limit = setTimeout(() => {
      server.closeAllConnections();
      done();
    }, timeoutMs);
    const done = (): void => {
      clearInterval(sweep);
      clearTimeout(limit);
      resolve();
    };
    server.close(done);
    server.closeIdleConnections();
  });
}
