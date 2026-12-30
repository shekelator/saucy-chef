/**
 * Error classification for this app, matching the web SPA's behavior
 * (frontend/src/web/errors.tsx) without its Authenticator hook: 401/403
 * suggest an expired session (the sign-out button lives on the home
 * screen); otherwise surface the message.
 */

import { ApiError, NotAuthenticatedError } from './frontend-shared';

export function needsSignOut(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 401 || err.status === 403;
  return err instanceof NotAuthenticatedError;
}

export function describeError(err: unknown): string {
  if (err instanceof Error && err.message.trim() !== '') return err.message;
  return String(err);
}
