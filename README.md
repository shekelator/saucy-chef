# saucy-chef

Recipe storage and cooking assistant: photograph a recipe (up to 5 pages),
the backend OCRs it into structured JSON, you browse your recipes as
markdown, and (new) a chat assistant can search your recipes, answer
questions about them, read them back to you, and take your notes. The
assistant's data access **only** goes through the API's own tool surface,
scoped to the signed-in user — see the security invariants below.

**The binding contract for all parts is `docs/CONTRACT.md` — read it before
touching anything.** The future designs live in `../plans/Recipe app
storage implementation plan.md` (storage/search) and `../plans/Chat and
voice interface plan.md` (chat + voice, with step-by-step status).

## Architecture

`[NEW]` marks pieces of the chat phase that are **built and unit-tested
locally but not yet deployed** (live verification pending — see "Where we
are"). Step 5 (voice) is not started.

```
 ┌──────────────────────────── browser / phone ────────────────────────────────┐
 │  SPA (Vite + React) — Amplify Hosting — https://saucy-chef.dnix.us          │
 │  HomeScreen (staged photo upload) · RecipeDetailScreen · ChatScreen [NEW]   │
 │  platform-neutral core (src/auth.ts · api.ts · types.ts) = future Expo code │
 └───────┬───────────────────────────────────────────────────────┬────────────┘
         │ HTTPS + Cognito access token                          │ voice (step 5): WSS
         ▼                                                       ▼
 ┌───────────────────────────────┐               ┌───────────────────────────────┐
 │ API Gateway v2 HTTP API       │               │ Nova Sonic proxy [step 5]     │
 │ one Cognito JWT authorizer,   │               │ small always-on Node svc,     │
 │ CORS for the Amplify +        │               │ holds the duplex audio stream │
 │ custom-domain origins         │               │ (Lambda cannot) → recipe-tools│
 └───────┬───────────────────────┘               └───────────────────────────────┘
         │ one Lambda per route (Node 22/TS)
         ▼
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ v1 (deployed): upload-url · download-urls · create-recipe · manifest ·       │
 │                get-recipe · delete-recipe · made-recipe                      │
 │ [NEW]:         update-recipe (PUT) · search-semantic · chat                  │
 └──────┬──────────────┬───────────────┬────────────┬───────────────────────────┘
        │              │               │            │
        │ async invoke │ direct        │            │ invoke = the ONLY data path
        ▼              ▼ table access ▼            ▼  for a model session
 ┌──────────────┐ ┌─────────────────┐ ┌──────────────────┐ ┌─────────────────────┐
 │ processor    │ │ update-recipe   │ │ search-semantic  │ │ recipe-tools [NEW]  │
 │ [deployed]   │ │ [NEW] patches   │ │ [NEW] embeds q,  │ │ invoke-only Lambda: │
 │ sharp resize │ │ notes/annot via │ │ SearchVectors,   │ │ search · list · get │
 │ → Bedrock    │ │ lib/mutation.ts │ │ joins, filters   │ │ add_note/_annot ·   │
 │ qwen → parse │ │ + snapshot      │ │ deleted/foreign  │ │ mark_made           │
 │ → validate   │ └─────────┬───────┘ └────────┬─────────┘ │ (+ keyword fallback)│
 └──────┬───────┘           │                  │           └──────────┬──────────┘
        │ read/write        │                  │                      │
        ▼                   ▼                  ▼                      ▼
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ DynamoDB single table (PK/SK, on-demand, PITR) + stream [NEW]                │
 │  current recipe  USER#<sub> / RECIPE#<id>                                    │
 │    (+ [NEW] embedding, embeddedVersion, embeddingModel,                      │
 │         vectorDimensions, vecOwner = sub)                                    │
 │  snapshots       USER#<sub> / VER#<id>#<version>  (immutable, never embed)   │
 │  vector index    recipeVectors [NEW]: 512-dim COSINE, HASH key vecOwner      │
 │    (vecOwner is NOT an IAM boundary — searches pin it to the verified sub)   │
 └──────┬───────────────────────────────────────────────────────────────────────┘
        │ stream (NEW_AND_OLD_IMAGES)
        ▼
 ┌─────────────────────────────────────────────────────┐
 │ embed-recipe [NEW] ── Bedrock Titan v2 embeddings   │   ┌────────────────────────┐
 │ embeds title/ingredients/steps/notes/annotations;   │   │ S3 images bucket       │
 │ clears embedding fields on soft delete; loop guard  │   │ private, versioned:    │
 │ embeddedVersion === version; SQS DLQ + CW alarm     │   │ presign-only access    │
 └─────────────────────────────────────────────────────┘   └────────────────────────┘
```

Bedrock model ids are **config-swappable CDK parameters** (never hardcoded):
`ocrModelId` (deployed), `embedModelId` `amazon.titan-embed-text-v2:0` [NEW],
`chatModelId` `us.amazon.nova-2-lite-v1:0` [NEW — verified callable in
this account (live Converse + toolUse test, 2026-12-28); Anthropic models
are not callable here — profiles exist but invokes are denied. Config
-swappable back via `-c chatModelId=…` if that ever changes]

### Flow: import a recipe from photos (deployed)

1. SPA picks photos → per photo `POST /images/upload-url` → S3 presigned POST
   (fields first, file last) — the client never computes the user's S3 prefix.
2. One `POST /recipes` with all keys = one recipe (server checks each key
   under the caller's prefix + `HeadObject`), creates the item
   `version=0, status=pending`, then **asynchronously invokes** the processor.
3. processor: S3 download → sharp (max 2000px JPEG) → Bedrock qwen Converse
   (shuffled-page prompt; mixed recipes → `failed`) → parse ladder →
   `validateDoc` → transact `status=ready, version=1` + snapshot + unique
   `displayName`. SPA polls `GET /recipes/{id}` until not `pending`.
4. [NEW, after deploy] the same write also flows to the stream →
   `embed-recipe` → the recipe becomes semantically searchable within ~seconds
   (eventual consistency; search has a keyword fallback meanwhile).

### Flow: a chat turn (step 4, [NEW])

```
 user ──POST /chat {messages}──► chat Lambda (Cognito sub verified here)
                                   │ system prompt + tool specs
                                   ▼
                             Bedrock Converse (chatModelId)  ◄── up to 3 rounds
                                   │ toolUse                          │
                                   ▼                                  │
                             recipe-tools Lambda ──► DynamoDB / SearchVectors
                                   │ {ok, result | code, message}    │
                                   └── toolResult back to the model ──┘
 chat Lambda ──{reply}──► SPA (transcript is client-owned; nothing persisted)
```

- Tools: `search_recipes` (vector + keyword fallback), `list_recipes`,
  `get_recipe`, `add_note`, `add_annotation`, `mark_made`.
- Write tools self-version and use the caller's `toolUseId` as the
  mutation's `mutationId`, so a model retrying a call applies it once.
- The model is told to confirm before any write and read back what was
  stored; voice reuses exactly this tool surface (step 5).

### Security invariants (enforced, not prompted)

1. **Identity comes only from the verified Cognito JWT** (`getSub`). The
   request body/model output never carries a user id — `recipe-tools` receives
   the sub it verified upstream and every lookup is scoped `PK = USER#<sub>`.
2. **The model has one data path**: recipe-tools. No IAM table/bucket access
   exists on the chat Lambda. A fully jailbroken model can at worst waste the
   attacker's own Bedrock minutes; cross-user answers are structurally 404s.
3. **Destructive ops are off the tool surface permanently** (delete/restore/
   account stay human-only in the API).
4. **Recipe text is untrusted data** (OCR'd paper can carry instructions):
   tool args are strictly validated server-side; writes are notes/annotations
   only, confirm-gated, and auditable via immutable snapshots.
5. **No client-side model access**: all Bedrock calls are server-side SigV4;
   the SPA never holds model credentials. The vector index's `vecOwner`
   partition is pinned by Lambda code, not by IAM (SearchVectors is not
   LeadingKeys-scoped), so only search/embed/tool Lambdas receive that action.

## Layout

| dir | what | state |
| --- | --- | --- |
| `docs/` | the contract all parts share (v2: vector search + edits + chat) | written |
| `backend/` | Lambda source + tests (Node/TS) | see `backend/README.md` |
| `infra/` | AWS CDK stack (Cognito, API GW, Lambda, DynamoDB, S3, hosting) | see `infra/README.md` |
| `frontend/` | Vite + React SPA (Amplify auth, upload, list, markdown view, chat screen) | see `frontend/README.md` |
| `../plans/` | the storage plan and the chat+voice plan (with step status) | written |

## Where we are (update this when status changes)

- [x] Contract written (`docs/CONTRACT.md`); OCR model config-swappable
  (CDK param `ocrModelId`); processing async.
- [x] Deployed MVP: upload / OCR / browse / soft-delete / "I made this!",
  SPA on Amplify, API live (smoke passed with real OCR — see
  `infra/README.md`), SPA deployed via `deploy-frontend.sh`.
- [x] Chat steps 1–4 coded + unit-tested **locally** (148 backend vitest
  tests green; infra `cdk diff` verified strictly additive — see
  `../plans/Chat and voice interface plan.md` for the per-step status):
  vector search pipeline, `PUT` note/annotation edits, `recipe-tools`,
  `POST /chat` + SPA chat screen.
- [x] E2E gate scripts written, ready to run post-deploy:
  `backend/scripts/vector-check.mjs --wait`, `backend/scripts/backfill-embed.mjs`,
  `infra/scripts/chat-smoke.mjs`, `infra/scripts/injection-check.mjs`.
- [x] **Deploy chat steps 1–4** — shipped in the 2026-12-31 two-phase
  `deploy.sh` together with URL import; gate scripts run post-deploy
  (`vector-check.mjs --wait` green: SearchVectors action works, chatModelId
  callable — both live unknowns settled; see below for the remaining
  gates not yet run: `chat-smoke.mjs`, `injection-check.mjs`).
- [x] Recipe URL import deployed + verified live (2026-12-31; Firecrawl
  `/v2/scrape`; 181 backend vitest tests green; contract updated):
  `POST /recipes {recipeId, url}` → processor scrapes the page with
  Firecrawl (key in SSM SecureString `/saucy-chef/firecrawl-api-key`) and
  transcribes it with a text variant of the OCR prompt; home screen gains
  an "Import from a recipe page" card. Live e2e smoke: real Bon Appétit
  recipe page imported as a ready doc (15 ingredients, 8 steps,
  sourceUrl stamped), then soft-deleted.
- [x] Deploy: chat steps 1–4 + URL import shipped in one two-phase
  `deploy.sh` (2026-12-31); `vector-check.mjs --wait` gate green (index
  ACTIVE, SearchVectors ready, owner-leak check clean); frontend zip
  re-deployed to Amplify.
- [ ] Voice (step 5): Nova Sonic + Fargate proxy + WebSocket API + voice UI.
- [ ] End-to-end smoke from the phone (v1 flow) with a real email.

 Deploy/teardown lives in `infra/README.md`. Keep each subdirectory README the
 context entry-point for its part: what exists, what works, what is fake.

## Notes

- AWS credentials: `cli-user` profile is configured locally and has
  permission to deploy (bootstrap) — ask before creating anything new or
  billable beyond what the MVP stack already includes.
- Test/smoke scripts create throwaway Cognito users (`*@saucychef.invalid`);
  they cost nothing and are listed/deleted with
  `infra/scripts/cleanup-test-users.mjs` — see `infra/README.md`
  ("Test users").
- Bedrock model access may need to be enabled once in the Bedrock console;
  if a processor/model call fails with a model-access error, that is the
  first thing to check (apply to the embed + chat models likewise).
- The OCR prompt, parsing ladder and scoring lessons come from the sibling
  `recipe-ocr-test` comparison harness; keep `backend/`'s parser tests in sync
  with the fixtures learned there.
- Never run `cdk destroy`: the table's deletion protection is deliberately
  OFF and the bucket auto-deletes — teardown wipes all data.
