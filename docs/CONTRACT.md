# API + data contract (v1, MVP)

The single source of truth binding `infra/`, `backend/` and `frontend/`.
Anything not written here is not part of the MVP. Changes here must be
reflected in all three READMEs.

## Stack

- Region `us-east-1`, account 261024489445.
- CDK (TypeScript) stack `saucy-chef-mvp`; Lambda (Node current LTS, TS→JS bundled by CDK from `backend/`), HTTP API (API Gateway v2) with Cognito JWT authorizer, on-demand DynamoDB single table, one versioned private S3 bucket (all public access blocked), Amplify::App + Branch hosting the SPA build (manually deployed zip; if that is painful, S3+CloudFront static hosting is the approved fallback - document what was used).
- OCR via Bedrock Converse. The model id is **config-swappable**: CDK parameter `ocrModelId` (default `qwen.qwen3-vl-235b-a22b` — verified callable in this account on 2026-12-25; the `us.qwen...` prefix form is NOT available, use the plain id), passed to the processor Lambda as env var `OCR_MODEL_ID`. Never hardcode it in business logic.
- No vector/embedding machinery in the MVP; the table just stays compatible with the full plan (`vecOwner` etc. added later).
- Auth: user pool + app client created by CDK. The SPA uses Amplify JS v6 + `@aws-amplify/ui-react` `Authenticator` (email sign-up/confirm/sign-in). The API authorizer accepts Cognito access tokens from that pool. Cognito `sub` is the only user identity on the backend; **never take a user id from a request**.

## Data model (single DynamoDB table, keys PK/SK)

| Item | PK | SK | attributes |
| --- | --- | --- | --- |
| Current recipe | `USER#<sub>` | `RECIPE#<recipeId>` | `version` (int, starts at 1, pending item = 0), `status` (`pending`\|`ready`\|`failed`\|`deleted`), `doc` (object, null until ready), `displayName` (unique per user, the list's `name`), `madeDates` (list of ISO instants) + `lastMade`, `imageKeys` (string list), `statusMessage` (string), `createdAt`, `updatedAt`, `mutationId` |

Snapshots (`SK = VER#<recipeId>#<6-digit version>`, immutable copy of the doc + imageKeys + version) are written for every doc version including version 1. IDs are uuid v4, generated client-side. `doc` follows the plan schema (schemaVersion 1, title, servings, sourceUrl, ingredients[{quantity,unit,item,note}], steps[], notes[], annotations[]) and must be validated on every write; reject over 100 KB.

## API (all paths JWT-authorized, CORS enabled for the Amplify web origin)

- `POST /images/upload-url` — body `{contentType, size}`; contentType must be image/jpeg|png|heic|webp, size ≤ 10 MiB. Returns `{imageId, key, upload: {url, fields}}` (S3 presigned POST for the canonical `key` = `users/<sub>/images/<imageId>`, content-length-range ≤ 10 MiB, short expiry ~5 min, upload content-type matches request unless iOS sends octet-stream — then the backend fixes it at processing time). The `key` is the value clients must send back as `imageKeys` entries — the client never computes the user prefix itself.
- `POST /recipes` — body `{recipeId, imageKeys: [..]}` (1–5 keys, each exactly the `key` returned by upload-url — i.e. `users/<sub>/images/<id>` — and existing in S3). All keys together are **one recipe**: the OCR model works out the (possibly shuffled) page order itself, and reports a failure via the `failed` status when the photos clearly come from different recipes. Creates the current item (version 0, status `pending`) with a not-exists condition; returns 409 if the recipeId already exists. Then invokes the processor Lambda **asynchronously** (this avoids the 30 s HTTP API timeout; the API responds immediately).
- `GET /recipes/manifest` — `{recipes: [{recipeId, name, version, status, deleted, updatedAt}]}` for the caller's user, paginating internally (transparent to the client). `name` is the server-assigned unique display name (null until ready).
- `GET /recipes/{recipeId}` — 404 unless the caller owns it. Returns `{recipeId, name, status, statusMessage, version, doc, imageKeys, imageUrls}` where `imageUrls` are fresh presigned GETs (15 min) for this recipe's own images — the client should not need the download-urls endpoint, but it exists for parity with the plan:
- `POST /recipes/{recipeId}/made` — "I made this!": appends an ISO timestamp to the recipe's `madeDates` list and updates `lastMade`. Same calendar-day marks are refused by condition and answered idempotently with the existing state (no double-count); 404 for missing/foreign/deleted recipes. Manifest entries and GET carry `lastMade` (GET also the full `madeDates`). The front page shows the last-made date instead of a status badge, and detail pages show the count + last date.
- `POST /images/download-urls` — body `{keys: [...]}`, each must be under the caller's prefix; returns `{<key>: <url>}`.
- `DELETE /recipes/{recipeId}` — soft-deletes the caller's recipe: sets status `deleted` + `deletedAt`, removes `doc`; snapshots stay (immutable history) and S3 images are left for account deletion. Idempotent (200 again on repeat). A `deleted` recipe vanishes from the client's list but stays retrievable via GET (status `deleted`). Idempotent and 404 for missing/foreign recipes, like GET.
- No PUT/search endpoints in the MVP.

## Processor (async Lambda, S3 + Bedrock)

1. Load the image(s) from S3, force-decode to JPEG, downscale to max 2000 px (sharp), quality ~88.
2. Build one Converse message: the images (base64 jpeg) followed by the transcription prompt (backend `src/lib/ocr.ts`). The prompt tells the model the pages may be **shuffled** — it must work out the correct page order itself — and to reply `{"mixed_recipes": true, "detail": str}` when the photos are clearly from more than one recipe; the processor translates that reply into the `failed` status with a friendly `statusMessage` (never a partial recipe).
3. Parse the reply with the ladder: brace slice → `JSON.parse` → lenient (`strictJsonProps` equivalent: handle raw control characters/newlines inside strings) → `jsonrepair` npm package over the whole reply → raise.
4. Validate against the doc schema; on success the processor assigns `displayName` — the user's existing display names are read (one paginated `RECIPE#` query) and, if `doc.title` is already taken (case/trim-insensitive), the first free `(2)`, `(3)`… suffix is used; `doc.title` itself is never altered. Then `TransactWriteItems` update current item (condition `version = 0` and status `pending`) to {version: 1, status ready, doc, displayName, imageKeys} + Put snapshot `VER#<recipeId>#000001`. On failure: update to status `failed` with `statusMessage` (truncated error). Bedrock/parse failures never block the API path (saves are independent).
5. Env vars: `TABLE_NAME`, `BUCKET_NAME`, `OCR_MODEL_ID`, `MAX_DOC_BYTES`. Bounded retries (bedrock client adaptive + max 2 processor retries), then status `failed` with message. Dead-letter queue optional (no SLS/streams in MVP).

## Frontend (Vite + React + TS, Amplify)

Structure for a later Expo (React Native) migration: keep ALL auth, API access and business logic in a platform-agnostic layer (`src/api.ts`, `src/auth.ts`, typed by `src/types.ts` mirroring the doc schema); UI components consume that layer only. Web-only code stays in `src/web/`.

Flows:
1. Signed-in user picks photos (iPhone-friendly `<input type="file" accept="image/*" multiple capture>`; Safari usually transcodes HEIC → JPEG itself).
2. For each photo: uuid `recipeId` + `imageId` → `POST /images/upload-url` → fetch upload.presigned POST → `POST /recipes` → poll `GET /recipes/{recipeId}` every ~2 s until status != pending (show spinner/progress).
3. Home screen: list of recipes (manifest + names from doc.title, cached after first fetch of each).
4. Detail screen: fetch recipe, render doc → markdown (`react-markdown` or `marked`) → display. JSON→markdown conversion happens in the frontend.

## Deployment

- `infra/` deploys the AWS stack (CDK bootstrap + deploy approved; region us-east-1).
- Frontend deploy: build SPA, upload to Amplify Hosting branch (zip deployment) or the fallback host, write real API/user-pool config into `frontend/src/config.ts`.
- Deliverables: `infra/outputs.json` (apiUrl, userPoolId, userPoolWebClientId, webOrigin, bucket, tableName) consumed by a small script that generates `frontend/src/config.ts`, plus per-directory READMEs carrying the current implementation state.
