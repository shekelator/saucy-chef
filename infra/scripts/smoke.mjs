// End-to-end smoke test against the deployed stack (see infra/README.md).
//
// Prereqs: scripts/deploy.sh ran (infra/outputs.json exists); AWS credentials
// in the environment; node >= 18 (built-in fetch/FormData); `zip` and the AWS
// CLI available via child_process for CLI-only operations (Cognito admin API).
//
// Flow: create two Cognito test users -> token for each -> presigned POST
// upload of the real recipe photo -> POST /recipes -> poll GET /recipes/{id}
// until ready/failed -> check manifest + cross-user 404 -> upload a second
// recipe so the manifest has more than one entry -> clean up S3 test objects
// (table rows are left; harmless).
//
// Usage: node scripts/smoke.mjs [--keep] [--photo /path/to.jpeg]

import { readFileSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const infra = join(here, "..");
const args = process.argv.slice(2);
const KEEP = args.includes("--keep");
const photoIdx = args.indexOf("--photo");
const PHOTO =
  photoIdx !== -1 && args[photoIdx + 1]
    ? args[photoIdx + 1]
    : "/Users/dave/source/ocr-test/recipe-ocr-test/photos/pasta-e-fagioli/page1.jpeg";

const REGION = "us-east-1";
const cfg = JSON.parse(readFileSync(join(infra, "outputs.json"), "utf8"));
const { apiUrl, userPoolId, userPoolWebclientId } = { ...cfg, userPoolWebclientId: cfg.userPoolWebClientId };
if (!apiUrl || !userPoolId || !userPoolWebclientId) {
  console.error("outputs.json missing values; run scripts/deploy.sh first");
  process.exit(1);
}

const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const ts = Date.now();
const EMAIL_A = `smoke-a-${ts}@saucychef.invalid`;
const EMAIL_B = `smoke-b-${ts}@saucychef.invalid`;
const PASSWORD = "SaucyChef-Smoke1!";
const BUCKET = cfg.bucket;

function createUser(email) {
  run(
    `aws cognito-idp admin-create-user --region ${REGION} --user-pool-id ${userPoolId}` +
      ` --username ${email} --user-attributes Name=email,Value=${email} --message-action SUPPRESS`,
  );
  run(
    `aws cognito-idp admin-set-user-password --region ${REGION} --user-pool-id ${userPoolId}` +
      ` --username ${email} --password '${PASSWORD}' --permanent`,
  );
  return tokenFor(email);
}

function tokenFor(email) {
  const raw = run(
    `aws cognito-idp admin-initiate-auth --region ${REGION} --user-pool-id ${userPoolId}` +
      ` --client-id ${userPoolWebclientId} --auth-flow ADMIN_USER_PASSWORD_AUTH` +
      ` --auth-parameters "USERNAME=${email},PASSWORD='${PASSWORD}'"`,
  );
  const parsed = JSON.parse(raw);
  return parsed.AuthenticationResult.AccessToken;
}

async function api(token, method, path, body) {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: token } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* leave null */
  }
  return { status: res.status, json, text };
}

/** Screenshot the full CORS dance: preflight + real request like a browser. */
async function corsPreflightCheck(token) {
  const pre = await fetch(apiUrl, { method: "OPTIONS", headers: {} });
  const origin = cfg.webOrigin;
  const headers = pre.json ?? {};
  const list = (k) => (typeof headers[k] === "string" ? headers[k].split(",").map((s) => s.trim()) : []);
  const status = {
    preflight: pre.status, // APIGW returns 200 (V8 allows 403 for CORS too) or 403
    allowOrigin: pre.headers.get("access-control-allow-origin"),
    allowMethods: "",
    allowHeaders: "",
  };
  status.allowMethods = pre.headers.get("access-control-allow-methods") ?? "";
  status.allowHeaders = pre.headers.get("access-control-allow-headers") ?? "";
  return status;
}

function die(label, result) {
  console.error(`FAIL ${label}:`, JSON.stringify(result, null, 2));
  process.exit(1);
}

async function uploadRecipe(token, sub, label) {
  const bytes = readFileSync(PHOTO);
  const size = statSync(PHOTO).size;
  console.log(`[${label}] photo: ${PHOTO} (${(size / 1024 / 1024).toFixed(2)} MiB)`);

  const up = await api(token, "POST", "/images/upload-url", { contentType: "image/jpeg", size });
  if (up.status !== 200 || !up.json?.upload?.url) die("upload-url", up);
  const imageId = up.json.imageId;
  const key = `users/${sub}/images/${imageId}`;

  // Browser-like: fields first, file last.
  const form = new FormData();
  for (const [name, value] of Object.entries(up.json.upload.fields ?? {})) {
    form.append(name, value);
  }
  form.append("file", new Blob([bytes], { type: "image/jpeg" }), "photo.jpeg");
  const put = await fetch(up.json.upload.url, { method: "POST", body: form });
  if (!put.ok) die("S3 upload", { status: put.status, text: await put.text() });
  console.log(`[${label}] uploaded s3://${BUCKET}/${key}`);

  const recipeId = crypto.randomUUID();
  const cr = await api(token, "POST", "/recipes", { recipeId, imageKeys: [key] });
  if (cr.status !== 201 && cr.status !== 200) die("POST /recipes", cr);
  console.log(`[${label}] recipe ${recipeId} -> processing...`);

  const deadline = Date.now() + 300_000;
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    const g = await api(token, "GET", `/recipes/${recipeId}`);
    if (g.status === 200 && g.json?.status === "ready") {
      return { recipeId, key, recipe: g.json };
    }
    if (g.status === 200 && g.json?.status === "failed") die("processor failed", g.json);
    if (g.status !== 200 && g.status !== 429) die("GET /recipes/{id}", g);
    if (Date.now() > deadline) die("timeout waiting for processor", g);
  }
}

async function main() {
  console.log(`api: ${apiUrl}`);
  console.log("== Cognito test users");
  const tokenA = createUser(EMAIL_A);
  const tokenB = createUser(EMAIL_B);
  const subA = JSON.parse(Buffer.from(tokenA.split(".")[1], "base64url").toString()).sub;
  const subB = JSON.parse(Buffer.from(tokenB.split(".")[1], "base64url").toString()).sub;
  console.log(`sub A: ${subA}\nsub B: ${subB}`);

  const pre = await fetch(apiUrl, { method: "OPTIONS", headers: { Origin: cfg.webOrigin } });
  console.log(
    `preflight: ${pre.status}, allow-origin: ${pre.headers.get("access-control-allow-origin")}, ` +
      `allow-methods: ${pre.headers.get("access-control-allow-methods")}`,
  );

  console.log("== upload + OCR (user A)");
  const { recipeId, key, recipe } = await uploadRecipe(tokenA, subA, "A");
  const doc = recipe.doc ?? {};
  const ingredients = doc.ingredients ?? [];
  console.log(`[A] recipe READY: title="${doc.title}" ingredients=${ingredients.length}`);
  if (!doc.title || !Array.isArray(ingredients) || ingredients.length === 0) {
    die("doc not acceptable", recipe);
  }
  console.log(`[A] version=${recipe.version}`);
  if (typeof recipe.imageUrls?.[recipe.imageKeys?.[0]] !== "string") {
    console.warn(`[A] WARNING: no presigned URL for ${recipe.imageKeys?.[0]}`);
  }
  const urls = recipe.imageUrls ?? {};
  const urlKeys = Object.keys(urls);
  if (JSON.stringify(urlKeys) !== JSON.stringify(recipe.imageKeys ?? [])) {
    console.warn(`[A] WARNING: imageUrls keys ${JSON.stringify(urlKeys)} != imageKeys`);
  } else {
    console.log(`[A] imageUrls presigned for all ${urlKeys.length} image(s)`);
  }

  console.log("== manifest (user A)");
  const mf = await api(tokenA, "GET", "/recipes/manifest");
  if (mf.status !== 200) die("manifest", mf);
  const entry = (mf.json?.recipes ?? []).find((r) => r.recipeId === recipeId);
  if (!entry || entry.status !== "ready" || entry.deleted) die("manifest entry", mf);

  console.log("== cross-user access (user B must NOT see A's recipe)");
  const fb = await api(tokenB, "GET", `/recipes/${recipeId}`);
  if (fb.status !== 404) die("expected 404 for user B", fb);
  console.log("cross-user GET -> 404 OK");
  const mfB = await api(tokenB, "GET", "/recipes/manifest");
  if ((mfB.json?.recipes ?? []).some((r) => r.recipeId === recipeId)) {
    die("leaked in other user's manifest", mfB);
  }

  console.log("== second upload (user B)");
  const second = await uploadRecipe(tokenB, subB, "B");
  console.log(`[B] recipe READY: title="${second.recipe.doc?.title}"`);

  if (!KEEP) {
    console.log("== cleanup: deleting uploaded test images from S3");
    for (const tokSubKey of [key, second.key]) {
      const [subOf] = tokSubKey.split("/").slice(1, 2);
      void subOf;
      deleteAllVersions(tokSubKey);
    }
  }
  console.log("SMOKE PASS");

  console.log("---- summary ----");
  console.log(`userPool: ${userPoolId}`);
  console.log(`api: ${apiUrl}`);
  console.log(`recipe A: ${recipeId} title="${recipe.doc?.title}" ingredients=${(recipe.doc?.ingredients ?? []).length}`);
  console.log(`recipe B: ${second.recipeId} title="${second.recipe.doc?.title}" ingredients=${(second.recipe.doc?.ingredients ?? []).length}`);
  console.log(`test users: ${EMAIL_A}, ${EMAIL_B}`);
}

function deleteAllVersions(key) {
  try {
    const versions = JSON.parse(
      run(`aws s3api list-object-versions --bucket ${BUCKET} --prefix '${key}' --region ${REGION}`),
    );
    for (const list of ["Versions", "DeleteMarkers"]) {
      for (const v of versions[list] ?? []) {
        run(
          `aws s3api delete-object --bucket ${BUCKET} --key '${key}'` +
            ` --version-id '${v.VersionId}' --region ${REGION}`,
        );
      }
    }
    console.log(`deleted ${key} (all versions)`);
  } catch (err) {
    console.warn(`cleanup for ${key} failed (non-fatal): ${err.message}`);
  }
}

main().catch((err) => {
  console.error("smoke crashed:", err);
  process.exit(1);
});
