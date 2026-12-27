#!/usr/bin/env node
/**
 * Multi-image checks against the deployed stack:
 *   A) two pages uploaded in REVERSED order -> one recipe, model works out
 *      the page order itself (recipe must come out `ready`)
 *   B) a pasta page plus an unrelated chili text image -> the model must
 *      refuse and the recipe must come out `failed` with a mixed message
 * One throwaway Cognito user; uploads cleaned up at the end unless --keep.
 */
import { readFileSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const infra = join(here, "..");
const KEEP = process.argv.includes("--keep");

const REGION = "us-east-1";
const cfg = JSON.parse(readFileSync(join(infra, "outputs.json"), "utf8"));
const { apiUrl, bucket: BUCKET } = cfg;
const userPoolId = cfg.userPoolId;
const clientId = cfg.userPoolWebClientId;

const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const EMAIL = `multi-${Date.now()}@saucychef.invalid`;
const PASSWORD = "SaucyChef-Smoke2!";

run(`aws cognito-idp admin-create-user --region ${REGION} --user-pool-id ${userPoolId} --username ${EMAIL} --user-attributes Name=email,Value=${EMAIL} --message-action SUPPRESS`);
run(`aws cognito-idp admin-set-user-password --region ${REGION} --user-pool-id ${userPoolId} --username ${EMAIL} --password '${PASSWORD}' --permanent`);
const token = JSON.parse(run(`aws cognito-idp admin-initiate-auth --region ${REGION} --user-pool-id ${userPoolId} --client-id ${clientId} --auth-flow ADMIN_USER_PASSWORD_AUTH --auth-parameters "USERNAME=${EMAIL},PASSWORD='${PASSWORD}'"`)).AuthenticationResult.AccessToken;
const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
console.log(`user ${EMAIL} (sub ${sub})`);

async function api(method, path, body) {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), Authorization: token },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* noop */ }
  return { status: res.status, json, text };
}

async function uploadPhotos(paths) {
  const keys = [];
  for (const p of paths) {
    const bytes = readFileSync(p);
    const size = statSync(p).size;
    const up = await api("POST", "/images/upload-url", { contentType: "image/jpeg", size });
    if (up.status !== 200) throw new Error(`upload-url: ${up.text}`);
    const form = new FormData();
    for (const [name, value] of Object.entries(up.json.upload.fields)) form.append(name, value);
    form.append("file", new Blob([bytes], { type: "image/jpeg" }), "photo.jpeg");
    const put = await fetch(up.json.upload.url, { method: "POST", body: form });
    if (!put.ok) throw new Error(`S3 upload: ${put.status}`);
    keys.push(up.json.key);
  }
  return keys;
}

async function registerRecipe(imageKeys) {
  const recipeId = crypto.randomUUID();
  const cr = await api("POST", "/recipes", { recipeId, imageKeys });
  if (cr.status !== 201 && cr.status !== 200) throw new Error(`POST /recipes: ${cr.text}`);
  return recipeId;
}

async function awaitSettled(recipeId, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    const g = await api("GET", `/recipes/${recipeId}`);
    if (g.status !== 200) continue;
    if (g.json?.status === "ready" || g.json?.status === "failed") return g.json;
    if (Date.now() > deadline) throw new Error(`timeout: ${g.json?.status}`);
  }
}

function die(label, detail) {
  console.error(`FAIL ${label}:`, JSON.stringify(detail, null, 2));
  process.exit(1);
}

async function main() {
  const pasta1 = "/Users/dave/source/ocr-test/recipe-ocr-test/photos/pasta-e-fagioli/page1.jpeg";
  const pasta2 = "/Users/dave/source/ocr-test/recipe-ocr-test/photos/pasta-e-fagioli/page2.jpeg";
  const chili = "/tmp/chili.jpg";
  const allKeys = [];
  for (const p of [pasta1, pasta2, chili]) {
    try { statSync(p); } catch { die("missing file", p); }
  }

  console.log("\n== A) two pages of one recipe, uploaded in REVERSED order");
  let keys = await uploadPhotos([pasta2, pasta1]);
  allKeys.push(...keys);
  let recipeId = await registerRecipe(keys);
  console.log(`   recipe ${recipeId} (page2 first, page1 second) -> waiting`);
  const a = await awaitSettled(recipeId);
  if (a.status !== "ready") die("A expected ready", a);
  const ing = a.doc?.ingredients?.length ?? 0;
  const steps = a.doc?.steps?.length ?? 0;
  console.log(`   A PASS: ready; title="${a.doc?.title}", ingredients=${ing}, steps=${steps}, servings=${JSON.stringify(a.doc?.servings ?? null)}`);
  if (!a.doc?.title || ing < 5 || steps < 2) die("A: doc too thin — ordering/composition failed", a);

  console.log("\n== B) pasta page + unrelated chili text image");
  keys = await uploadPhotos([pasta1, chili]);
  allKeys.push(...keys);
  recipeId = await registerRecipe(keys);
  console.log(`   recipe ${recipeId} -> waiting`);
  const b = await awaitSettled(recipeId);
  console.log(`   B result: status=${b.status} message=${JSON.stringify(b.statusMessage ?? null)}`);
  if (b.status !== "failed") die("B expected failed (mixed recipes)", b);
  if (!(b.statusMessage ?? "").toLowerCase().includes("one recipe")) {
    die("B: failure message does not mention mixed recipes", b);
  }
  console.log("   B PASS: refused as mixed recipes");

  if (!KEEP) {
    console.log("\n== cleanup S3 objects");
    run(`aws s3api delete-objects --bucket ${BUCKET} --region ${REGION}` +
      ` --delete "$(printf '%s' '${JSON.stringify({ Objects: allKeys.map((k) => ({ Key: k })) })}')"` +
      ` --query 'Deleted[].Key' --output text`);
    console.log(`   deleted ${allKeys.length} objects (all versions left to expiry)`);
  }
  console.log("\nMULTI-IMAGE CHECK PASS");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
