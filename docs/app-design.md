# Expo app (iOS-first): design notes

The first React Native client for saucy-chef, in `app/`. It is a skeleton:
the structure, the shared platform-neutral layer and the voice protocol are
real; the photo-import flow and a markdown renderer are deliberately not
here yet (see app/README.md TODOs). The binding contract stays
`docs/CONTRACT.md`.

## Package layout

```
app/
  package.json / package-lock.json   own pinned Expo SDK 52 dependency tree
  app.json                           Expo config (mic permission, expo-router)
  metro.config.js                    watchFolders: ../frontend (see sharing)
  babel.config.js                    babel-preset-expo
  tsconfig.json                      strict + exactOptionalPropertyTypes +
                                     noUncheckedIndexedAccess
  scripts/gen-config.mjs             runtime config generation (web pattern)
  src/
    config.example.ts                placeholder config + types; src/config.ts
                                     is GENERATED (gitignored)
    frontend-shared.ts               re-export shim for the shared layer
    auth-state.ts                    session gate hook + SignOut context
    sign-in.tsx                      email sign-in / sign-up / confirm
    errors.ts, ui.tsx                error classification + small RN UI pieces
    voice/                           session.ts (WS protocol) · capture.ts
                                     (mic) · playback.ts (reply WAV queue)
  app/                               expo-router routes (thin; logic in src/)
    _layout.tsx  index.tsx (home)  recipe/[recipeId].tsx  chat.tsx  voice.tsx
```

## Shared vs copied (the important decision)

The SPA was built for this moment: `frontend/src/{api,auth,types,markdown}.ts`
are platform-neutral (no DOM/window imports; `uuid.ts` already notes React
Native). The app imports those files DIRECTLY — no mirrored copy:

- **TypeScript**: `app/tsconfig.json` includes the shared files explicitly.
  Bare specifiers inside them (`aws-amplify`) are mapped to this app's
  `node_modules` via `paths` (the SPA dir has no node_modules in a fresh
  checkout, and its deps are web-only anyway).
- **Bundling**: `app/metro.config.js` adds `../frontend` as a watchFolder so
  Metro resolves `../../frontend/src/api` at build time. `nodeModulesPaths`
  stays app-local so the web's react 19 / react-dom never leak into the RN
  bundle.
- **Config**: the shared code resolves `./config` next to itself. The app's
  `scripts/gen-config.mjs` writes `frontend/src/config.ts` ONLY IF MISSING
  (the SPA's own generator owns/overwrites it on web dev/build — both derive
  from the same env vars + `infra/outputs.json`, so values agree). The app's
  own generated `src/config.ts` is the superset used by app code: it adds
  `voiceWsUrl`, which the web's `AppConfig` does not have on main (that
  field lives on the `voice-full` branch).
- One deliberate shim: `app/src/global-fetch.d.ts` adds an ambient `fetch`
  overload accepting `body?: … | undefined`. Under
  `exactOptionalPropertyTypes` (which the app sets and the web tsconfig does
  not), the web's `requestCall` (`{ body: body !== undefined ? … : undefined }`)
  does not typecheck against `lib.dom`'s `RequestInit`. The equivalent
  upstream fix is a 3-line change in `frontend/src/api.ts` (spread `body`
  only when defined); once it lands, the shim file is deleted. Nothing was
  mirrored for this.

`uuid.ts` is NOT shared into the app: on main only the photo-import flow
needs it, and that flow is not in this skeleton.

## Navigation + state

- expo-router stack: home ⇄ detail, plus /chat and /voice. The auth gate
  (`_layout.tsx` + `src/auth-state.ts`) replaces the whole router with the
  sign-in form while unauthenticated — no route is reachable signed-out.
- No global store, same as web: component state + the shared api layer.
  Manifest is re-fetched on mount and on pull-to-refresh (server-
  authoritative; see Offline). The chat transcript is client-owned (the
  backend is stateless per turn); the `currentRecipeId` hand-off is carried
  exactly like the web ChatScreen (server echo only — no client-typed ids).

## Voice capture (why not expo-av / expo-audio)

The protocol (voice-proxy/src/server.ts + docs/CONTRACT.md § Voice, branch
`voice-full`): `auth` → `ready` → `start` → `speech` (b64 PCM 16 kHz mono
16-bit, ~100 ms frames) → `transcript` / `reply` (24 kHz audio) / `tool` /
`state` / `notice`; `end` hangs up. On iOS we need live chunked mic PCM.

- **expo-av** cannot stream mic PCM: `Recording` writes a file and has no
  chunk callbacks.
- **expo-audio 0.4 (bundled with SDK 52)** exposes `useAudioSampleListener`
  only for PLAYBACK; the recorder's sample streaming arrives in a later SDK.
- Therefore mic capture uses **react-native-live-audio-stream** (16 kHz,
  16-bit, mono, ~100 ms base64 buffers) — matching the web VoiceScreen's
  ScriptProcessorNode pipeline byte-for-byte in frame size and rate. It is a
  native module: `npx expo prebuild` (dev client) is required; Expo Go does
  not include it. expo-doctor flags the lib as not in the RN directory —
  accepted for now; revisit when expo-audio gains recorder streaming
  (`src/voice/capture.ts` is the only file to swap).
- Reply playback queues the 24 kHz chunks as small WAV files written to the
  cache dir and played via expo-av `Sound`, one after the previous (the
  AudioWorklet/WebAudio equivalent on web uses scheduled buffers, which make
  the seams inaudible — RN files have audible seams at chunk boundaries; a
  TODO, not a design flaw: the protocol is unchanged).

Barge-in (`notice: 'interrupted'`) drops pending playback but keeps the
queue usable for the next reply. Mic session teardown runs on unmount and
on hang-up; reconnecting after a dropped socket is manual (the user taps
Talk again) — same rule as the web client.

The voice proxy is **currently undeployed** (cost pause). The voice screen
is built for absence: without `voiceWsUrl` in the generated config it shows
a "voice not enabled" state and never opens a socket. The config example
carries the same placeholder discipline as the web: `gen-config` fills real
values from `infra/outputs.json` or `EXPO_PUBLIC_*` env vars; nothing real
is ever hardcoded (and the proxy URL is also omitted entirely, not
placeholder-set, so "not enabled" is distinguishable from "misconfigured").

## Offline stance

Server-authoritative reads, like the web SPA. No local-first caching in this
PR — that design lives on the `local-first` branch. The one concession is
Amplify's own (required) AsyncStorage token persistence, which is auth
infrastructure, not recipe data.

## What is app-only vs deployed backend

The app speaks the SAME deployed backend (Cognito + the HTTP API); no
backend changes are introduced or required. Anything voice depends on the
separate, explicitly-deployed `voice-proxy/` stack.
