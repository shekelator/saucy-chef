/**
 * Example runtime configuration for the Expo app — mirrors
 * ../../frontend/src/config.example.ts (same placeholder pattern, one extra
 * field). `scripts/gen-config.mjs` turns this into `src/config.ts`
 * (gitignored) at `predev`/`typecheck` time, reading `EXPO_PUBLIC_*`/plain
 * env vars or falling back to `../../infra/outputs.json`.
 *
 * Placeholder values are safe to build with: the app shows a clear
 * "not configured" banner instead of calling the API.
 */

export interface AppRuntimeConfig {
  /** Base URL of the HTTP API (same value the web SPA's config carries). */
  apiUrl: string;
  /** AWS region the user pool and API live in */
  region: string;
  /** Cognito user pool id */
  userPoolId: string;
  /** Cognito app client id (no secret) */
  userPoolWebClientId: string;
  /**
   * Voice proxy WebSocket endpoint (full-voice track, step 5). Absent until
   * that stack piece is deployed — the voice screen then shows "voice not
   * enabled" instead of trying to connect.
   */
  voiceWsUrl?: string | undefined;
}

/** A config value that was never filled in. */
export const PLACEHOLDER = 'PLACEHOLDER';
