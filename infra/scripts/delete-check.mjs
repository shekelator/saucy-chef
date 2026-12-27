#!/usr/bin/env node
/**
 * Delete-endpoint check against the deployed API:
 *   1) a throwaway user fabricates a "ready" recipe row directly in DynamoDB
 *   2) DELETE /recipes/{id} twice (idempotent second call)
 *   3) manifest hides it, GET still shows it (status deleted)
 *   4) a second user cannot delete it (404)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(here, "..", "outputs.json"), "utf8"));
const REGION = "us-east-1";
const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const EMAIL = `del-${Date.now()}@saucychef.invalid`;
const PASSWORD = "SaucyChef-Smoke3!";
const table = cfg.tableName;
run(`aws cognito-idp admin-create-user --region ${REGION} --user-pool-id ${cfg.userPoolId} --username ${EMAIL} --user-attributes Name=email,Value=${EMAIL} --message-action SUPPRESS`);
run(`aws cognito-idp admin-set-user-password --region ${REGION} --user-pool-id ${cfg.userPoolId} --username ${EMAIL} --password '${PASSWORD}' --permanent`);
const token = JSON.parse(run(`aws cognito-idp admin-initiate-auth --region ${REGION} --user-pool-id ${cfg.userPoolId} --client-id ${cfg.userPoolWebClientId} --auth-flow ADMIN_USER_PASSWORD_AUTH --auth-parameters "USERNAME=${EMAIL},PASSWORD='${PASSWORD}'"`)).AuthenticationResult.AccessToken;
const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;

// fabricate a ready recipe row owned by this user (no S3/OCR needed).
// Item JSON comes from a template file (shell-quoted inline JSON is fragile);
// the PK/SK lines are substituted per run.
const recipeId = crypto.randomUUID();
const pk = `USER#${sub}`;
const sk = `RECIPE#${recipeId}`;
const itemJson = readFileSync(join(here, "..", "build", "delete-item-template.json"), "utf8")
  .replace("PLACEHOLDER_PK", pk)
  .replace("PLACEHOLDER_SK", sk);
const itemPath = join(here, "..", "build", "delete-item.json");
writeFileSync(itemPath, itemJson);
run(`aws dynamodb put-item --table-name ${table} --region ${REGION} --cli-input-json file://${itemPath}`);

const api = async (method, path, tok = token) => {
  const res = await fetch(`${cfg.apiUrl}${path}`, { method, headers: { Authorization: tok } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* noop */ }
  return { status: res.status, json };
};

const fail = (label, detail) => { console.error(`FAIL ${label}:`, JSON.stringify(detail, null, 2)); process.exit(1); };

// second throwaway user for the cross-user check
const EMAIL2 = `del2-${Date.now()}@saucychef.invalid`;
run(`aws cognito-idp admin-create-user --region ${REGION} --user-pool-id ${cfg.userPoolId} --username ${EMAIL2} --user-attributes Name=email,Value=${EMAIL2} --message-action SUPPRESS`);
run(`aws cognito-idp admin-set-user-password --region ${REGION} --user-pool-id ${cfg.userPoolId} --username ${EMAIL2} --password '${PASSWORD}' --permanent`);
const token2 = JSON.parse(run(`aws cognito-idp admin-initiate-auth --region ${REGION} --user-pool-id ${cfg.userPoolId} --client-id ${cfg.userPoolWebClientId} --auth-flow ADMIN_USER_PASSWORD_AUTH --auth-parameters "USERNAME=${EMAIL2},PASSWORD='${PASSWORD}'"`)).AuthenticationResult.AccessToken;

console.log("1) foreign delete -> expect 404");
const other = await api("DELETE", `/recipes/${recipeId}`, token2);
if (other.status !== 404) fail("foreign delete", other);
console.log("   ok (404)");

console.log("2) delete twice -> both 200");
const d1 = await api("DELETE", `/recipes/${recipeId}`);
if (d1.status !== 200 || d1.json?.deleted !== true) fail("first delete", d1);
const d2 = await api("DELETE", `/recipes/${recipeId}`);
if (d2.status !== 200) fail("idempotent delete", d2);
console.log("   ok (200, 200)");

console.log("3) deleted recipe hidden from manifest, still GET-able as deleted");
const m = await api("GET", "/recipes/manifest");
const mine = m.json?.recipes?.find((r) => r.recipeId === recipeId);
if (mine && !mine.deleted) fail("manifest", m);
const g = await api("GET", `/recipes/${recipeId}`);
if (g.status !== 200 || g.json?.status !== "deleted") fail("get after delete", g);
console.log(`   ok (manifest ${mine ? "carries deleted flag" : "omits it (hidden)"}; GET status=deleted)`);

// cleanup: remove the table rows created by this check
run(`aws dynamodb delete-item --table-name ${table} --region ${REGION} --key '{"PK":{"S":"${pk}"},"SK":{"S":"${sk}"}}'`);
console.log("\nDELETE CHECK PASS");
