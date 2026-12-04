export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (message: string, details?: unknown, code = 'BAD_REQUEST') => new AppError(400, code, message, details);
export const unauthorized = (message = 'authentication required') => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'not allowed') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (message = 'not found', code = 'NOT_FOUND') => new AppError(404, code, message);
export const conflict = (message: string, code = 'CONFLICT', details?: unknown) => new AppError(409, code, message, details);
export const unprocessable = (message: string, code = 'UNPROCESSABLE', details?: unknown) => new AppError(422, code, message, details);
export const tooEarly = (message: string, code = 'TOO_EARLY', details?: unknown) => new AppError(425, code, message, details);
export const tooManyRequests = (message = 'slow down') => new AppError(429, 'RATE_LIMITED', message);
export const unavailable = (message = 'temporarily unavailable', code = 'UNAVAILABLE') => new AppError(503, code, message);

/** A message that can never succeed (bad shape, unknown version, business rule). Goes straight to the DLQ. */
export class PermanentError extends Error {
  constructor(message: string, public readonly cause2?: unknown) {
    super(message);
    this.name = 'PermanentError';
  }
}

/** The work could not be done *now* (downstream down, lock contention). Retried with back-off. */
export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientError';
  }
}

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
