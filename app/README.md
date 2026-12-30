# app — Expo (React Native) client, iOS-first

A working skeleton of the native client: sign-in, recipe list, recipe
detail, text chat, and the live-voice protocol — all on the SAME
platform-neutral layer as the web SPA (`../frontend/src/api.ts`, `auth.ts`,
`types.ts`, `markdown.ts` are imported directly; nothing mirrored). The
binding contract is `../docs/CONTRACT.md`; the design decisions live in
`../docs/app-design.md`.

## Setup

```
cd app
npm install
```

The app has its own dependency tree (Expo SDK 52, React Native 0.76) — do
not reuse or hoist `frontend/`'s.

## Configuration (before a real run)

Runtime config is GENERATED, same pattern as the web SPA
(`../frontend/scripts/gen-config.mjs`): placeholder values by default, real
values from `infra/outputs.json` or env vars. Run automatically by
`npm run typecheck` / `npm run start` / `npm run ios`.

Priority per field (first non-empty wins):

| field | env var | source |
| --- | --- | --- |
| apiUrl | `EXPO_PUBLIC_API_URL` (or `API_URL`) | `infra/outputs.json` |
| region | `EXPO_PUBLIC_REGION` | `infra/outputs.json` |
| userPoolId | `EXPO_PUBLIC_USER_POOL_ID` (or `USER_POOL_ID`) | `infra/outputs.json` |
| userPoolWebClientId | `EXPO_PUBLIC_USER_POOL_WEB_CLIENT_ID` | `infra/outputs.json` |
| voiceWsUrl | `EXPO_PUBLIC_VOICE_WS_URL` (or `VOICE_WS_URL`) | `infra/outputs.json` (absent on main; the voice proxy is undeployed) |

The generator writes BOTH: `frontend/src/config.ts` (only-if-missing — the
shared layer resolves its config next to itself; see docs/app-design.md) and
`app/src/config.ts` (gitignored, adds `voiceWsUrl`). With placeholders the
app builds and runs but shows a clear "not configured" banner.

## Run (iOS simulator)

```
npm run ios        # native build via prebuild (installs pods) + launch
# or, for the JS dev loop against an existing dev build:
npm run start      # expo start → press i
```

Notes:

- Amplify needs its React Native companions, which are in package.json
  (`@aws-amplify/react-native`, AsyncStorage, get-random-values,
  url-polyfill) — no extra steps.
- **Voice** needs a NATIVE build (`npm run ios` / a dev client), because
  mic capture uses `react-native-live-audio-stream` (a native module not
  present in Expo Go). With placeholder config the voice screen
  simply shows "voice not enabled" — correct today, since the voice proxy
  stack is deliberately undeployed.

## Verification performed

- `npm install` — succeeds (1025 packages, lockfile committed).
- `npx tsc --noEmit` — clean with `strict`, `exactOptionalPropertyTypes`,
  `noUncheckedIndexedAccess`.
- `npx expo-doctor` — 18/18 checks pass (expo-av / react-native-live-audio-
  stream warnings are excluded in package.json with reasons tracked below).

## Works / TODO

Working (against the real backend once configured):

- sign-in / sign-up / code confirm (same Cognito pool as the SPA)
- home manifest list + pull-to-refresh, recipe detail (markdown text,
  "I made this!", soft delete, original presigned photos)
- chat (POST /chat turn loop with the `currentRecipeId` hand-off)
- voice: full WS protocol client, mic framing (16 kHz PCM16 / ~100 ms
  base64), 24 kHz reply queue with barge-in, graceful
  "voice not enabled" without config — **not runnable end-to-end until the
  voice proxy is deployed and `voiceWsUrl` is set**

TODO (deliberate, ordered by user impact):

1. Photo import on-device (picker → presigned POST → poll), incl. the HEIC
   path; until then importing happens in the web app.
2. Markdown rendering (plain text now; e.g. `react-native-markdown-display`)
   and prettier detail layout.
3. Reply playback seams (chunked WAV queue): swap to a gapless player
   (e.g. streaming WAV accumulation or a native PCM player).
4. Mic capture: migrate `src/voice/capture.ts` to expo-audio's recorder
   sample streaming when the bundled SDK ships it; drop
   react-native-live-audio-stream (it is currently unmaintained — that is
   the one acknowledged dependency risk, isolated to one file).
5. `global-fetch.d.ts` shim: delete after the 3-line `body`-spread fix lands
   in `frontend/src/api.ts` (docs/app-design.md § Shared vs copied).
6. Real-device smoke of the auth refresh lifecycle (background → foreground
   token refresh) — needs a device run, out of scope for this PR.
