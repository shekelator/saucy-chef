// E2E smoke for the chat phase (chat steps 1-4) against the deployed stack.
// Prereqs: scripts/smoke.mjs infra conventions + live AWS credentials.
// Covers: semantic search (eventual + fallback), versioned notes
// (idempotency + 409), and one real model turn through /chat (with its own
// tool budget). Usage: node scripts/chat-smoke.mjs --photo /path/to.jpeg
// [--skip-chat] (--skip-chat skips the Bedrock turn for cheap local loops).

import { readFileSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const infra = join(here, "..");
const args = process.argv.slice(2);
const SKIP_CHAT = args.includes("--skip-chat");
const photoIdx = args.indexOf("--photo");
const PHOTO =
  photoIdx !== -1 && args[photoIdx + 1]
    ? args[photoIdx + 1]
    : "/Users/dave/source/ocr-test/recipe-ocr-test/photos/pasta-e-fagioli/page1.jpeg";

const REGION = "us-east-1";
const cfg = JSON.parse(readFileSync(join(infra, "outputs.json"), "utf8"));
const { apiUrl, userPoolId, userPoolWebClientId } = cfg;
if (!apiUrl || !userPoolId || !userPoolWebClientId) {
  console.error("outputs.json missing values; run scripts/deploy.sh first");
  process.exit(1);
}

const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const ts = Date.now();
const EMAIL = `chatsmoke-${ts}@saucychef.invalid`;
const PASSWORD = "SaucyChef-Smoke1!";

function die(label, detail) {
  console.error(`FAIL ${label}:`, JSON.stringify(detail, null, 2));
  process.exit(1);
}

const token = (() => {
  run(
    `aws cognito-idp admin-create-user --region ${REGION} --user-pool-id ${userPoolId}` +
      ` --username ${EMAIL} --user-attributes Name=email,Value=${EMAIL} --message-action SUPPRESS`,
  );
  run(
    `aws cognito-idp admin-set-user-password --region ${REGION} --user-pool-id ${userPoolId}` +
      ` --username ${EMAIL} --password '${PASSWORD}' --permanent`,
  );
  const raw = run(
    `aws cognito-idp admin-initiate-auth --region ${REGION} --user-pool-id ${userPoolId}` +
      ` --client-id ${userPoolWebClientId} --auth-flow ADMIN_USER_PASSWORD_AUTH` +
      ` --auth-parameters "USERNAME=${EMAIL},PASSWORD='${PASSWORD}'"`,
  );
  return JSON.parse(raw).AuthenticationResult.AccessToken;
})();
const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
console.log(`user: ${EMAIL} sub=${sub}`);

async function api(method, path, body) {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      Authorization: token,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch { /* leave null */ }
  return { status: res.status, json, text };
}

async function uploadAndGetReady() {
  const bytes = readFileSync(PHOTO);
  const size = statSync(PHOTO).size;
  const up = await api("POST", "/images/upload-url", { contentType: "image/jpeg", size });
  if (up.status !== 200 || !up.json?.upload?.url) die("upload-url", up);
  const form = new FormData();
  for (const [name, value] of Object.entries(up.json.upload.fields ?? {})) form.append(name, value);
  form.append("file", new Blob([bytes], { type: "image/jpeg" }), "photo.jpeg");
  const put = await fetch(up.json.upload.url, { method: "POST", body: form });
  if (!put.ok) die("S3 upload", { status: put.status });
  const recipeId = crypto.randomUUID();
  const cr = await api("POST", "/recipes", { recipeId, imageKeys: [up.json.key] });
  if (cr.status !== 201 && cr.status !== 200) die("POST /recipes", cr);
  const deadline = Date.now() + 300_000;
  for (;;) {
    await new Promise((r) => setTimeout(r, 4000));
    const g = await api("GET", `/recipes/${recipeId}`);
    if (g.status === 200 && g.json?.status === "ready") return g.json;
    if (g.status === 200 && g.json?.status === "failed") die("processor failed", g.json);
    if (g.status !== 200 && g.status !== 429) die("GET /recipes/{id}", g);
    if (Date.now() > deadline) die("timeout", g);
  }
}

console.log("== 1. upload + OCR");
const recipe = await uploadAndGetReady();
const { recipeId, version } = recipe;
const title = recipe.doc?.title ?? "";
console.log(`ready: recipeId=${recipeId} v${version} title="${title}"`);
if (!recipe.doc || !title) die("doc", recipe);

console.log("== 2. wait for the embedding (vector step 1)");
let hits = [];
for (let i = 0; i < 20; i++) {
  const s = await api("POST", "/search/semantic", { query: title, limit: 10 });
  if (s.status !== 200) die("search/semantic", s);
  hits = s.json?.results ?? [];
  if (hits.some((r) => r.recipeId === recipeId)) break;
  console.log(`  attempt ${i + 1}: no hit yet (eventual consistency)`);
  await new Promise((r) => setTimeout(r, 10_000));
}
if (!hits.some((r) => r.recipeId === recipeId)) die("semantic search never matched the recipe", hits);
console.log(`semantic hit: ${hits[0].recipeId} score=${hits[0].score}`);

console.log("== 3. versioned note edit (PUT /recipes/{id})");
const noteText = `chat-smoke note ${ts}`;
const p1 = await api("PUT", `/recipes/${recipeId}`, {
  expectedVersion: version,
  mutationId: `smoke-${ts}`,
  ops: [{ op: "add", kind: "notes", text: noteText }],
});
if (p1.status !== 200 || p1.json?.version !== version + 1) die("PUT note", p1);
console.log(`note applied: v${p1.json.version}`);
const pRetry = await api("PUT", `/recipes/${recipeId}`, {
  expectedVersion: version,
  mutationId: `smoke-${ts}`,
  ops: [{ op: "add", kind: "notes", text: noteText }],
});
if (!pRetry.json?.retried) die("idempotent retry should return retried", pRetry);
const pConflict = await api("PUT", `/recipes/${recipeId}`, {
  expectedVersion: version,
  mutationId: `smoke-${ts}-other`,
  ops: [{ op: "add", kind: "notes", text: "should conflict" }],
});
if (pConflict.status !== 409 || pConflict.json?.currentVersion !== version + 1) die("409 conflict", pConflict);
console.log(`conflict 409 with currentVersion=${pConflict.json.currentVersion} OK`);

if (!SKIP_CHAT) {
  console.log("== 4. one real /chat turn");
  const c = await api("POST", "/chat", {
    messages: [
      {
        role: "user",
        content: "Find my pasta recipe and tell me: what is the very first step, and how many notes does it have?",
      },
    ],
  });
  if (c.status !== 200) die("POST /chat", c);
  console.log("reply:", String(c.json?.reply ?? "").slice(0, 300));
  if (!c.json?.reply || c.json.reply.length < 20) die("chat reply too short", c);
  if (!c.json.reply.toLowerCase().includes("step") && !c.json.reply.toLowerCase().includes("toast")) {
    console.warn("  WARN reply shape unexpected (model may answer differently)");
  }
} else {
  console.log("== 4. skipped (chat via --skip-chat)");
}

console.log("chat smoke OK");
