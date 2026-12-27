#!/usr/bin/env node
/**
 * Made-endpoint check against the deployed API: a throwaway user gets a
 * fabricated ready recipe; POST /made twice (same day → idempotent), GET
 * shows the list + lastMade, foreign user's mark → 404. Cleans its row.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(here, "..", "outputs.json"), "utf8"));
const REGION = "us-east-1";
const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fail = (label, detail) => { console.error(`FAIL ${label}:`, JSON.stringify(detail, null, 2)); process.exit(1); };

const makeUser = (prefix) => {
  const email = `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1000)}@saucychef.invalid`;
  run(`aws cognito-idp admin-create-user --region ${REGION} --user-pool-id ${cfg.userPoolId} --username ${email} --user-attributes Name=email,Value=${email} --message-action SUPPRESS`);
  run(`aws cognito-idp admin-set-user-password --region ${REGION} --user-pool-id ${cfg.userPoolId} --username ${email} --password 'SaucyChef-Made1!' --permanent`);
  const token = JSON.parse(run(`aws cognito-idp admin-initiate-auth --region ${REGION} --user-pool-id ${cfg.userPoolId} --client-id ${cfg.userPoolWebClientId} --auth-flow ADMIN_USER_PASSWORD_AUTH --auth-parameters "USERNAME=${email},PASSWORD='SaucyChef-Made1!'"`)).AuthenticationResult.AccessToken;
  return { email, sub: JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub, token };
};

const { sub, token } = makeUser("made");
const other = makeUser("made2");
const recipeId = crypto.randomUUID();
const pk = `USER#${sub}`;
const sk = `RECIPE#${recipeId}`;
const itemJson = readFileSync(join(here, "..", "build", "delete-item-template.json"), "utf8")
  .replace("PLACEHOLDER_PK", pk).replace("PLACEHOLDER_SK", sk);
const itemPath = join(here, "..", "build", "made-item.json");
writeFileSync(itemPath, itemJson);
run(`aws dynamodb put-item --table-name ${cfg.tableName} --region ${REGION} --cli-input-json file://${itemPath}`);

const api = async (method, path, tok = token) => {
  const res = await fetch(`${cfg.apiUrl}${path}`, { method, headers: { Authorization: tok } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* noop */ }
  return { status: res.status, json };
};

const d1 = await api("POST", `/recipes/${recipeId}/made`);
if (d1.status !== 200 || !d1.json?.lastMade) fail("first mark", d1);
const t1 = d1.json.lastMade;
const d2 = await api("POST", `/recipes/${recipeId}/made`);
if (d2.status !== 200) fail("second mark (should be idempotent 200)", d2);

const g = await api("GET", `/recipes/${recipeId}`);
const dates = g.json?.madeDates ?? [];
if (g.status !== 200 || g.json?.lastMade !== t1 || dates.length !== 1) {
  fail("state after two same-day marks", g);
}
console.log(`ok: two same-day marks -> madeDates length 1, lastMade=${g.json.lastMade}`);

const foreign = await api("POST", `/recipes/${recipeId}/made`, other.token);
if (foreign.status !== 404) fail("foreign mark", foreign);
console.log("ok: foreign mark -> 404");

run(`aws dynamodb delete-item --table-name ${cfg.tableName} --region ${REGION} --key '{"PK":{"S":"${pk}"},"SK":{"S":"${sk}"}}'`);
console.log("\nMADE CHECK PASS");
