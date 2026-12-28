# API + data contract (v2, chat phase: vector search + versioned edits + chat; voice pending)

The single source of truth binding `infra/`, `backend/` and `frontend/`.
Anything not written here is not part of the MVP. Changes here must be
reflected in all three READMEs.

> v2 status (Dec 26, 2026): vector search, notes/annotations edits and the
> text chat screen are implemented (chat steps 1-4 of the approved plan);
> the voice session (step 5) is pending its own contract section. The v1
> MVP sections below are unchanged and still enforced.

## Stack

- Region `us-east-1`, account 261024489445.
- CDK (TypeScript) stack `saucy-chef-mvp`; Lambda (Node current LTS, TS→JS bundled by CDK from `backend/`), HTTP API (API Gateway v2) with Cognito JWT authorizer, on-demand DynamoDB single table, one versioned private S3 bucket (all public access blocked), Amplify::App + Branch hosting the SPA build (manually deployed zip; if that is painful, S3+CloudFront static hosting is the approved fallback - document what was used).
- OCR via Bedrock Converse. The model id is **config-swappable**: CDK parameter `ocrModelId` (default `qwen.qwen3-vl-235b-a22b` — verified callable in this account on 2026-12-25; the `us.qwen...` prefix form is NOT available, use the plain id), passed to the processor Lambda as env var `OCR_MODEL_ID`. Never hardcode it in business logic.
- No vector/embedding machinery in the MVP; the table just stays compatible with the full plan (`vecOwner` etc. added later).
- Auth: user pool + app client created by CDK. The SPA uses Amplify JS v6 + `@aws-amplify/ui-react` `Authenticator` (email sign-up/confirm/sign-in). The API authorizer accepts Cognito access tokens from that pool. Cognito `sub` is the only user identity on the backend; **never take a user id from a request**.

## Data model (single DynamoDB table, keys PK/SK)

| Item | PK | SK | attributes |
| --- | --- | --- | --- |
| Current recipe | `USER#<sub>` | `RECIPE#<recipeId>` | `version` (int, starts at 1, pending item = 0), `status` (`pending`\|`ready`\|`failed`\|`deleted`), `doc` (object, null until ready), `displayName` (unique per user, the list's `name`), `madeDates` (list of ISO instants) + `lastMade`, `imageKeys` (string list), `statusMessage` (string), `createdAt`, `updatedAt`, `mutationId` (last applied mutation; chat step 2), `embedding` (512 floats — vector step 1), `embeddedVersion`, `embeddingModel`, `vectorDimensions`, `vecOwner` (= `sub`; the vector index's HASH search key — set only by the embedder/search, never trusted from requests) |

Snapshots (`SK = VER#<recipeId>#<6-digit version>`, immutable copy of the doc + imageKeys + version) are written for every doc version including version 1. IDs are uuid v4, generated client-side. `doc` follows the plan schema (schemaVersion 1, title, servings, sourceUrl, ingredients[{quantity,unit,item,note}], steps[], notes[], annotations[]) and must be validated on every write; reject over 100 KB.

## API (all paths JWT-authorized, CORS enabled for the Amplify web origin)

- `POST /images/upload-url` — body `{contentType, size}`; contentType must be image/jpeg|png|heic|webp, size ≤ 10 MiB. Returns `{imageId, key, upload: {url, fields}}` (S3 presigned POST for the canonical `key` = `users/<sub>/images/<imageId>`, content-length-range ≤ 10 MiB, short expiry ~5 min, upload content-type matches request unless iOS sends octet-stream — then the backend fixes it at processing time). The `key` is the value clients must send back as `imageKeys` entries — the client never computes the user prefix itself.
- `POST /recipes` — body `{recipeId, imageKeys: [..]}` (1–5 keys, each exactly the `key` returned by upload-url — i.e. `users/<sub>/images/<id>` — and existing in S3). All keys together are **one recipe**: the OCR model works out the (possibly shuffled) page order itself, and reports a failure via the `failed` status when the photos clearly come from different recipes. Creates the current item (version 0, status `pending`) with a not-exists condition; returns 409 if the recipeId already exists. Then invokes the processor Lambda **asynchronously** (this avoids the 30 s HTTP API timeout; the API responds immediately).
- `GET /recipes/manifest` — `{recipes: [{recipeId, name, version, status, deleted, updatedAt}]}` for the caller's user, paginating internally (transparent to the client). `name` is the server-assigned unique display name (null until ready).
- `GET /recipes/{recipeId}` — 404 unless the caller owns it. Returns `{recipeId, name, status, statusMessage, version, doc, imageKeys, imageUrls}` where `imageUrls` are fresh presigned GETs (15 min) for this recipe's own images — the client should not need the download-urls endpoint, but it exists for parity with the plan:
- `POST /recipes/{recipeId}/made` — "I made this!": appends an ISO timestamp to the recipe's `madeDates` list and updates `lastMade`. Same calendar-day marks are refused by condition and answered idempotently with the existing state (no double-count); 404 for missing/foreign/deleted recipes. Manifest entries and GET carry `lastMade` (GET also the full `madeDates`). The front page shows the last-made date instead of a status badge, and detail pages show the count + last date.
- `POST /images/download-urls` — body `{keys: [...]}`, each must be under the caller's prefix; returns `{<key>: <url>}`.
- `DELETE /recipes/{recipeId}` — soft-deletes the caller's recipe: sets status `deleted` + `deletedAt`, removes `doc`; snapshots stay (immutable history) and S3 images are left for account deletion. Idempotent (200 again on repeat). A `deleted` recipe vanishes from the client's list but stays retrievable via GET (status `deleted`). Idempotent and 404 for missing/foreign recipes, like GET.
- `PUT /recipes/{recipeId}` (chat step 2) — structured patch ops on the caller's ready recipe: `{expectedVersion, mutationId, ops: [{op: add|edit|remove, kind: "notes"|"annotations", index?, target?, text?}]}`. Applies ops server-side (model/clients never rewrite whole docs), re-validates + 100 KB cap, then one `TransactWriteItems`: condition `version = expectedVersion AND status = "ready"` + immutable snapshot for the new version. `mutationId` (≤64 chars) is idempotent: a retry matching the last applied one returns the stored state (`retried: true`). On conflict: 409 `{message, currentVersion}`. Ingredient/step patches are deliberately deferred to a later phase. Annotation targets: `recipe | ingredient:<n> | step:<n>`; per-op text ≤ 2000 chars; ≤ 20 ops per request.
- `POST /search/semantic` (vector step 1) — `{query (≤500 chars), limit (1..50, default 10)}`. Embeds the query with Titan (EMBED_MODEL_ID, config-swappable CDK param `embedModelId`, default `amazon.titan-embed-text-v2:0`), runs `SearchVectors` on the table's `recipeVectors` vector index with the HASH condition `vecOwner = <verified sub>` (vecOwner is NOT an IAM boundary — dynamodb:SearchVectors is not scoping by LeadingKeys, so only search/embed Lambdas hold the action and always pin the sub), joins hits to current items and drops deleted/non-ready/foreign. Returns `{results: [{recipeId, score (COSINE distance, 6 dp), name}]}`. 503 while the index is still building ("ACTIVE ≠ ready"). Eventual consistency: a just-saved recipe can lag its embedding by seconds — clients and tools fall back to keyword matching.
- `POST /chat` (chat step 4) — stateless single-turn assistant for the SPA: `{messages: [{role: user|assistant, content: string}(≤40 entries, content ≤4000 chars, first+last from user)], currentRecipeId? (uuid v4; echoed back from the previous response)}` → `{reply, stoppedEarly, currentRecipeId? (recipe the turn last acted on)}`. The `currentRecipeId` hand-off lets the assistant resolve "that recipe" across turns without a re-lookup; it is a hint only — ownership is re-derived from the verified sub on every tool call, so a tampered value at worst causes the usual foreign-recipe 404. The Bedrock text model is config-swappable (CDK param `chatModelId`, default `us.amazon.nova-2-lite-v1:0` — Anthropic models have profiles in this account but invokes are denied, so Nova 2 Lite is the default; verified callable with live Converse + toolUse tests, 2026-12-28; swap via `cdk deploy -c chatModelId=<id>`). Bounded loop: ≤3 Bedrock roundtrips, ≤5 tool calls/turn, reply ≤1500 tokens (stays inside HTTP API's 29 s limit; if profiling says otherwise, move this route to WebSocket). The chat Lambda has NO DynamoDB permissions — every data access goes through the internal `recipe-tools` Lambda with the verified sub. Conversation history is the client's (no chat persistence in phase 1).

## recipe-tools (internal Lambda; invoked by chat, later the voice proxy — never routed)

The ONLY data path a model session has. Input `{sub, callId, tool, args}`; `sub` = the Cognito sub verified upstream (client never passes it via the body), `callId` becomes the mutation's `mutationId` so a retried tool call applies once. Every tool scopes by `PK = USER#<sub>` and answers not-found for foreign/missing/deleted recipes (same rule everywhere). Envelope for callers: `{ok, result}` or `{ok: false, code, message}`. Deliberately absent, permanently: anything destructive (delete/restore/account ops).

- `search_recipes(query, limit≤10)` — semantic search, with a keyword fallback over display names when the index is not ready (503) or empty; response `{mode: semantic|keyword, recipes: [...]}`
- `list_recipes()` — ready recipes (recipeId, name, lastMade), cap 200 + `total` + `truncated`
- `get_recipe(recipeId)` — full doc + name/version/lastMade/madeDates
- `add_note(recipeId, text)` / `add_annotation(recipeId, text, target?)` — self-versioned write through the shared mutation core (reads current version, retries on a lost race), then `retried`/`version`
- `mark_made(recipeId)` — same-day idempotent "I made this!"

Embedding pipeline (vector step 1): the table's stream feeds `embed-recipe` (NEW_AND_OLD_IMAGES). A ready current-recipe change embeds the doc (title/ingredients/steps/notes/annotations text, ≤24k chars) and stamps `embedding`/`embeddedVersion`/`embeddingModel`/`vectorDimensions`/`vecOwner` conditionally (`version AND status ready` — a lost condition is a skip, not an error). Soft-deleted recipes get the embedding fields REMOVEd (they leave the index). Snapshots (`VER#…`) never embed. `embeddedVersion === version` is the loop guard. Batch failures are reported per record; the event source mapping DLQ (`EmbedDlq`) + alarm catch persistent failures and `backend/scripts/backfill-embed.mjs` re-embeds (idempotent). Deploy gate: `backend/scripts/vector-check.mjs --wait` (index ACTIVE → real `SearchVectors` → owner-leak check).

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

## Voice (step 5)

Two tracks, built in parallel on separate branches for a side-by-side decision:

### Voice lite (SPA-only; branch `voice-probe`, PR #3) — shipped in the deployed SPA

- `frontend/src/web/VoiceScreen.tsx` at route `/voice` (header link "Voice"). Uses the
  **browser's** Speech Recognition (Safari 14.1+ / Chrome `webkitSpeechRecognition`,
  16 kHz-ish stream handled by the platform) → each finalized utterance (sent after
  ~1.1 s of quiet) goes to the **existing `POST /chat`** with the same `currentRecipeId`
  hand-off as the chat screen; the reply is spoken via the browser SpeechSynthesis API.
- The mic pauses while a reply plays (the browser would otherwise hear itself) and
  resumes on `onend`; "read replies aloud" checkbox mutes TTS while keeping mic + text
  flow. Tap **Done** to preempt (stops mic + speech).
- **No backend changes at all** — deployment is a SPA-only event. Limits: no live
  barge-in, one utterance per turn, browser-vendor ASR quality, network ASR dependency.

### Voice full (branch `voice-full`; builds on the lite PR after it merges)

- New always-on service `voice-proxy/` (TypeScript; WS server → Bedrock Nova 2 Sonic
  `InvokeModelWithBidirectionalStream`, HTTP/2 SigV4 client-side; deployed via ECR asset +
  ECS Fargate task (0.25 vCPU/512 MB, 1 task) behind an internet-facing ALB at
  `wss://voice.saucy-chef.dnix.us` (ACM DNS-validated on the Route53 `dnix.us` zone).
  ≈ $25–30/mo always-on + Bedrock usage. **Deploy is a separate, explicit step.**
- Session protocol (JSON text frames): `→ {type:'auth', token}` (Cognito id or access
  JWT, verified server-side against JWKS; the token is never logged) → `← {type:'ready'}` →
  `→ {type:'start', focusedRecipeId?}` → repeated `→ {type:'speech', audio (b64 PCM 16 kHz
  mono 16-bit, ~100 ms)}`; proxy pushes `{type:'transcript', text}`, `{type:'reply',
  audio (b64 PCM 24 kHz)}`, `{type:'tool', tool, ok}`, `{type:'state', focusedRecipeId}`,
  `{type:'notice', message}` (`notice:'interrupted'` = barge-in; clients must drop pending
  playback). `→ {type:'end'}` closes.
- Tool calls are Nova `toolUse` events executed through the internal `recipe-tools`
  Lambda with the **verified sub** — identical ownership model to text chat; the model
  has no data path besides tools; `recipeIdFromToolResult` feeds the per-connection
  focus state (the voice-side analog of the text-chat `currentRecipeId` hand-off).
- Guards: ≤20 min voice session (hard close), 1 active session per sub (new connect
  replaces the old), Nova connections ≤7 min with renewal during user silence + short
  transcript replay (AWS cap is 8 min/connection, 20 concurrent sessions/account).
- Gate: `voice-proxy/scripts/voice-smoke.mjs` (bad-token 1008 check; auth + ready; with
  `--wav` also a full speech round trip).
- System prompt: same rules as the text-chat loop (spoken style), incl. the recipe-id
  rule (ids never spoken) and confirm-before-write with read-back.

## Deployment

- `infra/` deploys the AWS stack (CDK bootstrap + deploy approved; region us-east-1).
- Frontend deploy: build SPA, upload to Amplify Hosting branch (zip deployment) or the fallback host, write real API/user-pool config into `frontend/src/config.ts`.
- Deliverables: `infra/outputs.json` (apiUrl, userPoolId, userPoolWebClientId, webOrigin, bucket, tableName) consumed by a small script that generates `frontend/src/config.ts`, plus per-directory READMEs carrying the current implementation state.
