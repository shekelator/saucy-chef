# saucy-chef

Recipe storage from photos: upload a recipe photo, the backend OCRs it into
structured JSON, and you browse your recipes as markdown. MVP of the storage
plan in `../plans/Recipe app storage implementation plan.md` (search/vector
work deferred).

**The binding contract for all parts is `docs/CONTRACT.md` — read it before
touching anything.** The full future design (versioning, restore, semantic
search, client SQLite) stays in that plan file.

## Layout

| dir | what | state |
| --- | --- | --- |
| `docs/` | the contract all parts share | written |
| `backend/` | Lambda source + tests (Node/TS) | see `backend/README.md` |
| `infra/` | AWS CDK stack (Cognito, API GW, Lambda, DynamoDB, S3, hosting) | see `infra/README.md` |
| `frontend/` | Vite + React SPA (Amplify auth, upload, list, markdown view) | see `frontend/README.md` |

## Where we are (update this when status changes)

- [x] Contract written (`docs/CONTRACT.md`), decisions made: OCR model is
  config-swappable (CDK param `ocrModelId`), processing runs async (no 30 s
  HTTP API timeout), list+retrieve only in the MVP (no PUT/DELETE/search).
- [x] Backend Lambda code + unit tests (67 vitest tests green; see
  `backend/README.md` for the env-var table CDK must set).
- [x] Frontend SPA (platform-neutral `auth.ts`/`api.ts` layer for the Expo
  port; typecheck + build green with placeholder config).
- [x] CDK stack deployed — SPA https://main.d2se6zhyf1rerl.amplifyapp.com,
  API https://hod1li1e3f.execute-api.us-east-1.amazonaws.com; details in
  `infra/README.md` ("Deployed state"), scripts in `infra/scripts/`.
- [x] Frontend SPA built and deployed to Amplify Hosting (zip deploys via
  `infra/scripts/deploy-frontend.sh`).
- [ ] End-to-end smoke from the phone: sign up with a real email at the SPA,
  upload a photo, see the recipe as markdown (server-side smoke already
  passes with real OCR: title + 12 ingredients extracted).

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
- Bedrock model access (e.g. `us.qwen.qwen3-vl-235b-a22b`) may need to be
  enabled once in the Bedrock console; if the processor fails with a
  model-access error, that is the first thing to check.
- The OCR prompt, parsing ladder and scoring lessons come from the sibling
  `recipe-ocr-test` comparison harness; keep `backend/`'s parser tests in sync
  with the fixtures learned there.
