#!/usr/bin/env node
/**
 * saucy-chef CDK app.
 *
 * Context values (via `cdk deploy -c key=value` / `cdk.json` / `cdk.context.json`):
 *  - webOrigin    (optional, e.g. https://main.<appId>.amplifyapp.com)
 *      If set, the HTTP API CORS preflight is locked to this origin.
 *      If unset (first deploy, before the Amplify app exists), CORS falls
 *      back to `*` so the SPA can be deployed in the same pass; run the
 *      second deploy with the real branch URL to lock CORS (see
 *      infra/scripts/deploy.sh).
 *  - ocrModelId   (optional, CDK parameter; default from docs/CONTRACT.md)
 *  - embedModelId / chatModelId (optional, CDK parameters; same as above)
 *  (the Firecrawl key for URL import is NOT CDK context — it is an SSM
 *   SecureString `/saucy-chef/firecrawl-api-key`, set out-of-band)
 */
import { App } from "aws-cdk-lib";
import { SaucyChefStack } from "../lib/stack";

const app = new App();
const ctx = app.node.tryGetContext.bind(app.node);

new SaucyChefStack(app, "saucy-chef-mvp", {
  env: { account: "261024489445", region: "us-east-1" },
  webOrigin: (ctx("webOrigin") as string | undefined) || undefined,
  ocrModelId: (ctx("ocrModelId") as string | undefined) || undefined,
  embedModelId: (ctx("embedModelId") as string | undefined) || undefined,
  chatModelId: (ctx("chatModelId") as string | undefined) || undefined,
});
