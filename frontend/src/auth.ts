/**
 * ALL authentication access, platform-neutral (no DOM/window references) —
 * shared as-is by the web SPA and a future Expo app.
 *
 * Amplify v6 tokens/refresh live entirely inside this module: callers only
 * ever see an opaque access token string (or `NotAuthenticatedError`).
 * The sign-up/confirm/sign-in UI itself is the platform shell's job
 * (web: `<Authenticator>` in src/main.tsx; Expo: an Amplify Auth screen).
 */

import { Amplify } from 'aws-amplify';
import { fetchAuthSession, signOut as amplifySignOut } from 'aws-amplify/auth';
import { config, isConfigured } from './config';

export class NotConfiguredError extends Error {
  constructor() {
    super('Authentication is not configured: user pool ids are placeholders.');
    this.name = 'NotConfiguredError';
  }
}

export class NotAuthenticatedError extends Error {
  constructor(cause?: unknown) {
    super('No valid session (not signed in, or the session expired).', { cause });
    this.name = 'NotAuthenticatedError';
  }
}

let configured = false;

/**
 * Idempotent Amplify v6 configuration. Direct Cognito auth via Amplify JS —
 * the MVP deliberately configures no OAuth/hosted-UI redirects; `webOrigin`
 * exists in config for that future use only.
 */
export function configureAuth(): void {
  if (configured) return;
  configured = true;
  if (!isConfigured) {
    // Do not configure Amplify with placeholder ids; calls will fail with a
    // clear error instead of noise against a bogus pool.
    throw new NotConfiguredError();
  }
  Amplify.configure({
    Auth: {
      Cognito: {
        userPoolId: config.userPoolId,
        userPoolClientId: config.userPoolWebClientId,
      },
    },
  });
}

/** True once `configureAuth()` succeeded (real pool ids). */
export function isAuthConfigured(): boolean {
  return configured;
}

/** The Cognito access token for the signed-in user, refreshing as needed. */
export async function getAccessToken(): Promise<string> {
  configureAuth();
  let session;
  try {
    session = await fetchAuthSession();
  } catch (err) {
    throw new NotAuthenticatedError(err);
  }
  const token = session.tokens?.accessToken;
  if (!token) throw new NotAuthenticatedError();
  return token.toString();
}

export async function signOut(): Promise<void> {
  configureAuth();
  await amplifySignOut();
}
