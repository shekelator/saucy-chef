# infra

AWS CDK stack for saucy-chef (TypeScript, `us-east-1`, account 261024489445).
The API surface and data model are defined in `../docs/CONTRACT.md` — that
file wins over anything written here.

> **NOTE: `cdk destroy` wipes all data.** The DynamoDB table and S3 bucket
> are both `RemovalPolicy: DESTROY` in the MVP (S3 has `autoDeleteObjects`;
> the table has deletion protection deliberately OFF so teardown needs no
> manual step). PITR is already ON; flip table `deletionProtection: true`
> and/or change the removal policies in `lib/stack.ts` before real data
> lands.

## What this stack creates

Cognito user pool (`saucy-chef-mvp`, email sign-up, self sign-up, no MFA)
+ app client (`saucy-chef-web`: SRP / USER_PASSWORD /
ADMIN_USER_PASSWORD / refresh flows) · Lambda functions bundled from
`../backend/src/` with NodejsFunction (`upload-url`, `download-urls`,
`create-recipe`, `manifest`, `get-recipe`, `search-semantic`, `update-recipe`,
`chat`, `recipe-tools` on x86_64 + `processor`, `embed-recipe` on ARM_64;
*search-semantic/update-recipe/chat/recipe-tools/embed-recipe are part of the
chat phase — built, not yet deployed*)
· API Gateway HTTP API (`hod1li1e3f`) with Cognito JWT authorizer + CORS
· one on-demand DynamoDB table (PK/SK) · one versioned, encrypted,
public-access-blocked S3 bucket · `create-recipe` -> async `processor`
invoke · `Amplify::App saucy-chef-spa` + `main` branch (manual zip deploys).

**OCR model:** the stack records `ocrModelId` as a template parameter
(default `qwen.qwen3-vl-235b-a22b`, the plain id — verified callable in this
account on 2026-12-25; the `us.qwen...` prefixed form is NOT available). The
value passed to the processor is `OCR_MODEL_ID` — change it with
`cdk deploy saucy-chef-mvp --require-approval never -c ocrModelId=<id>`
(then re-lock CORS: `-c webOrigin=$(node -p "require('./outputs.json').webOrigin")`
or just rerun `scripts/deploy.sh`, which handles both phases).

## Logging

Every API request logs one JSON line (`{"msg":"request", method, path,
status, sub, message?}`); unhandled errors log with stack traces. The
processor logs its lifecycle (`ocr start` / `ocr transcribed` with model +
token usage / `ocr parsed` with ingredient counts / `ocr saved`, or the
failure's `statusMessage`). 7-day retention. Where the logs live is a
quirk: **all five API lambdas share one group** (`saucy-chef-mvp-ApiLog…`) and
the processor has its own (`saucy-chef-mvp-ProcessorLog…`) — both have
nonstandard random-suffix names, so find them with
`aws logs describe-log-groups --log-group-name-prefix saucy-chef-mvp`.
Tail: `aws logs tail <group> --since 1h --region us-east-1`.

## Test users (Cognito)

The verification scripts (`smoke.mjs`, `multi-image-check.mjs`,
`delete-check.mjs`, `reprocess.mjs`) create **throwaway Cognito users** in
the real user pool and sign them in via `ADMIN_USER_PASSWORD_AUTH`, so the
tests exercise the production auth path. Every scripted user is
identifiable by its email domain — `*@saucychef.invalid` — while real
sign-ups use real addresses.

- **Cost: none.** Cognito's Essentials free tier is 50,000 MAUs/month;
  Advanced Security Features (the separately billed part) are not enabled.
- As of 2026-12-26 the pool holds ~27 such test users, each with a scripted
  permanent password and its own leftover recipe rows in the table ("Olive
  Garden…", "Delete Me Soup", failed carbonaras).
- List / delete them (deleting the user leaves its table rows — purge those
  separately if you want a fully clean table):
  ```
  node scripts/cleanup-test-users.mjs            # dry run
  node scripts/cleanup-test-users.mjs --delete   # remove the accounts
  ```

## Scripts

- `scripts/deploy.sh` — two-phase deploy (see "CORS" below for why)
- `scripts/deploy-frontend.sh` — build SPA, zip `dist/` at zip root,
  `create-deployment` + `start-deployment` into the Amplify `main` branch
- `scripts/smoke.mjs` — end-to-end smoke against the deployed API
  (`node scripts/smoke.mjs`; creates throwaway Cognito users, uploads the
  real photo, polls OCR, checks manifest + cross-user 404, deletes test S3
  objects)
- `scripts/multi-image-check.mjs` — two-page recipe uploaded in **reversed**
  order must still OCR correctly (model decides page order), and a pasta page
  + an unrelated `chili.jpg` must be refused as mixed recipes (`failed`
  status with the model's reasoning in `statusMessage`)
- `scripts/delete-check.mjs` — DELETE /recipes/{id}: foreign 404, idempotent
  double delete, manifest hides the deleted entry, GET still returns it with
  status `deleted` (fabricated table row, no OCR cost)
- `scripts/reprocess.mjs <recipeId> <userId>` — resets a failed/stuck
  recipe to pending and async-invokes the processor again (used to repair
  the 2026-12-26 carbonara failures after the ingredient sanitizer shipped).
- `scripts/status.sh` — stack status, outputs.json, Amplify job status
- `scripts/write-outputs.mjs` — flattens cdk-outputs.json into
  `outputs.json` (keys exactly: apiUrl, userPoolId, userPoolWebClientId,
  webOrigin, bucket, tableName; side-file `build/amplify.json` carries the
  Amplify appId)
- Generated (gitignore-ish, not committed): `cdk-outputs.json`, `outputs.json`,
  `build/`, `cdk.out/`

## Deploy / teardown

```
cdk bootstrap aws://261024489445/us-east-1   # already done
./scripts/deploy.sh                          # full two-phase deploy
./scripts/deploy-frontend.sh                 # build + zip + Amplify upload
node scripts/smoke.mjs                       # e2e smoke
cdk destroy                                  # NOTE: wipes table + bucket data
```

The Firecrawl API key for recipe URL import lives in SSM Parameter Store,
**not** in the stack: the template only grants the processor read access to
one exact parameter name (`/saucy-chef/firecrawl-api-key`, SecureString) and
`kms:Decrypt` on the default SSM key alias — the plaintext never passes
through CDK/CloudFormation, and `cdk destroy` cannot remove it. Set it (once,
before the first URL import — the processor reads it lazily, so no redeploys
are needed to set or rotate it):

```
aws ssm put-parameter \
  --name /saucy-chef/firecrawl-api-key \
  --type SecureString \
  --value "<your-firecrawl-key>" \
  --region us-east-1 --overwrite
```

Omitting the parameter (or leaving an empty value) keeps deploys working;
URL imports then fail with a friendly "not configured" message in the app.
Note the processor caches the key per warm container — a rotated key takes
effect as containers recycle.

Teardown is fully automated for the MVP: no retention on table/bucket, so no
manual console step. (If deletion protection is ever turned on, `cdk destroy`
fails on the table until you disable it first — that was the plan's original
"documented manual step"; the MVP set it OFF to avoid this.)

## CORS: how it is solved (two-phase deploy)

The Amplify branch URL (`https://main.<appId>.amplifyapp.com`) only exists
after the Amplify app is created, and the HTTP API's CORS preflight is a
static API-level configuration (the Lambda handlers return no CORS headers,
and the web origin isn't known at first synth). Chosen approach:

1. **Phase 1** — `scripts/deploy.sh` deploys with CORS `allowOrigins: ["*"]`
   (no credentials/origins pair available yet).
2. Phase 1 then writes `outputs.json`, and:
3. **Phase 2** — the script re-deploys with `-c webOrigin=https://main.<appId>.amplifyapp.com`,
   which locks `allowOrigins` to exactly that origin plus
   `http(s)://localhost:5173` (vite dev server). Verified by hand: preflight
   with the Amplify origin returns `access-control-allow-origin` mirror +
   `allow-credentials: true`; preflight with a foreign origin returns no
   `allow-origin` header.

If the Amplify app is ever replaced (stack recreate), rerun
`./scripts/deploy.sh` — it re-resolves the branch URL and re-locks CORS.

**Custom domains:** the `webOrigin` CDK context accepts a comma-separated
origin list (both API Gateway and the S3 bucket consume the same list).
Extra origins (e.g. the custom domain `https://saucy-chef.dnix.us`, added
2026-12-26 via the Amplify domain association on the same app) must be
passed on every deploy or CORS regresses to branch-URL-only:

```
CUSTOM_WEB_ORIGIN=https://saucy-chef.dnix.us ./scripts/deploy.sh
```

## Hosting choice

Amplify Hosting (`Amplify::App` + `Amplify::Branch main`, auto-build
disabled) with **manual zip deployments** driven by
`scripts/deploy-frontend.sh` (build -> zip dist/ at zip root -> upload via
`create-deployment`/`start-deployment`) — approved first choice in the
contract. The S3+CloudFront fallback was NOT needed.

For deep links (bookmarks / refreshing /recipes/{id}), the app carries the
**canonical Amplify SPA rule** (200-rewrite of extensionless paths to
`/index.html`, regexp excludes real asset extensions). Without it Amplify
trailing-slash-redirects unknown paths and deep links 404; with the simpler
`404-200` status rule the content serves but with a 404 status, so the
console-style regexp rule is the one deployed.

## sharp / processor bundling

`processor` bundles with `forceDockerBundling: true` + `nodeModules:
["sharp"]` and `ARM_64` architecture — the Docker bundling step installs
native sharp for linux-arm64 (glibc + musl) instead of the host Darwin
binaries. Verified in `cdk.out` after synth: the processor zip carries
`@img/sharp-linux-arm64` and `@img/sharp-libvips-linux-arm64` (and musl
variants), no darwin binaries. Lambda runtime `nodejs26.x`
(Node 26 active LTS; upgraded from nodejs22.x in Dec 2026 — `Runtime.NODEJS_26_X`).

A shared `LogGroup` per function group (one week retention, both created
explicitly, passed via `logGroup`) is used instead of
`logRetention` hooks: the shared log-retention custom resource caused a
circular CloudFormation dependency once the lambdas reference each other
(create-recipe env references the processor).

**Presigning gotcha (fixed in `backend/src/lib/presign.ts`):** S3 presigned
POST matches policy conditions against form *fields* — a bare
`{ "Content-Type": ... }` condition silently rejects the common
"browser appends file, no explicit Content-Type field" flow. The backend now
includes the Content-Type in the presigned `fields` itself, and
infra grants **s3:PutObject to `upload-url`** / s3:GetObject to
`get-recipe`/`download-urls` because S3 evaluates the *signing credentials'* IAM
policy when a presigned URL/POST is actually exchanged (presigning alone
needs no permission).

## Current state

- [x] packages installed, app/stack compiles (`npx tsc --noEmit` green)
- [x] resources declared, handlers bundled from `../backend/src/lambdas/*`
- [x] `firecrawlApiKey` as SSM SecureString `/saucy-chef/firecrawl-api-key`
  (recipe-URL import): processor env `FIRECRAWL_PARAM_NAME` + scoped
  `ssm:GetParameter` and `kms:Decrypt` grants; the value was set
  out-of-band before the 2026-12-31 deploy (deployed; scraper verified
  live against a real recipe page, first e2e import ready)
- [x] deployed; `outputs.json` written (no secrets — ids/ARNs only)
- [x] e2e smoke green (details in "Deployed state" below)

## Deployed state (2026-12-25)

- Stack `saucy-chef-mvp`, account 261024489445, region us-east-1, ARN:
  `arn:aws:cloudformation:us-east-1:261024489445:stack/saucy-chef-mvp/8010b100-0083-11f2-85e7-12ffcc8822c5`
  (status UPDATE_COMPLETE).
- URLs (`infra/outputs.json` holds all six values):
  - **SPA:** https://main.d2se6zhyf1rerl.amplifyapp.com (HTTP 200, `id="root"`,
    assets load).
  - **API:** https://hod1li1e3f.execute-api.us-east-1.amazonaws.com/ (trailing
    slash; the SPA strips it before joining paths).
  - userPoolId `us-east-1_yrgYjKny3`, clientId `g6psrcc2sna53p8m2o4fpjbfa`,
    bucket `saucy-chef-mvp-images2d38c313-2rr8hnj5fitn`, table
    `saucy-chef-mvp-TableCD117FA1-1XT0RW0Q4CGOK`.
- Amplify: app `d2se6zhyf1rerl`, branch `main`, manual zip deploys only.
- OCR model: `qwen.qwen3-vl-235b-a22b` (plain), Bedrock InvokeModel granted to
  processor (also a wildcard `foundation-model/*` statement, so model swaps
  need no redeploy of IAM — just `-c ocrModelId=...`).

### Smoke test results (real OCR run, `node scripts/smoke.mjs`)

- Created two throwaway Cognito users (admin create + permanent password),
  tokens via ADMIN_USER_PASSWORD_AUTH.
- Upload: presigned POST -> S3 OK (0.18 MiB jpeg).
- OCR: recipes for **both** users processed to `ready`.
  - recipe A `c11363a8-…` — **title: "Olive Garden Copycat Pasta e Fagioli
    Instant Pot", 12 ingredients** (end-to-end Bedrock + parse + validate
    worked first try after the two fixes above).
  - recipe B `b4c31d46-…` — same photo, same title, 12 ingredients.
- `GET /recipes/manifest` lists the user's own recipe (ready, not deleted).
- Cross-user access: user B `GET` user A's recipe -> **404** (and it never
  appears in B's manifest).
- Test S3 objects (both uploads, all versions) deleted afterwards; table rows
  remain (harmless leftovers, ~2 items).

### Manual follow-ups for Dave (nothing blocked the build)

- Sign up with a real email at the SPA URL (self sign-up is enabled; Cognito
  sends a verification code using the default cognito-idp email sender, limit
  ~50 codes/day — fine for MVP).
- If you want the table/bucket safe from `cdk destroy`, flip
  `deletionProtection`/`removalPolicy` in `lib/stack.ts` before real data.
- Amplify custom domain / HTTPS brand domain is not configured (amplifyapp.com
  default used).

### Rough monthly cost of what is deployed

Idle-month estimates (nothing running, all on-demand, us-east-1 list prices):

- DynamoDB on-demand, on-demand table: pay-per-use; ~$0.25/GB-month storage,
  ~$0.30 per million writes. Small usage => **< $1/month** realistically.
  (No provisioned capacity is purchased.)
- S3 one (tiny) bucket: **< $0.03/month** with a few MB of photos.
- API Gateway HTTP API: **~$1/month** per million requests; idle => cents.
- Lambda: $0.20 per 1M GB-seconds (ARM_64 for processor). A 60-recipe/month
  hobby flow (60 x ~5s x 1 GC x $0.20/1M GB-s =~ 300 GB-s) => **~$0.01**;
  even 1000 recipes/month stays under $0.10.
- Bedrock OCR: the dominant cost — usage-based. Qwen3-VL pricing isn't in
  public list pricing; a per-recipe bill will depend on the actual per-request
  rate set in the console. Everything else above is essentially free at MVP
  volume.
- **Total: <$2/month for light MVP usage, excluding Bedrock OCR calls** (the
  only genuinely usage-metered line item), plus the CDK bootstrap S3/buckets
  (pennies).
