# frontend

Vite + React + TypeScript SPA for saucy-chef. The API and flows it implements
are defined in `../docs/CONTRACT.md` — that file wins over anything written
here.

## Expo compatibility (contract with the future iOS app)

- `src/auth.ts` and `src/api.ts` hold ALL auth + network access and must stay
  platform-neutral (no `window`/DOM, no react-dom imports). Verified: both
  use only `fetch`/`FormData`/`setTimeout`, which Expo ships.
- `src/types.ts` mirrors the server doc schema. `src/markdown.ts` (doc →
  markdown) is platform-neutral too, so Expo can reuse it.
- `src/uuid.ts` avoids `crypto.randomUUID` (absent in React Native).
- UI components only use that layer; web-specific code (file input,
  `react-markdown`, Authenticator UI) lives in `src/web/` and in the web
  entry `src/main.tsx`, and can be replaced per-platform later.

## Layout

```
src/
  config.example.ts   placeholder config + isConfigured
  config.ts           GENERATED (gitignored) — real/placeholder config
  types.ts            RecipeDoc + API response shapes (contract mirror)
  auth.ts             Amplify v6 configure + access token + signOut
  api.ts              all endpoints, presigned-POST upload, waitForRecipe poll
  markdown.ts         docToMarkdown (platform-neutral)
  uuid.ts             uuid v4 (platform-neutral)
  web/
    App.tsx           router + "not configured" banner + sign-out header
    HomeScreen.tsx    photo picker + per-photo status chips (upload flow)
    RecipeList.tsx    manifest list + in-memory title cache (concurrency 5)
    RecipeDetailScreen.tsx  detail fetch + react-markdown + <img> originals
    StatusChip.tsx    status chip shared by home + detail
    errors.tsx        401/403 → sign-out hint, error banner
scripts/
  gen-config.mjs      writes src/config.ts (see below)
```

## Env / config

`scripts/gen-config.mjs` runs on `predev`/`prebuild` and writes
`src/config.ts` (apiUrl, region, userPoolId, userPoolWebClientId,
webOrigin). Value sources in order: `VITE_*` env vars → plain env vars →
`../infra/outputs.json` (CDK deploy output) → placeholders. A placeholder
build always succeeds; the app then shows a red "App not configured" banner
instead of calling the API. Deploy fills the values by exporting env vars or
by having `../infra/outputs.json` present.

> **Fixed bug (2026-12-26):** `config.ts` used to re-export `isConfigured`
> from `config.example.ts`, whose own hardcoded placeholder values made it
> `false` even in correctly-configured builds (this shipped a build where the
> SPA was configured but always showed the banner). `isConfigured` is now
> emitted by the generator from the generated values; `config.example.ts`
> holds only the `AppConfig` type and the `PLACEHOLDER` constant. A deployed
> bundle that still ships the placeholder object (grep for
> `PLACEHOLDER_<region>`) is a symptom of the old code.

## Dev

```
npm run dev         # vite dev server (generates config first)
npm run build       # tsc -b && vite build (generates config first)
npm run typecheck   # gen-config && tsc -b  (the real type check)
npx tsc --noEmit    # passes trivially; repo tsconfig is a solution file
npm run lint        # oxlint
```

## Current state

- [x] Amplify Authenticator + sign-up (email) — `<Authenticator
      loginMechanism="email">` in `src/main.tsx`, wrapped only when config is
      real. Deployed 2026-12-25 to Amplify (main branch, see
      infra/README.md); config.ts is generated from real values.
- [x] upload flow: **staged single-recipe importer** — add photos to a
      removable staging list (across multiple picker opens, up to 5),
      nothing uploads until "Import (n)"; one import = one recipe;
      success/failure leaves a message (with a View link on success) and
      **clears the staging area** either way. Via `createRecipeFromPhotos`.
- [x] recipe-page import card on the home screen ("Import from a recipe
      page"): URL input + button, same create + poll flow, shared outcome
      reporting with the photo path (`createRecipeFromUrl` + `waitForRecipe`);
      no photos are fetched. Coded + typechecked 2026-12-31, not yet deployed.
- [x] recipe lists/titles come from the server's unique `name`
      (manifest entry), removing the client-side per-recipe doc fetch.
- [x] delete button on the detail page (soft delete; navigates home).
- [x] manifest list screen with in-memory title cache for ready recipes
      (fetch on load, concurrency 5), chips for pending/failed.
- [x] detail screen: failed/pending show status; ready renders
      `docToMarkdown` via react-markdown; original photos from `imageUrls`
      as lazy `<img>`.
- [x] typecheck + build green (placeholder config).
- [x] End-to-end smoke against the deployed stack passed 2026-12-25
      (backend-side scripted flow; see infra/README.md — real OCR through
      Bedrock returned a ready recipe with title + 12 ingredients).
- [x] Amplify Hosting deployed (infra/scripts/deploy-frontend.sh; zip of
      dist/ at zip root, manual create-deployment/start-deployment; SPA at
      https://main.d2se6zhyf1rerl.amplifyapp.com).

## Contract notes / ambiguities (ask backend to confirm)

- Contract endpoint paths are relative to the API base URL (infra `apiUrl`
  output, stage path included): `src/api.ts` joins them with no extra
  prefix. Single place to change: `apiUrl()` in `src/api.ts`.
- Upload: client posts the S3 form with `fields` first and `file` last and
  sets no explicit Content-Type header, so whatever the presign put in
  `fields` is what S3 sees. If iOS Safari strips it to octet-stream the
  contract's processing-time fix handles it.
- Photo picker uses `accept="image/*" multiple` **without `capture`** so the
  iOS photo library is offered (contract text includes `capture`, which
  would force the camera; library picking felt intended). Add `capture` if
  camera-first is wanted.
- Manifest `deleted` entries are hidden in the UI (no delete exists in the
  MVP).
- `steps` in the doc schema are free-text strings rendered as an ordered
  list; non-string entries render JSON-encoded rather than crashing.
- 409 from `POST /recipes` (duplicate recipeId) shows a retry hint; new
  picks always generate fresh uuids so this should never happen in practice.
