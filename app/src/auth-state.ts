/**
 * Auth gate hook: the only place this app wires Amplify session state into
 * the UI. While a session exists (the shared auth.ts's `getAccessToken`
 * refreshes transparently), the app renders; without one, the app layout
 * swaps in the sign-in screen — no route is reachable signed-out (the API
 * layer throws NotAuthenticatedError anyway, this just avoids the dead end).
 */

import { createContext, useContext, useEffect, useState } from 'react';
import { getAccessToken, signOut } from './frontend-shared';

export type AuthState = 'checking' | 'signedOut' | 'signedIn';

/** Screens that can sign out (the home screen) consume this context. */
export const SignOutContext = createContext<() => void>(() => undefined);

export function useSignOut(): () => void {
  return useContext(SignOutContext);
}

export function useAuth(): {
  auth: AuthState;
  onSignedIn: () => void;
  onSignOut: () => void;
} {
  const [auth, setAuth] = useState<AuthState>('checking');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await getAccessToken();
        if (!cancelled) setAuth('signedIn');
      } catch {
        if (!cancelled) setAuth('signedOut');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return {
    auth,
    onSignedIn: () => setAuth('signedIn'),
    // Sign-out unmounts every screen: their cleanup runs (mic, WS teardown).
    onSignOut: () => {
      void signOut();
      setAuth('signedOut');
    },
  };
}
