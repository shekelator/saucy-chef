/**
 * Example runtime configuration for the SPA. `scripts/gen-config.mjs` turns
 * this into `src/config.ts` (gitignored) at `predev`/`prebuild` time, reading
 * `VITE_*`/plain env vars or falling back to `../infra/outputs.json`.
 *
 * Placeholder values are safe to build with: the app shows a clear
 * "not configured" banner instead of calling the API.
 */

export interface AppConfig {
  /** Base URL of the HTTP API, e.g. https://abc123.execute-api.us-east-1.amazonaws.com */
  apiUrl: string;
  /** AWS region the user pool and API live in */
  region: string;
  /** Cognito user pool id */
  userPoolId: string;
  /** Cognito app client id (no secret) */
  userPoolWebClientId: string;
  /** The web origin Amplify Hosting serves the SPA from (for future hosted-UI/OAuth use; unused by this MVP) */
  webOrigin: string;
  /** Full-voice track (step 5): wss:// endpoint of the Nova 2 Sonic proxy. Absent until that stack piece is deployed. */
  voiceWsUrl?: string | undefined;
}

/** A config value that was never filled in. */
export const PLACEHOLDER = 'PLACEHOLDER';

/**
 * NOTE: no `config` object or `isConfigured` lives here — those are emitted
 * by scripts/gen-config.mjs into `src/config.ts` (and must be computed there,
 * from the generated values). This file only holds the type and the
 * placeholder constant used by that check.
 */
