# backend

Lambda functions and shared code for saucy-chef (Node LTS, TypeScript).
The API surface and data model are defined in `../docs/CONTRACT.md` — that
file wins over anything written here.

## Layout

- `src/lambdas/` — one file per Lambda entry point:
  - `upload-url.ts` — POST /images/upload-url
  - `download-urls.ts` — POST /images/download-urls
  - `create-recipe.ts` — POST /recipes (validate + create pending item + async invoke processor)
  - `manifest.ts` — GET /recipes/manifest
  - `get-recipe.ts` — GET /recipes/{recipeId}
  - `delete-recipe.ts` — DELETE /recipes/{recipeId} (soft delete: `status: deleted`
    + `deletedAt`, removes `doc`/`statusMessage`; snapshots untouched, S3 images
    left for account deletion; idempotent)
  - `processor.ts` — the async OCR processor (separate Lambda entry point; event
    `{userId, recipeId, imageKeys}`)
  - `embed-recipe.ts` — stream-triggered embedder (vector step 1): ready
    current-recipe changes are embedded with Titan and stamped
    `embedding`/`embeddedVersion`/`embeddingModel`/`vecOwner`; soft-deleted
    recipes have the embedding fields removed (they leave the vector index);
    pending/failed/snapshot records skipped; per-record failures reported
    (`batchItemFailures`), condition races logged and ignored
  - `search-semantic.ts` — POST /search/semantic (vector step 1): embeds the
    query, runs `SearchVectors` on `recipeVectors` with the HASH condition
    pinned to the verified sub, joins hits to current items, drops
    deleted/not-ready; 503 while the index is still building
  Shared logic lives in `src/lib/`: API event helpers (`api.ts`, incl. JWT
  `sub` extraction and key-prefix checks), table access (`table.ts`),
  presigning (`presign.ts`), doc schema validation/normalization (`doc.ts`),
  the transcription prompt + JSON-repair ladder (`ocr.ts`), embedding
  (`embed.ts`: index text builder + Titan call; `vecOwner` is NOT an IAM
  boundary — every search pins it from the token), uuid, env.
- `test/` — vitest unit tests; AWS SDK calls are mocked with
  `aws-sdk-client-mock`; `test/fixtures/*.txt` are model-output fixtures.
  Real behavior is covered by the e2e smoke test documented in
  `../infra/README.md` (run after deploy).
- `npm run build` → `tsc` to `dist/lambdas/*.js` + `dist/lib/*.js`. CDK can
  instead esbuild-bundle directly from `src/` — all imports are static ESM
  (`.js` extension on relative imports, `NodeNext` resolution), no dynamic
  requires.

## Current state

- [x] `POST /images/upload-url` handler
- [x] `POST /images/download-urls` handler
- [x] `POST /recipes` handler (validate images, create pending item, async
  invoke processor; 409 on existing recipeId) — now two exclusive body
  shapes: `{recipeId, imageKeys}` (photos) and `{recipeId, url}` (recipe-page
  import; validated http(s) URL, no image checks, processor event carries
  `url` instead of `imageKeys`)
- [x] processor Lambda (S3 → sharp resize/jpg → Bedrock Converse → parse
  ladder → validate → transact update + snapshot; failures → status failed).
  URL-import branch: Firecrawl scrape (`lib/scrape.ts`, markdown main
  content, capped at 60k chars, friendly `ScrapeError` → `statusMessage`) →
  text-only Converse with the web prompt variant (`PROMPT_FROM_WEB`) →
  same parse/validate/save path; `doc.sourceUrl` is stamped from the fetched
  URL, snapshot carries `imageKeys: []`
- [x] `GET /recipes/manifest` handler (internal pagination)
- [x] `GET /recipes/{recipeId}` handler (owner check, presigned imageUrls)
- [x] `DELETE /recipes/{recipeId}` handler (soft delete, idempotent,
  attribute_exists condition maps to 403-safe 404)
- [x] vitest suite green (177 tests in 18 files)
- [x] vector search pipeline (step 1 of the chat plan): table stream →
  `embed-recipe.ts` → `embedding*` fields on current items; `POST
  /search/semantic`; the DynamoDB `recipeVectors` VectorIndex (512 dims,
  COSINE, `vecOwner` HASH) is declared in `../infra/lib/stack.ts`. Scripts:
  `scripts/backfill-embed.mjs` (embed existing recipes; idempotent) and
  `scripts/vector-check.mjs` (deploy gate: index ACTIVE + real SearchVectors
  + cross-owner leak check; run with `--wait` right after the deploy)

## Env vars the Lambda functions expect (infra must set them)

| var | used by | meaning |
| --- | --- | --- |
| `TABLE_NAME` | all handlers + processor | single DynamoDB table |
| `BUCKET_NAME` | image handlers + processor | private recipe image bucket |
| `OCR_MODEL_ID` | processor | Bedrock model id (config-swappable) |
| `EMBED_MODEL_ID` | embed-recipe + search-semantic (+ scripts) | Titan embedding model id (config-swappable, default `amazon.titan-embed-text-v2:0`) |
| `VECTOR_INDEX_NAME` | search-semantic | DynamoDB vector index name (default `recipeVectors`) |
| `MAX_DOC_BYTES` | processor / doc validation | doc size cap; default 100 KB |
| `FIRECRAWL_PARAM_NAME` | processor (URL imports only) | SSM SecureString name holding the Firecrawl API key (`/saucy-chef/firecrawl-api-key`); missing/empty parameter = URL imports fail with a friendly message |
| `PROCESSOR_FUNCTION_NAME` | POST /recipes | name or ARN of the processor Lambda |

All SDK clients use adaptive retry mode. `AWS_REGION` is read with fallback
`us-east-1` for client construction.

## Parser rules (from the OCR comparison work)

The prompt (in `src/lib/ocr.ts`, verbatim from `recipe_ocr.py`) emits
`source_url` + `uncertain: [str]`; `lib/doc.ts` normalizes that to the
contract doc (`sourceUrl` + `annotations[{target, text}]`, target null) and
forces `schemaVersion: 1`, then strict-validates (unknown fields rejected,
fractional quantities kept as printed strings, > 100 KB rejected).

The reply ladder (contract step 3, implemented in `lib/ocr.ts`):

1. brace slice (first `{` .. last `}`) → `JSON.parse`
2. same slice with raw control characters inside string literals removed
   (line breaks become a space so words don't merge) → `JSON.parse`
3. `jsonrepair` (npm) over the whole reply → must be an object (on pure
   prose jsonrepair happily returns an array of strings, which is rejected)
4. per-`{`-scan: parse each balanced `{...}` (and, if the quotes are too
   broken to balance, the whole tail from that brace), preferring the last
   recipe-like object — covers "Final:" answers after draft fragments
5. throw

Fixture coverage (`test/fixtures/`): clean, ```json fenced, prose around,
multiple JSON-ish fragments where the real object is not first (+ a trailing
`{"confidence": ...}` junk object), missing closing quote + missing comma +
raw newline in a string, and no-JSON-at-all (must throw).

## Tools

- `scripts/probe-ocr.mjs <recipeId> <userId> [outPath]` — turns any stored
  recipe (e.g. a production failure) into the raw OCR reply text:
  DDB imageKeys -> S3 download -> same sharp pipeline -> Bedrock with the
  exact prompt. The reply is what you save into `test/fixtures/`.
- Production failures now log `{"msg":"ocr raw reply", raw: <first 800
  chars>}` in the processor log group, so no probe run is strictly needed
  to capture a failure's reply.
- ingredient/step sanitization: empty-item lines are salvaged (unit or note
  becomes the item) or dropped with an annotation recording the lost text —
  the model intermittently emits unreadable lines and one bad line must
  never fail the whole recipe.

- unique display names: the processor assigns `displayName` on the ready
  write — an extra paginated RECIPE# query collects the user's existing
  names; a taken `doc.title` (case/trim-insensitive) gets the first free
  "(n)" suffix. `doc.title` itself stays as printed. manifest/GET return it
  as `name`.

## Notes / decisions made while implementing

- `POST /images/upload-url` also accepts `application/octet-stream` and
  presigns exactly that content type (contract: "the backend fixes it at
  processing time" — sharp sniffs the real format). Everything else outside
  jpeg/png/heic/webp is 400.
- Presigned POST fix (found during the 2026-12-25 deployed smoke): S3 matches
  policy conditions against **form fields**, so the Content-Type must be
  posted as a field — `createImageUploadPost` now includes it in `fields`
  (clients just post `fields` verbatim). Infra must grant the upload-url
  Lambda `s3:PutObject` / download presigners `s3:GetObject` (S3 evaluates
  the *signing credentials'* IAM policy when a presigned URL is exchanged).
- `POST /recipes` checks each image with HeadObject and maps NotFound to 400
  ("image not found in bucket"), not 404 — the identity failure is the
  request, not a missing resource of the API.
- Manifest: single Query on `PK = USER#<sub>` with `begins_with(SK, "RECIPE#")`
  (snapshot items under `VER#…` are excluded by design, no index), drained
  with `LastEvaluatedKey` (200/page, max 50 pages), `deleted: false` unless
  the item carries it.
- Processor: Bedrock call retried up to 3 attempts on transient errors only
  (throttling / 5xx family); a `stopReason: "max_tokens"` reply fails fast
  without retry. On any failure the current item is updated unconditionally
  to `status: "failed"` + truncated `statusMessage`. If the success write's
  condition (`version = 0 AND status = "pending"`) fails, the processor
  leaves the item alone (someone else already finished it).
- Doc validation is strict: all 8 fields required (`servings: "x"|null`, a
  missing key is invalid, only an explicit `null`), no unknown keys.
- Snapshots are written under the same user partition as `SK = VER#<recipeId>#000001`
  with `version`, `doc`, `imageKeys`, `createdAt` (excluded from the manifest
  query by the `RECIPE#` prefix).
