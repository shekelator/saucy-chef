/** Error classification + display (web-only presentation helpers). */

import { useAuthenticator } from '@aws-amplify/ui-react';
import { ApiError } from '../api';
import { NotAuthenticatedError, NotConfiguredError } from '../auth';

export function needsSignOut(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 401 || err.status === 403;
  return err instanceof NotAuthenticatedError;
}

export function describeError(err: unknown): string {
  if (err instanceof NotConfiguredError) return 'App not configured — see the banner at the top.';
  if (err instanceof ApiError || err instanceof NotAuthenticatedError || err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export function ErrorNotice({ error }: { error: unknown }) {
  const { signOut } = useAuthenticator((context) => [context.signOut]);
  const signedIn = typeof signOut === 'function';
  return (
    <div className="banner banner-error" role="alert">
      <div>{describeError(error)}</div>
      {signedIn && needsSignOut(error) && (
        <>
          <div className="muted">Your session may have expired (401/403).</div>
          <button type="button" className="button subtle" onClick={() => void signOut()}>
            Sign out
          </button>
        </>
      )}
    </div>
  );
}
