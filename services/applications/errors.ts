import { AppError, conflict, unprocessable } from '@ph/kernel';
import type { Issue } from './profile';

/** Same body shape the kernel produces for zod failures: { code: 'VALIDATION', details: [{ path, message }] }. */
export const validationError = (issues: Issue[], message = 'request validation failed'): AppError => new AppError(400, 'VALIDATION', message, issues);

export const windowClosed = (closesAt: string): AppError => conflict('the application window is closed', 'WINDOW_CLOSED', { closesAt });

export const incomplete = (issues: Issue[]): AppError => unprocessable('the application is not complete', 'PROFILE_INCOMPLETE', issues);

export const notInDemoMode = (): AppError => new AppError(404, 'DEMO_DISABLED', 'this endpoint exists for tests and demos only and is disabled (DEMO_MODE=false)');
